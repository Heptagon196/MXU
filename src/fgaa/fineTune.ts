import type { GlobalKey } from './globalSettings';
// FGA FineTuneSettingsViewModel: range, step and displayed unit.
export const fineTuneSpecs: Partial<Record<GlobalKey, readonly [number, number, number, string]>> =
  {
    support_swipes_per_update_x: [0, 35, 1, ''],
    support_max_updates_x: [0, 50, 1, ''],
    min_similarity: [50, 100, 1, '%'],
    mlb_similarity: [50, 100, 1, '%'],
    stage_counter_similarity: [50, 100, 1, '%'],
    click_wait_time: [50, 2000, 50, 'ms'],
    click_duration: [5, 200, 5, 'ms'],
    click_delay: [5, 50, 5, 'ms'],
    swipe_wait_time: [50, 3000, 50, 'ms'],
    swipe_duration: [50, 1000, 50, 'ms'],
    swipe_multiplier: [50, 200, 5, '%'],
    skill_delay: [50, 2000, 50, 'ms'],
    wait_before_turn: [50, 2000, 50, 'ms'],
    wait_before_cards: [50, 6000, 50, 'ms'],
    wait_multiplier: [50, 200, 5, '%'],
  };
