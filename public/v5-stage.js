import { escape as html } from './studio.js';
import { cardLabels, commitStageTurn, createStage, games, stageTurnPlayer } from './v5-stage-rules.js';
import { getStageAudio, saveStageAudio, stageAudioForShare, startStageRecording } from './v5-stage-audio.js';

const profile = identity=>`wenwen-stage-v1-${identity}`;
function readLocal(key) {
  try { return JSON.parse(localStorage.getItem(key)) ?? {runs:[],active:null}; }
  catch { return {runs:[],active:null}; }
}
const cardsText = cards=>cards.map(card=>`<li>${html(card)}</li>`).join('');
const labelFor = run=>games[run.game]?.name ?? '表演作品';
const complete = run=>run.turns.length>=run.plan.length;
const validInlineAudio = audio=>/^(?:audio\/(?:webm|mp4|ogg|wav)|video\/(?:webm|mp4))$/.test(audio?.mime ?? '') &&
  /^[A-Za-z0-9+/]+={0,2}$/.test(audio?.data ?? '');

export function mountStage(root,{identity,role,call}) {
  const key = profile(identity || 'device');
  let local = readLocal(key);
  let run = local.runs.find(item=>item.id===local.active) ?? null;
  let room = null;
  let remoteList = [];
  let cards = [];
  let cardFile = [];
  let mode = 'solo';
  let timed = true;
  let saving = false;
  let recording = null;
  let recordingBusy = false;
  let captureVersion = 0;
  let stopped = false;
  let timer;
  const urls = new Set();
  const errorBox = document.createElement('p');
  errorBox.className = 'stage-status';
  errorBox.setAttribute('role','status');
  const content = document.createElement('div');
  root.replaceChildren(errorBox,content);

  function message(text = '') { errorBox.textContent = text; }
  function persist() {
    try { localStorage.setItem(key,JSON.stringify(local)); }
    catch { message('浏览器存储空间不足，本次进度尚未保存。'); }
  }
  function remember() {
    if (!run || room) return;
    local.runs = [run,...local.runs.filter(item=>item.id!==run.id)];
    local.active = run.id;
    persist();
  }
  function readyToPlay() {
    return !room || room.kind==='duet' &&
      (stageTurnPlayer(room.revision)===1 ? room.owner : room.partner)===identity;
  }
  function clearMedia() {
    captureVersion++;
    recording?.cancel();
    recording = null;
    recordingBusy = false;
    for (const url of urls) URL.revokeObjectURL(url);
    urls.clear();
  }
  async function loadAudio(controls, audio) {
    try {
      if (validInlineAudio(audio)) controls.src = `data:${audio.mime};base64,${audio.data}`;
      else if (typeof audio==='string') {
        const blob = await getStageAudio(audio);
        if (!blob || !controls.isConnected || stopped) return;
        const url = URL.createObjectURL(blob);
        urls.add(url);
        controls.src = url;
      }
    } catch { if (!stopped) message('无法读取这段录音。'); }
  }
  function tick() {
    const display = content.querySelector('[data-time]');
    if (!display || !run?.deadline) return;
    const seconds = Math.max(0,Math.ceil((run.deadline-Date.now())/1000));
    display.textContent = seconds ? `${seconds} 秒` : '时间到，可以提交本轮';
    if (!seconds && recording) recording.stop();
  }
  function assignRemote(item) {
    const previous = room?.id===item.id && room.revision===item.revision ? run : null;
    room = item;
    run = {...item.value,id:item.id,mode:'remote-duet',draft:previous?.draft ?? '',
      currentAudio:previous?.currentAudio ?? null,currentHint:previous?.currentHint ?? '',
      deadline:previous?.deadline ?? (item.kind==='duet' && item.revision<3 && item.value.timed && readyToPlay()
        ? Date.now()+games[item.value.game].seconds*1000 : null)};
  }
  function renderLobby() {
    content.innerHTML = `<div class="stage-modes" aria-label="表演模式">
        <button class="button ${mode==='solo'?'primary':'subtle'}" type="button" data-mode="solo" aria-pressed="${mode==='solo'}">单人开演</button>
        <button class="button ${mode!=='solo'?'primary':'subtle'}" type="button" data-mode="local-duet" aria-pressed="${mode!=='solo'}">双人对戏</button>
      </div>
      <div class="stage-settings">
        <label><input type="checkbox" data-timed ${timed?'checked':''}> 回合计时</label>
        ${mode!=='solo' ? `<label>对戏方式<select data-duet><option value="local-duet">同一设备轮流</option>
          ${identity ? `<option value="remote-duet" ${mode==='remote-duet'?'selected':''}>发给另一半，异步对戏</option>` : ''}</select></label>` : ''}
      </div>
      <div class="stage-grid">${Object.entries(games).map(([id,game])=>`<button type="button" class="category-card stage-card" data-game="${id}">
        <b>${game.name}</b><small>${game.hint}</small></button>`).join('')}</div>
      <section class="stage-panel"><h2>我的作品</h2>
        ${local.runs.length ? local.runs.map(item=>`<button type="button" class="stage-list-item" data-open-local="${html(item.id)}">
          <span>${labelFor(item)}${item.versionOf?' · 重做':''}</span><span>${complete(item)?'已完成':`继续第 ${item.turns.length+1} 回合`} · ${new Date(item.createdAt).toLocaleDateString('zh-CN')}</span></button>`).join('') :
          '<p>保存的表演和进行中的回合会显示在这里。</p>'}
      </section>
      ${identity ? `<section class="stage-panel"><div class="stage-row"><h2>双人作品与邀请</h2>
        <button class="button subtle" type="button" data-refresh>刷新</button></div>
        ${remoteList.length ? remoteList.map(item=>`<button type="button" class="stage-list-item" data-open-remote="${html(item.id)}">
          <span>${labelFor(item)}</span><span>${item.kind==='share'?'分享的作品':item.revision===3?'对戏已完成':`对戏第 ${item.revision+1} 回合`}</span></button>`).join('') : '<p>暂无双人作品。</p>'}</section>` : ''}
      ${role==='admin' ? `<details class="stage-panel"><summary>导入表演卡片 · Excel</summary>
        <p>填写「游戏」「卡片类型」「卡片内容」。同一套卡片可用于单人和双人。</p>
        <p class="stage-card-types">${Object.values(games).map(game=>`${game.name}：${Object.keys(game.types).map(type=>cardLabels[type]).join('、')}`).join('；')}</p>
        <button class="button subtle" type="button" data-template>下载 Excel 模板</button>
        <form data-card-file><label class="field">选择 Excel 文件<input type="file" accept=".xlsx" required></label>
          <button class="button primary">预览卡片</button></form>
        ${cardFile.length ? `<div data-card-preview><p>识别 ${cardFile.filter(row=>row.card).length} 张可导入卡片</p>
          <ul>${cardFile.map(row=>`<li>第 ${row.row} 行 · ${html(row.error || row.card.text)}</li>`).join('')}</ul>
          ${cardFile.some(row=>row.card)?'<button class="button primary" type="button" data-import-cards>确认导入卡片</button>':''}</div>` : ''}
      </details>` : ''}`;
  }
  function renderRun() {
    const round = run.plan[run.turns.length];
    const mayPlay = readyToPlay();
    const playLabel = run.mode==='local-duet' ? `玩家 ${stageTurnPlayer(run.turns.length)}` : '';
    content.innerHTML = `<button class="link-button stage-back" type="button" data-back>返回游戏列表</button>
      <article class="stage-panel stage-play"><div class="stage-row"><h2>${labelFor(run)}</h2>
        <span class="stage-progress">${round ? `第 ${run.turns.length+1} / ${run.plan.length} 回合` : '已完成'}</span>
        ${round && room ? '<button class="button subtle" type="button" data-refresh>刷新回合</button>' : ''}</div>
        <ul class="stage-setting">${cardsText(run.setting)}</ul>
        ${round ? `<section><div class="stage-row"><h3>${html(round.label)}${playLabel?` · ${playLabel}`:''}</h3>
          <time data-time aria-label="当前回合剩余时间">${run.timed?'':'自由模式'}</time></div>
          <p>${html(round.prompt)}</p>
          ${round.events.length ? `<ul class="stage-events">${cardsText(round.events)}</ul>` : ''}
          ${mayPlay ? `<form data-turn><label class="field">本轮表演<textarea name="text" rows="4" maxlength="4000"
            placeholder="写下来，或用下面的按钮录音">${html(run.draft ?? '')}</textarea></label>
            <div class="v5-tools"><button class="button subtle" type="button" data-record>${recording?'停止录音':'开始录音'}</button>
              ${run.currentAudio ? '<button class="button subtle" type="button" data-remove-audio>清除录音</button>' : ''}
              <button class="button subtle" type="button" data-rescue>抽救场卡</button></div>
            ${run.currentHint?`<p class="stage-hint">${html(run.currentHint)}</p>`:''}
            ${run.currentAudio?'<audio controls data-current-audio preload="none"></audio>':''}
            <p><button class="button primary">${run.turns.length===2?'完成表演':'提交并继续'}</button></p></form>`
            : '<p>现在轮到另一半。可以稍后回来继续。</p>'}</section>`
          : `<p>${room?'双方可以回放这份作品。':'已保存在此浏览器。'}</p><div class="v5-tools">
            ${!room?'<button class="button primary" type="button" data-save>保存作品</button>':''}
            <button class="button subtle" type="button" data-replay>回放作品</button>
            <button class="button subtle" type="button" data-again>重新挑战</button>
            ${identity && !room ? '<button class="button subtle" type="button" data-share>分享给另一半</button>' : ''}
          </div>`}
        ${run.turns.length ? `<details class="stage-replay" ${round?'':'open'}><summary>作品回放</summary>
          ${run.turns.map((turn,index)=>`<article><h3>第 ${index+1} 回合 · ${html(run.plan[index].label)}</h3>
            <p class="v5-text">${html(turn.text)}</p>${turn.audio?`<audio controls data-turn-audio="${index}" preload="none"></audio>`:''}</article>`).join('')}</details>` : ''}
      </article>`;
    const current = content.querySelector('[data-current-audio]');
    if (current) void loadAudio(current,run.currentAudio);
    for (const tag of content.querySelectorAll('[data-turn-audio]')) void loadAudio(tag,run.turns[Number(tag.dataset.turnAudio)].audio);
    tick();
  }

  function render() {
    if (stopped) return;
    for (const url of urls) URL.revokeObjectURL(url);
    urls.clear();
    if (run) renderRun();
    else renderLobby();
  }

  async function sync() {
    if (!identity || stopped) return;
    if (room) {
      const id = room.id;
      const item = await call(`/stage?id=${encodeURIComponent(id)}`);
      if (stopped || room?.id!==id || room.revision===item.revision) return;
      assignRemote(item);
    } else if (!run) {
      const list = await call('/stage');
      if (run || stopped || JSON.stringify(list)===JSON.stringify(remoteList)) return;
      remoteList = list;
    } else return;
    render();
  }

  async function start(id,repeat) {
    clearMedia();
    const next = createStage({game:id,mode,timed,cards});
    if (repeat) Object.assign(next,{setting:repeat.setting,plan:repeat.plan,rescue:repeat.rescue,versionOf:repeat.id});
    if (mode==='remote-duet') {
      assignRemote(await call('/stage',{json:{action:'start',id:next.id,value:next}}));
    } else {
      room = null;
      run = next;
      remember();
    }
    render();
  }

  async function record() {
    if (recording) { recording.stop(); return; }
    if (recordingBusy) return;
    const limit = run.deadline ? Math.min(60000,run.deadline-Date.now()) : 60000;
    if (limit<=0) throw new Error('回合计时已结束，可以提交文字或已有录音。');
    recordingBusy = true;
    const version = ++captureVersion;
    try {
      const active = await startStageRecording(async blob=>{
        if (stopped || version!==captureVersion) return;
        recording = null;
        recordingBusy = true;
        try {
          const audioKey = key+'-'+crypto.randomUUID();
          await saveStageAudio(audioKey,blob);
          if (stopped || version!==captureVersion) return;
          run.currentAudio = audioKey;
          remember();
          render();
          message('录音已保存，可以试听。');
        } catch (error) { message(error.message); render(); }
        finally { recordingBusy = false; }
      }, error=>{ recording=null; recordingBusy=false; message(error.message); render(); },limit);
      if (stopped || captureVersion!==version) { active.cancel(); return; }
      recording = active;
      render();
      message('正在录音，最长 60 秒。');
    } finally { if (version===captureVersion) recordingBusy = false; }
  }

  async function turn() {
    if (recording || recordingBusy) throw new Error('请先停止录音并等待保存。');
    if (room) {
      const audio = await stageAudioForShare(run.currentAudio);
      const value = commitStageTurn(run,{text:run.draft,audio}).turns.at(-1);
      assignRemote(await call('/stage',{json:{action:'turn',id:room.id,revision:room.revision,value}}));
    } else {
      run = commitStageTurn(run,{text:run.draft,audio:run.currentAudio,hint:run.currentHint});
      remember();
    }
    render();
  }

  async function busy(button,action) {
    if (saving || stopped) return;
    saving = true;
    if (button) button.disabled = true;
    message();
    try { await action(); }
    catch (error) { if (!stopped) message(error.message); }
    finally { saving=false; if (button) button.disabled=false; }
  }

  content.addEventListener('input',event=>{
    if (event.target.name==='text' && run) { run.draft = event.target.value; remember(); }
    if (event.target.matches('[data-timed]')) timed = event.target.checked;
    if (event.target.matches('[data-duet]')) mode = event.target.value;
  });
  content.addEventListener('submit',event=>{
    event.preventDefault();
    const form = event.target;
    if (form.matches('[data-turn]')) void busy(form.querySelector('button[type=submit], button:not([type])'),turn);
    if (form.matches('[data-card-file]')) void busy(form.querySelector('button'),async ()=>{
      const selected = form.querySelector('input').files[0];
      if (!selected || !/\.xlsx$/i.test(selected.name)) throw new Error('请选择 .xlsx 文件。');
      cardFile = await call('/stage/cards-preview',{body:selected});
      render();
      content.querySelector('[data-card-file]').closest('details').open = true;
    });
  });
  content.addEventListener('click',event=>{
    const button = event.target.closest('button[type=button]');
    if (!button) return;
    void busy(button,async ()=>{
      const data = button.dataset;
      if (data.mode) { mode=data.mode; render(); }
      else if (data.game) await start(data.game);
      else if (data.openLocal) { run=local.runs.find(item=>item.id===data.openLocal); room=null; remember(); render(); }
      else if (data.openRemote) { assignRemote(await call(`/stage?id=${encodeURIComponent(data.openRemote)}`)); render(); }
      else if ('back' in data) { clearMedia(); remember(); local.active=null; persist(); run=null; room=null; render(); await sync(); }
      else if ('refresh' in data) await sync();
      else if ('record' in data) await record();
      else if ('removeAudio' in data) { run.currentAudio=null; remember(); render(); }
      else if ('rescue' in data) {
        if (!run.currentHint) { run.currentHint = run.rescue[Math.floor(Math.random()*run.rescue.length)]; remember(); }
        render();
      }
      else if ('save' in data) { remember(); message('作品已保存。'); }
      else if ('replay' in data) content.querySelector('.stage-replay').open = true;
      else if ('again' in data) { mode=room?.kind==='share'?'solo':run.mode; timed=run.timed; await start(run.game,run); }
      else if ('share' in data) {
        const turns = await Promise.all(run.turns.map(async item=>({...item,audio:await stageAudioForShare(item.audio)})));
        await call('/stage',{json:{action:'share',id:run.id,value:{...run,turns}}});
        message('已分享给另一半，可在双人作品里查看。');
      }
      else if ('template' in data) {
        const url = URL.createObjectURL(await call('/stage/template',{blob:true}));
        Object.assign(document.createElement('a'),{href:url,download:'表演卡片模板.xlsx'}).click();
        setTimeout(()=>URL.revokeObjectURL(url),1000);
      }
      else if ('importCards' in data) {
        const result = await call('/stage/cards',{json:{cards:cardFile.filter(row=>row.card).map(row=>row.card)}});
        cardFile = [];
        cards = await call('/stage/cards');
        render();
        message(`已导入 ${result.added} 张卡片。`);
      }
    });
  });

  render();
  if (identity) {
    void call('/stage/cards').then(items=>{ if (!stopped) cards=items; }).catch(()=>{});
    void sync().catch(()=>{});
  }
  timer = setInterval(()=>{
    tick();
    if (identity && !document.hidden && room && !complete(run) && !readyToPlay() && !saving) void sync().catch(()=>{});
  },1000);
  return ()=>{ stopped=true; clearInterval(timer); clearMedia(); root.replaceChildren(); };
}
