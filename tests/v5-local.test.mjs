import test from 'node:test';
import assert from 'node:assert/strict';
import { localBoard, localInteract } from '../public/v5-local.js';

test('a visitor can write, answer, reveal and save a question using browser storage', t => {
  const writes = new Map();
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {configurable:true, value:{
    getItem:key => writes.get(key) ?? null,
    setItem:(key,value) => writes.set(key,value)
  }});
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  });
  const board = mode => localBoard({mode, search:''});

  assert.deepEqual(board('home').threads, []);
  const id = localInteract('custom', {question:'最想去哪裡？', answer:'月球'});
  assert.equal(board('home').unread, 1);
  assert.deepEqual(board('quiz').threads[0].snapshot, {question:'最想去哪裡？'});
  assert.throws(() => localInteract('favorite', {thread_id:id, saved:true}), /無法執行/);

  localInteract('answer', {thread_id:id, text:'火星'});
  assert.equal(board('home').unread, 0);
  assert.equal(board('quiz').threads[0].snapshot.answer, '月球');
  localInteract('favorite', {thread_id:id, saved:true});
  localInteract('comment', {thread_id:id, text:'有趣'});
  assert.equal(board('favorites').threads[0].messages[0].body, '有趣');
  assert.equal(localBoard({mode:'quiz', search:'火星'}).threads[0].id, id);
  assert.ok([...writes.keys()].every(key => key === 'wenwen-v5-local-questions'));
});
