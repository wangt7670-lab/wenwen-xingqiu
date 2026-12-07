import test from 'node:test';
import assert from 'node:assert/strict';
import { commitStageTurn, createStage, games, stageTurnPlayer } from '../public/v5-stage-rules.js';

for (const game of Object.keys(games)) {
  test(`${game} runs through three rounds, preserves cards after reload, and has no automatic grading`,()=>{
    let run = createStage({game,mode:'solo',timed:true,random:()=>0});
    const original = run.plan;
    assert.ok(run.deadline>Date.now());
    assert.throws(()=>commitStageTurn(run,{text:'  '}),/写一段文字/);
    assert.notDeepEqual(run.plan[1].events,run.plan[2].events);
    run = commitStageTurn(run,{text:'开场'});
    run = JSON.parse(JSON.stringify(run));
    assert.deepEqual(run.plan,original);
    assert.equal(run.turns[0].text,'开场');
    run = commitStageTurn(run,{audio:'local-recording'});
    run = commitStageTurn(run,{text:'结局'});
    assert.equal(run.deadline,null);
    assert.equal(run.turns.length,3);
    assert.equal(Object.hasOwn(run,'score'),false);
    assert.throws(()=>commitStageTurn(run,{text:'多余回合'}),/已经结束/);
  });
}
test('both play modes draw from the same imported content and keep distinct identities',()=>{
  const cards = [{game:'story',type:'opening',text:'导入开场'}];
  const solo = createStage({game:'story',mode:'solo',timed:false,cards,random:()=>0.99});
  const duet = createStage({game:'story',mode:'local-duet',timed:false,cards,random:()=>0.99});
  assert.deepEqual(solo.plan,duet.plan);
  assert.ok(solo.setting.includes('开场　导入开场'));
  assert.equal(solo.deadline,null);
  assert.notEqual(solo.id,duet.id);
  assert.deepEqual([0,1,2].map(stageTurnPlayer),[1,2,1]);
});
