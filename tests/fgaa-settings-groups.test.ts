import test from 'node:test';
import assert from 'node:assert/strict';
import {
  globalDefaults,
  globalGroups,
  globalKeys,
  hiddenGlobalKeys,
} from '../src/fgaa/globalSettings';
import { chaldeaGroups, validateChaldeaSettings } from '../src/fgaa/chaldeaSettings';

test('FGA categories expose only active settings once, hide superseded adaptive keys, and Chaldea payload rejects missing or unknown values', () => {
  const visibleFields = Object.values(globalGroups).flat();
  assert.equal(new Set(visibleFields).size, visibleFields.length);
  assert.deepEqual(globalGroups.recognition, ['min_similarity', 'stage_counter_similarity']);
  assert.deepEqual(globalGroups.timing, ['wait_multiplier']);
  for (const hiddenKey of hiddenGlobalKeys) {
    assert.ok(!visibleFields.includes(hiddenKey), `Expected ${hiddenKey} to be hidden from UI`);
  }
  const allAccountedFields = [...visibleFields, ...hiddenGlobalKeys];
  assert.deepEqual([...allAccountedFields].sort(), [...globalKeys].sort());
  assert.equal(new Set(allAccountedFields).size, allAccountedFields.length);

  assert.equal(globalDefaults.mlb_similarity, 70);
  assert.equal(globalDefaults.skill_delay, 1000);
  assert.equal(globalDefaults.wait_before_turn, 500);
  assert.equal(globalDefaults.wait_before_cards, 4000);

  const values = Object.fromEntries(
    Object.values(chaldeaGroups)
      .flat()
      .map((key) => [key, false]),
  );
  assert.deepEqual(validateChaldeaSettings(values), values);
  for (const data of [{}, { ...values, data: 'true' }, { ...values, secrets: {} }])
    assert.throws(() => validateChaldeaSettings(data));
});
