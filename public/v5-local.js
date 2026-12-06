const storageKey = 'wenwen-v5-local-questions';
const localPlayer = 'device';

function readThreads() {
  const saved = localStorage.getItem(storageKey);
  return saved ? JSON.parse(saved) : [];
}

function writeThreads(threads) {
  try {
    localStorage.setItem(storageKey, JSON.stringify(threads));
  } catch {
    throw new Error('無法在這個瀏覽器儲存，請確認瀏覽器允許儲存網站資料。');
  }
}

export function localBoard({mode, before, thread, search}) {
  const threads = readThreads();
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
  let thread = threads.find(item => item.id === args.thread_id);
  if (action === 'custom') {
    const question = required(args.question, '請先寫下題目。');
    thread = {
      id:crypto.randomUUID(), sender:localPlayer, recipient:localPlayer, status:'sent',
      sent_at:new Date().toISOString(), favorite:false, unread:false, messages:[],
      parent_id:args.parent_id ?? null,
      snapshot:{question, answer:args.answer?.trim(), explanation:args.explanation?.trim()}
    };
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
  writeThreads(threads);
  return thread.id;
}
