import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const admin = '00000000-0000-4000-8000-000000000001';
const member = '00000000-0000-4000-8000-000000000002';
const stranger = '00000000-0000-4000-8000-000000000003';
const sessions = new Map([[admin,randomUUID()],[member,randomUUID()],[stranger,randomUUID()]]);
const digest = 'a'.repeat(64);
const migration = async path => readFile(new URL(`../supabase/${path}`,import.meta.url),'utf8');
const failure = code => error => error.code === code;

test('V5 migration, fixed membership, private snapshots, series, imports, archive and session revocation', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create schema auth; create schema storage;
    create table auth.users(id uuid primary key);
    create table auth.sessions(id uuid primary key,user_id uuid references auth.users);
    create function auth.jwt() returns jsonb language sql stable as
      'select coalesce(nullif(current_setting(''request.jwt.claims'',true),''''),''{}'')::jsonb';
    create function auth.uid() returns uuid language sql stable as
      'select (auth.jwt()->>''sub'')::uuid';
    create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);
    create table storage.objects(id uuid primary key,bucket_id text);
    alter table storage.objects enable row level security;
  `);
  await db.exec(await migration('schema.sql'));
  await db.exec(await migration('migrations/20261120020000_v4_library.sql'));
  const room = {players:[{id:admin,token:'old-token-a'},{id:member,token:'old-token-b'}],
    history:[{createdAt:123,createdBy:admin,answerBy:member,answered:true,type:'open',
      question:'V4 歷史',referenceAnswer:'舊參考',answerText:'舊回答'}],
    current:{createdBy:member,question:'舊未揭曉',referenceAnswer:'仍需保密'}};
  await db.query('insert into public.quiz_rooms(code,payload) values($1,$2)',['TESTROOM',room]);
  await db.query(`insert into public.quiz_documents(id,room_code,owner_id,title,kind,bytes,state)
    values($1,'TESTROOM',$2,'仍保留的文件','txt',30,'ready')`,[randomUUID(),admin]);
  const legacyBefore = (await db.query('select * from public.quiz_rooms')).rows;
  await db.exec(await migration('migrations/20261206010000_v5_quiz.sql'));
  await db.exec(await migration('migrations/20261206062039_quiz_catalog_review.sql'));
  await db.exec(await migration('migrations/20261206063450_quiz_atomic_draw.sql'));
  await db.exec(await migration('migrations/20261206063947_quiz_series_pause.sql'));
  await db.exec(await migration('migrations/20261206071846_stage_games.sql'));
  assert.deepEqual((await db.query('select * from public.quiz_rooms')).rows,legacyBefore);
  assert.equal((await db.query('select title from public.quiz_documents')).rows[0].title,'仍保留的文件');
  assert.equal((await db.query("select public from storage.buckets where id='wenwen-documents-v4'")).rows[0].public,false);
  for (const [user,session] of sessions) {
    await db.query('insert into auth.users(id) values($1)',[user]);
    await db.query('insert into auth.sessions(id,user_id) values($1,$2)',[session,user]);
  }
  await db.query("insert into public.quiz_v5_members values($1,1,'管理員'),($2,2,'搭檔')",[admin,member]);
  async function client(user, sql, args = []) {
    return db.transaction(async tx => {
      await tx.query("select set_config('request.jwt.claims',$1,true)",[JSON.stringify(user ?
        {sub:user,session_id:sessions.get(user)} : {})]);
      await tx.exec(user ? 'set local role authenticated' : 'set local role anon');
      return (await tx.query(sql,args)).rows[0]?.out;
    });
  }
  const board = (user, mode='quiz', thread=null) =>
    client(user,'select quiz_v5_board($1,null,null,$2) as out',[mode,thread]);
  const act = (user, action, args={}, key=randomUUID()) =>
    client(user,'select quiz_v5_interact($1,$2,$3) as out',[action,args,key]);
  const load = (rows, publish=false, resolution='skip', revision=null, user=admin) =>
    client(user,'select quiz_v5_import($1::jsonb,$2,$3,$4,$5) as out',[JSON.stringify(rows),publish,resolution,revision,digest]);
  const catalog = user => client(user,'select quiz_v5_admin_catalog() as out');
  const edit = (user,id,version,action,content=null) =>
    client(user,'select quiz_v5_edit($1,$2,$3,$4) as out',[id,version,action,content]);
  const row = (question, answer, more={}) => ({content:{question,answer,...more}});

  await t.test('anonymous and third-party accounts are blocked, member cannot manage or directly read tables', async () => {
    await assert.rejects(board(null),failure('42501'));
    await assert.rejects(board(stranger),failure('PT403'));
    await assert.rejects(catalog(member),failure('PT403'));
    await assert.rejects(load([],false,'skip',null,member),failure('PT403'));
    await assert.rejects(edit(member,null,null,'create',{}),failure('PT403'));
    await assert.rejects(client(member,'select * from public.quiz_v5_catalog'),failure('42501'));
    await assert.rejects(client(admin,'select * from public.quiz_v5_threads'),failure('42501'));
    await assert.rejects(client(admin,"select quiz_v5_copy_room('TESTROOM')"),failure('42501'));
    await assert.rejects(act(admin,'draw'),failure('PT409'));
  });

  await t.test('preview is read only, gaps are detected, draft defaults, import commit is versioned', async () => {
    const items = [
      row('首題','不能提前外洩',{series_id:'故事組',sequence:1,status:'published',external_id:'one'}),
      row('再來','第二題答案',{series_id:'故事組',sequence:2,status:'published',external_id:'two'}),
      row('待審題','待審答案',{external_id:'draft'}),
      row('重複外部編號','重複',{external_id:'draft'}),
      row('', '缺題目')
    ];
    const gap = await load([items[1]]);
    assert.equal(gap.series_gap,'故事組');
    await assert.rejects(load([items[1]],true,'skip',gap.revision),failure('PT400'));
    const preview = await load(items);
    assert.deepEqual([preview.added,preview.drafts,preview.errors,preview.duplicates],[3,1,1,1]);
    assert.deepEqual(await catalog(admin),[]);
    await load(items,true,'skip',preview.revision);
    await assert.rejects(load(items,true,'skip',preview.revision),failure('PT409'));
    assert.equal((await load(items)).duplicates,4);
    assert.equal((await board(member)).published_count,2);
    assert.equal((await board(member)).remaining_count,2);
    assert.equal((await catalog(admin)).find(q => q.external_id === 'draft').status,'draft');
  });

  await t.test('draft hidden, answers redacted until submission, immutable historical answers, series and reset', async () => {
    const drawKey = randomUUID();
    const first = await act(admin,'draw',{},drawKey);
    assert.equal(await act(admin,'draw',{},drawKey),first);
    assert.equal((await board(admin)).draft.snapshot.sequence,1);
    await assert.rejects(act(admin,'swap',{thread_id:first}),failure('PT409'));
    assert.equal((await board(admin)).draft.snapshot.answer,undefined);
    assert.equal((await board(member)).remaining_count,1);
    assert.equal((await board(member)).draft,null);
    assert.deepEqual((await board(member,'thread',first)).threads,[]);
    await assert.rejects(act(member,'draw'),failure('PT409'));
    const interlude = [row('等待時可玩的題','先玩一般題',{status:'published'})];
    const interludePreview = await load(interlude);
    await load(interlude,true,'skip',interludePreview.revision);
    assert.equal((await board(member)).series_waiting,false);
    const standalone = await act(member,'draw');
    assert.equal((await board(member)).draft.snapshot.question,'等待時可玩的題');
    await act(member,'discard',{thread_id:standalone});
    assert.equal((await board(member)).series_waiting,true);
    await db.exec("update public.quiz_v5_catalog set status='disabled' where question='等待時可玩的題'");
    await act(admin,'send',{thread_id:first});
    assert.equal((await board(admin,'thread',first)).threads[0].snapshot.answer,undefined);
    const before = await board(member,'home');
    assert.equal(before.unread,1);
    assert.equal(before.threads[0].snapshot.question,'首題');
    assert.equal(Object.hasOwn(before.threads[0].snapshot,'answer'),false);
    assert.equal(JSON.stringify(before).includes('不能提前外洩'),false);
    await assert.rejects(act(admin,'answer',{thread_id:first,text:'不是我的題'}),failure('PT409'));
    const correction = [row('首題','新版答案',{series_id:'故事組',sequence:1,status:'published',external_id:'one'})];
    assert.equal((await load(correction)).duplicates,1);
    const change = await load(correction,false,'overwrite');
    assert.equal(change.updated,1);
    await load(correction,true,'overwrite',change.revision);
    assert.equal((await load(correction,false,'overwrite')).duplicates,1);
    const answerKey = randomUUID();
    assert.equal(await act(member,'answer',{thread_id:first,text:'自由回答'},answerKey),first);
    assert.equal(await act(member,'answer',{thread_id:first,text:'自由回答'},answerKey),first);
    assert.equal((await board(member,'thread',first)).threads[0].snapshot.answer,'不能提前外洩');
    assert.equal((await board(admin,'home')).unread,1);
    await act(admin,'read',{thread_id:first});
    assert.equal((await board(admin,'home')).unread,0);
    const second = await act(member,'draw');
    assert.equal((await board(member)).draft.snapshot.sequence,2);
    await act(member,'discard',{thread_id:second});
    const replacement = await act(member,'draw');
    assert.notEqual(replacement,second);
    assert.equal((await board(member)).draft.snapshot.sequence,2);
    await act(member,'send',{thread_id:replacement});
    await act(admin,'answer',{thread_id:replacement,text:'不必答對也能繼續'});
    assert.equal((await board(member)).remaining_count,0);
    await act(admin,'reset');
    const updatedDraft = await act(admin,'draw');
    assert.equal((await board(admin)).draft.snapshot.answer,undefined);
    await act(admin,'send',{thread_id:updatedDraft});
    await act(member,'answer',{thread_id:updatedDraft,text:'另一輪'});
    assert.equal((await board(admin,'thread',updatedDraft)).threads[0].snapshot.answer,'新版答案');
    await act(admin,'favorite',{thread_id:first,saved:true});
    assert.equal((await board(admin,'favorites')).threads[0].response,'自由回答');
    await act(member,'comment',{thread_id:first,text:'我喜歡這個答案'});
    const followup = await act(member,'custom',{parent_id:first,question:'想反問',answer:'反問答案'});
    assert.equal((await board(admin,'thread',followup)).threads[0].parent_id,first);
    assert.equal((await board(admin,'thread',followup)).threads[0].snapshot.answer,undefined);
  });

  await t.test('standalone swaps use one draw result and roll back when the pool runs out', async () => {
    await db.exec("update public.quiz_v5_catalog set status='disabled' where series_id is not null");
    const cards = Array.from({length:40},(_,i)=>row(`普通題 ${i}`,`答案 ${i}`,{status:'published'}));
    const review = await load(cards);
    await load(cards,true,'skip',review.revision);
    const used = new Set();
    let id = await act(admin,'draw');
    for (let i=0;i<40;i++) {
      const draft = (await board(admin)).draft;
      assert.equal(draft.id,id);
      assert.equal(used.has(draft.snapshot.question),false);
      used.add(draft.snapshot.question);
      if (i<39) id = await act(admin,'swap',{thread_id:id});
    }
    await assert.rejects(act(admin,'swap',{thread_id:id}),failure('PT409'));
    assert.equal((await board(admin)).draft.id,id);
  });

  await t.test('verified legacy room can be copied twice and the second run does not duplicate', async () => {
    await assert.rejects(db.query("select quiz_v5_copy_room('TESTROOM')"),failure('PT400'));
    await db.query("insert into quiz_v5_legacy_members values('TESTROOM',$1,$1),('TESTROOM',$2,$2)",[admin,member]);
    assert.equal((await db.query("select quiz_v5_copy_room('TESTROOM') as n")).rows[0].n,1);
    assert.equal((await db.query("select quiz_v5_copy_room('TESTROOM') as n")).rows[0].n,0);
    const archive = await board(member,'archive');
    assert.deepEqual(archive.archive,[{answer:'舊參考',created_at:123,explanation:null,question:'V4 歷史',response:'舊回答'}]);
    assert.equal(JSON.stringify(archive).includes('old-token'),false);
    assert.deepEqual((await db.query('select * from public.quiz_rooms')).rows,legacyBefore);
  });

  await t.test('stage keeps private works off the server and allows only pair members to play or view shared records', async () => {
    const open = (user, action, id=null, revision=null, value=null)=>
      client(user,'select quiz_v5_stage($1,$2,$3,$4) as out',[action,id,revision,value]);
    const library = (user,rows)=>client(user,'select quiz_v5_stage_cards($1) as out',[rows === null ? null : JSON.stringify(rows)]);
    const card = {game:'story',type:'opening',text:'一个可用的开场'};
    await assert.rejects(library(member,[card]),failure('PT403'));
    assert.equal((await library(admin,[card])).added,1);
    assert.equal((await library(admin,[card])).added,0);
    assert.deepEqual(await library(member,null),[card]);
    assert.deepEqual(await open(admin,'list'),[]);
    const id = randomUUID();
    const value = {game:'story',plan:[{label:'one'},{label:'two'},{label:'three'}],turns:[]};
    await open(admin,'start',id,null,value);
    await assert.rejects(open(stranger,'get',id),failure('PT403'));
    await assert.rejects(open(member,'turn',id,0,{text:'抢跑'}),failure('PT409'));
    await open(admin,'turn',id,0,{text:'开场'});
    await assert.rejects(open(admin,'turn',id,0,{text:'过时提交'}),failure('PT409'));
    await open(member,'turn',id,1,{text:'意外'});
    const done = await open(admin,'turn',id,2,{text:'结局'});
    assert.equal(done.revision,3);
    assert.equal((await open(member,'get',id)).value.turns.at(-1).text,'结局');
    const publishedId = randomUUID();
    await open(admin,'share',publishedId,null,done.value);
    assert.equal((await open(member,'get',publishedId)).kind,'share');
    await assert.rejects(open(member,'turn',publishedId,0,{text:'编辑他人作品'}),failure('PT409'));
    await assert.rejects(client(member,'select * from quiz_v5_stage_items'),failure('42501'));
  });

  await t.test('removing the auth session rejects the old access token before JWT expiry', async () => {
    await db.query('delete from auth.sessions where id=$1',[sessions.get(member)]);
    await assert.rejects(board(member),failure('PT401'));
    await assert.rejects(act(member,'custom',{question:'重放憑證'}),failure('PT401'));
    assert.equal((await board(admin)).role,'admin');
  });
});
