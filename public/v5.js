import { escape as html } from './studio.js';
import { openAdmin } from './v5-admin.js';
import { localBoard, localInteract, legacyLocalQuestions } from './v5-local.js';
import { mountStage } from './v5-stage.js';

const $ = selector => document.querySelector(selector);
const titles = {quiz:'考考你', favorites:'我们的收藏库', archive:'V4 历史问答', thread:'信箱'};
const date = value => value ? new Date(value).toLocaleString('zh-CN') : '';
const state = {client:null, session:null, screen:'home', board:null, generation:0, request:0,
  before:null, thread:null, search:'', followup:null};
const draftValues = new Map();
const retries = new Map();
const expanded = new Set();
let disposeStage;
let stageKey;
let selectAdminSource;

function closeStage() {
  disposeStage?.();
  disposeStage = null;
  stageKey = null;
}

function notice(message = '') {
  const status = $('#v5-status');
  status.textContent = message;
  status.hidden = !message;
}

function connection(message = '', retry = false) {
  $('#v5-connection').hidden = !message;
  $('#v5-connection-message').textContent = message;
  $('#v5-retry').hidden = !retry;
}

async function call(path, {json, body, headers = {}, blob = false} = {}) {
  const post = json !== undefined || body !== undefined;
  const response = await fetch(`/api/v5${path}`, {
    method:post ? 'POST' : 'GET', cache:'no-store', signal:AbortSignal.timeout(24000),
    headers:{...headers, ...(state.session ? {authorization:`Bearer ${state.session.access_token}`} : {}),
      ...(json !== undefined ? {'content-type':'application/json'} : {})},
    ...(post ? {body:json !== undefined ? JSON.stringify(json) : body} : {})
  });
  if (!response.ok) {
    const error = Error((await response.json().catch(() => null))?.error || '暂时无法完成操作，请稍后再试。');
    error.status = response.status;
    throw error;
  }
  return blob ? response.blob() : response.json();
}

const person = id => html(state.board.members?.[id] || '成员');
const pending = thread => thread.recipient === state.board.me && thread.status === 'sent';

function showHome() {
  const {members, me, unread, threads, ready} = state.board;
  $('#v5-greeting').textContent = !state.session ? '问答与收藏储存在这个浏览器。' :
    ready ? `${members[me]}，欢迎回来。` : '等待管理员配置另一位搭档。';
  $('#v5-unread').textContent = `${unread} 项未读`;
  $('#v5-inbox').innerHTML = threads.length ? `<ul>${threads.map(thread => `<li>
    <button type="button" class="link-button v5-question" data-open-thread="${html(thread.id)}">${html(thread.snapshot.question)}</button>
    <span class="v5-meta v5-muted">${pending(thread) ? '待回答' : '有新回复'}</span></li>`).join('')}</ul>`
    : '<p>暂时没有待处理的内容。</p>';
}

function field(name, label, limit, required = false) {
  return `<label class="field">${label}<textarea name="${name}" rows="2" maxlength="${limit}" ${required ? 'required' : ''}></textarea></label>`;
}

function renderCompose() {
  const local = !state.session;
  const {draft, ready, series_waiting: waiting} = state.board;
  const count = (local ? state.board.catalogCount : state.board.published_count) ?? 0;
  const remaining = local ? state.board.drawCount : state.board.remaining_count;
  const stats = `<dl class="v5-quiz-stats"><div><dt>${local && count ? '本机旧题库' : '题库总数'}</dt><dd>${count} 题</dd></div>
    <div><dt>本轮剩余</dt><dd>${remaining == null ? '—' : `${remaining} 题`}</dd></div></dl>`;
  const draftCard = draft ? `<div class="v5-version">
    <h2>抽到的题目</h2><p class="v5-text v5-question">${html(draft.snapshot.question)}</p>
    ${draft.snapshot.series_id ? `<p>${html(draft.snapshot.series_id)} · 第 ${html(draft.snapshot.sequence)} 题</p>` : ''}
    <div class="v5-tools"><button type="button" class="button primary" data-action="send" data-thread="${html(draft.id)}">发送给另一半</button>
      ${!draft.snapshot.series_id && remaining !== 0 ? `<button type="button" class="button subtle" data-action="swap" data-thread="${html(draft.id)}">换一题</button>` : ''}
      <button type="button" class="button subtle" data-action="discard" data-thread="${html(draft.id)}">放下这题</button></div></div>` : '';
  const available = ready && !waiting && count > 0 && remaining !== 0;
  return `${stats}${draftCard || `<button type="button" class="button primary v5-draw" data-action="draw" ${available ? '' : 'disabled'}>随机抽一题</button>
    ${count && remaining === 0 && !waiting ? '<button type="button" class="button subtle" data-action="reset">重开一轮</button>' : ''}
    ${waiting ? '<p>请先完成这组连环题的当前问题。</p>' : ''}
    ${!count && local ? '<p>打开个人专用链接即可使用共享题库。管理员可以导入 Excel / CSV。</p>' : ''}
    ${!count && !local ? '<p>共享题库暂无已发布题目。</p>' : ''}`}`;
}

function detail(thread) {
  const {id, snapshot, response, status, favorite, unread, messages} = thread;
  const local = !state.session;
  const open = state.screen === 'thread' || expanded.has(id);
  const afterAnswer = status === 'answered' ? `
    <dl class="v5-answer v5-version"><dt>${local ? '回答' : `${person(thread.recipient)}的回答`}</dt><dd class="v5-text">${html(response)}</dd></dl>
    ${snapshot.answer ? `<dl class="v5-answer"><dt>参考答案</dt><dd class="v5-text">${html(snapshot.answer)}</dd></dl>` : ''}
    ${snapshot.explanation ? `<p class="v5-text">${html(snapshot.explanation)}</p>` : ''}
    <div class="v5-tools">
      <button type="button" class="button subtle" data-action="favorite" data-thread="${html(id)}" aria-pressed="${favorite}">${favorite ? '取消收藏' : '收藏神回答'}</button>
      <button type="button" class="button subtle" data-followup="${html(id)}">反问</button>
    </div>
    ${state.followup === id ? `<form class="v5-version" data-task="custom" data-parent="${html(id)}" data-draft="follow-${html(id)}">
      ${field('question','想反问的题目',500,true)}${field('answer','参考答案（选填）',3000)}
      <button class="button primary">送出反问</button></form>` : ''}
    ${messages.map(message => `<dl class="v5-answer"><dt>${person(message.author)}</dt><dd class="v5-text">${html(message.body)}</dd></dl>`).join('')}
    <form data-task="comment" data-thread="${html(id)}" data-draft="comment-${html(id)}">
      ${field('text','留言',3000,true)}<button class="button subtle">${local ? '保存留言' : '留言给 TA'}</button>
    </form>` : '';
  const waiting = pending(thread)
    ? `<form data-task="answer" data-thread="${html(id)}" data-draft="answer-${html(id)}">
       ${field('text','你的答案',6000,true)}<button class="button primary">提交并揭晓</button></form>`
    : '<p>已寄出，等候 TA 作答。</p>';
  return `<details class="v5-thread" data-thread-card="${html(id)}" ${open ? 'open' : ''}>
    <summary><span class="v5-question">${html(snapshot.question)}</span>${pending(thread) ? ' <span class="v5-meta v5-muted">· 待回答</span>' : ''}</summary>
    <p class="v5-meta v5-muted">${local ? '' : `${person(thread.sender)} → ${person(thread.recipient)} · `}${html(date(thread.sent_at))}</p>
    ${snapshot.series_id ? `<p class="v5-meta">${html(snapshot.series_id)} · 第 ${html(snapshot.sequence)} 题</p>` : ''}
    ${thread.parent_id ? `<button type="button" class="link-button" data-open-thread="${html(thread.parent_id)}">查看原问题</button>` : ''}
    ${unread ? `<button type="button" class="link-button" data-action="read" data-thread="${html(id)}">标为已读</button>` : ''}
    ${afterAnswer || waiting}</details>`;
}

function render() {
  const home = state.screen === 'home';
  if (state.screen !== 'performance') closeStage();
  $('[data-screen="archive"]').hidden = !state.session;
  $('#v5-home').hidden = !home;
  $('#v5-module').hidden = home;
  if (home) {
    showHome();
    return;
  }
  $('#v5-module-title').textContent = state.screen === 'performance' ? '请开始你的表演' : titles[state.screen];
  $('#v5-admin-entry').hidden = state.screen !== 'quiz' || state.board.role !== 'admin';
  if (state.board.role !== 'admin') closeAdmin();
  $('#v5-compose').hidden = state.screen !== 'quiz';
  $('#v5-stage').hidden = state.screen !== 'performance';
  $('#v5-search').hidden = state.screen !== 'quiz';
  $('#v5-compose').innerHTML = state.screen === 'quiz' ? renderCompose() : '';
  if (state.screen === 'performance') {
    const identity = state.session ? state.board.me : null;
    const key = `${identity ?? 'guest'}:${state.board.role}`;
    if (stageKey !== key) {
      closeStage();
      stageKey = key;
      disposeStage = mountStage($('#v5-stage'),{identity,role:state.board.role,call});
    }
    $('#v5-thread-list').replaceChildren();
    $('#v5-pagination').replaceChildren();
    return;
  }
  const list = state.screen === 'archive'
    ? state.board.archive.map(item => `<article class="v5-thread"><h2 class="v5-question">${html(item.question)}</h2>
      <p class="v5-meta v5-muted">${html(date(item.created_at))}</p><p class="v5-text">${html(item.response)}</p>
      <dl class="v5-answer"><dt>当时的参考答案</dt><dd class="v5-text">${html(item.answer)}</dd></dl>
      <p class="v5-text">${html(item.explanation)}</p></article>`)
    : state.board.threads.map(detail);
  $('#v5-thread-list').innerHTML = list.length ? list.join('') : '<p>暂时没有纪录。</p>';
  $('#v5-pagination').innerHTML = `${state.before ? '<button type="button" class="button subtle" data-page="first">回到最新</button>' : ''}
    ${list.length === 30 && ['quiz','favorites'].includes(state.screen) ? '<button type="button" class="button subtle" data-page="next">查看更早的问答</button>' : ''}`;
  for (const form of document.querySelectorAll('form[data-draft]')) {
    const stored = draftValues.get(form.dataset.draft);
    if (!stored) continue;
    for (const [name, value] of Object.entries(stored)) if (form.elements.namedItem(name)) form.elements.namedItem(name).value = value;
  }
}

async function refresh(background = false) {
  if (!state.session) {
    if (!background) {
      const {screen, before, thread, search} = state;
      state.board = localBoard({mode:screen, before, thread, search});
      render();
    }
    return;
  }
  if (background && (document.hidden || state.refreshing || document.querySelector('#v5-module [data-working]'))) return;
  const request = ++state.request;
  const {generation, screen} = state;
  state.refreshing = request;
  const query = new URLSearchParams({mode:screen === 'performance' ? 'home' : screen});
  if (state.before) {
    query.set('before',state.before.sent_at);
    query.set('beforeId',state.before.id);
  }
  if (state.thread) query.set('thread',state.thread);
  if (state.search) query.set('search',state.search);
  try {
    const board = await call(`/board?${query}`);
    if (generation !== state.generation || request !== state.request || screen !== state.screen) return;
    connection();
    if (background && JSON.stringify(board) === JSON.stringify(state.board)) return;
    // Avoid replacing the active control mid-typing. The next poll can redraw it.
    if (background && (document.activeElement?.closest('form[data-draft]') ||
        document.querySelector('#v5-module [data-working]'))) return;
    state.board = board;
    render();
    $('#v5-app').hidden = false;
  } catch (error) {
    if (generation !== state.generation || request !== state.request) return;
    if (error.status === 401 || error.status === 403) {
      await sessionChanged(null);
      notice(error.status === 401 ? '双人空间连结已失效，目前使用本机模式。' : '这个连结无法进入双人空间，目前使用本机模式。');
    } else {
      connection('暂时无法更新资料，请检查网络后重试。',true);
    }
  } finally {
    if (state.refreshing === request) state.refreshing = null;
  }
}

function closeAdmin() {
  selectAdminSource = null;
  $('#v5-admin-toggle').setAttribute('aria-expanded','false');
  $('#v5-admin').replaceChildren();
  $('#v5-admin').hidden = true;
}

async function navigate(screen, thread = null) {
  closeAdmin();
  Object.assign(state,{screen, before:null, thread, search:'', followup:null, request:state.request+1});
  $('#v5-search input').value = '';
  await refresh();
  window.scrollTo({top:0,behavior:'instant'});
}

async function mutate(action, args, form = null) {
  const {generation} = state;
  let thread;
  if (state.session) {
    const key = JSON.stringify([action,args]);
    const requestId = retries.get(key) ?? crypto.randomUUID();
    retries.set(key,requestId);
    thread = await call('/interact',{json:{action,args,requestId}});
    if (generation === state.generation) retries.delete(key);
  } else {
    thread = localInteract(action,args);
  }
  if (generation !== state.generation) return;
  if (form) draftValues.delete(form.dataset.draft);
  if (thread) expanded.add(thread);
  if (form?.dataset.parent) state.followup = null;
  notice('已储存。');
  if (!state.session && (action === 'custom' || action === 'draw')) {
    await navigate('thread',thread);
    $('#v5-thread-list textarea')?.focus();
  } else {
    await refresh();
  }
}

async function run(element, task) {
  if (element.dataset.working) return;
  element.dataset.working = 'true';
  const button = element.matches('button') ? element : element.querySelector('button:not([type="button"])');
  if (button) button.disabled = true;
  try { await task(); }
  catch (error) { notice(error.message || '暂时无法完成操作。'); }
  finally {
    delete element.dataset.working;
    if (button) button.disabled = false;
  }
}

$('#v5-app').addEventListener('input', event => {
  const form = event.target.closest('form[data-draft]');
  if (form) draftValues.set(form.dataset.draft,Object.fromEntries(new FormData(form)));
});
$('#v5-app').addEventListener('toggle', event => {
  const id = event.target.dataset.threadCard;
  if (id) {
    if (event.target.open) expanded.add(id);
    else expanded.delete(id);
  }
},true);
$('#v5-app').addEventListener('submit', event => {
  const form = event.target;
  if (form.closest('#v5-admin, #v5-stage')) return;
  event.preventDefault();
  run(form, async () => {
    const values = Object.fromEntries(new FormData(form));
    if (form.id === 'v5-search') {
      state.search = values.search;
      state.before = null;
      await refresh();
    } else if (form.dataset.task) {
      await mutate(form.dataset.task, {...values, ...(form.dataset.thread ? {thread_id:form.dataset.thread} : {}),
        ...(form.dataset.parent ? {parent_id:form.dataset.parent} : {})},form);
    }
  });
});
$('#v5-app').addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button || button.closest('#v5-admin, #v5-stage') || !state.board) return;
  if (button.dataset.screen) run(button,() => navigate(button.dataset.screen));
  else if (button.dataset.openThread) run(button,() => navigate('thread',button.dataset.openThread));
  else if (button.dataset.followup) {
    state.followup = button.dataset.followup;
    render();
    document.querySelector('form[data-parent] textarea')?.focus();
  } else if (button.dataset.action) run(button, async () => {
    const action = button.dataset.action;
    if (action === 'reset' && !window.confirm('重新开放本轮已抽过的题目。问答、留言及收藏会保留。要继续吗？')) return;
    await mutate(action, {...(button.dataset.thread ? {thread_id:button.dataset.thread} : {}),
      ...(action === 'favorite' ? {saved:button.getAttribute('aria-pressed') !== 'true'} : {})});
  });
  else if (button.dataset.page) run(button, async () => {
    state.before = button.dataset.page === 'next' ? state.board.threads.at(-1) : null;
    await refresh();
  });
  else if (button.id === 'v5-admin-toggle' || button.dataset.openIntake) run(button,async () => {
    if (state.board.role !== 'admin') return;
    const admin = $('#v5-admin');
    if (button.id === 'v5-admin-toggle' && !admin.hidden) { closeAdmin(); return; }
    const intake = button.dataset.openIntake;
    if (admin.hidden) {
      admin.hidden = false;
      $('#v5-admin-toggle').setAttribute('aria-expanded','true');
      selectAdminSource = openAdmin(admin,call,refresh,legacyLocalQuestions());
    }
    if (intake) {
      selectAdminSource?.(intake);
      admin.querySelector('form:not([hidden]) input, form:not([hidden]) textarea')?.focus({preventScroll:true});
      admin.scrollIntoView({block:'nearest'});
    }
  });
});

function hidePrivateContent() {
  closeStage();
  state.board = null;
  for (const selector of ['#v5-inbox','#v5-compose','#v5-thread-list']) $(selector).replaceChildren();
  for (const selector of ['#v5-unread','#v5-greeting','#v5-module-title','#v5-pagination']) $(selector).textContent = '';
  $('#v5-app').hidden = true;
  closeAdmin();
}

async function sessionChanged(session) {
  const sameUser = state.session?.user.id === session?.user.id;
  state.session = session;
  $('#sign-out').hidden = !session;
  if (!sameUser) {
    state.generation++;
    Object.assign(state,{screen:'home', before:null, thread:null, search:'', followup:null, refreshing:null});
    draftValues.clear();
    expanded.clear();
    retries.clear();
    hidePrivateContent();
  }
  if (!session) {
    connection();
    await refresh();
    $('#v5-app').hidden = false;
  } else if (!state.board && !state.refreshing) {
    notice();
    connection('正在连线…');
    await refresh();
  }
}

async function boot() {
  const token = new URLSearchParams(location.hash.slice(1)).get('private');
  if (token !== null) history.replaceState(history.state,'',location.pathname+location.search);
  await refresh();
  if (token !== null && !/^[a-f0-9]{64}$/i.test(token)) {
    notice('双人空间连结无效。');
    return;
  }
  try {
    const [config, {createClient}] = await Promise.all([call('/config'),import('./vendor/supabase.js')]);
    state.client = createClient(config.url,config.publishable,{auth:{detectSessionInUrl:false}});
    if (token) {
      const {error} = await state.client.auth.verifyOtp({token_hash:token,type:'email'});
      if (error) notice('这个双人空间连结无效或已使用，请使用另一条有效连结。');
    }
    state.client.auth.onAuthStateChange((event, session) => {
      if (event === 'INITIAL_SESSION' && !session) return;
      setTimeout(() => sessionChanged(session).catch(error => notice(error.message)),0);
    });
  } catch {
    if (token) notice('暂时无法验证双人空间连结，请稍后重新开启原始连结。');
  }
  $('#sign-out').onclick = () => run($('#sign-out'),async () => {
    const {error} = await state.client.auth.signOut({scope:'local'});
    if (error) throw Error('暂时无法离开双人空间，请稍后再试。');
    await sessionChanged(null);
    notice('已返回本机模式。');
  });
  $('#v5-retry').onclick = () => run($('#v5-retry'),() => refresh());
  const poll = () => refresh(true).catch(error => notice(error.message));
  setInterval(poll,15000);
  document.addEventListener('visibilitychange',poll);
  window.addEventListener('online',poll);
  window.addEventListener('storage',event => {
    if (!state.session && event.storageArea === localStorage &&
      !document.activeElement?.closest('form[data-draft]')) {
      refresh().catch(error => notice(error.message));
    }
  });
}

boot().catch(error => notice(error.message));
