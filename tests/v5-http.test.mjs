import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exportWorkbook, readWorkbook } from '../server/v5-excel.mjs';
import { parseQuestionText } from '../server/v5-question-text.mjs';
import api from '../netlify/functions/api.mjs';

test('workbooks round-trip literal cell text, reject formulas and report row limits', async () => {
  const original = {question:'測試 <>& " 😀',answer:'=2+2',status:'draft',external_id:'Q062'};
  const [result] = await readWorkbook(exportWorkbook([original]));
  for (const [field,value] of Object.entries(original)) assert.equal(result.content[field],value);
  const withFormula = exportWorkbook([original], xml => xml.replace(
    /<c r="B2".*?<\/c>/u,'<c r="B2"><f>2+2</f><v>4</v></c>'));
  assert.match((await readWorkbook(withFormula))[0].error,/纯文本/);
  await assert.rejects(readWorkbook(exportWorkbook(Array.from({length:501},() => original))),/500/);
  await assert.rejects(readWorkbook(Buffer.from('not a workbook')),/无法读取/);
});

test('Netlify V5 routes honor preview isolation, token verification and Excel review', async t => {
  const original = process.env;
  const fetch = globalThis.fetch;
  t.after(() => { process.env = original; globalThis.fetch = fetch; });
  process.env = {...original,SITE_ID:'test',SUPABASE_URL:'https://live.supabase.co',
    SUPABASE_SECRET_KEY:'live-server-only',PREVIEW_SUPABASE_URL:'https://test.supabase.co',
    PREVIEW_SUPABASE_SECRET_KEY:'test-server-only',PREVIEW_SUPABASE_PUBLISHABLE_KEY:'sb_publishable_test'};
  const context = {deploy:{context:'deploy-preview',published:false}};
  const request = (path,options={}) => api(new Request(`https://wenwen.invalid/api/v5${path}`,options),context);
  const adminToken = 'Bearer synthetic_admin_token';
  const memberToken = 'Bearer synthetic_member_token';
  const calls = [];
  globalThis.fetch = async (url, options) => {
    const endpoint = new URL(url).pathname.split('/').at(-1);
    calls.push({endpoint, token:options.headers.authorization, data:JSON.parse(options.body)});
    assert.equal(new URL(url).hostname,'test.supabase.co');
    assert.equal(options.headers.apikey,'sb_publishable_test');
    if (endpoint === 'quiz_v5_role' && options.headers.authorization !== adminToken) {
      return Response.json({code:'PT403',message:'需要管理員權限'},{status:403});
    }
    if (endpoint === 'quiz_v5_board') return Response.json({threads:[{snapshot:{question:'只有題幹'}}]});
    if (endpoint === 'quiz_v5_import') return Response.json({revision:17,added:1,errors:0,rows:[]});
    return Response.json('admin');
  };
  const config = await request('/config');
  assert.deepEqual(await config.json(),{url:'https://test.supabase.co',publishable:'sb_publishable_test'});
  assert.equal(config.headers.get('cache-control'),'private, no-store');
  assert.equal((await request('/board')).status,401);
  const board = await request('/board?mode=thread',{headers:{authorization:memberToken}});
  assert.deepEqual(await board.json(),{threads:[{snapshot:{question:'只有題幹'}}]});
  const workbook = exportWorkbook([{question:'資料列',answer:'答案'}]);
  const upload = (action,auth,extra={},body=workbook) => request(`/quiz/${action}`,{method:'POST',body,
    headers:{authorization:auth,'x-v5-filename':'questions.xlsx',...extra}});
  assert.equal((await upload('preview',memberToken,{},Buffer.from('not an excel'))).status,403);
  assert.equal((await request('/quiz/template',{headers:{authorization:memberToken}})).status,403);
  const template = await request('/quiz/template',{headers:{authorization:adminToken}});
  assert.deepEqual(await readWorkbook(Buffer.from(await template.arrayBuffer())),[]);
  const preview = await upload('preview',adminToken);
  assert.equal(preview.status,200);
  const data = await preview.json();
  assert.equal((await upload('publish',adminToken,{'x-v5-preview':data.digest,'x-v5-revision':'17',
    'x-v5-resolution':'overwrite'})).status,409);
  const committed = await upload('publish',adminToken,{'x-v5-preview':data.digest,'x-v5-revision':'17'});
  assert.equal(committed.status,200);
  assert.equal(calls.at(-1).data.p_revision,17);
  assert.equal(calls.at(-1).data.p_publish,true);
  const csvPreview = await request('/quiz/preview', {
    method:'POST',
    headers:{authorization:adminToken, 'x-v5-filename':'cards.csv'},
    body:'题目,答案\nCSV 測試,"答案, 含逗號"'
  });
  assert.equal(csvPreview.status,200);
  assert.equal(calls.at(-1).data.p_rows[0].content.answer,'答案, 含逗號');
  const paste = await request('/quiz/preview',{method:'POST',headers:{authorization:adminToken,'x-v5-filename':'pasted.txt'},
    body:'1. 首題？\n答案：首答\n2、次題？'});
  assert.equal(paste.status,200);
  assert.equal(calls.at(-1).data.p_rows[0].content.status,'published');
  assert.match(calls.at(-1).data.p_rows[1].error,/缺少答案/);
  const batch = (token,revision) => request('/quiz/batch-import',{method:'POST',
    headers:{authorization:token},body:JSON.stringify({rows:[{row:9,content:{question:'所選題',answer:'所選答案'}}],revision})});
  assert.equal((await batch(memberToken,17)).status,403);
  assert.equal((await batch(adminToken,16)).status,409);
  assert.equal((await (await batch(adminToken,17)).json()).committed,true);
  assert.deepEqual(calls.at(-1).data.p_rows.map(row=>row.row),[9]);
  process.env.PREVIEW_SUPABASE_URL = process.env.SUPABASE_URL;
  assert.equal((await request('/config')).status,503);
});

test('pasted questions keep source lines, strip numbering and flag malformed entries', () => {
  const rows = parseQuestionText('1. 狐狸為甚麼摔跤？\n答案：腳滑。\n\n（2）漏填答案\n3、好嗎？\nA: 可以\n解析：因為可以。');
  assert.deepEqual(rows.map(({row})=>row),[1,4,5]);
  assert.equal(rows[0].content.question,'狐狸為甚麼摔跤？');
  assert.match(rows[1].error,/缺少答案/);
  assert.equal(rows[2].content.answer,'可以');
  assert.equal(rows[2].content.explanation,'因為可以。');
});
