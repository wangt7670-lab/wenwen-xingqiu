import { escape as html } from './studio.js';
import { catalogStates, quizFields, quizRequired } from './v5-fields.js';

const statusLabel = {new:'新增', updated:'更新', duplicate:'重複', error:'格式錯誤'};
const selectable = row => row.status === 'new';

function saveDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = Object.assign(document.createElement('a'), {href:url, download:filename});
  link.click();
  setTimeout(() => URL.revokeObjectURL(url),1000);
}

function controls(item = {}, editingCatalog = false) {
  return Object.entries(quizFields).map(([name, label]) => {
    const value = item[name] ?? '';
    const required = quizRequired.includes(name) ? 'required' : '';
    if (name === 'status') {
      return `<label class="field">${label}<select name="status">${Object.entries(catalogStates).map(([key, text]) =>
        `<option value="${key}" ${(value || 'published')===key ? 'selected' : ''}>${text}</option>`).join('')}</select></label>`;
    }
    const input = name === 'sequence' ? `<input name="sequence" type="number" min="1" max="999999" value="${html(value)}">` :
      `<input name="${name}" type="text" value="${html(value)}" ${required} maxlength="${{question:500,answer:3000,explanation:3000}[name] ?? 100}">`;
    // Catalog editors preserve paragraphs already stored in existing question snapshots.
    const field = editingCatalog && ['question','answer','explanation'].includes(name)
      ? `<textarea name="${name}" rows="2" ${required}>${html(value)}</textarea>` : input;
    return `<label class="field">${label}${field}</label>`;
  }).join('');
}

export async function openAdmin(root, call, refresh, legacyRows = []) {
  let preview = null;
  let catalog = [];
  let intake = 0;
  const pages = Math.ceil(legacyRows.length/500);
  root.innerHTML = `<h2>共享題庫管理</h2>
    <div class="v5-tools">
      <button class="button subtle" type="button" data-intake="file">匯入 Excel / CSV</button>
      <button class="button subtle" type="button" data-intake="paste">批量貼上文字</button>
      ${pages ? '<button class="button subtle" type="button" data-intake="legacy">帶入本機舊題</button>' : ''}
    </div>
    <form data-source="file" hidden>
      <label class="field">選擇題庫檔案（.xlsx 或 CSV UTF-8，最多 500 題）<input type="file" name="file" accept=".xlsx,.csv" required></label>
      <div class="v5-tools"><button class="button primary">預覽匯入</button>
        <button class="button ghost" type="button" data-template>下載標準 Excel 範本</button></div>
    </form>
    <form data-source="paste" hidden>
      <label class="field">每題可加編號，答案另起一行並以「答案：」開頭<textarea name="paste" rows="7" maxlength="500000"
        placeholder="1. 狐狸為甚麼經常摔跤？&#10;答案：因為牠腳滑。" required></textarea></label>
      <button class="button primary">解析並預覽</button>
    </form>
    ${pages ? `<form data-source="legacy" hidden><p>這個瀏覽器有 ${legacyRows.length} 道舊題。匯入後原有本機題目與作答紀錄仍可使用。</p>
      <label class="field">選擇批次<select name="page">${Array.from({length:pages},(_,index)=>
        `<option value="${index}">第 ${index*500+1}–${Math.min((index+1)*500,legacyRows.length)} 題</option>`).join('')}</select></label>
      <button class="button primary">預覽本機舊題</button></form>` : ''}
    <p data-admin-status role="status"></p><div data-preview-result></div>
    <details class="v5-edit"><summary data-catalog-summary>查看題庫</summary>
      <label class="field">搜尋題目或外部編號<input data-filter type="search"></label>
      <div class="v5-tools"><button class="button subtle" type="button" data-disable>停用所選</button>
        <button class="button ghost" type="button" data-export>匯出 Excel 備份</button></div>
      <div data-current></div>
    </details>`;

  const status = root.querySelector('[data-admin-status]');
  const result = root.querySelector('[data-preview-result]');
  const current = root.querySelector('[data-current]');
  const filter = root.querySelector('[data-filter]');
  const stillOpen = () => root.contains(status);
  const report = message => { if (stillOpen()) status.textContent = message; };

  function bindAction(element, handler, eventName = 'click') {
    element.addEventListener(eventName, async event => {
      event.preventDefault();
      if (element.dataset.busy) return;
      element.dataset.busy = 'true';
      const button = element.matches('button') ? element : element.querySelector('button:not([type="button"])');
      if (button) button.disabled = true;
      try { await handler(); }
      catch (error) { report(error.message); }
      finally {
        delete element.dataset.busy;
        if (button) button.disabled = false;
      }
    });
  }

  async function loadCatalog() {
    catalog = await call('/quiz/catalog');
    if (!stillOpen()) return;
    root.querySelector('[data-catalog-summary]').textContent = `查看題庫（${catalog.length} 題）`;
    renderCatalog();
  }

  async function saved(message = '題庫已更新。') {
    await Promise.all([loadCatalog(),refresh()]);
    report(message);
  }

  function renderCatalog() {
    const needle = filter.value.trim().toLocaleLowerCase();
    const shown = catalog.filter(item => [item.question,item.external_id].some(value => value?.toLocaleLowerCase().includes(needle)));
    current.innerHTML = shown.length ? shown.map(item => `<div class="v5-edit">
      <label><input type="checkbox" data-select value="${html(item.id)}"> 選取「${html(item.question)}」</label>
      <details><summary>編輯 · ${html(catalogStates[item.status])}</summary>
        <form data-id="${html(item.id)}">${controls(item,true)}<div class="v5-tools">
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

  const checked = () => new Set([...result.querySelectorAll('[data-pick]:checked')].map(input=>Number(input.value)));
  const toInput = entry => ({row:entry.row,content:entry.content,
    ...(entry.status === 'error' && entry.note ? {error:entry.note} : {})});
  const gapMessage = gap => `「${gap}」題組須從第 1 題連續排列。請核對順序或取消勾選該組。`;

  function showPreview(data, selected) {
    preview = data;
    const count = data.rows.length;
    result.innerHTML = `<p><strong>解析 ${count} 題 · 新增 ${data.added} · 重複 ${data.duplicates} · 格式錯誤 ${data.errors}</strong></p>
      ${data.series_gap ? `<p>${html(gapMessage(data.series_gap))}</p>` : ''}
      <div class="v5-tools"><button type="button" class="button subtle" data-select-all>全選新增題</button>
        <button type="button" class="button subtle" data-select-none>取消全選</button></div>
      <div class="v5-scroll">${data.rows.map(row=>{
        const available = selectable(row);
        const pick = available && (!selected || selected.has(row.row));
        const card = row.content ?? {};
        return `<article class="v5-import-row">
          <label><input type="checkbox" value="${html(row.row)}" data-pick ${available ? '' : 'disabled'} ${pick ? 'checked' : ''}>
            第 ${html(row.row)} 列 · ${html(statusLabel[row.status])}</label>
          <p><strong>${html(card.question || '缺少題目')}</strong></p>
          <p class="v5-text">${html(card.answer || '缺少答案')}</p>
          ${card.series_id ? `<p>${html(card.series_id)} · 第 ${html(card.sequence)} 題</p>` : ''}
          ${row.note ? `<p>${html(row.note)}</p>` : ''}
          ${row.status === 'error' ? `<details><summary>修改這一列</summary>
            <form data-edit-row="${html(row.row)}">${controls(card,true)}<button class="button subtle">儲存修改並重驗</button></form>
          </details>` : ''}
        </article>`;
      }).join('')}</div>
      <button type="button" class="button primary" data-commit>確認匯入</button>`;
    const commit = result.querySelector('[data-commit]');
    const updateButton = () => {
      const total = checked().size;
      commit.disabled = !total;
      commit.textContent = total ? `確認匯入 ${total} 題` : '確認匯入';
    };
    result.onchange = updateButton;
    updateButton();
    for (const [selector,select] of [['[data-select-all]',true],['[data-select-none]',false]]) {
      bindAction(result.querySelector(selector),()=>{
        for (const input of result.querySelectorAll('[data-pick]:enabled')) input.checked = select;
        updateButton();
      });
    }
    for (const form of result.querySelectorAll('[data-edit-row]')) {
      bindAction(form,async ()=>{
        const original = preview;
        const row = Number(form.dataset.editRow);
        const selectedRows = checked();
        const rows = original.rows.map(entry=>entry.row === row ? {row,content:Object.fromEntries(new FormData(form))} : toInput(entry));
        const updated = await call('/quiz/batch-preview',{json:{rows}});
        if (!stillOpen() || preview !== original) return;
        selectedRows.add(row);
        showPreview(updated,selectedRows);
        report('已重新驗證這批題目。');
      },'submit');
    }
    bindAction(commit,async ()=>{
      const original = preview;
      const selection = checked();
      const rows = original.rows.filter(row=>selection.has(row.row)).map(toInput);
      const imported = await call('/quiz/batch-import',{json:{rows,revision:original.revision}});
      if (!stillOpen() || preview !== original) return;
      if (!imported.committed) {
        report(imported.series_gap ? gapMessage(imported.series_gap) : imported.rows
          .filter(row=>!selectable(row)).map(row=>`第 ${row.row} 列：${row.note}`).join(' · '));
        return;
      }
      result.replaceChildren();
      preview = null;
      await saved(`已匯入 ${imported.added} 題到共享題庫。`);
    });
  }

  for (const mode of root.querySelectorAll('[data-intake]')) {
    mode.addEventListener('click',()=>{
      intake++;
      preview = null;
      result.replaceChildren();
      report('');
      for (const form of root.querySelectorAll('[data-source]')) form.hidden = form.dataset.source !== mode.dataset.intake;
    });
  }

  for (const form of root.querySelectorAll('[data-source]')) {
    bindAction(form,async ()=>{
      const request = ++intake;
      let data;
      if (form.dataset.source === 'legacy') {
        const offset = Number(form.elements.page.value)*500;
        data = await call('/quiz/batch-preview',{json:{rows:legacyRows.slice(offset,offset+500)}});
      } else {
        const selected = form.elements.file?.files[0];
        if (form.dataset.source === 'file' && (!selected || selected.size > 2*1024*1024 || !/\.(xlsx|csv)$/i.test(selected.name))) {
          throw new Error('請選擇 2 MiB 以內的 .xlsx 或 .csv 檔案。');
        }
        const body = selected ?? new Blob([form.elements.paste.value],{type:'text/plain'});
        const filename = selected ? (/\.csv$/i.test(selected.name) ? 'workbook.csv' : 'workbook.xlsx') : 'pasted.txt';
        data = await call('/quiz/preview',{body,headers:{'x-v5-filename':filename}});
      }
      if (!stillOpen() || request !== intake) return;
      showPreview(data);
      report(data.rows.length ? '勾選要匯入的新增題。' : '沒有找到可預覽的題目。');
    },'submit');
  }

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
