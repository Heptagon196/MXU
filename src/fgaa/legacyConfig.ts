import type { FgaConfig } from './battleLibrary';

// Defaults verified against BattlePreferences and the original FGA preferences.
// Presence alone does not turn explicitly stored empty/default values into a filter.
const defaults = {
  support_mode: 'Preferred', support_fallback: 'Manual', autoskill_support_class: 'None',
  support_bond_ce_effect: 'Ignore', support_pref_ce_mlb: false, support_friends_only: false,
  also_check_all: false, support_max_ascended: false, support_skill_max_1: false,
  support_skill_max_2: false, support_skill_max_3: false, support_grand_servant: false,
  support_require_both_normal_and_reward_match: false,
} as const;
const references = [
  'battle_config_mat', 'support_friend_names_list', 'support_pref_servant_list', 'support_pref_ce_list',
] as const;

export function hasLegacyConfiguration(data: FgaConfig): boolean {
  return references.some(key => key in data && (!Array.isArray(data[key]) || data[key].length > 0)) ||
    Object.entries(defaults).some(([key, value]) => key in data && data[key] !== value);
}
