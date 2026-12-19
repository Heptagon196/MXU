import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateSimulationPreparation } from '../src/fgaa/chaldeaSimulation.ts';

test('simulation preparation requires complete snapshot evidence and preserves actionable missing fields', () => {
  const missing = { ready:false,issues:[{path:'formation.slots.0.lv',code:'unconfirmed'}] };
  assert.deepEqual(validateSimulationPreparation(missing),missing);
  const ready = { ready:true,issues:[],snapshotId:'a'.repeat(64),dataVersion:1792854400,
    assumptions:[{code:'basic_party_profile',grand:false}],region:'cn',quest:{id:93050101,phase:3,enemyHash:null} };
  const result=validateSimulationPreparation(ready);
  result.assumptions![0].grand=true;
  assert.equal(ready.assumptions[0].grand,false);
  for(const patch of [{snapshotId:''},{dataVersion:0},{region:'unknown'},{quest:{id:93050101}},
    {issues:missing.issues},{assumptions:[{code:'x'},{code:'x'}]}])
    assert.throws(()=>validateSimulationPreparation({...ready,...patch}));
});
