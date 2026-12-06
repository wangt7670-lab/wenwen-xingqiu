const storageKey = 'wenwen-v5-local-questions';
const catalogKey = 'wenwen-v5-local-catalog';
const localPlayer = 'device';
const normalizeQuestion = text => text.normalize('NFKC').toLowerCase().replace(/\s+/gu,'');

function readThreads() {
  const saved = localStorage.getItem(storageKey);
  return saved ? JSON.parse(saved) : [];
}

function writeLocal(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    throw new Error('無法在這個瀏覽器儲存，請確認瀏覽器允許儲存網站資料。');
  }
}

function readCatalog() {
  const saved = localStorage.getItem(catalogKey);
  return saved ? JSON.parse(saved) : {round:1, questions:[]};
}

function remainingQuestions(catalog, threads) {
  const used = new Set(threads.filter(thread => thread.draw?.round === catalog.round)
    .map(thread => thread.draw.key));
  return catalog.questions.filter(card => !used.has(normalizeQuestion(card.question)));
}

export function previewLocalQuestions(rows) {
  const questions = [];
  const errors = [];
  const known = new Set(readCatalog().questions.map(card => normalizeQuestion(card.question)));
  let duplicates = 0;
  let excluded = 0;
  for (const row of rows) {
    const {question,answer,explanation,status} = row.content;
    const card = {question:String(question ?? '').trim(), answer:String(answer ?? '').trim(),
      explanation:String(explanation ?? '').trim()};
    const key = normalizeQuestion(card.question);
    if (row.error || !key || card.question.length > 500 || card.answer.length > 3000 || card.explanation.length > 3000) {
      errors.push({row:row.row, detail:row.error ?? '題目必填，題目最多 500 字，答案和補充解釋各最多 3,000 字。'});
    } else if (['draft','disabled','草稿','待審核','待审核','已停用','停用'].includes(String(status ?? '').trim().toLowerCase())) {
      excluded++;
    } else if (known.has(key)) {
      duplicates++;
    } else {
      known.add(key);
      questions.push(card);
    }
  }
  return {questions, errors, duplicates, excluded};
}

export function importLocalQuestions(rows) {
  const {questions} = previewLocalQuestions(rows);
  if (!questions.length) return 0;
  const catalog = readCatalog();
  catalog.questions.push(...questions);
  writeLocal(catalogKey, catalog);
  return questions.length;
}

export function localBoard({mode, before, thread, search}) {
  const threads = readThreads();
  const catalog = readCatalog();
  const term = search.trim().toLocaleLowerCase();
  const page = threads.filter(item => {
    if (before && (item.sent_at > before.sent_at ||
      (item.sent_at === before.sent_at && item.id >= before.id))) return false;
    if (mode === 'home') return item.status === 'sent';
    if (mode === 'favorites') return item.favorite;
    if (mode === 'thread') return item.id === thread;
    return [item.snapshot.question, item.response].some(value => value?.toLocaleLowerCase().includes(term));
  });
  return {
    me:localPlayer, members:{[localPlayer]:'此裝置'}, role:'local', ready:true,
    catalogCount:catalog.questions.length, drawCount:remainingQuestions(catalog,threads).length,
    unread:threads.filter(item => item.status === 'sent').length,
    threads:page.slice(0,30).map(item => {
      if (item.status === 'answered') return item;
      return {...item, snapshot:{question:item.snapshot.question}};
    })
  };
}

function required(value, message) {
  const text = value?.trim();
  if (!text) throw new Error(message);
  return text;
}

export function localInteract(action, args) {
  const threads = readThreads();
  const catalog = readCatalog();
  if (action === 'reset') {
    catalog.round++;
    writeLocal(catalogKey,catalog);
    return null;
  }
  let thread = threads.find(item => item.id === args.thread_id);
  if (action === 'custom' || action === 'draw') {
    let card = args;
    if (action === 'draw') {
      const remaining = remainingQuestions(catalog,threads);
      card = remaining[Math.floor(Math.random()*remaining.length)];
      if (!card) throw new Error('這輪題目已抽完，請重開一輪。');
    }
    const question = required(card.question, '請先寫下題目。');
    thread = {
      id:crypto.randomUUID(), sender:localPlayer, recipient:localPlayer, status:'sent',
      sent_at:new Date().toISOString(), favorite:false, unread:false, messages:[],
      parent_id:args.parent_id ?? null,
      snapshot:{question, answer:card.answer?.trim(), explanation:card.explanation?.trim()}
    };
    if (action === 'draw') thread.draw = {key:normalizeQuestion(question), round:catalog.round};
    threads.push(thread);
    threads.sort((left,right) => right.sent_at.localeCompare(left.sent_at) || right.id.localeCompare(left.id));
  } else if (!thread) {
    throw new Error('找不到這道題。');
  } else if (action === 'answer' && thread.status === 'sent') {
    thread.response = required(args.text, '請先寫下答案。');
    thread.status = 'answered';
  } else if (action === 'favorite' && thread.status === 'answered') {
    thread.favorite = Boolean(args.saved);
  } else if (action === 'comment' && thread.status === 'answered') {
    thread.messages.push({author:localPlayer, body:required(args.text, '請先寫下留言。')});
  } else {
    throw new Error('這道題目前無法執行此操作。');
  }
  writeLocal(storageKey,threads);
  return thread.id;
}
