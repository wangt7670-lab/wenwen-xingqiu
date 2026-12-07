import { createHash } from 'node:crypto';
import { Converter } from 'opencc-js/t2cn';
import { backendConfig } from './deployment.mjs';
import { fail, readBody, readBytes } from './http.mjs';
import { exportWorkbook, readWorkbook, workbookLimit } from './v5-excel.mjs';
import { readCsv } from '../public/v5-csv.js';
import { quizFields } from '../public/v5-fields.js';
import { parseQuestionText } from './v5-question-text.mjs';
import { handleStage } from './v5-stage.mjs';

const headers = {'cache-control':'private, no-store', 'x-content-type-options':'nosniff'};
const simplified = Converter({from:'hk',to:'cn'});
export const v5SystemText = value => simplified(String(value ?? '')).replaceAll('汇入','导入')
  .replaceAll('汇出','导出').replaceAll('登入','登录').replaceAll('档案','文件');
const json = value => Response.json(value, {headers});
const xlsx = (rows, filename) => new Response(exportWorkbook(rows), {headers:{
  ...headers, 'content-type':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'content-disposition':`attachment; filename="${filename}"`
}});

function publicConfig() {
  const {url, publishable} = backendConfig();
  if (!url || !publishable) fail(503, '此环境尚未设定 V5 登入服务。');
  return {url:new URL(url).origin, publishable};
}

function dbFor(request, config) {
  const bearer = request.headers.get('authorization') ?? '';
  if (!/^Bearer [\w.-]{20,4096}$/.test(bearer)) fail(401, '请先登入。');
  return async (name, args = {}) => {
    let response;
    try {
      response = await fetch(`${config.url}/rest/v1/rpc/${name}`, {
        method:'POST', redirect:'error', signal:AbortSignal.timeout(15000),
        headers:{apikey:config.publishable, authorization:bearer, 'content-type':'application/json'},
        body:JSON.stringify(args)
      });
    } catch {
      fail(503, '暂时无法连线至 Supabase，请稍后重试。');
    }
    if (response.ok) {
      if (response.status === 204) return null;
      const result = await response.json();
      if (name==='quiz_v5_import' && Array.isArray(result?.rows)) {
        result.rows = result.rows.map(row=>({...row,note:v5SystemText(row.note)}));
      }
      return result;
    }
    const data = await response.json().catch(() => ({}));
    if (/^PT(400|401|403|404|409)$/.test(data.code)) fail(Number(data.code.slice(2)), v5SystemText(data.message));
    if (response.status === 401) fail(401, '登入已过期，请重新登入。');
    if (response.status === 403) fail(403, '此操作需要私人空间或管理员权限。');
    if (response.status === 400) fail(400, '请检查输入格式。');
    fail(503, '资料服务暂时无法使用。');
  };
}

export async function handleV5(request, path) {
  const config = publicConfig();
  const {method} = request;
  if (method === 'GET' && path === '/api/v5/config') return json(config);
  const db = dbFor(request, config);
  if (path === '/api/v5/stage' || path.startsWith('/api/v5/stage/')) return handleStage(request,path,db,json);
  if (method === 'GET' && path === '/api/v5/board') {
    const query = new URL(request.url).searchParams;
    const board = await db('quiz_v5_board', {
      p_mode:query.get('mode') ?? 'home', p_before:query.get('before'),
      p_search:query.get('search'), p_thread:query.get('thread'), p_before_id:query.get('beforeId')
    });
    // Older preview databases already protect the recipient. Also hide drafts and
    // pending answers for the sender until the updated RPC is deployed.
    const redact = thread => {
      if (thread && thread.status !== 'answered' && thread.snapshot) {
        delete thread.snapshot.answer;
        delete thread.snapshot.explanation;
      }
    };
    redact(board.draft);
    board.threads.forEach(redact);
    return json(board);
  }
  if (method === 'POST' && path === '/api/v5/interact') {
    const {action, args, requestId} = await readBody(request);
    return json(await db('quiz_v5_interact', {p_action:action, p_args:args, p_request:requestId}));
  }
  if (method === 'POST' && path === '/api/v5/edit') {
    const {id, version, action, content} = await readBody(request);
    await db('quiz_v5_edit', {p_id:id ?? null, p_version:version ?? null, p_action:action, p_content:content ?? null});
    return json({ok:true});
  }
  if (method === 'POST' && path === '/api/v5/catalog-status') {
    const {items, status} = await readBody(request);
    await db('quiz_v5_catalog_status', {p_items:items, p_status:status});
    return json({ok:true});
  }
  if (method === 'GET' && path === '/api/v5/quiz/template') {
    await db('quiz_v5_role', {require_admin:true});
    return xlsx([], 'wenwen-quiz-template.xlsx');
  }
  if (method === 'GET' && ['/api/v5/quiz/catalog','/api/v5/quiz/export'].includes(path)) {
    const rows = await db('quiz_v5_admin_catalog');
    if (path.endsWith('/catalog')) return json(rows);
    return xlsx(rows, 'wenwen-quiz-backup.xlsx');
  }

  if (method === 'POST' && ['/api/v5/quiz/preview','/api/v5/quiz/publish'].includes(path)) {
    await db('quiz_v5_role', {require_admin:true});
    const format = /\.(xlsx|csv|txt)$/i.exec(request.headers.get('x-v5-filename') ?? '')?.[1].toLowerCase();
    if (!format) fail(400, '请选择 .xlsx 或 .csv 文件。');
    const resolution = request.headers.get('x-v5-resolution') ?? 'skip';
    if (!['skip','overwrite'].includes(resolution)) fail(400, '请选择重复外部编号的处理方式。');
    const bytes = await readBytes(request, workbookLimit);
    const digest = createHash('sha256').update(format).update('\0').update(resolution).update('\0').update(bytes).digest('hex');
    const publishing = path.endsWith('/publish');
    const revision = request.headers.get('x-v5-revision');
    if (publishing && (request.headers.get('x-v5-preview') !== digest || !/^\d{1,15}$/.test(revision ?? ''))) {
      fail(409, '文件或导入选项已变更，请重新预览。');
    }
    const rows = defaultPublished(await readQuestions(bytes,format));
    const result = await db('quiz_v5_import', {p_rows:rows, p_publish:publishing, p_resolution:resolution,
      p_revision:publishing ? Number(revision) : null, p_digest:digest});
    return json({...result, digest});
  }
  if (method === 'POST' && ['/api/v5/quiz/batch-preview','/api/v5/quiz/batch-import'].includes(path)) {
    await db('quiz_v5_role', {require_admin:true});
    const {rows, revision} = await readBody(request,workbookLimit);
    const normalized = defaultPublished(batchRows(rows));
    const digest = createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
    const args = {p_rows:normalized,p_publish:false,p_resolution:'skip',p_revision:null,p_digest:digest};
    const reviewed = await db('quiz_v5_import',args);
    if (path.endsWith('batch-preview')) return json(reviewed);
    if (!Number.isSafeInteger(revision) || revision !== reviewed.revision) fail(409,'题库已更新，请重新预览。');
    if (reviewed.series_gap || reviewed.errors || reviewed.duplicates) return json({...reviewed, committed:false});
    return json({...await db('quiz_v5_import',{...args,p_publish:true,p_revision:revision}),committed:true});
  }
  fail(404, '找不到 V5 路径。');
}

async function readQuestions(bytes, format) {
  if (format === 'xlsx') return readWorkbook(bytes);
  try {
    return format === 'csv' ? readCsv(bytes) : parseQuestionText(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
  } catch (error) {
    fail(400,error.message);
  }
}

function defaultPublished(rows) {
  return rows.map(row=>({...row,content:{...row.content,status:row.content.status || 'published'}}));
}

function batchRows(rows) {
  if (!Array.isArray(rows) || rows.length > 500 ||
      new Set(rows.map(row=>row?.row)).size !== rows.length) fail(400,'每次可导入最多 500 笔，来源列号须唯一。');
  return rows.map(row=>{
    if (!Number.isSafeInteger(row?.row) || row.row < 1 || !row.content ||
        typeof row.content !== 'object' || Array.isArray(row.content)) fail(400,'题目或列号格式无效。');
    const content = Object.fromEntries(Object.keys(quizFields).map(key=>{
      const value = row.content[key] ?? '';
      if (typeof value !== 'string' && typeof value !== 'number') fail(400,`第 ${row.row} 列有不支援的栏位值。`);
      return [key,value];
    }));
    return {row:row.row,content,...(typeof row.error === 'string' && row.error ? {error:row.error.slice(0,200)} : {})};
  });
}
