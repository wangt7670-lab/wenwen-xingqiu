import { escape as html } from './studio.js';
import { openAdmin } from './v5-admin.js';
import { importLocalQuestions, localBoard, localInteract, previewLocalQuestions } from './v5-local.js';

const $ = selector => document.querySelector(selector);
const titles = {quiz:'考考你', favorites:'我們的收藏庫', archive:'V4 歷史問答', thread:'信箱'};
const date = value => value ? new Date(value).toLocaleString('zh-HK') : '';
const state = {client:null, session:null, screen:'home', board:null, generation:0, request:0,
  before:null, thread:null, search:'', followup:null};
const draftValues = new Map();
const retries = new Map();
const expanded = new Set();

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
    const error = Error((await response.json().catch(() => null))?.error || '暫時無法完成操作，請稍後再試。');
    error.status = response.status;
    throw error;
  }
  return blob ? response.blob() : response.json();
}

const person = id => html(state.board.members?.[id] || '成員');
const pending = thread => thread.recipient === state.board.me && thread.status === 'sent';

function showHome() {
  const {members, me, unread, threads, ready} = state.board;
  $('#v5-greeting').textContent = !state.session ? '問答與收藏儲存在這個瀏覽器。' :
    ready ? `${members[me]}，歡迎回來。` : '等待管理員配置另一位搭檔。';
  $('#v5-unread').textContent = `${unread} 項未讀`;
  $('#v5-inbox').innerHTML = threads.length ? `<ul>${threads.map(thread => `<li>
    <button type="button" class="link-button" data-open-thread="${html(thread.id)}">${html(thread.snapshot.question)}</button>
    <span class="v5-muted">${pending(thread) ? '待回答' : '有新回覆'}</span></li>`).join('')}</ul>`
    : '<p>暫時沒有待處理的內容。</p>';
}

function field(name, label, limit, required = false) {
  return `<label class="field">${label}<textarea name="${name}" rows="2" maxlength="${limit}" ${required ? 'required' : ''}></textarea></label>`;
}

function renderCompose() {
  const local = !state.session;
  const {draft, ready, published_count: count, round} = state.board;
  const custom = `<form data-task="custom" data-draft="custom">
      ${field('question','題目',500,true)}${field('answer','參考答案（選填）',3000)}
      ${field('explanation','補充解釋（選填）',3000)}
      <button class="button primary" ${ready ? '' : 'disabled'}>${local ? '開始作答' : '發送給 TA'}</button></form>`;
  if (local) {
    const {catalogCount, drawCount} = state.board;
    const draw = catalogCount ? `<p>本機題庫共 ${catalogCount} 題 · 本輪餘下 ${drawCount} 題</p>
      <button class="button primary" type="button" data-action="${drawCount ? 'draw' : 'reset'}">${drawCount ? '隨機抽一題' : '重開一輪'}</button>`
      : '';
    return `<h2>考考你</h2>${draw}<div class="v5-tools"><a class="button subtle" href="#v5-local-bank">匯入 Excel／CSV</a></div>
      <h3>自己寫一道題</h3>${custom}`;
  }
  const draftCard = draft ? `<div class="v5-version">
    <h3>寄出前預覽</h3><p class="v5-text">${html(draft.snapshot.question)}</p>
    <p class="v5-text"><b>參考答案</b><br>${html(draft.snapshot.answer)}</p>
    ${draft.snapshot.explanation ? `<p class="v5-text">${html(draft.snapshot.explanation)}</p>` : ''}
    ${draft.snapshot.series_id ? `<p>${html(draft.snapshot.series_id)} · 第 ${html(draft.snapshot.sequence)} 題</p>` : ''}
    <div class="v5-tools"><button type="button" class="button primary" data-action="send" data-thread="${html(draft.id)}">發送給 TA</button>
    <button type="button" class="button subtle" data-action="discard" data-thread="${html(draft.id)}">放棄預覽</button></div></div>` : '';
  return `<h2>出題給 TA</h2><p class="v5-muted">題庫第 ${round} 輪</p>
    ${count ? `<div class="v5-tools"><button type="button" class="button primary" data-action="draw" ${ready && !draft ? '' : 'disabled'}>隨機抽一題／繼續連環題</button>
      <button type="button" class="button subtle" data-action="reset" ${ready ? '' : 'disabled'}>重開抽題一輪</button></div>`
      : '<p>題庫目前未有已發佈題目。管理員可到題庫管理匯入 Excel。</p>'}
    ${draftCard}
    <details class="v5-edit" ${draftValues.has('custom') ? 'open' : ''}><summary>自己寫一道</summary>${custom}</details>`;
}

function detail(thread) {
  const {id, snapshot, response, status, favorite, unread, messages} = thread;
  const local = !state.session;
  const open = state.screen === 'thread' || expanded.has(id);
  const afterAnswer = status === 'answered' ? `
    <div class="v5-version"><strong>${local ? '回答' : `${person(thread.recipient)}的回答`}</strong><p class="v5-text">${html(response)}</p></div>
    ${snapshot.answer ? `<p class="v5-text"><strong>參考答案</strong><br>${html(snapshot.answer)}</p>` : ''}
    ${snapshot.explanation ? `<p class="v5-text">${html(snapshot.explanation)}</p>` : ''}
    <div class="v5-tools">
      <button type="button" class="button subtle" data-action="favorite" data-thread="${html(id)}" aria-pressed="${favorite}">${favorite ? '取消收藏' : '收藏神回答'}</button>
      <button type="button" class="button subtle" data-followup="${html(id)}">反問</button>
    </div>
    ${state.followup === id ? `<form class="v5-version" data-task="custom" data-parent="${html(id)}" data-draft="follow-${html(id)}">
      ${field('question','想反問的題目',500,true)}${field('answer','參考答案（選填）',3000)}
      <button class="button primary">送出反問</button></form>` : ''}
    ${messages.map(message => `<p class="v5-text"><b>${person(message.author)}</b><br>${html(message.body)}</p>`).join('')}
    <form data-task="comment" data-thread="${html(id)}" data-draft="comment-${html(id)}">
      ${field('text','留言',3000,true)}<button class="button subtle">${local ? '儲存留言' : '留言給 TA'}</button>
    </form>` : '';
  const waiting = pending(thread)
    ? `<form data-task="answer" data-thread="${html(id)}" data-draft="answer-${html(id)}">
       ${field('text','你的答案',6000,true)}<button class="button primary">提交並揭曉</button></form>`
    : '<p>已寄出，等候 TA 作答。</p>';
  return `<details class="v5-thread" data-thread-card="${html(id)}" ${open ? 'open' : ''}>
    <summary>${html(snapshot.question)}${pending(thread) ? ' · 待回答' : ''}</summary>
    <p class="v5-muted">${local ? '' : `${person(thread.sender)} → ${person(thread.recipient)} · `}${html(date(thread.sent_at))}</p>
    ${snapshot.series_id ? `<p>${html(snapshot.series_id)} · 第 ${html(snapshot.sequence)} 題</p>` : ''}
    ${thread.parent_id ? `<button type="button" class="link-button" data-open-thread="${html(thread.parent_id)}">查看原問題</button>` : ''}
    ${unread ? `<button type="button" class="link-button" data-action="read" data-thread="${html(id)}">標為已讀</button>` : ''}
    ${afterAnswer || waiting}</details>`;
}

function render() {
  const home = state.screen === 'home';
  $('[data-screen="archive"]').hidden = !state.session;
  $('#v5-quiz-subtitle').textContent = state.session ? '隨機題庫、自己出題' : '自己出題、輪流作答';
  $('#v5-home').hidden = !home;
  $('#v5-module').hidden = home;
  if (home) {
    showHome();
    return;
  }
  $('#v5-module-title').textContent = state.screen === 'performance' ? '請開始你的表演' : titles[state.screen];
  $('#v5-admin-toggle').hidden = state.screen !== 'quiz' || state.board.role !== 'admin';
  $('#v5-local-bank').hidden = state.screen !== 'quiz' || Boolean(state.session);
  if (state.board.role !== 'admin') closeAdmin();
  $('#v5-compose').hidden = !['performance','quiz'].includes(state.screen);
  $('#v5-search').hidden = state.screen !== 'quiz';
  $('#v5-compose').innerHTML = state.screen === 'quiz' ? renderCompose() :
    state.screen === 'performance' ? '<p>故事、幽默與演講將於表演模組開放時推出。</p>' : '';
  if (state.screen === 'performance') {
    $('#v5-thread-list').replaceChildren();
    $('#v5-pagination').replaceChildren();
    return;
  }
  const list = state.screen === 'archive'
    ? state.board.archive.map(item => `<article class="v5-thread"><h2>${html(item.question)}</h2>
      <p class="v5-muted">${html(date(item.created_at))}</p><p class="v5-text">${html(item.response)}</p>
      <p class="v5-text"><b>當時的參考答案</b><br>${html(item.answer)}</p>
      <p class="v5-text">${html(item.explanation)}</p></article>`)
    : state.board.threads.map(detail);
  $('#v5-thread-list').innerHTML = list.length ? list.join('') : '<p>暫時沒有紀錄。</p>';
  $('#v5-pagination').innerHTML = `${state.before ? '<button type="button" class="button subtle" data-page="first">回到最新</button>' : ''}
    ${list.length === 30 && ['quiz','favorites'].includes(state.screen) ? '<button type="button" class="button subtle" data-page="next">查看更早的問答</button>' : ''}`;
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
  if (background && (document.hidden || state.refreshing)) return;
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
    if (background && document.activeElement?.closest('form[data-draft]')) return;
    state.board = board;
    render();
    $('#v5-app').hidden = false;
  } catch (error) {
    if (generation !== state.generation || request !== state.request) return;
    if (error.status === 401 || error.status === 403) {
      await sessionChanged(null);
      notice(error.status === 401 ? '雙人空間連結已失效，目前使用本機模式。' : '這個連結無法進入雙人空間，目前使用本機模式。');
    } else {
      connection('暫時無法更新資料，請檢查網絡後重試。',true);
    }
  } finally {
    if (state.refreshing === request) state.refreshing = null;
  }
}

function closeAdmin() {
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
  notice('已儲存。');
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
  catch (error) { notice(error.message || '暫時無法完成操作。'); }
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
  if (form.closest('#v5-admin, #v5-local-bank')) return;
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
  if (!button || button.closest('#v5-admin') || !state.board) return;
  if (button.dataset.screen) run(button,() => navigate(button.dataset.screen));
  else if (button.dataset.openThread) run(button,() => navigate('thread',button.dataset.openThread));
  else if (button.dataset.followup) {
    state.followup = button.dataset.followup;
    render();
    document.querySelector('form[data-parent] textarea')?.focus();
  } else if (button.dataset.action) run(button, async () => {
    const action = button.dataset.action;
    if (action === 'reset' && !window.confirm('重新開放本輪已抽過的題目。問答、留言及收藏會保留。要繼續嗎？')) return;
    await mutate(action, {...(button.dataset.thread ? {thread_id:button.dataset.thread} : {}),
      ...(action === 'favorite' ? {saved:button.getAttribute('aria-pressed') !== 'true'} : {})});
  });
  else if (button.dataset.page) run(button, async () => {
    state.before = button.dataset.page === 'next' ? state.board.threads.at(-1) : null;
    await refresh();
  });
  else if (button.id === 'v5-admin-toggle') run(button,async () => {
    const admin = $('#v5-admin');
    admin.hidden = !admin.hidden;
    button.setAttribute('aria-expanded',String(!admin.hidden));
    if (admin.hidden) admin.replaceChildren();
    else await openAdmin(admin,call,refresh);
  });
});

function hidePrivateContent() {
  state.board = null;
  for (const selector of ['#v5-inbox','#v5-compose','#v5-thread-list']) $(selector).replaceChildren();
  for (const selector of ['#v5-unread','#v5-greeting','#v5-module-title','#v5-pagination']) $(selector).textContent = '';
  $('#v5-app').hidden = true;
  closeAdmin();
}

function setupLocalImport() {
  const form = $('#v5-local-import');
  const file = form.querySelector('input');
  const report = $('#v5-local-report');
  const preview = $('#v5-local-preview');
  const confirm = $('#v5-local-confirm');
  let rows;
  function clear() {
    rows = null;
    preview.replaceChildren();
    confirm.hidden = true;
  }
  file.addEventListener('change', () => {
    clear();
    report.textContent = '';
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    run(form, async () => {
      clear();
      const selected = file.files[0];
      report.textContent = '正在讀取檔案…';
      try {
        const {readLocalFile} = await import('./vendor/v5-workbook.js');
        const parsed = await readLocalFile(selected);
        if (file.files[0] !== selected || state.session) return;
        const {questions, duplicates, excluded, errors} = previewLocalQuestions(parsed);
        rows = parsed;
        report.textContent = `可匯入 ${questions.length} 題 · 已略過 ${duplicates} 道重複題、${excluded} 道待審或停用題 · ${errors.length} 列需修正`;
        preview.innerHTML = `${questions.length ? `<ul>${questions.slice(0,5).map(card => `<li>${html(card.question)}</li>`).join('')}</ul>` : ''}
          ${errors.length ? `<ul>${errors.slice(0,5).map(item => `<li>第 ${item.row} 列 · ${html(item.detail)}</li>`).join('')}</ul>` : ''}`;
        confirm.hidden = questions.length === 0;
      } catch (error) {
        if (file.files[0] === selected) report.textContent = error.message;
      }
    });
  });
  confirm.addEventListener('click', () => run(confirm, async () => {
    if (!rows || state.session) return;
    const count = importLocalQuestions(rows);
    clear();
    form.reset();
    report.textContent = `已匯入 ${count} 題。可用「隨機抽一題」開始作答。`;
    await refresh();
  }));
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
    connection('正在連線…');
    await refresh();
  }
}

async function boot() {
  setupLocalImport();
  const token = new URLSearchParams(location.hash.slice(1)).get('private');
  if (token !== null) history.replaceState(history.state,'',location.pathname+location.search);
  await refresh();
  if (token !== null && !/^[a-f0-9]{64}$/i.test(token)) {
    notice('雙人空間連結無效。');
    return;
  }
  try {
    const [config, {createClient}] = await Promise.all([call('/config'),import('./vendor/supabase.js')]);
    state.client = createClient(config.url,config.publishable,{auth:{detectSessionInUrl:false}});
    if (token) {
      const {error} = await state.client.auth.verifyOtp({token_hash:token,type:'email'});
      if (error) notice('這個雙人空間連結無效或已使用，請使用另一條有效連結。');
    }
    state.client.auth.onAuthStateChange((event, session) => {
      if (event === 'INITIAL_SESSION' && !session) return;
      setTimeout(() => sessionChanged(session).catch(error => notice(error.message)),0);
    });
  } catch {
    if (token) notice('暫時無法驗證雙人空間連結，請稍後重新開啟原始連結。');
  }
  $('#sign-out').onclick = () => run($('#sign-out'),async () => {
    const {error} = await state.client.auth.signOut({scope:'local'});
    if (error) throw Error('暫時無法離開雙人空間，請稍後再試。');
    await sessionChanged(null);
    notice('已返回本機模式。');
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
