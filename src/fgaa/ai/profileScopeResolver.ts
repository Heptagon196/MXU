import { chaldeaRegionForFga } from '../chaldeaConfig';
import type { AiRegion, ProfileScope } from './types';

export type GameRegion = AiRegion;

export interface InstanceLikeForScope {
  id: string;
  name?: string;
  resourceId?: string;
  resourceName?: string;
  tasks?: Array<{
    enabled?: boolean;
    optionValues?: Record<string, { type?: string; caseName?: string; value?: unknown } | undefined>;
  }>;
}

const REGION_DISPLAY_LABELS: Record<GameRegion, string> = {
  CN: '国服',
  JP: '日服',
  NA: '美服',
  TW: '台服',
  KR: '韩服',
};

export const ALL_GAME_REGIONS: readonly GameRegion[] = ['CN', 'JP', 'NA', 'TW', 'KR'] as const;

export function normalizeGameRegion(raw: string | null | undefined): GameRegion | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const fromFga = chaldeaRegionForFga(trimmed);
  if (fromFga) {
    return fromFga.toUpperCase() as GameRegion;
  }

  const upper = trimmed.toUpperCase();
  if (upper === 'CN' || upper === 'JP' || upper === 'NA' || upper === 'TW' || upper === 'KR') {
    return upper;
  }
  if (upper === 'EN' || upper === 'US') return 'NA';
  if (/日服|\bJP\b/i.test(trimmed)) return 'JP';
  if (/美服|国际服|\bNA\b|\bEN\b/i.test(trimmed)) return 'NA';
  if (/台服|繁中|\bTW\b/i.test(trimmed)) return 'TW';
  if (/韩服|\bKR\b/i.test(trimmed)) return 'KR';
  if (/国服|简中|B服|bilibili|\bCN\b/i.test(trimmed)) return 'CN';
  return null;
}

/**
 * Resolve the active FGO region from an MXU instance's FGAA task options
 * (`*_server` select caseName mapped via `chaldeaRegionForFga`), falling back
 * to explicit region cues in resource/instance metadata.
 */
export function resolveGameRegionFromInstance(
  instance: InstanceLikeForScope | null | undefined,
  fallbackRegion: GameRegion = 'CN',
): GameRegion {
  if (!instance) return fallbackRegion;

  const tasks = instance.tasks ?? [];
  const orderedTasks = [
    ...tasks.filter((t) => t.enabled !== false),
    ...tasks.filter((t) => t.enabled === false),
  ];

  for (const task of orderedTasks) {
    const opts = task.optionValues;
    if (!opts) continue;
    for (const [key, val] of Object.entries(opts)) {
      if (!val) continue;
      if (key === 'server' || key.endsWith('_server') || key.endsWith(':server')) {
        const candidate =
          typeof val.caseName === 'string'
            ? val.caseName
            : typeof val.value === 'string'
              ? val.value
              : '';
        const mapped = normalizeGameRegion(candidate);
        if (mapped) return mapped;
      }
    }
  }

  for (const hint of [instance.resourceName, instance.resourceId, instance.name]) {
    const mapped = normalizeGameRegion(hint);
    if (mapped) return mapped;
  }

  return fallbackRegion;
}

export function resolveActiveProfileScope(params: {
  instances: InstanceLikeForScope[];
  activeInstanceId?: string | null;
  overrideRegion?: GameRegion | null;
  fallbackRegion?: GameRegion;
}): {
  scope: ProfileScope;
  detectedRegion: GameRegion;
  instanceLabel: string;
} {
  const active =
    (params.activeInstanceId
      ? params.instances.find((i) => i.id === params.activeInstanceId)
      : undefined) ?? params.instances[0];

  const detectedRegion = resolveGameRegionFromInstance(active, params.fallbackRegion ?? 'CN');
  const region = params.overrideRegion ?? detectedRegion;
  const profileId = active?.id || 'default';
  return {
    scope: { profileId, region },
    detectedRegion,
    instanceLabel: active?.name || '默认档案',
  };
}

const WEEKDAY_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;

export interface FormattedLocalTime {
  dateStr: string;
  timeStr: string;
  dateTimeStr: string;
  weekdayIndex: number;
  weekdayLabel: string;
  timeZone: string;
  utcOffset: string;
  isoString: string;
}

export function formatLocalDateTimeWithSeconds(nowDate?: Date | string): FormattedLocalTime {
  const dateObj =
    nowDate instanceof Date
      ? nowDate
      : typeof nowDate === 'string'
        ? new Date(nowDate)
        : new Date();
  const safeDate = Number.isNaN(dateObj.getTime()) ? new Date() : dateObj;
  const yyyy = safeDate.getFullYear();
  const mm = String(safeDate.getMonth() + 1).padStart(2, '0');
  const dd = String(safeDate.getDate()).padStart(2, '0');
  const hh = String(safeDate.getHours()).padStart(2, '0');
  const mi = String(safeDate.getMinutes()).padStart(2, '0');
  const ss = String(safeDate.getSeconds()).padStart(2, '0');
  const weekdayIndex = safeDate.getDay();
  const weekdayLabel = WEEKDAY_LABELS[weekdayIndex] ?? '周日';

  const offsetMinutes = -safeDate.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const absMinutes = Math.abs(offsetMinutes);
  const offH = String(Math.floor(absMinutes / 60)).padStart(2, '0');
  const offM = String(absMinutes % 60).padStart(2, '0');
  const utcOffset = `UTC${sign}${offH}:${offM}`;

  let timeZone = 'Local';
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz) timeZone = tz;
  } catch {
    // Fallback to Local
  }

  const dateStr = `${yyyy}-${mm}-${dd}`;
  const timeStr = `${hh}:${mi}:${ss}`;
  return {
    dateStr,
    timeStr,
    dateTimeStr: `${dateStr} ${timeStr}`,
    weekdayIndex,
    weekdayLabel,
    timeZone,
    utcOffset,
    isoString: safeDate.toISOString(),
  };
}

/**
 * Build an exact per-turn timestamp snippet (accurate to HH:mm:ss) injected on every user turn.
 */
export function buildPerTurnTimeContext(nowDate?: Date | string): string {
  const t = formatLocalDateTimeWithSeconds(nowDate);
  return `当前精确时间：${t.dateTimeStr}（${t.weekdayLabel}，weekday=${t.weekdayIndex}，时区=${t.timeZone} ${t.utcOffset}）。`;
}

/**
 * Build non-private game environment context injected into AI system prompts.
 * Intentionally excludes `profileId`, device serials, instance names, and account inventory.
 */
export function buildNonPrivateEnvironmentContext(
  region: GameRegion,
  nowDate?: Date | string,
): string {
  const t = formatLocalDateTimeWithSeconds(nowDate);
  const label = REGION_DISPLAY_LABELS[region] ?? region;
  return `环境上下文（非隐私）：区服=${region}（${label}），当前时间=${t.dateTimeStr}（${t.weekdayLabel},w=${t.weekdayIndex},${t.timeZone} ${t.utcOffset}）。不含账号标识。`;
}
