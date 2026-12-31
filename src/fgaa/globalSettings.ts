import defaults from './globalDefaults.json' with { type: 'json' };
export const globalDefaults = defaults;
export type GlobalSettings = typeof defaults;
export type GlobalKey = keyof GlobalSettings;
export const globalKeys = Object.keys(defaults) as GlobalKey[];
export const inventoryFullActions = ['stop', 'archive', 'archive_then_burn', 'burn'] as const;
export type InventoryFullAction = (typeof inventoryFullActions)[number];
const inventoryFullActionSet = new Set<string>(inventoryFullActions);
const inventoryFullActionKeys = new Set<GlobalKey>([
  'inventory_full_servant_action',
  'inventory_full_ce_action',
]);

/**
 * Legacy FGA global keys kept in JSON defaults and wire validation for backwards compatibility,
 * but hidden from the user-facing Global Settings UI because FGAA supersedes them with visual
 * MLB detection and adaptive early-exit timing.
 */
export const hiddenGlobalKeys = [
  'mlb_similarity',
  'skill_delay',
  'wait_before_turn',
  'wait_before_cards',
] as const satisfies readonly GlobalKey[];

// Follow FGA MoreOptions and FineTune page order. Each visible field appears once;
// superseded keys live in hiddenGlobalKeys while remaining valid in persisted JSON.
export const globalGroups: Record<string, GlobalKey[]> = {
  battle: [
    'story_skip',
    'withdraw_enabled',
    'stop_on_ce_get',
    'stop_on_first_clear_rewards',
    'screenshot_drops',
    'screenshot_drops_unmodified',
    'screenshot_bond',
    'hide_sq_in_ap_resources',
    'selected_boost_item',
    'skip_servant_face_card_check',
    'treat_support_like_own_servant',
  ],
  inventory: [
    'inventory_full_servant_action',
    'inventory_full_ember_max_rarity',
    'inventory_full_max_clear_count',
    'inventory_full_ce_action',
    'inventory_full_archive_bond_ce',
  ],
  advanced: ['debug_mode', 'record_screen', 'stage_counter_new'],
  support: ['support_swipes_per_update_x', 'support_max_updates_x'],
  recognition: ['min_similarity', 'stage_counter_similarity'],
  clicks: ['click_wait_time', 'click_duration', 'click_delay'],
  swipes: ['swipe_wait_time', 'swipe_duration', 'swipe_multiplier'],
  timing: ['wait_multiplier'],
};
export const fineTuneGroups = ['support', 'recognition', 'clicks', 'swipes', 'timing'] as const;

/** High-frequency battle preferences rendered directly on the root FGA settings screen. */
export const coreBattleGlobalKeys = [
  'story_skip',
  'withdraw_enabled',
  'stop_on_ce_get',
  'stop_on_first_clear_rewards',
  'hide_sq_in_ap_resources',
] as const satisfies readonly GlobalKey[];

/** Secondary battle preferences folded into "More Battle Preferences" by default. */
export const moreBattleGlobalKeys = [
  'screenshot_drops',
  'screenshot_drops_unmodified',
  'screenshot_bond',
  'selected_boost_item',
  'skip_servant_face_card_check',
  'treat_support_like_own_servant',
] as const satisfies readonly GlobalKey[];

export function getVisibleMoreBattleGlobalKeys(
  settings: Pick<GlobalSettings, 'screenshot_drops'>,
): GlobalKey[] {
  return moreBattleGlobalKeys.filter(
    (key) => key !== 'screenshot_drops_unmodified' || Boolean(settings.screenshot_drops),
  );
}

export function getVisibleInventoryGlobalKeys(
  settings: Pick<GlobalSettings, 'inventory_full_servant_action' | 'inventory_full_ce_action'>,
): GlobalKey[] {
  const servantAuto = settings.inventory_full_servant_action !== 'stop';
  const ceAuto = settings.inventory_full_ce_action !== 'stop';
  const keys: GlobalKey[] = ['inventory_full_servant_action'];
  if (servantAuto) {
    keys.push('inventory_full_ember_max_rarity');
  }
  keys.push('inventory_full_ce_action');
  if (ceAuto) {
    keys.push('inventory_full_archive_bond_ce');
  }
  if (servantAuto || ceAuto) {
    keys.push('inventory_full_max_clear_count');
  }
  return keys;
}

export const settingsKey = 'fgaa.global-settings.v1';
export function bounds(key: GlobalKey): [number, number] {
  return key === 'selected_boost_item'
    ? [-1, 3]
    : key === 'inventory_full_ember_max_rarity'
      ? [1, 5]
      : key === 'inventory_full_max_clear_count'
        ? [1, 999]
        : key.includes('similarity')
          ? [0, 100]
          : [0, 2147483647];
}
export function validateGlobals(value: unknown): GlobalSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid global settings');
  const data = value as Record<string, unknown>;
  if (Object.keys(data).some((key) => !globalKeys.includes(key as GlobalKey)))
    throw new Error('Unknown global setting');
  const merged = { ...defaults, ...data };
  for (const key of globalKeys) {
    const item = merged[key];
    if (typeof item !== typeof defaults[key]) throw new Error(`Invalid setting: ${key}`);
    if (typeof item === 'number') {
      const [min, max] = bounds(key);
      if (!Number.isInteger(item) || item < min || item > max)
        throw new Error(`Invalid setting: ${key}`);
    }
    if (inventoryFullActionKeys.has(key) && (typeof item !== 'string' || !inventoryFullActionSet.has(item))) {
      throw new Error(`Invalid setting: ${key}`);
    }
  }
  return merged as GlobalSettings;
}
export const globalSettingServers = ['Cn', 'Jp', 'En', 'Tw', 'Kr'] as const;
export type GlobalSettingServer = (typeof globalSettingServers)[number];
export type GlobalSettingsOverride = Partial<GlobalSettings>;
export type GlobalServerOverrides = Partial<Record<GlobalSettingServer, GlobalSettingsOverride>>;
export interface GlobalSettingsDocument {
  version: 1;
  values: GlobalSettings;
  serverOverrides?: GlobalServerOverrides;
}

export function normalizeGlobalSettingServer(
  server: string | null | undefined,
): GlobalSettingServer | null {
  if (!server) return null;
  const trimmed = server.trim();
  if (!trimmed) return null;
  const stripped = trimmed.replace(/\s+BFGO$/i, '').toLowerCase();
  switch (stripped) {
    case 'cn':
      return 'Cn';
    case 'jp':
      return 'Jp';
    case 'en':
    case 'na':
    case 'us':
      return 'En';
    case 'tw':
      return 'Tw';
    case 'kr':
      return 'Kr';
    default:
      return null;
  }
}

export function validateGlobalOverride(value: unknown): GlobalSettingsOverride {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid global settings override');
  const data = value as Record<string, unknown>;
  const cleaned: Record<string, boolean | number | string> = {};
  for (const [key, item] of Object.entries(data)) {
    if (item === undefined) continue;
    if (!globalKeys.includes(key as GlobalKey)) throw new Error('Unknown global setting');
    const typedKey = key as GlobalKey;
    if (typeof item !== typeof defaults[typedKey]) throw new Error(`Invalid setting: ${key}`);
    if (typeof item === 'number') {
      const [min, max] = bounds(typedKey);
      if (!Number.isInteger(item) || item < min || item > max)
        throw new Error(`Invalid setting: ${key}`);
    }
    if (inventoryFullActionKeys.has(typedKey) && (typeof item !== 'string' || !inventoryFullActionSet.has(item))) {
      throw new Error(`Invalid setting: ${key}`);
    }
    cleaned[key] = item as boolean | number | string;
  }
  return cleaned as GlobalSettingsOverride;
}

export function validateServerOverrides(value: unknown): GlobalServerOverrides {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid server global overrides');
  const result: GlobalServerOverrides = {};
  for (const [rawServer, rawOverride] of Object.entries(value as Record<string, unknown>)) {
    const server = normalizeGlobalSettingServer(rawServer);
    if (!server) throw new Error(`Unknown server override: ${rawServer}`);
    const validated = validateGlobalOverride(rawOverride);
    if (Object.keys(validated).length > 0) {
      result[server] = { ...(result[server] ?? {}), ...validated };
    }
  }
  return result;
}

export function resolveGlobalsForServer(
  base: GlobalSettings,
  server?: string | null,
  serverOverrides?: GlobalServerOverrides,
): GlobalSettings {
  const validatedBase = validateGlobals(base);
  const normalized = normalizeGlobalSettingServer(server);
  if (!normalized || !serverOverrides?.[normalized]) return validatedBase;
  return validateGlobals({ ...validatedBase, ...serverOverrides[normalized] });
}

export function serializeGlobalsDocument(
  values: GlobalSettings,
  serverOverrides?: GlobalServerOverrides,
): GlobalSettingsDocument {
  const validated = validateGlobals(values);
  const validatedOverrides = validateServerOverrides(serverOverrides);
  const hasOverrides = Object.keys(validatedOverrides).length > 0;
  return hasOverrides
    ? { version: 1, values: validated, serverOverrides: validatedOverrides }
    : { version: 1, values: validated };
}

export function loadGlobalsDocument(storage: Pick<Storage, 'getItem'>): GlobalSettingsDocument {
  const raw = storage.getItem(settingsKey);
  if (raw === null) return { version: 1, values: { ...defaults } };
  const document = JSON.parse(raw);
  if (document.version !== 1) throw new Error('Unsupported settings version');
  return serializeGlobalsDocument(document.values, document.serverOverrides);
}

export function saveGlobalsDocument(
  storage: Pick<Storage, 'getItem' | 'setItem'>,
  values: GlobalSettings,
  serverOverrides?: GlobalServerOverrides,
): void {
  const next = serializeGlobalsDocument(values, serverOverrides);
  loadGlobalsDocument(storage); // Never overwrite unreadable settings.
  const previous = storage.getItem(settingsKey);
  if (previous !== null) storage.setItem(`${settingsKey}.bak`, previous);
  storage.setItem(settingsKey, JSON.stringify(next));
}

export function loadGlobals(storage: Pick<Storage, 'getItem'>): GlobalSettings {
  return loadGlobalsDocument(storage).values;
}
export function saveGlobals(
  storage: Pick<Storage, 'getItem' | 'setItem'>,
  values: GlobalSettings,
  serverOverrides?: GlobalServerOverrides,
): void {
  saveGlobalsDocument(storage, values, serverOverrides);
}
