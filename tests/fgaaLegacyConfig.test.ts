import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hasLegacyConfiguration } from '../src/fgaa/legacyConfig.ts';

test('legacy defaults are empty, but configured references and inactive filters stay discoverable', () => {
  assert.equal(hasLegacyConfiguration({}), false);
  assert.equal(hasLegacyConfiguration({
    battle_config_mat: [], support_pref_servant_list: [], support_pref_ce_list: [],
    support_mode: 'Preferred', support_fallback: 'Manual', autoskill_support_class: 'None',
    support_pref_ce_mlb: false, support_bond_ce_effect: 'Ignore',
  }), false);
  for (const data of [
    { battle_config_mat: ['Bone'] }, { support_pref_servant_list: ['missing/old.png'] },
    { support_pref_ce_list: ['ce'] }, { support_friend_names_list: ['friend'] },
    { support_mode: 'First' }, { support_fallback: 'First' }, { autoskill_support_class: 'Caster' },
    { support_pref_ce_mlb: true }, { support_skill_max_1: true }, { support_grand_servant: true },
    { support_bond_ce_effect: 'future-value' },
  ]) assert.equal(hasLegacyConfiguration(data), true, JSON.stringify(data));
});
