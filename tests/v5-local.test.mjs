import test from 'node:test';
import assert from 'node:assert/strict';
import { importLocalQuestions, localBoard, localInteract, previewLocalQuestions } from '../public/v5-local.js';
import { readCsv } from '../public/v5-csv.js';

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

  const csv = '\uFEFF题目,参考答案,状态\r\n"星期一，吃什麼？","豆腐, 青菜",published\r\n待審,答案,draft\r\n';
  const rows = readCsv(new TextEncoder().encode(csv), {requireAnswer:false});
  assert.deepEqual(previewLocalQuestions(rows).questions.map(card => card.answer), ['豆腐, 青菜']);
  assert.equal(previewLocalQuestions(rows).excluded, 1);
  assert.equal(importLocalQuestions(rows), 1);
  assert.equal(importLocalQuestions(rows), 0);
  const picked = localInteract('draw', {});
  assert.equal(board('quiz').drawCount, 0);
  assert.equal(board('quiz').threads.find(item => item.id === picked).snapshot.answer, undefined);
  localInteract('answer', {thread_id:picked, text:'米飯'});
  assert.equal(board('quiz').threads.find(item => item.id === picked).snapshot.answer, '豆腐, 青菜');
  assert.throws(() => localInteract('draw', {}), /抽完/);
  localInteract('reset', {});
  assert.equal(board('quiz').drawCount, 1);
  assert.equal(board('favorites').threads.length, 1);
});
