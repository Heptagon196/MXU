import {test} from 'node:test';
import assert from 'node:assert/strict';
import {simulationPlan,nextSimulationStep} from '../src/fgaa/simulationPlan.ts';
const position={wave:1,turn:1,failed:false,finished:false};
test('skills-only turns receive FGA implicit attack and require explicit normal cards',()=>{
  const plan=simulationPlan('a1,#,j2');
  assert.equal(plan.length,4);
  assert.deepEqual(nextSimulationStep(plan,0,position),{kind:'step',action:{type:'skill',actor:0,skill:0,ally:0}});
  assert.deepEqual(nextSimulationStep(plan,1,position),{kind:'cards',count:3,beforeNP:0,nps:[]});
  assert.deepEqual(nextSimulationStep(plan,2,position),{kind:'error',code:'plan_position_mismatch'});
});
test('card decisions preserve normal-before-NP order without guessing card identity or crits',()=>{
  const plan=simulationPlan('46n1');
  const result=nextSimulationStep(plan,0,position,[{actor:1,card:2,critical:true}]);
  assert.deepEqual(result,{kind:'step',action:{type:'attack',cards:[
    {actor:1,card:2,critical:true},{actor:0,card:'np',critical:false},{actor:2,card:'np',critical:false},
  ]}});
  assert.deepEqual(nextSimulationStep(simulationPlan('456'),0,position),{kind:'step',action:{type:'attack',cards:[
    {actor:0,card:'np',critical:false},{actor:1,card:'np',critical:false},{actor:2,card:'np',critical:false},
  ]}});
});
test('unsupported choices and stale positions stop instead of dropping actions',()=>{
  assert.equal(nextSimulationStep(simulationPlan('a(M7)'),0,position).kind,'error');
  assert.equal(nextSimulationStep(simulationPlan('o'),0,position).kind,'error');
  assert.throws(()=>simulationPlan('4a1'));
  assert.equal(nextSimulationStep(simulationPlan('0'),0,position,[{actor:0,card:0,critical:false},{actor:0,card:0,critical:false},{actor:1,card:0,critical:false}]).kind,'error');
});
test('NP command spell retains the explicit FGA target',()=>{
  assert.deepEqual(nextSimulationStep(simulationPlan('o3'),0,position),
    {kind:'step',action:{type:'commandSpell',effect:'np',ally:2}});
  assert.equal(nextSimulationStep(simulationPlan('o7'),0,position).kind,'error');
});

test('explicit two/three-option dialogs preserve target order through simulation and conversion',async()=>{
  const {convertSimulationTrace}=await import('../src/fgaa/simulationImport.ts');
  for(const command of ['a[Ch2A]','b[Ch3C]','c(2[Ch2B])','d([Ch3B]1)','eK','fU','a7','c8','b(17)','c(82)','cM','f(1M)','i(M3)']){
    const decision=nextSimulationStep(simulationPlan(command),0,position);
    assert.equal(decision.kind,'step');
    if(decision.kind!=='step')throw Error('Expected step');
    assert.equal(convertSimulationTrace([{wave:1,turn:1,afterWave:1,afterTurn:1,action:decision.action}]).command,command);
  }
  for(const command of ['a(12)','a([Ch2A][Ch2B])','a(MM)'])assert.equal(nextSimulationStep(simulationPlan(command),0,position).kind,'error');
  for(const targets of [null,[],['7','8'],['7','Ch2A'],['Ch3D'],['1','2','Ch2A']])assert.equal(convertSimulationTrace([{wave:1,turn:1,afterWave:1,afterTurn:1,action:{type:'skill',actor:0,skill:0,targets}}]).command,null);
});
