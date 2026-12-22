import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  emptyFormation,
  validFormation,
  swapFormationSlots,
  chooseFormationServant,
  chooseFormationCe,
  chooseFormationServantWithDefaults,
  chooseFormationCeWithDefaults,
  chooseExtraEquipWithDefaults,
} from '../src/fgaa/formation.ts';
import { editChaldeaConfig, readChaldeaConfig } from '../src/fgaa/chaldeaConfig.ts';
import { exportFga, importFga, decodeLibrary } from '../src/fgaa/battleLibrary.ts';

test('formation preserves an unresolved transform ID and resets it for a different servant', () => {
  const formation = emptyFormation();
  formation.slots[0].svtId = 505600;
  formation.slots[0].transformId = 505700;
  assert.ok(validFormation(formation));
  const data = editChaldeaConfig({}, d => { d.formation = formation; });
  assert.deepEqual(importFga(exportFga(data)), data);
  assert.equal(chooseFormationServant(formation.slots[0],406000).transformId,null);
  assert.equal(chooseFormationServant(formation.slots[0],505600).transformId,505700);
  formation.slots[0].transformId = -1;
  assert.equal(validFormation(formation),false);
});

test('command codes preserve unconfirmed, explicit none and unresolved IDs per card', () => {
  const formation = emptyFormation();
  assert.deepEqual(formation.slots[0].commandCodeIds, [null,null,null,null,null]);
  formation.slots[0].commandCodeIds = [0,999999999,null,0,0];
  assert.ok(validFormation(formation));
  const data = editChaldeaConfig({}, d => { d.formation = formation; });
  assert.deepEqual(importFga(exportFga(data)), data);
  assert.deepEqual(chooseFormationServant(formation.slots[0],406000).commandCodeIds,[null,null,null,null,null]);
  formation.slots[0].commandCodeIds = [0,0];
  assert.equal(validFormation(formation), false);
  formation.slots[0].commandCodeIds = [-1,0,0,0,0];
  assert.equal(validFormation(formation), false);
  delete formation.slots[0].commandCodeIds;
  assert.ok(validFormation(formation));
});

test('bond confirmation survives roundtrip and clears on servant replacement', () => {
  const formation = emptyFormation();
  assert.equal(formation.slots[0].bondLv, null);
  delete formation.slots[0].bondLv;
  assert.ok(validFormation(formation)); // Older configurations remain editable.
  for (const value of [0, 16, null]) {
    formation.slots[0].bondLv = value;
    assert.ok(validFormation(formation));
    const data = editChaldeaConfig({}, d => { d.formation = formation; });
    assert.deepEqual(importFga(exportFga(data)), data);
  }
  formation.slots[0].bondLv = 17;
  assert.equal(validFormation(formation), false);
  formation.slots[0].bondLv = 16;
  formation.slots[0].svtId = 406000;
  assert.equal(chooseFormationServant(formation.slots[0], 504500).bondLv, null);
  assert.equal(chooseFormationServant(formation.slots[0], 406000).bondLv, 16);
});

test('optional six-slot formation roundtrips unfinished data, support identity and unknown fields', () => {
  const formation = emptyFormation();
  assert.ok(validFormation(formation));
  assert.equal(formation.supportSlot, 2);
  assert.ok(formation.slots.every(s => s.lv === null && s.skillLvs.every(n => n === null)));
  formation.slots[2].svtId = 504500;
  formation.slots[2].atkFou = 0;
  formation.slots[2].ceLimitBreak = false;
  formation.slots[2].future = { preserve: true };
  formation.slots[0].svtId = 999999999;
  const swapped = swapFormationSlots(formation, 2, 4);
  assert.equal(swapped.supportSlot, 4);
  assert.equal(swapped.slots[4].svtId, 504500);
  assert.equal(formation.supportSlot, 2);
  const original = { autoskill_cmd: 'a1', battle_config_mat: ['Bone'] };
  const edited = editChaldeaConfig(original, d => { d.formation = swapped; });
  const restored = importFga(exportFga(edited));
  assert.deepEqual(restored, edited);
  assert.equal(readChaldeaConfig(restored).kind, 'ready');
  assert.deepEqual(decodeLibrary(JSON.stringify({ version: 1, entries: [{ id: 'team', data: restored }] })).entries[0].data, edited);
  assert.deepEqual(original, { autoskill_cmd: 'a1', battle_config_mat: ['Bone'] });
});

test('changing identities clears only their confirmed growth; explicit same-ID selection preserves it', () => {
  const slot = emptyFormation().slots[0];
  Object.assign(slot, { svtId: 504500, lv: 90, ceId: 9400340, ceLv: 100, ceLimitBreak: true, skillLvs: [10, 10, 10] });
  assert.deepEqual(chooseFormationServant(slot, 504500), slot);
  const changed = chooseFormationServant(slot, 406000);
  assert.equal(changed.lv, null);
  assert.deepEqual(changed.skillLvs, [null, null, null]);
  assert.equal(changed.ceLv, 100);
  assert.equal(slot.lv, 90);
  const ceChanged = chooseFormationCe(slot, 9400010);
  assert.equal(ceChanged.lv, 90);
  assert.equal(ceChanged.ceLv, null);
  assert.equal(ceChanged.ceLimitBreak, null);
});

test('malformed shape is retained on import but cannot be edited; invalid drafts are atomic', () => {
  for (const mutate of [
    (v: ReturnType<typeof emptyFormation>) => { v.supportSlot = 6; },
    (v: ReturnType<typeof emptyFormation>) => { v.slots.pop(); },
    (v: ReturnType<typeof emptyFormation>) => { v.slots[0].skillLvs = [1, 2]; },
    (v: ReturnType<typeof emptyFormation>) => { v.slots[0].lv = 0; },
    (v: ReturnType<typeof emptyFormation>) => { v.mysticCode.level = 11; },
  ]) {
    const bad = emptyFormation(); mutate(bad);
    const data = { fgaa_chaldea: { version: 1, region: 'cn', formation: bad } };
    assert.equal(readChaldeaConfig(data).kind, 'invalid');
    assert.deepEqual(importFga(exportFga(data)), data);
    assert.throws(() => editChaldeaConfig(data, () => {}));
  }
  const original = editChaldeaConfig({}, d => { d.formation = emptyFormation(); });
  const before = structuredClone(original);
  assert.throws(() => editChaldeaConfig(original, d => { d.formation!.supportSlot = -1; }));
  assert.deepEqual(original, before);
});

test('fixed stats survive export and swaps, reset with servant, and reject malformed overrides', () => {
  const formation = emptyFormation();
  formation.slots[0].svtId = 406000;
  formation.slots[0].fixedAtk = 0;
  formation.slots[0].fixedHp = 12345;
  assert.ok(validFormation(formation));
  const data = editChaldeaConfig({}, d => { d.formation = formation; });
  assert.deepEqual(importFga(exportFga(data)), data);
  assert.equal(swapFormationSlots(formation, 0, 3).slots[3].fixedHp, 12345);
  assert.equal(chooseFormationServant(formation.slots[0], 406000).fixedAtk, 0);
  assert.equal(chooseFormationServant(formation.slots[0], 504500).fixedHp, null);
  for (const value of [-1, 1.5, 2147483648]) {
    formation.slots[0].fixedHp = value;
    assert.equal(validFormation(formation), false);
  }
});

test('Grand and extra CE metadata survive swaps and export while servant replacement resets them', () => {
  const f = emptyFormation();
  Object.assign(f.slots[0], { svtId:406000, grandSvt:true, grandBondEquipSkillChange:true, bondEquip:{id:999999999,level:null,limitBreak:null}, rewardEquip:{id:1,level:100,limitBreak:true} });
  assert.ok(validFormation(f));
  const data=editChaldeaConfig({},d=>{d.formation=f});
  assert.deepEqual(importFga(exportFga(data)),data);
  assert.deepEqual(swapFormationSlots(f,0,4).slots[4],f.slots[0]);
  const replaced=chooseFormationServant(f.slots[0],504500);
  assert.equal(replaced.grandBondEquipSkillChange,false);assert.equal(replaced.grandSvt,false);assert.equal(replaced.bondEquip,null);
  f.slots[0].rewardEquip!.level=101;assert.equal(validFormation(f),false);
});

test('Grand Bond CE conversion rejects non-boolean drafts', () => {
 const f=emptyFormation();
 for(const value of [null,1,'true']){Object.assign(f.slots[0],{grandBondEquipSkillChange:value});assert.equal(validFormation(f),false);}
});

test('class board drafts preserve IDs and statistics across export and reject ambiguous data', () => {
 const f=emptyFormation();Object.assign(f.slots[0],{svtId:406000,classBoardSquares:[4001,99999999],grandClassBoardSquares:[10004001],classStatistics:[{classId:4,type:2,typeVal:123}]});
 assert.ok(validFormation(f));const data=editChaldeaConfig({},d=>{d.formation=f});assert.deepEqual(importFga(exportFga(data)),data);
 assert.deepEqual(swapFormationSlots(f,0,2).slots[2],f.slots[0]);assert.deepEqual(chooseFormationServant(f.slots[0],504500).classBoardSquares,[]);
 for(const bad of [null,[1,1],[-1],['1']]){Object.assign(f.slots[0],{classBoardSquares:bad});assert.equal(validFormation(f),false);}
 f.slots[0].classBoardSquares=[];
 for(const bad of [[{classId:4,type:0,typeVal:1}],[{classId:4,type:1,typeVal:-1}],[{classId:4,type:1,typeVal:0},{classId:4,type:1,typeVal:2}]]){Object.assign(f.slots[0],{classStatistics:bad});assert.equal(validFormation(f),false);}
});

test('extra passive drafts preserve unknown IDs and reject duplicates',()=>{
 const f=emptyFormation();f.slots[0].svtId=406000;f.slots[0].extraPassiveIds=[960502,999999999];
 assert.ok(validFormation(f));const data=editChaldeaConfig({},d=>{d.formation=f});assert.deepEqual(importFga(exportFga(data)),data);
 assert.deepEqual(swapFormationSlots(f,0,2).slots[2].extraPassiveIds,[960502,999999999]);assert.deepEqual(chooseFormationServant(f.slots[0],504500).extraPassiveIds,[]);
 for(const ids of [null,[1,1],[-1],['1']]){Object.assign(f.slots[0],{extraPassiveIds:ids});assert.equal(validFormation(f),false);}
});

test('allowed event skill drafts preserve unknown IDs and reject duplicates',()=>{
 const f=emptyFormation();f.slots[0].svtId=406000;f.slots[0].allowedExtraSkillIds=[960502,999999999];
 assert.ok(validFormation(f));const data=editChaldeaConfig({},d=>{d.formation=f});assert.deepEqual(importFga(exportFga(data)),data);
 assert.deepEqual(swapFormationSlots(f,0,2).slots[2].allowedExtraSkillIds,[960502,999999999]);assert.deepEqual(chooseFormationServant(f.slots[0],504500).allowedExtraSkillIds,[]);
 for(const ids of [null,[1,1],[-1],['1']]){Object.assign(f.slots[0],{allowedExtraSkillIds:ids});assert.equal(validFormation(f),false);}
});

test('custom passive drafts preserve IDs, explicit levels, and incomplete selections',()=>{
 const f=emptyFormation();f.slots[0].svtId=406000;f.slots[0].customPassives=[{id:5150,level:10},{id:999999999,level:null}];
 assert.ok(validFormation(f));const data=editChaldeaConfig({},d=>{d.formation=f});assert.deepEqual(importFga(exportFga(data)),data);
 assert.deepEqual(swapFormationSlots(f,0,2).slots[2].customPassives,f.slots[0].customPassives);assert.deepEqual(chooseFormationServant(f.slots[0],504500).customPassives,[]);
 for(const value of [null,[{id:1,level:0}],[{id:1,level:1},{id:1,level:10}],[{id:-1,level:1}]]){Object.assign(f.slots[0],{customPassives:value});assert.equal(validFormation(f),false);}
});

test('interactive servant and CE default helpers populate Lv.90, 10/10/10, -/10/-/-/10, full class board, and CE Lv.20', () => {
  const f = emptyFormation();
  const picked = chooseFormationServantWithDefaults(f.slots[0], 504500, [101, 102, 102, 103]);
  assert.equal(picked.svtId, 504500);
  assert.equal(picked.lv, 90);
  assert.deepEqual(picked.skillLvs, [10, 10, 10]);
  assert.deepEqual(picked.appendLvs, [null, 10, null, null, 10]);
  assert.deepEqual(picked.classBoardSquares, [101, 102, 103]);

  // Re-selecting the same servant preserves manual edits
  picked.lv = 120;
  picked.skillLvs = [9, 10, 8];
  assert.deepEqual(chooseFormationServantWithDefaults(picked, 504500, [101, 102]), picked);

  // Clearing servant resets everything to unconfirmed/empty
  const cleared = chooseFormationServantWithDefaults(picked, null, [101, 102]);
  assert.equal(cleared.svtId, null);
  assert.equal(cleared.lv, null);
  assert.deepEqual(cleared.skillLvs, [null, null, null]);
  assert.deepEqual(cleared.appendLvs, [null, null, null, null, null]);
  assert.deepEqual(cleared.classBoardSquares, []);

  // Normal CE defaults to Lv.20 and preserves edits when re-selected
  const withCe = chooseFormationCeWithDefaults(picked, 9400340);
  assert.equal(withCe.ceId, 9400340);
  assert.equal(withCe.ceLv, 20);
  assert.equal(withCe.ceLimitBreak, null);
  withCe.ceLv = 100;
  assert.equal(chooseFormationCeWithDefaults(withCe, 9400340).ceLv, 100);
  assert.equal(chooseFormationCeWithDefaults(withCe, null).ceLv, null);

  // Grand extra CE defaults to Lv.20 and clears cleanly
  const extra = chooseExtraEquipWithDefaults(null, 9400340);
  assert.deepEqual(extra, { id: 9400340, level: 20, limitBreak: null });
  extra!.level = 80;
  assert.deepEqual(chooseExtraEquipWithDefaults(extra, 9400340), { id: 9400340, level: 80, limitBreak: null });
  assert.equal(chooseExtraEquipWithDefaults(extra, null), null);

  f.slots[0] = withCe;
  f.slots[0].bondEquip = extra;
  assert.ok(validFormation(f));
});
