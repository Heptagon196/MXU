import { invoke } from '@tauri-apps/api/core';
import { isTauri } from '@/utils/paths';

export type AtlasWarCategory = 'main' | 'chaldea_gate' | 'grand_duel' | 'event';

export type AtlasMainSubGroup =
  | 'part1'
  | 'part1_5'
  | 'part2'
  | 'ordeal_call'
  | 'main_interlude'
  | '';

export interface AtlasWarListItem {
  id: number;
  parentWarId: number;
  category: AtlasWarCategory;
  subGroup: AtlasMainSubGroup;
  name: string;
  longName: string;
  jpName: string;
  eventId: number;
  spotCount: number;
  questCount: number;
  freeQuestCount: number;
  availableInRegion: boolean;
  listOnly: boolean;
}

export interface AtlasQuestItem {
  id: number;
  name: string;
  jpName: string;
  type: string;
  afterClear: string;
  consume: number;
  consumesStormPod: boolean;
  recommendLv: string;
  phases: number[];
  availableInRegion: boolean;
}

export interface AtlasSpotDetail {
  id: number;
  mapId: number;
  name: string;
  jpName: string;
  blankEarth: boolean;
  quests: AtlasQuestItem[];
}

export interface AtlasQuestWarsResponse {
  source: 'atlas' | 'chaldea' | 'empty';
  region: string;
  dataVersion: number;
  wars: AtlasWarListItem[];
}

export interface AtlasQuestWarDetailResponse {
  source: 'atlas' | 'chaldea' | 'empty';
  region: string;
  war: AtlasWarListItem | null;
  spots: AtlasSpotDetail[];
  childWars: AtlasWarListItem[];
}

export interface AtlasQuestSearchHit {
  category: AtlasWarCategory;
  subGroup: AtlasMainSubGroup;
  warId: number;
  warName: string;
  spotId: number;
  spotName: string;
  quest: AtlasQuestItem;
}

export interface AtlasQuestSearchResponse {
  source: 'atlas' | 'chaldea' | 'empty';
  region: string;
  total: number;
  results: AtlasQuestSearchHit[];
}

export interface AtlasQuestLookupEntry {
  id: number;
  name: string;
  jpName: string;
  warId: number;
  warName: string;
  spotId: number;
  spotName: string;
  phases: number[];
  consume: number;
  consumesStormPod: boolean;
  recommendLv: string;
  availableInRegion: boolean;
}

export interface AtlasQuestLookupResponse {
  source: 'atlas' | 'chaldea' | 'empty';
  region: string;
  dataVersion: number;
  entries: AtlasQuestLookupEntry[];
}

const isTauriRuntime = () =>
  isTauri() || (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window);

export async function listAtlasQuestWars(region: string): Promise<AtlasQuestWarsResponse> {
  if (!isTauriRuntime()) {
    return { source: 'empty', region, dataVersion: 0, wars: [] };
  }
  return invoke<AtlasQuestWarsResponse>('fgaa_atlas_quest_list_wars', { region });
}

export async function getAtlasQuestWarDetail(
  warId: number,
  region: string,
): Promise<AtlasQuestWarDetailResponse> {
  if (!isTauriRuntime()) {
    return { source: 'empty', region, war: null, spots: [], childWars: [] };
  }
  return invoke<AtlasQuestWarDetailResponse>('fgaa_atlas_quest_war_detail', {
    warId,
    region,
  });
}

export async function searchAtlasQuests(params: {
  query: string;
  region: string;
  category?: AtlasWarCategory | 'all';
  freeOnly?: boolean;
  regionOnly?: boolean;
  limit?: number;
}): Promise<AtlasQuestSearchResponse> {
  if (!isTauriRuntime()) {
    return { source: 'empty', region: params.region, total: 0, results: [] };
  }
  return invoke<AtlasQuestSearchResponse>('fgaa_atlas_quest_search', {
    query: params.query,
    region: params.region,
    category: params.category ?? null,
    freeOnly: params.freeOnly ?? false,
    regionOnly: params.regionOnly ?? false,
    limit: params.limit ?? 80,
  });
}

export async function lookupAtlasQuests(
  ids: number[],
  region: string,
): Promise<AtlasQuestLookupResponse> {
  if (!isTauriRuntime() || ids.length === 0) {
    return { source: 'empty', region, dataVersion: 0, entries: [] };
  }
  return invoke<AtlasQuestLookupResponse>('fgaa_atlas_quest_lookup', { ids, region });
}
