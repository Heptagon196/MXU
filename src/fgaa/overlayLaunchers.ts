import type { ProjectInterface, SelectedTask } from '@/types/interface';
import type { BattleEntry, BattleLibrary } from './battleLibrary';
import { readChaldeaConfig } from './chaldeaConfig';
import { inspectConfigConditionalBattle } from './conditionalBattleSummary';
import {
  resolveGlobalsForServer,
  type GlobalServerOverrides,
  type GlobalSettings,
} from './globalSettings';
import {
  fgaTaskOverride,
  launcherDefaults,
  normalizeFgaServerName,
  parameterBounds,
  refillResources,
  taskOptionKey,
  taskServers,
} from './taskInterface';

export const DEFAULT_MAX_OVERLAY_LAUNCHERS = 1000;
export const MAX_SINGLE_OVERLAY_LAUNCHER_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_OVERLAY_PIPELINE_BYTES = 12 * 1024 * 1024;
const RUST_MAX_OVERLAY_LAUNCHERS = 2000;
const RUST_MAX_OVERLAY_PIPELINE_BYTES = 16 * 1024 * 1024;
const MAX_REPORTED_WARNINGS = 20;

export interface OverlayLauncherField {
  key: string;
  label: string;
  kind: 'boolean' | 'number' | 'choice';
  value: string | number | boolean;
  min?: number;
  max?: number;
  choices?: { value: string; label: string }[];
}

export interface OverlayLauncherTemplate {
  id: string;
  label: string;
  subtitle?: string;
  badges?: string[];
  mode: string;
  server: string;
  pipelineOverride: string;
  fields: OverlayLauncherField[];
}

export type OverlayLauncherTranslate = (
  key: string,
  fallback?: string,
  params?: Record<string, string | number>,
) => string;

export interface CollectOverlayLaunchersOptions {
  /** Active Android server prioritized first so its configs are never truncated. */
  activeServer?: string | null;
  /** Additional installed/preferred servers prioritized before non-installed servers. */
  preferredServers?: readonly string[];
  /** Hard ceiling on total templates emitted (stays safely inside Rust limits). */
  maxTemplates?: number;
  /** Hard ceiling on single template UTF-8 pipelineOverride byte length (<= 2 MiB Rust limit). */
  maxSinglePipelineBytes?: number;
  /** Hard ceiling on combined UTF-8 byte length of pipelineOverride payloads. */
  maxPipelineBytes?: number;
}

export interface OverlayLauncherCollectionReport {
  launchers: OverlayLauncherTemplate[];
  publishedCount: number;
  skippedOversizedCount: number;
  skippedBudgetCount: number;
  skippedCountLimitCount: number;
  skippedInvalidCount: number;
  totalPipelineBytes: number;
  warnings: string[];
}

const utf8Encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

function utf8ByteLength(text: string): number {
  if (utf8Encoder) return utf8Encoder.encode(text).length;
  return text.length * 3;
}

function formatText(
  translate: OverlayLauncherTranslate,
  key: string,
  fallback: string,
  params?: Record<string, string | number>,
): string {
  const raw = translate(key, fallback, params);
  const resolved = typeof raw === 'string' && raw.trim() && raw !== key ? raw : fallback;
  if (!params) return resolved;
  return resolved.replace(/\{\{(\w+)\}\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
  );
}

function truncateText(value: string, maxChars: number, maxUtf8Bytes = maxChars * 3): string {
  const clean = value.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars && utf8ByteLength(clean) <= maxUtf8Bytes) return clean;
  let clipped = clean.slice(0, Math.max(1, maxChars - 1)).trimEnd();
  while (clipped.length > 1 && utf8ByteLength(`${clipped}…`) > maxUtf8Bytes) {
    clipped = clipped.slice(0, -1).trimEnd();
  }
  return `${clipped}…`;
}

function dedupeBadges(raw: readonly string[], limit = 5): string[] | undefined {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const clean = truncateText(item, 44, 160);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= limit) break;
  }
  return out.length > 0 ? out : undefined;
}

function nonEmptyLabel(translated: string | undefined, fallback: string): string {
  const clean = typeof translated === 'string' ? translated.trim() : '';
  return clean.length > 0 ? truncateText(clean, 240, 240) : truncateText(fallback, 240, 240);
}

function buildFieldsForMode(
  defaults: Record<string, string | number | boolean>,
  globals: GlobalSettings,
  translate: OverlayLauncherTranslate,
): OverlayLauncherField[] {
  return Object.entries(defaults).flatMap<OverlayLauncherField>(([key, value]) => {
    if (key === 'battle_config' || key === 'navigate_quest') return [];
    const base = {
      key,
      label: nonEmptyLabel(translate(`tasks.${key}`, key), key),
      value,
    };
    if (typeof value === 'boolean') return [{ ...base, kind: 'boolean' as const }];
    if (typeof value === 'number') {
      const [min, max] = parameterBounds(key);
      return [{ ...base, kind: 'number' as const, min, max }];
    }
    return [
      {
        ...base,
        kind: 'choice' as const,
        choices: refillResources
          .filter((resource) => resource !== 'SQ' || !globals.hide_sq_in_ap_resources)
          .map((resource) => ({
            value: resource,
            label: nonEmptyLabel(translate(`tasks.refill.${resource}`, resource), resource),
          })),
      },
    ];
  });
}

const NON_BATTLE_MODE_DESC_FALLBACKS: Record<string, string> = {
  FP: 'Auto-summon Friend Points',
  Lottery: 'Auto-roll event lottery boxes',
  PresentBox: 'Collect embers from Present Box',
  CEBomb: 'Craft CE EXP bombs automatically',
  ServantLevel: 'Level up Servants automatically',
  SupportImageMaker: 'Capture support recognition templates',
};

interface PreparedBattleMeta {
  entry: BattleEntry;
  explicitServer: string | null;
  label: string;
  subtitle?: string;
  badges?: string[];
}

function explicitConfigServer(entry: BattleEntry): string | null {
  const raw = entry.data.battle_config_server;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'Any') return null;
  return trimmed;
}

function serverMatchesConfig(explicitServer: string | null, server: string): boolean {
  if (!explicitServer) return true;
  return explicitServer.replace(' BFGO', '') === server.replace(' BFGO', '');
}

function prepareBattleMeta(
  entry: BattleEntry,
  battleModeLabel: string,
  translate: OverlayLauncherTranslate,
): PreparedBattleMeta {
  const data = entry.data;
  const label = String(data.autoskill_name || entry.id);
  const badges: string[] = [];

  if (battleModeLabel) badges.push(battleModeLabel);

  const cond = inspectConfigConditionalBattle(data);
  if (cond.status === 'ready' && cond.turnCount > 0) {
    badges.push(
      formatText(translate, 'overlay.badgeConditionalTurns', 'Cond. {{count}}T', {
        count: cond.turnCount,
      }),
    );
  }
  if (cond.status === 'ready' && cond.hasCardPick) {
    badges.push(formatText(translate, 'overlay.badgeCardPick', 'Card pick'));
  }

  let partyText = '';
  if (typeof data.autoskill_party === 'string') {
    const rawParty = data.autoskill_party.trim();
    const parsedParty = Number(rawParty);
    if (rawParty && rawParty !== '-1' && Number.isInteger(parsedParty) && parsedParty >= 0 && parsedParty <= 14) {
      partyText = formatText(translate, 'partyNumber', 'Party {{number}}', {
        number: parsedParty + 1,
      });
      badges.push(partyText);
    }
  }

  if (data.add_raid_delay === true) {
    badges.push(formatText(translate, 'battleStage.raidSummaryLabel', 'Raid'));
  }

  const chaldea = readChaldeaConfig(data);
  if (chaldea.kind === 'ready' && chaldea.value.quest?.id) {
    badges.push(formatText(translate, 'overlay.badgeQuestBound', 'Quest linked'));
  }

  const noteLine =
    typeof data.autoskill_notes === 'string'
      ? data.autoskill_notes
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find((line) => line.length > 0) ?? ''
      : '';

  let subtitle: string | undefined;
  if (noteLine) {
    subtitle = truncateText(noteLine, 80);
  } else if (partyText && battleModeLabel) {
    subtitle = truncateText(`${battleModeLabel} · ${partyText}`, 80);
  } else if (battleModeLabel) {
    subtitle = truncateText(battleModeLabel, 80);
  }

  return {
    entry,
    explicitServer: explicitConfigServer(entry),
    label,
    subtitle,
    badges: dedupeBadges(badges),
  };
}

/** Ephemeral launch templates with explicit Rust-aligned budget reporting; saved battle data is never edited. */
export function collectOverlayLaunchersWithReport(
  project: ProjectInterface,
  library: BattleLibrary,
  globals: GlobalSettings,
  translate: OverlayLauncherTranslate,
  serverOverrides?: GlobalServerOverrides,
  options?: CollectOverlayLaunchersOptions,
): OverlayLauncherCollectionReport {
  const emptyReport: OverlayLauncherCollectionReport = {
    launchers: [],
    publishedCount: 0,
    skippedOversizedCount: 0,
    skippedBudgetCount: 0,
    skippedCountLimitCount: 0,
    skippedInvalidCount: 0,
    totalPipelineBytes: 0,
    warnings: [],
  };
  if (project.name !== 'FGAA') return emptyReport;

  const maxTemplates = Math.max(
    1,
    Math.min(RUST_MAX_OVERLAY_LAUNCHERS, options?.maxTemplates ?? DEFAULT_MAX_OVERLAY_LAUNCHERS),
  );
  const maxSinglePipelineBytes = Math.max(
    1,
    Math.min(
      MAX_SINGLE_OVERLAY_LAUNCHER_BYTES,
      options?.maxSinglePipelineBytes ?? MAX_SINGLE_OVERLAY_LAUNCHER_BYTES,
    ),
  );
  const maxPipelineBytes = Math.max(
    1,
    Math.min(
      RUST_MAX_OVERLAY_PIPELINE_BYTES,
      options?.maxPipelineBytes ?? DEFAULT_MAX_OVERLAY_PIPELINE_BYTES,
    ),
  );

  const warnings: string[] = [];
  const pushWarning = (message: string) => {
    if (warnings.length < MAX_REPORTED_WARNINGS) {
      warnings.push(message);
    }
  };

  let skippedOversizedCount = 0;
  let skippedBudgetCount = 0;
  let skippedCountLimitCount = 0;
  let skippedInvalidCount = 0;

  const nonBattleModes = Object.entries(launcherDefaults).filter(
    ([mode]) => mode !== 'Navigate' && mode !== 'Battle',
  );

  // Per-server effective globals ensure serverOverrides (incl. Jp BFGO / En BFGO) govern refill choices.
  const resolvedGlobalsByServer = new Map<string, GlobalSettings>();
  const getResolvedGlobals = (server: string): GlobalSettings => {
    let resolved = resolvedGlobalsByServer.get(server);
    if (!resolved) {
      resolved = resolveGlobalsForServer(globals, server, serverOverrides);
      resolvedGlobalsByServer.set(server, resolved);
    }
    return resolved;
  };

  const fieldsCache = new Map<string, OverlayLauncherField[]>();
  const getFieldsFor = (server: string, mode: string): OverlayLauncherField[] => {
    const cacheKey = `${server}::${mode}`;
    let cached = fieldsCache.get(cacheKey);
    if (!cached) {
      const defaults = launcherDefaults[mode];
      cached = defaults ? buildFieldsForMode(defaults, getResolvedGlobals(server), translate) : [];
      fieldsCache.set(cacheKey, cached);
    }
    return cached;
  };

  const nonBattleTemplates: OverlayLauncherTemplate[] = [];
  let nonBattleBytes = 0;

  // Always reserve non-Battle functions across all 7 servers first (6 * 7 = 42 templates),
  // so huge battle libraries can never starve non-Battle actions on any server.
  for (const server of taskServers) {
    for (const [mode] of nonBattleModes) {
      if (nonBattleTemplates.length >= maxTemplates) {
        skippedCountLimitCount += 1;
        continue;
      }
      const id = `${server}/${mode}/default`;
      if (id.length > 240) {
        skippedInvalidCount += 1;
        continue;
      }
      const task: SelectedTask = {
        id,
        taskName: `FGAA.${mode}`,
        enabled: true,
        expanded: false,
        optionValues: { [taskOptionKey(mode, 'server')]: { type: 'select', caseName: server } },
      };
      let pipelineOverride: string;
      try {
        pipelineOverride = fgaTaskOverride(task, project, globals, library, serverOverrides, server);
      } catch {
        skippedInvalidCount += 1;
        continue;
      }
      const bytes = utf8ByteLength(pipelineOverride);
      if (bytes > maxSinglePipelineBytes) {
        skippedOversizedCount += 1;
        pushWarning(`Skipped oversized launcher ${id} (${bytes} B > ${maxSinglePipelineBytes} B)`);
        continue;
      }
      if (nonBattleBytes + bytes > maxPipelineBytes) {
        skippedBudgetCount += 1;
        continue;
      }
      nonBattleBytes += bytes;

      const template: OverlayLauncherTemplate = {
        id,
        mode,
        server,
        label: nonEmptyLabel(translate(`tasks.modes.${mode}`, mode), mode),
        pipelineOverride,
        fields: getFieldsFor(server, mode),
      };
      const descFallback = NON_BATTLE_MODE_DESC_FALLBACKS[mode];
      if (descFallback) {
        template.subtitle = formatText(translate, `overlay.modeDesc.${mode}`, descFallback);
      }
      nonBattleTemplates.push(template);
    }
  }

  const battleDefaults = launcherDefaults.Battle;
  if (!battleDefaults || library.entries.length === 0) {
    return {
      launchers: nonBattleTemplates,
      publishedCount: nonBattleTemplates.length,
      skippedOversizedCount,
      skippedBudgetCount,
      skippedCountLimitCount,
      skippedInvalidCount,
      totalPipelineBytes: nonBattleBytes,
      warnings,
    };
  }

  const battleModeLabel = nonEmptyLabel(translate('tasks.modes.Battle', 'Battle'), 'Battle');
  const preparedEntries = library.entries.map((entry) =>
    prepareBattleMeta(entry, battleModeLabel, translate),
  );

  // Build prioritized server tiers to prevent 7-servers × N-configs cartesian blowup:
  // 1. activeServer (explicit matches first, then Any-server configs)
  // 2. preferredServers (installed clients: explicit matches first, then Any-server configs)
  // 3a. remaining servers: explicit-server configs only (no cartesian amplification)
  // 3b. remaining servers: Any-server configs while template & byte budget remains
  const activeServer = normalizeFgaServerName(options?.activeServer);
  const priorityServers: string[] = [];
  if (activeServer) priorityServers.push(activeServer);
  for (const candidate of options?.preferredServers ?? []) {
    const normalized = normalizeFgaServerName(candidate);
    if (normalized && !priorityServers.includes(normalized)) {
      priorityServers.push(normalized);
    }
  }
  const prioritySet = new Set(priorityServers);
  const remainingServers = taskServers.filter((server) => !prioritySet.has(server));

  const battleTemplates: OverlayLauncherTemplate[] = [];
  const emittedIds = new Set<string>();
  let totalCount = nonBattleTemplates.length;
  let totalBytes = nonBattleBytes;

  const tryEmitBattle = (server: string, meta: PreparedBattleMeta): boolean => {
    if (!serverMatchesConfig(meta.explicitServer, server)) return true;
    const id = `${server}/Battle/${meta.entry.id}`;
    if (emittedIds.has(id)) return true;
    if (id.length > 240) {
      skippedInvalidCount += 1;
      return true;
    }
    if (totalCount >= maxTemplates) {
      skippedCountLimitCount += 1;
      return false;
    }
    const task: SelectedTask = {
      id,
      taskName: 'FGAA.Battle',
      enabled: true,
      expanded: false,
      optionValues: {
        [taskOptionKey('Battle', 'server')]: { type: 'select', caseName: server },
        [taskOptionKey('Battle', 'battle_config')]: { type: 'select', caseName: meta.entry.id },
      },
    };
    let pipelineOverride: string;
    try {
      pipelineOverride = fgaTaskOverride(task, project, globals, library, serverOverrides, server);
    } catch {
      skippedInvalidCount += 1;
      return true;
    }
    const bytes = utf8ByteLength(pipelineOverride);
    if (bytes > maxSinglePipelineBytes) {
      skippedOversizedCount += 1;
      pushWarning(`Skipped oversized launcher ${id} (${bytes} B > ${maxSinglePipelineBytes} B)`);
      // Skip ONLY this oversized entry; do not abort remaining configs!
      return true;
    }
    if (totalBytes + bytes > maxPipelineBytes) {
      skippedBudgetCount += 1;
      // Skip this entry when budget would overflow; smaller subsequent entries may still fit.
      return true;
    }
    emittedIds.add(id);
    totalCount += 1;
    totalBytes += bytes;

    const template: OverlayLauncherTemplate = {
      id,
      mode: 'Battle',
      server,
      label: nonEmptyLabel(meta.label, meta.entry.id),
      pipelineOverride,
      fields: getFieldsFor(server, 'Battle'),
    };
    if (meta.subtitle) template.subtitle = truncateText(meta.subtitle, 1000, 1000);
    if (meta.badges) template.badges = meta.badges;
    battleTemplates.push(template);
    return true;
  };

  // Tier 1 & 2: activeServer followed by preferred/installed servers.
  for (const server of priorityServers) {
    for (const meta of preparedEntries) {
      if (meta.explicitServer && !tryEmitBattle(server, meta)) break;
    }
    for (const meta of preparedEntries) {
      if (!meta.explicitServer && !tryEmitBattle(server, meta)) break;
    }
  }

  // Tier 3a: explicit-server configs on remaining servers (bounded, non-cartesian).
  for (const server of remainingServers) {
    for (const meta of preparedEntries) {
      if (meta.explicitServer && !tryEmitBattle(server, meta)) break;
    }
  }

  // Tier 3b: Any-server configs on remaining servers only while budget allows.
  for (const server of remainingServers) {
    if (totalCount >= maxTemplates) break;
    for (const meta of preparedEntries) {
      if (!meta.explicitServer && !tryEmitBattle(server, meta)) break;
    }
  }

  if (skippedBudgetCount > 0) {
    pushWarning(
      `Skipped ${skippedBudgetCount} launcher template(s) due to total pipeline byte budget (${maxPipelineBytes} B)`,
    );
  }
  if (skippedCountLimitCount > 0) {
    pushWarning(
      `Skipped ${skippedCountLimitCount} launcher template(s) due to template count limit (${maxTemplates})`,
    );
  }

  const launchers = [...battleTemplates, ...nonBattleTemplates];
  return {
    launchers,
    publishedCount: launchers.length,
    skippedOversizedCount,
    skippedBudgetCount,
    skippedCountLimitCount,
    skippedInvalidCount,
    totalPipelineBytes: totalBytes,
    warnings,
  };
}

/** Ephemeral launch templates; saved battle data and task queues are never edited. */
export function collectOverlayLaunchers(
  project: ProjectInterface,
  library: BattleLibrary,
  globals: GlobalSettings,
  translate: OverlayLauncherTranslate,
  serverOverrides?: GlobalServerOverrides,
  options?: CollectOverlayLaunchersOptions,
): OverlayLauncherTemplate[] {
  return collectOverlayLaunchersWithReport(
    project,
    library,
    globals,
    translate,
    serverOverrides,
    options,
  ).launchers;
}
