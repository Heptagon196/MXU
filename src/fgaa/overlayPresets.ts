import type { Instance, ProjectInterface, SelectedTask } from '@/types/interface';
import type { BattleLibrary, FgaConfig } from './battleLibrary';
import { readChaldeaConfig } from './chaldeaConfig';
import { inspectConfigConditionalBattle } from './conditionalBattleSummary';
import {
  formatQuestKey,
  isEntryNavigable,
  resolveEntryPrimaryBadge,
  type NavCatalogEntry,
  type NavigationCatalogSnapshot,
} from './navigation/types';
import { normalizeFgaServerName, startGamePackagesByServer } from './taskInterface';

export interface OverlayPreset {
  id: string;
  label: string;
  subtitle?: string;
  mode?: string;
  server?: string;
  badges?: string[];
  instanceId: string;
  entry: string;
  pipelineOverride: string;
  selectedTaskId: string | null;
}

export type OverlayPresetTranslate = (
  key: string,
  fallback: string,
  params?: Record<string, string | number>,
) => string;

export const MAX_OVERLAY_PRESETS = 200;
export const MAX_SINGLE_OVERLAY_PRESET_BYTES = 2 * 1024 * 1024;
export const MAX_TOTAL_OVERLAY_PRESET_BYTES = 16 * 1024 * 1024;
const MAX_PRESET_WARNINGS = 20;

export interface CollectOverlayPresetsOptions {
  library?: BattleLibrary;
  activeServer?: string | null;
  resolveQuestName?: (region: string, questId: number) => string | null;
  navigationCatalog?: NavigationCatalogSnapshot | null;
  maxPresets?: number;
  maxSinglePipelineBytes?: number;
  maxTotalPipelineBytes?: number;
}

export interface OverlayPresetCollectionReport {
  presets: OverlayPreset[];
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

const PACKAGE_TO_SERVER: Record<string, string> = Object.fromEntries(
  Object.entries(startGamePackagesByServer).flatMap(([server, packages]) =>
    packages.map((pkg) => [pkg, server] as const),
  ),
);

function formatText(
  translate: OverlayPresetTranslate,
  key: string,
  fallback: string,
  params?: Record<string, string | number>,
): string {
  const raw = translate(key, fallback, params);
  const resolved = typeof raw === 'string' && raw.trim() ? raw : fallback;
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

function firstNoteLine(config: FgaConfig | null): string {
  if (!config || typeof config.autoskill_notes !== 'string') return '';
  const line = config.autoskill_notes
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find((part) => part.length > 0);
  return line ? truncateText(line, 64) : '';
}

function formatPartyLabel(
  config: FgaConfig | null,
  translate: OverlayPresetTranslate,
): string {
  if (!config || typeof config.autoskill_party !== 'string') return '';
  const raw = config.autoskill_party.trim();
  if (!raw || raw === '-1') return '';
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 14) return '';
  return formatText(translate, 'partyNumber', 'Party {{number}}', { number: parsed + 1 });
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

interface ParsedOverride {
  server?: string;
  launcher?: Record<string, unknown>;
  battleConfig?: FgaConfig;
  startGamePackage?: string;
}

function parseSnapshot(pipelineOverride: string, entry: string): ParsedOverride {
  try {
    const parsed: unknown = JSON.parse(pipelineOverride);
    const node = Array.isArray(parsed)
      ? (parsed[0] as Record<string, unknown> | undefined)?.[entry]
      : (parsed as Record<string, unknown> | null)?.[entry];
    if (!node || typeof node !== 'object') return {};
    const record = node as Record<string, unknown>;
    if (entry === 'FGAA_StartGame') {
      const pkg = typeof record.package === 'string' ? record.package.trim() : '';
      return {
        startGamePackage: pkg || undefined,
        server: pkg ? PACKAGE_TO_SERVER[pkg] : undefined,
      };
    }
    const param = record.custom_action_param;
    if (!param || typeof param !== 'object') return {};
    const p = param as Record<string, unknown>;
    return {
      server: typeof p.server === 'string' ? (normalizeFgaServerName(p.server) ?? undefined) : undefined,
      launcher:
        p.launcher && typeof p.launcher === 'object' && !Array.isArray(p.launcher)
          ? (p.launcher as Record<string, unknown>)
          : undefined,
      battleConfig:
        p.battleConfig && typeof p.battleConfig === 'object' && !Array.isArray(p.battleConfig)
          ? (p.battleConfig as FgaConfig)
          : undefined,
    };
  } catch {
    return {};
  }
}

function resolveCatalogEntryForConfig(
  battleConfig: FgaConfig | null,
  catalog?: NavigationCatalogSnapshot | null,
): NavCatalogEntry | null {
  if (!battleConfig || !catalog) return null;
  const chaldea = readChaldeaConfig(battleConfig);
  if (chaldea.kind !== 'ready' || !chaldea.value.region || !chaldea.value.quest?.phase) {
    return null;
  }
  const qk = formatQuestKey(chaldea.value.region, chaldea.value.quest.id, chaldea.value.quest.phase);
  return catalog.entries.find((e) => e.questKey.toUpperCase() === qk.toUpperCase()) ?? null;
}

function appendNavigationCatalogBadges(
  entry: NavCatalogEntry | null,
  catalogProvided: boolean,
  badgeList: string[],
  translate: OverlayPresetTranslate,
): void {
  if (!catalogProvided) return;
  if (!entry) {
    badgeList.push(formatText(translate, 'nav.badge.missing', 'Adapter missing'));
    return;
  }
  const badgeKind = resolveEntryPrimaryBadge(entry);
  switch (badgeKind) {
    case 'local_device_verified':
      badgeList.push(formatText(translate, 'nav.badge.localDeviceVerified', 'Device verified'));
      break;
    case 'author_reported_device':
      badgeList.push(formatText(translate, 'nav.badge.authorReportedDevice', 'Author tested'));
      break;
    case 'rules_replayed':
      badgeList.push(formatText(translate, 'nav.badge.rulesReplayed', 'Rules replayed'));
      break;
    case 'partial_start_only':
      badgeList.push(formatText(translate, 'nav.badge.partialStartOnly', 'Specific page only'));
      break;
    case 'expired':
      badgeList.push(formatText(translate, 'nav.badge.expired', 'Expired'));
      break;
    case 'incompatible':
      badgeList.push(formatText(translate, 'nav.badge.incompatible', 'Incompatible'));
      break;
    case 'candidate_only':
      badgeList.push(formatText(translate, 'nav.badge.candidateOnly', 'Candidate only'));
      break;
    default:
      if (!isEntryNavigable(entry)) {
        badgeList.push(formatText(translate, 'nav.badge.missing', 'Adapter missing'));
      }
      break;
  }
}

function resolveQuestSummary(
  battleConfig: FgaConfig | null,
  translate: OverlayPresetTranslate,
  resolveQuestName?: (region: string, questId: number) => string | null,
  catalogEntry?: NavCatalogEntry | null,
): string {
  if (catalogEntry?.name?.trim()) {
    return catalogEntry.name.trim();
  }
  if (!battleConfig) return '';
  const chaldea = readChaldeaConfig(battleConfig);
  if (chaldea.kind !== 'ready' || !chaldea.value.quest) return '';
  const { id, phase } = chaldea.value.quest;
  const resolvedName =
    chaldea.value.region && resolveQuestName
      ? resolveQuestName(chaldea.value.region, id)?.trim() || ''
      : '';
  if (resolvedName) {
    return phase != null ? `${resolvedName} · P${phase}` : resolvedName;
  }
  return phase != null
    ? formatText(translate, 'overlay.summaryQuestPhase', 'Quest #{{id}} · P{{phase}}', {
        id,
        phase,
      })
    : formatText(translate, 'overlay.summaryQuest', 'Quest #{{id}}', { id });
}

function buildPresetPresentation(
  source: Instance,
  task: SelectedTask,
  mode: string,
  taskLabel: string,
  parsed: ParsedOverride,
  translate: OverlayPresetTranslate,
  options?: CollectOverlayPresetsOptions,
): {
  label: string;
  subtitle?: string;
  server?: string;
  badges?: string[];
} {
  const server =
    parsed.server ??
    normalizeFgaServerName(source.resourceName) ??
    normalizeFgaServerName(options?.activeServer) ??
    undefined;
  const launcher = parsed.launcher ?? {};
  const badgeList: string[] = [];
  const subtitleParts: string[] = [];

  if (mode === 'Battle') {
    const configId =
      typeof launcher.battle_config === 'string' ? launcher.battle_config.trim() : '';
    const battleConfig: FgaConfig | null =
      (configId
        ? (options?.library?.entries.find((entry) => entry.id === configId)?.data ?? null)
        : null) ??
      parsed.battleConfig ??
      null;
    const battleConfigName =
      battleConfig && typeof battleConfig.autoskill_name === 'string'
        ? battleConfig.autoskill_name.trim()
        : configId;

    const primaryTitle = task.customName?.trim() || battleConfigName || taskLabel;
    const label = `${source.name} · ${primaryTitle}`;

    if (task.customName?.trim() && battleConfigName && battleConfigName !== task.customName.trim()) {
      subtitleParts.push(battleConfigName);
    }

    const cond = inspectConfigConditionalBattle(battleConfig);
    if (cond.status === 'ready' && cond.turnCount > 0) {
      badgeList.push(
        formatText(translate, 'overlay.badgeConditionalTurns', 'Cond. {{count}}T', {
          count: cond.turnCount,
        }),
      );
    }
    if (cond.status === 'ready' && cond.hasCardPick) {
      badgeList.push(formatText(translate, 'overlay.badgeCardPick', 'Card pick'));
    }

    const navCatalogEntry = resolveCatalogEntryForConfig(battleConfig, options?.navigationCatalog);
    const questSummary = resolveQuestSummary(
      battleConfig,
      translate,
      options?.resolveQuestName,
      navCatalogEntry,
    );
    if (launcher.navigate_quest === true) {
      badgeList.push(formatText(translate, 'overlay.badgeNavigateQuest', 'Locate quest'));
      appendNavigationCatalogBadges(
        navCatalogEntry,
        Boolean(options?.navigationCatalog),
        badgeList,
        translate,
      );
      if (questSummary) subtitleParts.push(questSummary);
    }

    const refillResource =
      typeof launcher.refill_resource === 'string' ? launcher.refill_resource : 'none';
    if (refillResource && refillResource !== 'none') {
      const refillLabel = formatText(translate, `tasks.refill.${refillResource}`, refillResource);
      const refillCount = Number(launcher.refill_count ?? 0);
      const refillText = refillCount > 0 ? `${refillLabel} ×${refillCount}` : refillLabel;
      subtitleParts.push(refillText);
      badgeList.push(refillText);
    } else if (launcher.wait_for_ap_regeneration === true) {
      const waitText = formatText(translate, 'overlay.badgeWaitAp', 'Wait AP');
      subtitleParts.push(waitText);
      badgeList.push(waitText);
    }

    if (launcher.should_limit_runs === true) {
      const runsText = formatText(translate, 'overlay.badgeLimitRuns', '{{count}} runs', {
        count: Number(launcher.limit_runs ?? 1),
      });
      subtitleParts.push(runsText);
      badgeList.push(runsText);
    }
    if (launcher.should_limit_mats === true) {
      const matsText = formatText(translate, 'overlay.badgeLimitMats', '{{count}} mats', {
        count: Number(launcher.limit_mats ?? 1),
      });
      subtitleParts.push(matsText);
      badgeList.push(matsText);
    }
    if (launcher.should_limit_ces === true) {
      const cesText = formatText(translate, 'overlay.badgeLimitCes', '{{count}} CEs', {
        count: Number(launcher.limit_ces ?? 1),
      });
      subtitleParts.push(cesText);
      badgeList.push(cesText);
    }

    if (subtitleParts.length === 0) {
      const note = firstNoteLine(battleConfig);
      if (note) subtitleParts.push(note);
      else if (questSummary) subtitleParts.push(questSummary);
      else {
        const party = formatPartyLabel(battleConfig, translate);
        if (party) subtitleParts.push(`${taskLabel} · ${party}`);
        else subtitleParts.push(taskLabel);
      }
    }

    return {
      label,
      subtitle: subtitleParts.length > 0 ? truncateText(subtitleParts.join(' · '), 160) : undefined,
      server,
      badges: dedupeBadges(badgeList),
    };
  }

  const label = `${source.name} · ${taskLabel}`;

  if (mode === 'FP') {
    if (launcher.should_fp_limit === true) {
      const limitText = formatText(translate, 'overlay.badgeLimitFp', '{{count}} rolls', {
        count: Number(launcher.fp_limit ?? 1),
      });
      subtitleParts.push(limitText);
      badgeList.push(limitText);
    } else {
      subtitleParts.push(formatText(translate, 'overlay.summaryUnlimited', 'Unlimited'));
    }
  } else if (mode === 'Lottery') {
    if (launcher.receive_embers_when_gift_box_full === true) {
      badgeList.push(formatText(translate, 'overlay.badgeReceiveEmbers', 'Embers'));
      subtitleParts.push(
        formatText(
          translate,
          'overlay.summaryEmbers',
          'Gold embers ≤{{set}} · Total ≤{{total}}',
          {
            set: Number(launcher.max_gold_ember_set_size ?? 1),
            total: Number(launcher.max_gold_ember_total_count ?? 100),
          },
        ),
      );
    } else {
      subtitleParts.push(
        formatText(translate, 'overlay.modeDesc.Lottery', 'Auto-roll event lottery boxes'),
      );
    }
  } else if (mode === 'PresentBox') {
    subtitleParts.push(
      formatText(
        translate,
        'overlay.summaryEmbers',
        'Gold embers ≤{{set}} · Total ≤{{total}}',
        {
          set: Number(launcher.max_gold_ember_set_size ?? 1),
          total: Number(launcher.max_gold_ember_total_count ?? 100),
        },
      ),
    );
  } else if (mode === 'CEBomb') {
    const rarityText = formatText(translate, 'tasks.ceRarity', '{{rarity}}★ CEs', {
      rarity: Number(launcher.ce_bomb_target_rarity ?? 1),
    });
    subtitleParts.push(rarityText);
    badgeList.push(rarityText);
  } else if (mode === 'ServantLevel') {
    if (launcher.level_perform_servant_ascension === true) {
      badgeList.push(formatText(translate, 'overlay.badgeAscension', 'Auto ascend'));
    } else if (launcher.level_redirect_servant_ascension === true) {
      badgeList.push(formatText(translate, 'overlay.badgeRedirectAscension', 'Go to ascend'));
    }
    if (launcher.level_redirect_servant_grail === true) {
      badgeList.push(formatText(translate, 'overlay.badgeRedirectGrail', 'Go to grail'));
    }
    subtitleParts.push(
      badgeList.length > 0
        ? badgeList.join(' · ')
        : formatText(translate, 'overlay.modeDesc.ServantLevel', 'Level up Servants automatically'),
    );
  } else if (mode === 'SupportImageMaker') {
    subtitleParts.push(
      formatText(
        translate,
        'overlay.modeDesc.SupportImageMaker',
        'Capture support recognition templates',
      ),
    );
  } else if (mode === 'Navigate') {
    const navCatalogEntry = resolveCatalogEntryForConfig(
      parsed.battleConfig ?? null,
      options?.navigationCatalog,
    );
    const questSummary = resolveQuestSummary(
      parsed.battleConfig ?? null,
      translate,
      options?.resolveQuestName,
      navCatalogEntry,
    );
    if (questSummary) subtitleParts.push(questSummary);
    badgeList.push(formatText(translate, 'overlay.badgeNavigateQuest', 'Locate quest'));
    appendNavigationCatalogBadges(
      navCatalogEntry,
      Boolean(options?.navigationCatalog),
      badgeList,
      translate,
    );
  } else if (mode === 'StartGame') {
    if (parsed.startGamePackage) subtitleParts.push(parsed.startGamePackage);
  }

  return {
    label,
    subtitle: subtitleParts.length > 0 ? truncateText(subtitleParts.join(' · '), 160) : undefined,
    server,
    badges: dedupeBadges(badgeList),
  };
}

/** Saved task identity and execution connection are intentionally independent on Android. */
export function collectOverlayPresetsWithReport(
  instances: readonly Instance[],
  ownerId: string | null,
  project: ProjectInterface | null | undefined,
  snapshot: (task: SelectedTask, project: ProjectInterface, resourceName?: string) => string,
  translate: OverlayPresetTranslate,
  options?: CollectOverlayPresetsOptions,
): OverlayPresetCollectionReport {
  const emptyReport: OverlayPresetCollectionReport = {
    presets: [],
    publishedCount: 0,
    skippedOversizedCount: 0,
    skippedBudgetCount: 0,
    skippedCountLimitCount: 0,
    skippedInvalidCount: 0,
    totalPipelineBytes: 0,
    warnings: [],
  };
  if (
    project?.name !== 'FGAA' ||
    !ownerId ||
    ownerId.length > 80 ||
    !instances.some((item) => item.id === ownerId)
  ) {
    return emptyReport;
  }

  const maxPresets = Math.max(
    1,
    Math.min(MAX_OVERLAY_PRESETS, options?.maxPresets ?? MAX_OVERLAY_PRESETS),
  );
  const maxSinglePipelineBytes = Math.max(
    1,
    Math.min(
      MAX_SINGLE_OVERLAY_PRESET_BYTES,
      options?.maxSinglePipelineBytes ?? MAX_SINGLE_OVERLAY_PRESET_BYTES,
    ),
  );
  const maxTotalPipelineBytes = Math.max(
    1,
    Math.min(
      MAX_TOTAL_OVERLAY_PRESET_BYTES,
      options?.maxTotalPipelineBytes ?? MAX_TOTAL_OVERLAY_PRESET_BYTES,
    ),
  );

  const presets: OverlayPreset[] = [];
  const seenIds = new Set<string>();
  const warnings: string[] = [];
  const pushWarning = (message: string) => {
    if (warnings.length < MAX_PRESET_WARNINGS) {
      warnings.push(message);
    }
  };

  let skippedOversizedCount = 0;
  let skippedBudgetCount = 0;
  let skippedCountLimitCount = 0;
  let skippedInvalidCount = 0;
  let totalPipelineBytes = 0;

  for (const source of instances) {
    for (const task of source.selectedTasks) {
      const definition = project.task.find((item) => item.name === task.taskName);
      if (!definition || !task.taskName.startsWith('FGAA.')) continue;

      const id = `${source.id}/${task.id}`;
      if (!id || id.length > 240 || seenIds.has(id)) {
        skippedInvalidCount += 1;
        continue;
      }

      if (presets.length >= maxPresets) {
        skippedCountLimitCount += 1;
        continue;
      }

      let pipelineOverride: string;
      try {
        pipelineOverride = snapshot(task, project, source.resourceName);
      } catch (error) {
        skippedInvalidCount += 1;
        const reason = error instanceof Error ? error.message : String(error);
        pushWarning(`Skipped preset ${id}: ${reason}`);
        continue;
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(pipelineOverride);
      } catch {
        skippedInvalidCount += 1;
        continue;
      }
      if (parsedJson === null || typeof parsedJson !== 'object') {
        skippedInvalidCount += 1;
        continue;
      }

      const bytes = utf8ByteLength(pipelineOverride);
      if (bytes > maxSinglePipelineBytes) {
        skippedOversizedCount += 1;
        pushWarning(`Skipped oversized preset ${id} (${bytes} B > ${maxSinglePipelineBytes} B)`);
        continue;
      }
      if (totalPipelineBytes + bytes > maxTotalPipelineBytes) {
        skippedBudgetCount += 1;
        continue;
      }

      const mode = task.taskName.slice('FGAA.'.length);
      const taskLabel =
        task.customName ||
        translate((definition.label || task.taskName).replace(/^\$/, ''), task.taskName);
      const parsed = parseSnapshot(pipelineOverride, definition.entry);
      const presentation = buildPresetPresentation(
        source,
        task,
        mode,
        taskLabel,
        parsed,
        translate,
        options,
      );

      const safeLabel = truncateText(presentation.label || taskLabel || id, 1000, 1000);
      if (!safeLabel) {
        skippedInvalidCount += 1;
        continue;
      }
      const selectedTaskId =
        source.id === ownerId && task.id.length > 0 && task.id.length <= 80 ? task.id : null;

      const preset: OverlayPreset = {
        id,
        label: safeLabel,
        mode,
        instanceId: ownerId,
        entry: definition.entry,
        pipelineOverride,
        // Runtime row mappings belong to the connection's instance. Do not mark
        // an unrelated row there when another configuration supplies the task.
        selectedTaskId,
      };
      if (presentation.subtitle) preset.subtitle = truncateText(presentation.subtitle, 1000, 1000);
      if (presentation.server) preset.server = presentation.server;
      if (presentation.badges) preset.badges = presentation.badges;

      seenIds.add(id);
      totalPipelineBytes += bytes;
      presets.push(preset);
    }
  }

  if (skippedBudgetCount > 0) {
    pushWarning(
      `Skipped ${skippedBudgetCount} saved preset(s) due to total pipeline byte budget (${maxTotalPipelineBytes} B)`,
    );
  }
  if (skippedCountLimitCount > 0) {
    pushWarning(
      `Skipped ${skippedCountLimitCount} saved preset(s) due to preset count limit (${maxPresets})`,
    );
  }

  return {
    presets,
    publishedCount: presets.length,
    skippedOversizedCount,
    skippedBudgetCount,
    skippedCountLimitCount,
    skippedInvalidCount,
    totalPipelineBytes,
    warnings,
  };
}

/** Saved task identity and execution connection are intentionally independent on Android. */
export function collectOverlayPresets(
  instances: readonly Instance[],
  ownerId: string | null,
  project: ProjectInterface | null | undefined,
  snapshot: (task: SelectedTask, project: ProjectInterface, resourceName?: string) => string,
  translate: OverlayPresetTranslate,
  options?: CollectOverlayPresetsOptions,
): OverlayPreset[] {
  return collectOverlayPresetsWithReport(
    instances,
    ownerId,
    project,
    snapshot,
    translate,
    options,
  ).presets;
}
