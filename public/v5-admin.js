import { escape as html } from './studio.js';
import { catalogStates, quizFields, quizRequired } from './v5-fields.js';

const statusLabel = {new:'新增', updated:'更新', duplicate:'重复', error:'格式错误'};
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

export function openAdmin(root, call, refresh, legacyRows = []) {
  let preview = null;
  let catalog = [];
  let intake = 0;
  const pages = Math.ceil(legacyRows.length/500);
  root.innerHTML = `<h2>共享题库管理</h2>
    <div class="v5-tools">
      ${pages ? '<button class="button subtle" type="button" data-intake="legacy">带入本机旧题</button>' : ''}
    </div>
    <form data-source="file" hidden>
      <label class="field">选择题库文件（.xlsx 或 CSV UTF-8，最多 500 题）<input type="file" name="file" accept=".xlsx,.csv" required></label>
      <div class="v5-tools"><button class="button primary">预览导入</button>
        <button class="button ghost" type="button" data-template>下载标准 Excel 范本</button></div>
    </form>
    <form data-source="paste" hidden>
      <label class="field">每题可加编号，答案另起一行并以「答案：」开头<textarea name="paste" rows="7" maxlength="500000"
        placeholder="1. 狐狸为甚么经常摔跤？&#10;答案：因为牠脚滑。" required></textarea></label>
      <button class="button primary">解析并预览</button>
    </form>
    ${pages ? `<form data-source="legacy" hidden><p>这个浏览器有 ${legacyRows.length} 道旧题。导入后原有本机题目与作答纪录仍可使用。</p>
      <label class="field">选择批次<select name="page">${Array.from({length:pages},(_,index)=>
        `<option value="${index}">第 ${index*500+1}–${Math.min((index+1)*500,legacyRows.length)} 题</option>`).join('')}</select></label>
      <button class="button primary">预览本机旧题</button></form>` : ''}
    <p data-admin-status role="status"></p><div data-preview-result></div>
    <details class="v5-edit"><summary data-catalog-summary>查看题库</summary>
      <label class="field">搜寻题目或外部编号<input data-filter type="search"></label>
      <div class="v5-tools"><button class="button subtle" type="button" data-disable>停用所选</button>
        <button class="button ghost" type="button" data-export>导出 Excel 备份</button></div>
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
    root.querySelector('[data-catalog-summary]').textContent = `查看题库（${catalog.length} 题）`;
    renderCatalog();
  }

  async function saved(message = '题库已更新。') {
    await Promise.all([loadCatalog(),refresh()]);
    report(message);
  }

  function renderCatalog() {
    const needle = filter.value.trim().toLocaleLowerCase();
    const shown = catalog.filter(item => [item.question,item.external_id].some(value => value?.toLocaleLowerCase().includes(needle)));
    current.innerHTML = shown.length ? shown.map(item => `<div class="v5-edit">
      <label><input type="checkbox" data-select value="${html(item.id)}"> <span class="v5-question">${html(item.question)}</span></label>
      <details><summary>编辑 · ${html(catalogStates[item.status])}</summary>
        <form data-id="${html(item.id)}">${controls(item,true)}<div class="v5-tools">
          <button class="button primary">储存</button>
          <button type="button" class="button danger" data-archive>从题库删除</button>
        </div></form></details></div>`).join('') : '<p>暂时没有符合的题目。</p>';
    for (const form of current.querySelectorAll('form')) {
      const item = shown.find(row => row.id === form.dataset.id);
      const edit = async (action, content) => {
        await call('/edit',{json:{id:item.id,version:item.version,action,content}});
        await saved();
      };
      bindAction(form,() => edit('edit',Object.fromEntries(new FormData(form))),'submit');
      bindAction(form.querySelector('[data-archive]'),async () => {
        if (window.confirm('要从题库删除这道题吗？已送出的题目及回答会保留。')) await edit('archived');
      });
    }
  }

  const checked = () => new Set([...result.querySelectorAll('[data-pick]:checked')].map(input=>Number(input.value)));
  const toInput = entry => ({row:entry.row,content:entry.content,
    ...(entry.status === 'error' && entry.note ? {error:entry.note} : {})});
  const gapMessage = gap => `「${gap}」题组须从第 1 题连续排列。请核对顺序或取消勾选该组。`;

  function showPreview(data, selected) {
    preview = data;
    const count = data.rows.length;
    result.innerHTML = `<p><strong>解析 ${count} 题 · 新增 ${data.added} · 重复 ${data.duplicates} · 格式错误 ${data.errors}</strong></p>
      ${data.series_gap ? `<p>${html(gapMessage(data.series_gap))}</p>` : ''}
      <div class="v5-tools"><button type="button" class="button subtle" data-select-all>全选新增题</button>
        <button type="button" class="button subtle" data-select-none>取消全选</button></div>
      <div class="v5-scroll">${data.rows.map(row=>{
        const available = selectable(row);
        const pick = available && (!selected || selected.has(row.row));
        const card = row.content ?? {};
        return `<article class="v5-import-row">
          <label><input type="checkbox" value="${html(row.row)}" data-pick ${available ? '' : 'disabled'} ${pick ? 'checked' : ''}>
            第 ${html(row.row)} 列 · ${html(statusLabel[row.status])}</label>
          <p class="v5-question">${html(card.question || '缺少题目')}</p>
          <p class="v5-text">${html(card.answer || '缺少答案')}</p>
          ${card.series_id ? `<p>${html(card.series_id)} · 第 ${html(card.sequence)} 题</p>` : ''}
          ${row.note ? `<p>${html(row.note)}</p>` : ''}
          ${row.status === 'error' ? `<details><summary>修改这一列</summary>
            <form data-edit-row="${html(row.row)}">${controls(card,true)}<button class="button subtle">储存修改并重验</button></form>
          </details>` : ''}
        </article>`;
      }).join('')}</div>
      <button type="button" class="button primary" data-commit>确认导入</button>`;
    const commit = result.querySelector('[data-commit]');
    const updateButton = () => {
      const total = checked().size;
      commit.disabled = !total;
      commit.textContent = total ? `确认导入 ${total} 题` : '确认导入';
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
        report('已重新验证这批题目。');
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
      await saved(`已导入 ${imported.added} 题到共享题库。`);
    });
  }

  function selectSource(mode) {
    intake++;
    preview = null;
    result.replaceChildren();
    report('');
    for (const form of root.querySelectorAll('[data-source]')) form.hidden = form.dataset.source !== mode;
  }
  root.querySelector('[data-intake="legacy"]')?.addEventListener('click',()=>selectSource('legacy'));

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
          throw new Error('请选择 2 MiB 以内的 .xlsx 或 .csv 文件。');
        }
        const body = selected ?? new Blob([form.elements.paste.value],{type:'text/plain'});
        const filename = selected ? (/\.csv$/i.test(selected.name) ? 'workbook.csv' : 'workbook.xlsx') : 'pasted.txt';
        data = await call('/quiz/preview',{body,headers:{'x-v5-filename':filename}});
      }
      if (!stillOpen() || request !== intake) return;
      showPreview(data);
      report(data.rows.length ? '勾选要导入的新增题。' : '没有找到可预览的题目。');
    },'submit');
  }

  filter.addEventListener('input',renderCatalog);
  bindAction(root.querySelector('[data-disable]'),async () => {
    const ids = new Set([...current.querySelectorAll('[data-select]:checked')].map(el => el.value));
    const items = catalog.filter(item => ids.has(item.id)).map(({id,version}) => ({id,version}));
    if (!items.length) throw Error('请先选取要停用的题目。');
    await call('/catalog-status',{json:{items,status:'disabled'}});
    await saved();
  });
  bindAction(root.querySelector('[data-export]'),async () =>
    saveDownload(await call('/quiz/export',{blob:true}),'wenwen-quiz-backup.xlsx'));
  bindAction(root.querySelector('[data-template]'),async () =>
    saveDownload(await call('/quiz/template',{blob:true}),'wenwen-quiz-template.xlsx'));
  void loadCatalog().catch(error=>report(error.message));
  return selectSource;
}
