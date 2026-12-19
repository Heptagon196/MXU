import { test } from 'node:test';
import assert from 'node:assert/strict';
import { convertSimulationTrace } from '../src/fgaa/simulationImport.ts';
const event = (action: object, wave = 1, turn = 1, afterWave = wave, afterTurn = turn) => ({ wave, turn, afterWave, afterTurn, action });
const np = (actor: number) => ({ actor, card: 'np', critical: false });
test('command spell conversion preserves target and requires availability review', () => {
  const result = convertSimulationTrace([event({ type: 'commandSpell', effect: 'np', ally: 2 })]);
  assert.equal(result.command, 'o3');
  assert.equal(result.exact, false);
  assert.deepEqual(result.issues, [{event:0,code:'command_spell_availability_not_guaranteed',severity:'review'}]);
  for (const action of [{type:'commandSpell',effect:'np'}, {type:'commandSpell',effect:'hp',ally:0}, {type:'commandSpell',effect:'np',ally:3}]) {
    assert.equal(convertSimulationTrace([event(action)]).command,null);
  }
});

test('simulation trace preserves wave/turn, target, skills, NP order and order change', () => {
  const result = convertSimulationTrace([
    event({ type: 'skill', actor: 0, skill: 1, ally: 2, enemy: 1 }),
    event({ type: 'skill', actor: null, skill: 0, ally: 0 }),
    event({ type: 'orderChange', starting: 0, backup: 2 }),
    event({ type: 'attack', cards: [np(2), np(0), np(1)] }, 1, 1, 1, 2),
    event({ type: 'attack', cards: [np(0), np(1), np(2)] }, 1, 2, 2, 1),
    event({ type: 'skill', actor: 2, skill: 2 }, 2, 1),
  ]);
  assert.equal(result.command, 't2b3j1x13645,456,#,i');
  assert.equal(result.exact, true);
});
test('normal-card and critical assumptions are review items, never described as exact conversion', () => {
  const result = convertSimulationTrace([event({ type: 'attack', cards: [
    { actor: 0, card: 1, critical: true }, np(1),
  ] }, 1, 1, 1, 2)]);
  assert.equal(result.command, '5n1');
  assert.equal(result.exact, false);
  assert.deepEqual(result.issues.map(i => i.code), [
    'normal_card_identity_not_expressible', 'critical_not_guaranteed', 'fga_fills_remaining_cards',
  ]);
});
test('unsupported actions and missing wave evidence block output rather than dropping events', () => {
  for (const trace of [
    [event({ type: 'customSkill', id: 123 })],
    [event({ type: 'target', ally: 1 })],
    [event({ type: 'target', enemy: 0 }, 3, 1)],
    [event({ type: 'attack', cards: [np(0), { actor: 1, card: 0, critical: false }, np(2)] })],
    [event({ type: 'skill', actor: 0, skill: 0, futureBranch: 2 })],
    [event({ type: 'attack', cards: [np(0), np(1), np(2)] }), event({ type: 'skill', actor: 0, skill: 0 })],
  ]) {
    const result = convertSimulationTrace(trace);
    assert.equal(result.command, null);
    assert.ok(result.issues.some(i => i.severity === 'error'));
  }
});
