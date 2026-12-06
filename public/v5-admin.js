import { escape as html } from './studio.js';
import { catalogStates, quizFields, quizRequired } from './v5-fields.js';

const statusLabel = {new:'新增', updated:'更新', duplicate:'重複', error:'錯誤'};
const counts = result => `新增 ${result.added} 筆 · 更新 ${result.updated} 筆 · 重複 ${result.duplicates} 筆 · 錯誤 ${result.errors} 筆 · 待審 ${result.drafts} 筆`;

function saveDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = Object.assign(document.createElement('a'), {href:url, download:filename});
  link.click();
  setTimeout(() => URL.revokeObjectURL(url),1000);
}

function controls(item = {}) {
  return Object.entries(quizFields).map(([name, label]) => {
    const value = item[name] ?? '';
    const required = quizRequired.includes(name) ? 'required' : '';
    if (name === 'status') {
      return `<label class="field">${label}<select name="status">${Object.entries(catalogStates).map(([key, text]) =>
        `<option value="${key}" ${value===key ? 'selected' : ''}>${text}</option>`).join('')}</select></label>`;
    }
    const input = name === 'sequence' ? `<input name="sequence" type="number" min="1" max="999999" value="${html(value)}">` :
      `<textarea name="${name}" rows="2" ${required} maxlength="${{question:500,answer:3000,explanation:3000}[name] ?? 100}">${html(value)}</textarea>`;
    return `<label class="field">${label}${input}</label>`;
  }).join('');
}

export async function openAdmin(root, call, refresh) {
  let preview = null, file = null, catalog = [];
  root.innerHTML = `<h2>管理「考考你」題庫</h2><div class="v5-tools">
    <button class="button ghost" type="button" data-template>下載 Excel 範本</button>
    <button class="button ghost" type="button" data-export>匯出 Excel 備份</button></div>
    <form data-preview>
      <label class="field">題庫（.xlsx 或 CSV UTF-8，2 MiB，最多 500 筆）<input id="v5-workbook" accept=".xlsx,.csv" type="file" required></label>
      <label class="field">遇到相同外部編號<select name="resolution"><option value="skip">略過已有題目</option>
        <option value="overwrite">覆蓋相同外部編號</option></select></label>
      <button class="button primary">預覽匯入</button>
    </form>
    <p data-admin-status role="status"></p><div data-preview-result></div>
    <details class="v5-edit"><summary>新增一道題目</summary><form data-create>${controls()}
      <button class="button primary">儲存新題目</button></form></details>
    <h3>題庫一覽</h3><label class="field">搜尋題目或外部編號<input data-filter type="search"></label>
    <div class="v5-tools"><button class="button subtle" type="button" data-disable>停用所選</button></div><div data-current></div>`;

  const previewForm = root.querySelector('[data-preview]');
  const status = root.querySelector('[data-admin-status]');
  const result = root.querySelector('[data-preview-result]');
  const input = root.querySelector('#v5-workbook');
  const current = root.querySelector('[data-current]');
  const filter = root.querySelector('[data-filter]');
  const stillOpen = () => root.contains(input);
  const report = message => { if (stillOpen()) status.textContent = message; };

  function bindAction(element, handler, eventName = 'click') {
    element.addEventListener(eventName, async event => {
      event.preventDefault();
      if (element.dataset.busy) return;
      element.dataset.busy = 'true';
      const button = element.matches('button') ? element : element.querySelector('button:not([type="button"])');
      if (button) button.disabled = true;
      try { await handler(event); }
      catch (error) { report(error.message); }
      finally {
        delete element.dataset.busy;
        if (button) button.disabled = false;
      }
    });
  }

  async function loadCatalog() {
    catalog = await call('/quiz/catalog');
    if (stillOpen()) renderCatalog();
  }

  async function saved() {
    report('題庫已更新。');
    await Promise.all([loadCatalog(),refresh()]);
  }

  function renderCatalog() {
    const needle = filter.value.trim().toLocaleLowerCase();
    const shown = catalog.filter(item => [item.question,item.external_id].some(value => value?.toLocaleLowerCase().includes(needle)));
    current.innerHTML = shown.length ? shown.map(item => `<div class="v5-edit">
      <label><input type="checkbox" data-select value="${html(item.id)}"> 選取「${html(item.question)}」</label>
      <details><summary>編輯 · ${html(catalogStates[item.status])}</summary>
        <form data-id="${html(item.id)}">${controls(item)}<div class="v5-tools">
          <button class="button primary">儲存</button>
          <button type="button" class="button danger" data-archive>從題庫刪除</button>
        </div></form></details></div>`).join('') : '<p>暫時沒有符合的題目。</p>';
    for (const form of current.querySelectorAll('form')) {
      const item = shown.find(row => row.id === form.dataset.id);
      const edit = async (action, content) => {
        await call('/edit',{json:{id:item.id,version:item.version,action,content}});
        await saved();
      };
      bindAction(form,() => edit('edit',Object.fromEntries(new FormData(form))),'submit');
      bindAction(form.querySelector('[data-archive]'),async () => {
        if (window.confirm('要從題庫刪除這道題嗎？已送出的題目及回答會保留。')) await edit('archived');
      });
    }
  }

  function showPreview(data, awaitingReview) {
    result.innerHTML = `<p><strong>${counts(data)}</strong></p>
      ${data.series_gap ? `<p>已發佈的「${html(data.series_gap)}」題組須從第 1 題連續排列。請修正工作表。</p>` : ''}
      <div class="v5-scroll"><table class="v5-table"><thead><tr><th scope="col">列</th>
      ${Object.values(quizFields).map(field => `<th scope="col">${html(field)}</th>`).join('')}<th scope="col">結果</th></tr></thead>
      <tbody>${data.rows.map(row => `<tr><td>${html(row.row)}</td>${Object.keys(quizFields).map(field =>
        `<td>${html(row.content?.[field] ?? '')}</td>`).join('')}<td>${statusLabel[row.status]}${row.note ?
        ` · ${html(row.note)}` : ''}</td></tr>`).join('')}</tbody></table></div>
      ${awaitingReview && !data.series_gap && data.added+data.updated ?
        '<p><button class="button primary" data-publish type="button">確認匯入有效列</button></p>' : ''}
      ${data.errors ? '<p><button class="button subtle" data-errors type="button">下載錯誤列報告</button></p>' : ''}`;
    const errors = result.querySelector('[data-errors]');
    if (errors) bindAction(errors,() => {
      const lines = data.rows.filter(row => row.status === 'error').map(row => `第 ${row.row} 列　${row.note}`);
      saveDownload(new Blob([lines.join('\n')],{type:'text/plain;charset=utf-8'}),'wenwen-quiz-errors.txt');
    });
  }

  const resolution = () => previewForm.elements.resolution.value;
  const upload = (action, selected, reviewed) => call(`/quiz/${action}`, {body:selected,headers:{
    'content-type':'application/octet-stream', 'x-v5-filename':/\.csv$/i.test(selected.name) ? 'workbook.csv' : 'workbook.xlsx',
    'x-v5-resolution':resolution(),
    ...(reviewed ? {'x-v5-preview':reviewed.digest, 'x-v5-revision':String(reviewed.revision)} : {})
  }});
  previewForm.addEventListener('change',() => {
    preview = null; file = null; result.replaceChildren(); report('');
  });
  bindAction(previewForm,async () => {
    const selected = input.files[0];
    const mode = resolution();
    if (!selected || !/\.(xlsx|csv)$/i.test(selected.name) || selected.size > 2*1024*1024) {
      throw Error('請選擇 2 MiB 以內的 .xlsx 或 .csv。');
    }
    const data = await upload('preview',selected);
    if (!stillOpen() || input.files[0] !== selected || resolution() !== mode) return;
    preview = data; file = selected;
    showPreview(data,true);
    report(data.rows.length ? '請核對預覽。草稿會留在題庫待審。' : '工作表暫無題目。');
    const publish = result.querySelector('[data-publish]');
    if (publish) bindAction(publish,async () => {
      if (!preview || input.files[0] !== file) throw Error('檔案已更換，請重新預覽。');
      const published = await upload('publish',file,preview);
      if (!stillOpen()) return;
      preview = null;
      showPreview(published,false);
      await saved();
    });
  },'submit');

  const create = root.querySelector('[data-create]');
  bindAction(create,async () => {
    await call('/edit',{json:{action:'create',content:Object.fromEntries(new FormData(create))}});
    create.reset();
    await saved();
  },'submit');
  filter.addEventListener('input',renderCatalog);
  bindAction(root.querySelector('[data-disable]'),async () => {
    const ids = new Set([...current.querySelectorAll('[data-select]:checked')].map(el => el.value));
    const items = catalog.filter(item => ids.has(item.id)).map(({id,version}) => ({id,version}));
    if (!items.length) throw Error('請先選取要停用的題目。');
    await call('/catalog-status',{json:{items,status:'disabled'}});
    await saved();
  });
  bindAction(root.querySelector('[data-export]'),async () =>
    saveDownload(await call('/quiz/export',{blob:true}),'wenwen-quiz-backup.xlsx'));
  bindAction(root.querySelector('[data-template]'),async () =>
    saveDownload(await call('/quiz/template',{blob:true}),'wenwen-quiz-template.xlsx'));
  await loadCatalog();
}
