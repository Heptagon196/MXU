/**
 * Startup scheduling flags enabling reproducible 4-way benchmark comparisons (Section 3 & C5):
 *   - chaldeaPreload: 'immediate' | 'idle' | 'on-demand'
 *   - maaPreload:     'defer' | 'eager'
 */
export type ChaldeaPreloadMode = 'immediate' | 'idle' | 'on-demand';
export type MaaPreloadMode = 'defer' | 'eager';

export interface StartupScheduleConfig {
  chaldeaPreload: ChaldeaPreloadMode;
  maaPreload: MaaPreloadMode;
}

const STORAGE_KEY = 'fgaa.startup.config.v1';

function parseChaldeaMode(value: unknown): ChaldeaPreloadMode | null {
  return value === 'immediate' || value === 'idle' || value === 'on-demand' ? value : null;
}

function parseMaaMode(value: unknown): MaaPreloadMode | null {
  return value === 'defer' || value === 'eager' ? value : null;
}

export function resolveStartupScheduleConfig(initialPage: string): StartupScheduleConfig {
  const defaultChaldea: ChaldeaPreloadMode = initialPage === 'chaldea' ? 'immediate' : 'idle';
  const defaultMaa: MaaPreloadMode = 'defer';

  if (typeof window === 'undefined') {
    return { chaldeaPreload: defaultChaldea, maaPreload: defaultMaa };
  }

  let chaldeaPreload: ChaldeaPreloadMode = defaultChaldea;
  let maaPreload: MaaPreloadMode = defaultMaa;

  try {
    const raw = window.localStorage?.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      chaldeaPreload = parseChaldeaMode(parsed.chaldeaPreload) ?? chaldeaPreload;
      maaPreload = parseMaaMode(parsed.maaPreload) ?? maaPreload;
    }
  } catch {
    // Ignore malformed local overrides.
  }

  try {
    const params = new URLSearchParams(window.location.search);
    chaldeaPreload = parseChaldeaMode(params.get('chaldeaPreload')) ?? chaldeaPreload;
    maaPreload = parseMaaMode(params.get('maaPreload')) ?? maaPreload;
  } catch {
    // Ignore URL parsing errors in non-browser test environments.
  }

  const winOverride = (window as unknown as Record<string, unknown>).__FGAA_STARTUP_CONFIG__;
  if (winOverride && typeof winOverride === 'object') {
    const rec = winOverride as Record<string, unknown>;
    chaldeaPreload = parseChaldeaMode(rec.chaldeaPreload) ?? chaldeaPreload;
    maaPreload = parseMaaMode(rec.maaPreload) ?? maaPreload;
  }

  return { chaldeaPreload, maaPreload };
}
