import {
  fineTuneGroups,
  globalGroups,
  type GlobalKey,
  type GlobalSettings,
} from './globalSettings';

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

/** Visible fine-tune parameters computed dynamically from active fineTuneGroups (currently 11). */
export const visibleFineTuneKeys: readonly GlobalKey[] = fineTuneGroups.flatMap((group) =>
  (globalGroups[group] ?? []).filter((key) => Boolean(fineTuneSpecs[key])),
);

export const VISIBLE_FINE_TUNE_COUNT = visibleFineTuneKeys.length;

export type FineTunePresetId = 'stable' | 'standard' | 'fast';
export type FineTunePresetMatch = FineTunePresetId | 'custom';

export const FINE_TUNE_PRESET_IDS: readonly FineTunePresetId[] = ['stable', 'standard', 'fast'];

export type FineTunePresetPatch = Pick<
  GlobalSettings,
  | 'wait_multiplier'
  | 'click_wait_time'
  | 'click_duration'
  | 'click_delay'
  | 'swipe_wait_time'
  | 'swipe_duration'
  | 'swipe_multiplier'
>;

export const FINE_TUNE_PRESETS: Record<FineTunePresetId, FineTunePresetPatch> = {
  stable: {
    wait_multiplier: 130,
    click_wait_time: 450,
    click_duration: 75,
    click_delay: 20,
    swipe_wait_time: 1000,
    swipe_duration: 400,
    swipe_multiplier: 100,
  },
  standard: {
    wait_multiplier: 100,
    click_wait_time: 300,
    click_duration: 50,
    click_delay: 10,
    swipe_wait_time: 700,
    swipe_duration: 300,
    swipe_multiplier: 100,
  },
  fast: {
    wait_multiplier: 80,
    click_wait_time: 200,
    click_duration: 35,
    click_delay: 5,
    swipe_wait_time: 500,
    swipe_duration: 200,
    swipe_multiplier: 100,
  },
};

const FINE_TUNE_PRESET_KEYS = Object.keys(FINE_TUNE_PRESETS.standard) as Array<
  keyof FineTunePresetPatch
>;

export function detectFineTunePreset(settings: GlobalSettings): FineTunePresetMatch {
  for (const presetId of FINE_TUNE_PRESET_IDS) {
    const preset = FINE_TUNE_PRESETS[presetId];
    if (FINE_TUNE_PRESET_KEYS.every((key) => settings[key] === preset[key])) {
      return presetId;
    }
  }
  return 'custom';
}

export function applyFineTunePreset(
  settings: GlobalSettings,
  presetId: FineTunePresetId,
): GlobalSettings {
  return {
    ...settings,
    ...FINE_TUNE_PRESETS[presetId],
  };
}
