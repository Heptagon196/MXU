import type { FgaConfig, JsonValue } from './battleLibrary';
import bindings from '../../../../resources/chaldea-fga-bindings.json' with { type: 'json' };
import { validFormation, type Formation } from './formation';

/** Separate from upstream FGA preferences and Chaldea's collectionNo indexes. */
export const chaldeaConfigKey = 'fgaa_chaldea';
export const chaldeaRegions = ['jp', 'cn', 'tw', 'na', 'kr'] as const;
export type ChaldeaRegion = (typeof chaldeaRegions)[number];
type JsonObject = { [key: string]: JsonValue };

export type ChaldeaQuest = JsonObject & {
  id: number;
  // Null is an unfinished choice, never an implicit first/last phase.
  phase: number | null;
  enemyHash?: string;
};
export type ChaldeaSupport = JsonObject & {
  servantIds: number[];
  craftEssenceIds: number[];
};
export type ChaldeaRecommendedNavPack = JsonObject & {
  packId: string;
  minPackVersion?: string | null;
  sourceHint?: string | null;
};
export type ChaldeaConfig = JsonObject & {
  version: 1;
  region: ChaldeaRegion | null;
  dataVersion?: number;
  itemIds?: number[];
  support?: ChaldeaSupport;
  quest?: ChaldeaQuest | null;
  formation?: Formation | null;
  recommendedNavPack?: ChaldeaRecommendedNavPack | null;
};
export type ChaldeaConfigState =
  | { kind: 'absent' }
  | { kind: 'ready'; value: ChaldeaConfig }
  | { kind: 'unsupported'; raw: JsonValue }
  | { kind: 'invalid'; field: string; raw: JsonValue };

const object = (value: unknown): value is JsonObject =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const id = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const ids = (value: unknown): value is number[] => Array.isArray(value) && value.every(id);
const NAV_PACK_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const RECOMMENDED_NAV_PACK_KEYS = new Set(['packId', 'minPackVersion', 'sourceHint']);

function isValidRecommendedNavPack(value: unknown): boolean {
  if (value === null) return true;
  if (!object(value)) return false;
  for (const key of Object.keys(value)) {
    if (!RECOMMENDED_NAV_PACK_KEYS.has(key)) return false;
  }
  if (typeof value.packId !== 'string' || !NAV_PACK_ID_RE.test(value.packId)) return false;
  if (
    'minPackVersion' in value &&
    value.minPackVersion !== null &&
    (typeof value.minPackVersion !== 'string' ||
      value.minPackVersion.length === 0 ||
      value.minPackVersion.length > 64 ||
      value.minPackVersion.includes('\u0000'))
  ) {
    return false;
  }
  if (
    'sourceHint' in value &&
    value.sourceHint !== null &&
    (typeof value.sourceHint !== 'string' ||
      value.sourceHint.length === 0 ||
      value.sourceHint.length > 256 ||
      value.sourceHint.includes('\u0000'))
  ) {
    return false;
  }
  return true;
}

/** Invalid/future documents stay exportable; only editing/execution is gated. */
export function readChaldeaConfig(data: FgaConfig): ChaldeaConfigState {
  if (!(chaldeaConfigKey in data)) return { kind: 'absent' };
  const raw = structuredClone(data[chaldeaConfigKey]);
  const invalid = (field: string): ChaldeaConfigState => ({ kind: 'invalid', field, raw });
  if (!object(raw)) return invalid(chaldeaConfigKey);
  if (!id(raw.version)) return invalid('version');
  if (raw.version !== 1) return { kind: 'unsupported', raw };
  if (raw.region !== null && !chaldeaRegions.includes(raw.region as ChaldeaRegion))
    return invalid('region');
  if ('dataVersion' in raw && !id(raw.dataVersion)) return invalid('dataVersion');
  if ('formation' in raw && raw.formation !== null && !validFormation(raw.formation)) return invalid('formation');
  if ('itemIds' in raw && !ids(raw.itemIds)) return invalid('itemIds');
  if ('support' in raw) {
    if (!object(raw.support)) return invalid('support');
    if (!ids(raw.support.servantIds)) return invalid('support.servantIds');
    if (!ids(raw.support.craftEssenceIds)) return invalid('support.craftEssenceIds');
  }
  if ('quest' in raw && raw.quest !== null) {
    if (!object(raw.quest)) return invalid('quest');
    if (!id(raw.quest.id)) return invalid('quest.id');
    if (raw.quest.phase !== null && !id(raw.quest.phase)) return invalid('quest.phase');
    if ('enemyHash' in raw.quest && typeof raw.quest.enemyHash !== 'string')
      return invalid('quest.enemyHash');
  }
  if ('recommendedNavPack' in raw && !isValidRecommendedNavPack(raw.recommendedNavPack)) {
    return invalid('recommendedNavPack');
  }
  // No lookup/filter against currently loaded data: unresolved IDs must survive.
  return { kind: 'ready', value: raw as ChaldeaConfig };
}

/** An isolated draft preserves unknown keys; failed edits never mutate the source. */
export function editChaldeaConfig(
  data: FgaConfig,
  edit: (draft: ChaldeaConfig) => void,
): FgaConfig {
  const state = readChaldeaConfig(data);
  if (state.kind === 'invalid' || state.kind === 'unsupported')
    throw new Error(`chaldeaConfig:${state.kind}`);
  const draft: ChaldeaConfig =
    state.kind === 'ready' ? state.value : { version: 1, region: null };
  edit(draft);
  const next = { ...structuredClone(data), [chaldeaConfigKey]: draft };
  const validated = readChaldeaConfig(next);
  if (validated.kind !== 'ready')
    throw new Error(`chaldeaConfig:${validated.kind === 'invalid' ? validated.field : validated.kind}`);
  return { ...next, [chaldeaConfigKey]: validated.value };
}

/** Explicit region correspondence, including FGA's BetterFGO variants. */
export function chaldeaRegionForFga(server: string): ChaldeaRegion | null {
  const region: Record<string, ChaldeaRegion> = {
    Cn: 'cn', Jp: 'jp', 'Jp BFGO': 'jp', En: 'na', 'En BFGO': 'na', Tw: 'tw', Kr: 'kr',
  };
  return Object.prototype.hasOwnProperty.call(region, server) ? region[server] : null;
}

export function missingChaldeaBindings(kind: 'materials' | 'servants' | 'craftEssences', ids: number[]): number[] {
  return ids.filter(id => !Object.prototype.hasOwnProperty.call(bindings[kind], String(id)));
}
