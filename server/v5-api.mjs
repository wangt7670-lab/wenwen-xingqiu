import { createHash } from 'node:crypto';
import { backendConfig } from './deployment.mjs';
import { fail, readBody, readBytes } from './http.mjs';
import { exportWorkbook, readWorkbook, workbookLimit } from './v5-excel.mjs';
import { readCsv } from '../public/v5-csv.js';

const headers = {'cache-control':'private, no-store', 'x-content-type-options':'nosniff'};
const json = value => Response.json(value, {headers});
const xlsx = (rows, filename) => new Response(exportWorkbook(rows), {headers:{
  ...headers, 'content-type':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'content-disposition':`attachment; filename="${filename}"`
}});

function publicConfig() {
  const {url, publishable} = backendConfig();
  if (!url || !publishable) fail(503, '此環境尚未設定 V5 登入服務。');
  return {url:new URL(url).origin, publishable};
}

function dbFor(request, config) {
  const bearer = request.headers.get('authorization') ?? '';
  if (!/^Bearer [\w.-]{20,4096}$/.test(bearer)) fail(401, '請先登入。');
  return async (name, args = {}) => {
    let response;
    try {
      response = await fetch(`${config.url}/rest/v1/rpc/${name}`, {
        method:'POST', redirect:'error', signal:AbortSignal.timeout(15000),
        headers:{apikey:config.publishable, authorization:bearer, 'content-type':'application/json'},
        body:JSON.stringify(args)
      });
    } catch {
      fail(503, '暫時無法連線至 Supabase，請稍後重試。');
    }
    if (response.ok) return response.status === 204 ? null : response.json();
    const data = await response.json().catch(() => ({}));
    if (/^PT(400|401|403|404|409)$/.test(data.code)) fail(Number(data.code.slice(2)), data.message);
    if (response.status === 401) fail(401, '登入已過期，請重新登入。');
    if (response.status === 403) fail(403, '此操作需要私人空間或管理員權限。');
    if (response.status === 400) fail(400, '請檢查輸入格式。');
    fail(503, '資料服務暫時無法使用。');
  };
}

export async function handleV5(request, path) {
  const config = publicConfig();
  const {method} = request;
  if (method === 'GET' && path === '/api/v5/config') return json(config);
  const db = dbFor(request, config);
  if (method === 'GET' && path === '/api/v5/board') {
    const query = new URL(request.url).searchParams;
    return json(await db('v5_board', {
      p_mode:query.get('mode') ?? 'home', p_before:query.get('before'),
      p_search:query.get('search'), p_thread:query.get('thread'), p_before_id:query.get('beforeId')
    }));
  }
  if (method === 'POST' && path === '/api/v5/interact') {
    const {action, args, requestId} = await readBody(request);
    return json(await db('v5_interact', {p_action:action, p_args:args, p_request:requestId}));
  }
  if (method === 'POST' && path === '/api/v5/edit') {
    const {id, version, action, content} = await readBody(request);
    await db('v5_edit', {p_id:id ?? null, p_version:version ?? null, p_action:action, p_content:content ?? null});
    return json({ok:true});
  }
  if (method === 'POST' && path === '/api/v5/catalog-status') {
    const {items, status} = await readBody(request);
    await db('v5_catalog_status', {p_items:items, p_status:status});
    return json({ok:true});
  }
  if (method === 'GET' && path === '/api/v5/quiz/template') {
    await db('v5_role', {require_admin:true});
    return xlsx([], 'wenwen-quiz-template.xlsx');
  }
  if (method === 'GET' && ['/api/v5/quiz/catalog','/api/v5/quiz/export'].includes(path)) {
    const rows = await db('v5_admin_catalog');
    if (path.endsWith('/catalog')) return json(rows);
    return xlsx(rows, 'wenwen-quiz-backup.xlsx');
  }

  if (method === 'POST' && ['/api/v5/quiz/preview','/api/v5/quiz/publish'].includes(path)) {
    await db('v5_role', {require_admin:true});
    const format = /\.(xlsx|csv)$/i.exec(request.headers.get('x-v5-filename') ?? '')?.[1].toLowerCase();
    if (!format) fail(400, '請選擇 .xlsx 或 .csv 檔案。');
    const resolution = request.headers.get('x-v5-resolution') ?? 'skip';
    if (!['skip','overwrite'].includes(resolution)) fail(400, '請選擇重複外部編號的處理方式。');
    const bytes = await readBytes(request, workbookLimit);
    const digest = createHash('sha256').update(format).update('\0').update(resolution).update('\0').update(bytes).digest('hex');
    const publishing = path.endsWith('/publish');
    const revision = request.headers.get('x-v5-revision');
    if (publishing && (request.headers.get('x-v5-preview') !== digest || !/^\d{1,15}$/.test(revision ?? ''))) {
      fail(409, '檔案或匯入選項已變更，請重新預覽。');
    }
    const rows = format === 'csv' ? csvRows(bytes) : await readWorkbook(bytes);
    const result = await db('v5_import', {p_rows:rows, p_publish:publishing, p_resolution:resolution,
      p_revision:publishing ? Number(revision) : null, p_digest:digest});
    return json({...result, digest});
  }
  fail(404, '找不到 V5 路徑。');
}

function csvRows(bytes) {
  try {
    return readCsv(bytes);
  } catch (error) {
    fail(400,error.message);
  }
}
