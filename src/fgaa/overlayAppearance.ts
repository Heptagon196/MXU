import i18n, { type SupportedLanguage } from '@/i18n';
import {
  getAccentTheme,
  getCurrentAccent,
  getCurrentMode,
  getModeTheme,
  hasAppliedTheme,
  type AccentColor,
  type ThemeMode,
} from '@/themes';
import { textOnFill } from '@/themes/contrast';
import { normalizeHex } from '@/utils/color';
import { normalizeFgaaLocale } from './i18n';

export const OVERLAY_SERVER_KEYS = [
  'Cn',
  'Tw',
  'Jp',
  'Jp BFGO',
  'En',
  'En BFGO',
  'Kr',
] as const;
export type OverlayServerKey = (typeof OVERLAY_SERVER_KEYS)[number];

export const OVERLAY_MODE_KEYS = [
  'Battle',
  'FP',
  'Lottery',
  'PresentBox',
  'CEBomb',
  'ServantLevel',
  'SupportImageMaker',
  'Navigate',
  'StartGame',
] as const;
export type OverlayModeKey = (typeof OVERLAY_MODE_KEYS)[number];

export const OVERLAY_STOP_REASON_KEYS = [
  'inventory_full',
  'present_box_full',
  'no_suitable_ce',
  'support_images_not_found',
  'support_not_found',
  'no_servant_selected',
  'embers_or_qp_exhausted',
  'ascension_required',
  'ascension_unavailable',
  'grail_required',
  'qp_exhausted',
  'servant_deselected',
  'skill_upgrade_no_progress',
  'withdraw_disabled',
  'ap_exhausted',
  'manual_support_required',
  'preferred_support_missing',
  'script_paused',
  'command_spells_exhausted',
  'skill_command_invalid',
  'card_priority_invalid',
  'execution_error',
  'agent_busy',
  'conditional_battle_paused',
  'server_maintenance',
  'navigation_resource_missing',
  'capture_lost',
  'attention',
  'error',
] as const;
export type OverlayStopReasonKey = (typeof OVERLAY_STOP_REASON_KEYS)[number];

export interface OverlayAppearanceColors {
  bgPrimary: string;
  bgSecondary: string;
  bgTertiary: string;
  bgHover: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  border: string;
  accent: string;
  onAccent: string;
  error: string;
  warning: string;
  success: string;
}

export interface OverlayAppearanceStrings {
  modeTitle: string;
  presetsTab: string;
  currentPageTab: string;
  start: string;
  cancel: string;
  close: string;
  retry: string;
  openApp: string;
  detecting: string;
  detectPage: string;
  cancelDetection: string;
  manualChoose: string;
  chooseConfig: string;
  otherFunctions: string;
  resetLimits: string;
  serverLabel: string;
  autoDetectedServer: string;
  noPresets: string;
  noMatchingConfig: string;
  detectionConfirm: string;
  startFailedTitle: string;
  configChanged: string;
  launchFailedDetail: string;
  detectionFailed: string;
  invalidNumber: string;
  pause: string;
  resume: string;
  pausePending: string;
  stop: string;
  stopAfterRun: string;
  cancelStopAfterRun: string;
  stopAfterRunArmed: string;
  runsLabel: string;
  refillsLabel: string;
  ceDropsLabel: string;
  remoteConnected: string;
  remoteRoleObserver: string;
  remoteRoleTuner: string;
  remoteRoleOperator: string;
  remoteDisconnectDesc: string;
  searchPlaceholder: string;
  noSearchResults: string;
  quickLaunch: string;
  battleConfigs: string;
  utilityModes: string;
  recentTag: string;
  lastStopNotice: string;
  backToLauncher: string;
  detectedPrefix: string;
  rescanPage: string;
  noExtraOptionsHint: string;
  decreaseField: string;
  increaseField: string;
  clearSearch: string;
  detectedFallback: string;
  unsupportedMode: string;
  serverMismatchTitle: string;
  serverMismatchWarning: string;
  sqConfirmTitle: string;
  sqConfirmWarning: string;
  startWithRuns: string;
  stopAfterRunPending: string;
  noBattleConfigsHint: string;
  stopReasons: Record<OverlayStopReasonKey, string>;
  servers: Record<OverlayServerKey, string>;
  modes: Record<OverlayModeKey, string>;
}

export interface OverlayAppearance {
  dark: boolean;
  language: SupportedLanguage;
  colors: OverlayAppearanceColors;
  strings: OverlayAppearanceStrings;
}

export interface BuildOverlayAppearanceOptions {
  mode?: ThemeMode;
  accent?: AccentColor;
  language?: string | null;
  style?: Pick<CSSStyleDeclaration, 'getPropertyValue'> | null;
  translate?: (key: string, defaultValue: string) => string;
}

const FIXED_SEMANTIC_FALLBACKS = {
  error: '#ef4444',
  warning: '#f59e0b',
} as const;

const DEFAULT_OVERLAY_STRINGS: OverlayAppearanceStrings = {
  modeTitle: 'Start automation',
  presetsTab: 'Saved tasks',
  currentPageTab: 'Current page',
  start: 'Start',
  cancel: 'Cancel',
  close: 'Close',
  retry: 'Retry',
  openApp: 'Open FGAA',
  detecting: 'Recognizing page…',
  detectPage: 'Recognize page',
  cancelDetection: 'Cancel recognition',
  manualChoose: 'Choose manually',
  chooseConfig: 'Choose configuration',
  otherFunctions: 'Other functions',
  resetLimits: 'Reset limits',
  serverLabel: 'Game server',
  autoDetectedServer: 'Auto-detected',
  noPresets: 'Connect on the FGAA home page and configure a task first.',
  noMatchingConfig:
    'No matching configuration is available for this server. Add a battle configuration in FGAA first.',
  detectionConfirm:
    'Check the game page and these options before starting. Battle may be suggested when no other page is recognized.',
  startFailedTitle: 'Could not start task',
  configChanged:
    'The task or connection has changed. Select it again to use the latest settings.',
  launchFailedDetail:
    'The task could not start. Check the connection and task status on the FGAA home page, then try again.',
  detectionFailed:
    'The page could not be recognized. Check the game and screen capture, then try again.',
  invalidNumber: 'Enter a whole number from %1$d to %2$d.',
  pause: 'Pause',
  resume: 'Resume',
  pausePending: 'Waiting…',
  stop: 'Stop',
  stopAfterRun: 'Stop after run',
  cancelStopAfterRun: 'Cancel stop after run',
  stopAfterRunArmed: 'Stop after run',
  runsLabel: 'Runs',
  refillsLabel: 'Refills',
  ceDropsLabel: 'CEs',
  remoteConnected: 'PC Connected',
  remoteRoleObserver: 'Observer',
  remoteRoleTuner: 'Tuner',
  remoteRoleOperator: 'Operator',
  remoteDisconnectDesc: 'Tap to disconnect remote session and take over locally',
  searchPlaceholder: 'Search configurations…',
  noSearchResults: 'No matching configurations',
  quickLaunch: 'Quick launch',
  battleConfigs: 'Battle configs',
  utilityModes: 'Utilities',
  recentTag: 'Recent',
  lastStopNotice: 'Last stopped',
  backToLauncher: 'Back',
  detectedPrefix: 'Detected',
  rescanPage: 'Re-scan',
  noExtraOptionsHint: 'No extra options needed. Tap Start to run.',
  decreaseField: 'Decrease %1$s',
  increaseField: 'Increase %1$s',
  clearSearch: 'Clear search',
  detectedFallback: 'Suggested: Battle',
  unsupportedMode: 'Detected page is not supported for overlay launch',
  serverMismatchTitle: 'Server mismatch',
  serverMismatchWarning:
    'This saved task targets %1$s, but %2$s is currently in the foreground.',
  sqConfirmTitle: 'Confirm Saint Quartz refill',
  sqConfirmWarning: 'This launch will spend Saint Quartz to refill AP. Continue?',
  startWithRuns: 'Start · %1$d runs',
  stopAfterRunPending: 'Applying stop-after-run…',
  noBattleConfigsHint:
    'No battle configurations for this server. Create one in FGAA or pick another utility.',
  stopReasons: {
    inventory_full: 'Inventory full',
    present_box_full: 'Present box full',
    no_suitable_ce: 'No suitable CE found',
    support_images_not_found: 'Support images missing',
    support_not_found: 'Matching support not found',
    no_servant_selected: 'No Servant selected',
    embers_or_qp_exhausted: 'Out of embers or QP',
    ascension_required: 'Ascension required',
    ascension_unavailable: 'Ascension unavailable',
    grail_required: 'Palingenesis required',
    qp_exhausted: 'Out of QP',
    servant_deselected: 'Servant deselected',
    skill_upgrade_no_progress: 'Skill upgrade stalled',
    withdraw_disabled: 'Defeated (withdraw disabled)',
    ap_exhausted: 'Out of AP',
    manual_support_required: 'Manual support selection needed',
    preferred_support_missing: 'Preferred support not found',
    script_paused: 'Paused for attention',
    command_spells_exhausted: 'Out of Command Spells',
    skill_command_invalid: 'Invalid skill command',
    card_priority_invalid: 'Invalid card priority',
    execution_error: 'Execution error',
    agent_busy: 'Automation busy',
    conditional_battle_paused: 'Conditional battle paused',
    server_maintenance: 'Server under maintenance',
    navigation_resource_missing: 'Navigation resources missing',
    capture_lost: 'Screen capture interrupted',
    attention: 'Requires attention',
    error: 'Stopped due to error',
  },
  servers: {
    Cn: 'Chinese',
    Tw: 'Taiwan',
    Jp: 'Japanese',
    'Jp BFGO': 'Japanese BFGO',
    En: 'English',
    'En BFGO': 'English BFGO',
    Kr: 'Korean',
  },
  modes: {
    Battle: 'Battle',
    FP: 'FP summon',
    Lottery: 'Lottery',
    PresentBox: 'Present box',
    CEBomb: 'CE bomb',
    ServantLevel: 'Servant leveling',
    SupportImageMaker: 'Support image maker',
    Navigate: 'Locate quest',
    StartGame: 'Start game',
  },
};

const RGB_FUNC_RE =
  /^rgba?\(\s*([0-9.]+%?)\s*[,\s]\s*([0-9.]+%?)\s*[,\s]\s*([0-9.]+%?)(?:\s*[,/]\s*([0-9.]+%?))?\s*\)$/i;

function parseRgbChannel(token: string): number | null {
  const isPercent = token.endsWith('%');
  const raw = Number.parseFloat(isPercent ? token.slice(0, -1) : token);
  if (!Number.isFinite(raw)) return null;
  const scaled = isPercent ? (raw / 100) * 255 : raw;
  return Math.max(0, Math.min(255, Math.round(scaled)));
}

function parseAlphaChannel(token: string): number | null {
  const isPercent = token.endsWith('%');
  const raw = Number.parseFloat(isPercent ? token.slice(0, -1) : token);
  if (!Number.isFinite(raw)) return null;
  return isPercent ? raw / 100 : raw;
}

/**
 * Resolves hex (`#RGB`, `#RRGGBB`, `#RGBA`, `#RRGGBBAA`) or CSS `rgb(...)` / `rgba(...)`
 * computed color strings into normalized lowercase `#rrggbb`.
 */
export function resolveCssColorToHex(
  value: string | null | undefined,
  fallback: string,
): string {
  const normalizedFallback = normalizeHex(fallback) ?? '#000000';
  if (!value) return normalizedFallback;
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === 'transparent') return normalizedFallback;

  const directHex = normalizeHex(trimmed);
  if (directHex) return directHex;

  if (/^#[0-9a-f]{8}$/i.test(trimmed)) {
    const alpha = Number.parseInt(trimmed.slice(7, 9), 16);
    if (alpha === 0) return normalizedFallback;
    return trimmed.slice(0, 7).toLowerCase();
  }
  if (/^#[0-9a-f]{4}$/i.test(trimmed)) {
    const alpha = Number.parseInt(trimmed[4] + trimmed[4], 16);
    if (alpha === 0) return normalizedFallback;
    const [, r, g, b] = trimmed.toLowerCase();
    return `#${r}${r}${g}${g}${b}${b}`;
  }

  const rgbMatch = RGB_FUNC_RE.exec(trimmed);
  if (rgbMatch) {
    if (rgbMatch[4] !== undefined) {
      const alpha = parseAlphaChannel(rgbMatch[4]);
      if (alpha !== null && alpha <= 0) return normalizedFallback;
    }
    const r = parseRgbChannel(rgbMatch[1]);
    const g = parseRgbChannel(rgbMatch[2]);
    const b = parseRgbChannel(rgbMatch[3]);
    if (r !== null && g !== null && b !== null) {
      return (
        '#' +
        [r, g, b]
          .map((channel) => channel.toString(16).padStart(2, '0'))
          .join('')
      );
    }
  }

  return normalizedFallback;
}

function readLiveCssVar(
  name: string,
  primaryStyle: Pick<CSSStyleDeclaration, 'getPropertyValue'> | null,
  inlineStyle: Pick<CSSStyleDeclaration, 'getPropertyValue'> | null,
): string {
  const computed = primaryStyle?.getPropertyValue(name)?.trim() ?? '';
  if (computed) return computed;
  return inlineStyle?.getPropertyValue(name)?.trim() ?? '';
}

export function resolveOverlayColors(
  options?: Pick<BuildOverlayAppearanceOptions, 'mode' | 'accent' | 'style'>,
): { dark: boolean; colors: OverlayAppearanceColors } {
  const mode: ThemeMode =
    options?.mode ??
    (hasAppliedTheme()
      ? getCurrentMode()
      : typeof document !== 'undefined' &&
          document.documentElement?.classList?.contains('dark')
        ? 'dark'
        : getCurrentMode());
  const accent: AccentColor = options?.accent ?? getCurrentAccent();

  const modeTheme = getModeTheme(mode) ?? getModeTheme('light')!;
  const accentTheme = getAccentTheme(accent) ?? getAccentTheme('deepsea')!;

  const useLiveDomStyles =
    options?.style === undefined &&
    options?.mode === undefined &&
    options?.accent === undefined;

  const inlineStyle =
    useLiveDomStyles && typeof document !== 'undefined' && document.documentElement
      ? document.documentElement.style
      : null;
  const primaryStyle =
    options?.style !== undefined
      ? options.style
      : useLiveDomStyles &&
          typeof window !== 'undefined' &&
          typeof window.getComputedStyle === 'function' &&
          typeof document !== 'undefined' &&
          document.documentElement
        ? window.getComputedStyle(document.documentElement)
        : null;

  const pick = (cssVar: string, fallback: string) =>
    resolveCssColorToHex(readLiveCssVar(cssVar, primaryStyle, inlineStyle), fallback);

  const resolvedAccent = pick('--color-accent', accentTheme.default);
  const resolvedOnAccent = pick('--color-on-accent', textOnFill(resolvedAccent));

  return {
    dark: mode === 'dark',
    colors: {
      bgPrimary: pick('--color-bg-primary', modeTheme.bg.primary),
      bgSecondary: pick('--color-bg-secondary', modeTheme.bg.secondary),
      bgTertiary: pick('--color-bg-tertiary', modeTheme.bg.tertiary),
      bgHover: pick('--color-bg-hover', modeTheme.bg.hover),
      textPrimary: pick('--color-text-primary', modeTheme.text.primary),
      textSecondary: pick('--color-text-secondary', modeTheme.text.secondary),
      textMuted: pick('--color-text-muted', modeTheme.text.muted),
      border: pick('--color-border', modeTheme.border.default),
      accent: resolvedAccent,
      onAccent: resolvedOnAccent,
      error: pick('--color-error', FIXED_SEMANTIC_FALLBACKS.error),
      warning: pick('--color-warning', FIXED_SEMANTIC_FALLBACKS.warning),
      success: pick('--color-success', resolvedAccent),
    },
  };
}

export function buildOverlayAppearanceStrings(
  language: SupportedLanguage,
  translate?: (key: string, defaultValue: string) => string,
): OverlayAppearanceStrings {
  const resolve = (key: string, defaultValue: string): string => {
    const raw = translate
      ? translate(key, defaultValue)
      : i18n.t(key, { ns: 'fgaa', lng: language, defaultValue });
    const text = typeof raw === 'string' ? raw.trim() : '';
    return text.length > 0 && text !== key ? text : defaultValue;
  };

  const servers = Object.fromEntries(
    OVERLAY_SERVER_KEYS.map((server) => [
      server,
      resolve(`settings.options.${server}`, DEFAULT_OVERLAY_STRINGS.servers[server]),
    ]),
  ) as Record<OverlayServerKey, string>;

  const modes = Object.fromEntries(
    OVERLAY_MODE_KEYS.map((mode) => [
      mode,
      mode === 'StartGame'
        ? resolve('tasks.startGame', DEFAULT_OVERLAY_STRINGS.modes.StartGame)
        : resolve(`tasks.modes.${mode}`, DEFAULT_OVERLAY_STRINGS.modes[mode]),
    ]),
  ) as Record<OverlayModeKey, string>;

  const stopReasons = Object.fromEntries(
    OVERLAY_STOP_REASON_KEYS.map((code) => [
      code,
      resolve(`overlay.stopReasons.${code}`, DEFAULT_OVERLAY_STRINGS.stopReasons[code]),
    ]),
  ) as Record<OverlayStopReasonKey, string>;

  return {
    modeTitle: resolve('overlay.modeTitle', DEFAULT_OVERLAY_STRINGS.modeTitle),
    presetsTab: resolve('overlay.presetsTab', DEFAULT_OVERLAY_STRINGS.presetsTab),
    currentPageTab: resolve('overlay.currentPageTab', DEFAULT_OVERLAY_STRINGS.currentPageTab),
    start: resolve('overlay.start', DEFAULT_OVERLAY_STRINGS.start),
    cancel: resolve('overlay.cancel', DEFAULT_OVERLAY_STRINGS.cancel),
    close: resolve('overlay.close', DEFAULT_OVERLAY_STRINGS.close),
    retry: resolve('overlay.retry', DEFAULT_OVERLAY_STRINGS.retry),
    openApp: resolve('overlay.openApp', DEFAULT_OVERLAY_STRINGS.openApp),
    detecting: resolve('overlay.detecting', DEFAULT_OVERLAY_STRINGS.detecting),
    detectPage: resolve('overlay.detectPage', DEFAULT_OVERLAY_STRINGS.detectPage),
    cancelDetection: resolve('overlay.cancelDetection', DEFAULT_OVERLAY_STRINGS.cancelDetection),
    manualChoose: resolve('overlay.manualChoose', DEFAULT_OVERLAY_STRINGS.manualChoose),
    chooseConfig: resolve('overlay.chooseConfig', DEFAULT_OVERLAY_STRINGS.chooseConfig),
    otherFunctions: resolve('overlay.otherFunctions', DEFAULT_OVERLAY_STRINGS.otherFunctions),
    resetLimits: resolve('overlay.resetLimits', DEFAULT_OVERLAY_STRINGS.resetLimits),
    serverLabel: resolve('overlay.serverLabel', DEFAULT_OVERLAY_STRINGS.serverLabel),
    autoDetectedServer: resolve(
      'overlay.autoDetectedServer',
      DEFAULT_OVERLAY_STRINGS.autoDetectedServer,
    ),
    noPresets: resolve('overlay.noPresets', DEFAULT_OVERLAY_STRINGS.noPresets),
    noMatchingConfig: resolve('overlay.noMatchingConfig', DEFAULT_OVERLAY_STRINGS.noMatchingConfig),
    detectionConfirm: resolve('overlay.detectionConfirm', DEFAULT_OVERLAY_STRINGS.detectionConfirm),
    startFailedTitle: resolve('overlay.startFailedTitle', DEFAULT_OVERLAY_STRINGS.startFailedTitle),
    configChanged: resolve('overlay.configChanged', DEFAULT_OVERLAY_STRINGS.configChanged),
    launchFailedDetail: resolve(
      'overlay.launchFailedDetail',
      DEFAULT_OVERLAY_STRINGS.launchFailedDetail,
    ),
    detectionFailed: resolve('overlay.detectionFailed', DEFAULT_OVERLAY_STRINGS.detectionFailed),
    invalidNumber: resolve('overlay.invalidNumber', DEFAULT_OVERLAY_STRINGS.invalidNumber),
    pause: resolve('overlay.pause', DEFAULT_OVERLAY_STRINGS.pause),
    resume: resolve('overlay.resume', DEFAULT_OVERLAY_STRINGS.resume),
    pausePending: resolve('overlay.pausePending', DEFAULT_OVERLAY_STRINGS.pausePending),
    stop: resolve('overlay.stop', DEFAULT_OVERLAY_STRINGS.stop),
    stopAfterRun: resolve('overlay.stopAfterRun', DEFAULT_OVERLAY_STRINGS.stopAfterRun),
    cancelStopAfterRun: resolve(
      'overlay.cancelStopAfterRun',
      DEFAULT_OVERLAY_STRINGS.cancelStopAfterRun,
    ),
    stopAfterRunArmed: resolve(
      'overlay.stopAfterRunArmed',
      DEFAULT_OVERLAY_STRINGS.stopAfterRunArmed,
    ),
    runsLabel: resolve('overlay.runsLabel', DEFAULT_OVERLAY_STRINGS.runsLabel),
    refillsLabel: resolve('overlay.refillsLabel', DEFAULT_OVERLAY_STRINGS.refillsLabel),
    ceDropsLabel: resolve('overlay.ceDropsLabel', DEFAULT_OVERLAY_STRINGS.ceDropsLabel),
    remoteConnected: resolve('overlay.remoteConnected', DEFAULT_OVERLAY_STRINGS.remoteConnected),
    remoteRoleObserver: resolve(
      'overlay.remoteRoleObserver',
      DEFAULT_OVERLAY_STRINGS.remoteRoleObserver,
    ),
    remoteRoleTuner: resolve('overlay.remoteRoleTuner', DEFAULT_OVERLAY_STRINGS.remoteRoleTuner),
    remoteRoleOperator: resolve(
      'overlay.remoteRoleOperator',
      DEFAULT_OVERLAY_STRINGS.remoteRoleOperator,
    ),
    remoteDisconnectDesc: resolve(
      'overlay.remoteDisconnectDesc',
      DEFAULT_OVERLAY_STRINGS.remoteDisconnectDesc,
    ),
    searchPlaceholder: resolve(
      'overlay.searchPlaceholder',
      DEFAULT_OVERLAY_STRINGS.searchPlaceholder,
    ),
    noSearchResults: resolve('overlay.noSearchResults', DEFAULT_OVERLAY_STRINGS.noSearchResults),
    quickLaunch: resolve('overlay.quickLaunch', DEFAULT_OVERLAY_STRINGS.quickLaunch),
    battleConfigs: resolve('overlay.battleConfigs', DEFAULT_OVERLAY_STRINGS.battleConfigs),
    utilityModes: resolve('overlay.utilityModes', DEFAULT_OVERLAY_STRINGS.utilityModes),
    recentTag: resolve('overlay.recentTag', DEFAULT_OVERLAY_STRINGS.recentTag),
    lastStopNotice: resolve('overlay.lastStopNotice', DEFAULT_OVERLAY_STRINGS.lastStopNotice),
    backToLauncher: resolve('overlay.backToLauncher', DEFAULT_OVERLAY_STRINGS.backToLauncher),
    detectedPrefix: resolve('overlay.detectedPrefix', DEFAULT_OVERLAY_STRINGS.detectedPrefix),
    rescanPage: resolve('overlay.rescanPage', DEFAULT_OVERLAY_STRINGS.rescanPage),
    noExtraOptionsHint: resolve(
      'overlay.noExtraOptionsHint',
      DEFAULT_OVERLAY_STRINGS.noExtraOptionsHint,
    ),
    decreaseField: resolve('overlay.decreaseField', DEFAULT_OVERLAY_STRINGS.decreaseField),
    increaseField: resolve('overlay.increaseField', DEFAULT_OVERLAY_STRINGS.increaseField),
    clearSearch: resolve('overlay.clearSearch', DEFAULT_OVERLAY_STRINGS.clearSearch),
    detectedFallback: resolve(
      'overlay.detectedFallback',
      DEFAULT_OVERLAY_STRINGS.detectedFallback,
    ),
    unsupportedMode: resolve(
      'overlay.unsupportedMode',
      DEFAULT_OVERLAY_STRINGS.unsupportedMode,
    ),
    serverMismatchTitle: resolve(
      'overlay.serverMismatchTitle',
      DEFAULT_OVERLAY_STRINGS.serverMismatchTitle,
    ),
    serverMismatchWarning: resolve(
      'overlay.serverMismatchWarning',
      DEFAULT_OVERLAY_STRINGS.serverMismatchWarning,
    ),
    sqConfirmTitle: resolve('overlay.sqConfirmTitle', DEFAULT_OVERLAY_STRINGS.sqConfirmTitle),
    sqConfirmWarning: resolve(
      'overlay.sqConfirmWarning',
      DEFAULT_OVERLAY_STRINGS.sqConfirmWarning,
    ),
    startWithRuns: resolve('overlay.startWithRuns', DEFAULT_OVERLAY_STRINGS.startWithRuns),
    stopAfterRunPending: resolve(
      'overlay.stopAfterRunPending',
      DEFAULT_OVERLAY_STRINGS.stopAfterRunPending,
    ),
    noBattleConfigsHint: resolve(
      'overlay.noBattleConfigsHint',
      DEFAULT_OVERLAY_STRINGS.noBattleConfigsHint,
    ),
    stopReasons,
    servers,
    modes,
  };
}

/**
 * Builds the complete `OverlayAppearance` JSON snapshot synced to Android's native
 * floating controls & overlay dialogs whenever theme, accent, or language changes.
 */
export function buildOverlayAppearance(
  options?: BuildOverlayAppearanceOptions,
): OverlayAppearance {
  const language = normalizeFgaaLocale(options?.language);
  const { dark, colors } = resolveOverlayColors(options);
  const strings = buildOverlayAppearanceStrings(language, options?.translate);
  return {
    dark,
    language,
    colors,
    strings,
  };
}
