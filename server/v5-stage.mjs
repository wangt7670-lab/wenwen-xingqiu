import { exportWorkbook, readWorkbook, workbookLimit } from './v5-excel.mjs';
import { fail, readBody, readBytes, UUID } from './http.mjs';
import { cardLabels, games } from '../public/v5-stage-rules.js';

const media = new Set(['audio/webm','audio/mp4','audio/ogg','audio/wav','video/webm','video/mp4']);
const fields = {game:'游戏',type:'卡片类型',text:'卡片内容'};
const schema = {fields,required:Object.keys(fields),aliases:{game:['遊戲'],type:['卡片類型'],text:['卡片內容']}};

function normalizedCard(content = {}) {
  const gameValue = String(content.game ?? '').trim();
  const typeValue = String(content.type ?? '').trim();
  const game = Object.hasOwn(games,gameValue) ? gameValue : Object.keys(games).find(key=>games[key].name===gameValue);
  const type = Object.hasOwn(cardLabels,typeValue) ? typeValue : Object.keys(cardLabels).find(key=>cardLabels[key]===typeValue);
  const text = String(content.text ?? '').trim();
  if (!game || !type || !Object.hasOwn(games[game].types,type)) throw new Error('游戏或卡片类型不适用。');
  if (!text || text.length > 500) throw new Error('卡片内容必填，最多 500 字。');
  return {game,type,text};
}

function clipValid(audio) {
  return !audio || (media.has(audio.mime) && typeof audio.data==='string' && audio.data.length <= 573440
    && /^[A-Za-z0-9+/]+={0,2}$/.test(audio.data));
}

function checkedTurn(turn) {
  if (!turn || typeof turn.text !== 'string' || turn.text.length > 4000 ||
      (!turn.text.trim() && !turn.audio) || !clipValid(turn.audio)) fail(400,'回合内容或录音格式有误。');
  return {text:turn.text, audio:turn.audio ? {mime:turn.audio.mime,data:turn.audio.data} : null};
}

function checkedGame(value, sharing) {
  if (!value || !Object.hasOwn(games,value.game) || !Array.isArray(value.plan) || value.plan.length!==3 ||
      !Array.isArray(value.setting) || value.setting.length>6 || value.setting.some(item=>typeof item!=='string'||item.length>600) ||
      !Array.isArray(value.rescue) || value.rescue.length>500 ||
      value.rescue.some(item=>typeof item!=='string'||item.length>500) || !Array.isArray(value.turns) ||
      value.turns.length !== (sharing ? 3 : 0)) fail(400,'表演计划格式有误。');
  const plan = value.plan.map(step=>{
    if (!step || typeof step.label!=='string' || step.label.length>60 ||
      typeof step.prompt!=='string' || step.prompt.length>200 || !Array.isArray(step.events) ||
      step.events.length>5 || step.events.some(item=>typeof item!=='string'||item.length>600)) fail(400,'回合计划格式有误。');
    return {label:step.label,prompt:step.prompt,events:step.events};
  });
  return {game:value.game,plan,setting:value.setting,rescue:value.rescue,timed:Boolean(value.timed),
    turns:value.turns.map(checkedTurn)};
}

export async function handleStage(request,path,db,respond) {
  if (request.method==='GET' && path==='/api/v5/stage') {
    const id = new URL(request.url).searchParams.get('id');
    if (id && !UUID.test(id)) fail(400,'表演编号无效。');
    return respond(await db('quiz_v5_stage',{p_action:id?'get':'list',p_id:id}));
  }
  if (request.method==='POST' && path==='/api/v5/stage') {
    const {action,id,revision,value} = await readBody(request,workbookLimit);
    if (!UUID.test(id ?? '') || !['start','turn','share'].includes(action)) fail(400,'表演操作无效。');
    if (action==='turn' && (!Number.isInteger(revision)||revision<0||revision>2)) fail(400,'回合版本无效。');
    return respond(await db('quiz_v5_stage',{p_action:action,p_id:id,
      p_revision:action==='turn'?revision:null,p_value:action==='turn'?checkedTurn(value):checkedGame(value,action==='share')}));
  }
  if (request.method==='GET' && path==='/api/v5/stage/cards') {
    return respond(await db('quiz_v5_stage_cards',{p_rows:null}));
  }
  if (request.method==='GET' && path==='/api/v5/stage/template') {
    await db('quiz_v5_role',{require_admin:true});
    return new Response(exportWorkbook([],undefined,fields,'表演卡片'),{headers:{
      'cache-control':'private, no-store','content-type':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'content-disposition':'attachment; filename="wenwen-stage-template.xlsx"'
    }});
  }
  if (request.method==='POST' && path==='/api/v5/stage/cards-preview') {
    await db('quiz_v5_role',{require_admin:true});
    const raw = await readWorkbook(await readBytes(request,workbookLimit),schema);
    return respond(raw.map(row=>{
      try { if (row.error) throw new Error(row.error); return {row:row.row,card:normalizedCard(row.content)}; }
      catch (error) { return {row:row.row,error:error.message}; }
    }));
  }
  if (request.method==='POST' && path==='/api/v5/stage/cards') {
    await db('quiz_v5_role',{require_admin:true});
    const {cards} = await readBody(request,workbookLimit);
    if (!Array.isArray(cards) || cards.length>500) fail(400,'每次最多导入 500 张卡片。');
    let validated;
    try { validated = cards.map(normalizedCard); } catch (error) { fail(400,error.message); }
    return respond(await db('quiz_v5_stage_cards',{p_rows:validated}));
  }
  fail(404,'找不到表演功能。');
}
