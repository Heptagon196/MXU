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

export const OVERLAY_REFILL_RESOURCE_KEYS = [
  'none',
  'Copper',
  'Bronze',
  'Silver',
  'Gold',
  'SQ',
] as const;
export type OverlayRefillResourceKey = (typeof OVERLAY_REFILL_RESOURCE_KEYS)[number];

export const OVERLAY_ACTIVE_PHASE_KEYS = [
  'battle',
  'support',
  'navigation',
  'ap_regen',
  'attention',
  'next_run_ready',
] as const;
export type OverlayActivePhaseKey = (typeof OVERLAY_ACTIVE_PHASE_KEYS)[number];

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
  close: string;
  openApp: string;
  detecting: string;
  resetLimits: string;
  noPresets: string;
  noMatchingConfig: string;
  startFailedTitle: string;
  configChanged: string;
  launchFailedDetail: string;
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
  dragControls: string;
  searchPlaceholder: string;
  noSearchResults: string;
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
  unsupportedMode: string;
  serverMismatchTitle: string;
  serverMismatchWarning: string;
  serverMismatchConfirm: string;
  sqConfirmTitle: string;
  sqConfirmWarning: string;
  sqConfirmAction: string;
  noSavedPresets: string;
  preparing: string;
  serverChangedError: string;
  foregroundLostError: string;
  capsuleResume: string;
  capsuleStopAfterRun: string;
  capsuleStop: string;
  capsuleOpenApp: string;
  startWithRuns: string;
  stopAfterRunPending: string;
  noBattleConfigsHint: string;
  moreConditions: string;
  otherToolsEntry: string;
  refillShortLabels: Record<OverlayRefillResourceKey, string>;
  activePhases: Record<OverlayActivePhaseKey, string>;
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
  close: 'Close',
  openApp: 'Open FGAA',
  detecting: 'Recognizing page…',
  resetLimits: 'Reset limits',
  noPresets: 'Connect on the FGAA home page and configure a task first.',
  noMatchingConfig:
    'No matching configuration is available for this server. Add a battle configuration in FGAA first.',
  startFailedTitle: 'Could not start task',
  configChanged:
    'The task or connection has changed. Select it again to use the latest settings.',
  launchFailedDetail:
    'The task could not start. Check the connection and task status on the FGAA home page, then try again.',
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
  remoteConnected: 'PC remote',
  remoteRoleObserver: 'View only',
  remoteRoleTuner: 'Can adjust',
  remoteRoleOperator: 'Full control',
  remoteDisconnectDesc: 'Tap to disconnect remote session and take over locally',
  dragControls: 'Drag run controls',
  searchPlaceholder: 'Search configurations…',
  noSearchResults: 'No matching configurations',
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
  unsupportedMode: 'Unsupported page',
  serverMismatchTitle: 'Server mismatch',
  serverMismatchWarning:
    'This saved task targets %1$s, but %2$s is currently in the foreground.',
  serverMismatchConfirm: 'Confirm cross-server launch',
  sqConfirmTitle: 'Confirm Saint Quartz refill',
  sqConfirmWarning: 'This launch will spend Saint Quartz to refill AP. Continue?',
  sqConfirmAction: 'Confirm spending Saint Quartz',
  noSavedPresets: 'No saved tasks yet',
  preparing: 'Preparing…',
  serverChangedError: 'Foreground server changed. Reopen the overlay.',
  foregroundLostError: 'Game left the foreground. Return to the game and try again.',
  capsuleResume: 'Resume',
  capsuleStopAfterRun: 'Finish',
  capsuleStop: 'Stop',
  capsuleOpenApp: 'FGAA',
  startWithRuns: 'Start · %1$d runs',
  stopAfterRunPending: 'Applying stop-after-run…',
  noBattleConfigsHint:
    'No battle configurations for this server. Create one in FGAA or pick another utility.',
  moreConditions: 'More conditions',
  otherToolsEntry: 'Other tools (FP / Gifts…)',
  refillShortLabels: {
    none: 'None',
    Copper: 'Copper',
    Bronze: 'Bronze',
    Silver: 'Silver',
    Gold: 'Gold',
    SQ: 'SQ',
  },
  activePhases: {
    battle: 'In battle',
    support: 'Picking support',
    navigation: 'Locating quest',
    ap_regen: 'Waiting for AP',
    attention: 'Needs attention',
    next_run_ready: 'Next run',
  },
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

/**
 * Built-in 5-locale overlay strings synchronized identically with Android `res/values-*` `strings.xml`
 * (O-P0-1/2 compact controls, O-P1-2 confirmation action labels, O-P1-3 empty presets,
 * O-P1-4 active phases & paused capsule micro-labels, O-P1-5 preparing / failure / short unsupported,
 * O-P2-3 colloquial player copy, PC remote connection wording, and drag-controls accessibility label).
 */
const LOCALIZED_OVERLAY_COMPACT_STRINGS: Readonly<
  Record<
    SupportedLanguage,
    {
      unsupportedMode: string;
      serverMismatchConfirm: string;
      sqConfirmAction: string;
      noSavedPresets: string;
      preparing: string;
      serverChangedError: string;
      foregroundLostError: string;
      capsuleResume: string;
      capsuleStopAfterRun: string;
      capsuleStop: string;
      capsuleOpenApp: string;
      moreConditions: string;
      otherToolsEntry: string;
      refillsLabel: string;
      ceDropsLabel: string;
      ceBombModeLabel: string;
      remoteConnected: string;
      remoteRoleObserver: string;
      remoteRoleTuner: string;
      remoteRoleOperator: string;
      dragControls: string;
      refillShortLabels: Record<OverlayRefillResourceKey, string>;
      activePhases: Record<OverlayActivePhaseKey, string>;
    }
  >
> = {
  'zh-CN': {
    unsupportedMode: '暂不支持该页',
    serverMismatchConfirm: '确认跨区服启动',
    sqConfirmAction: '确认消耗圣晶石',
    noSavedPresets: '暂无预设任务',
    preparing: '准备中…',
    serverChangedError: '前台区服已切换，请重开悬浮窗',
    foregroundLostError: '游戏已切离前台，请返回游戏后重试',
    capsuleResume: '继续',
    capsuleStopAfterRun: '局后停',
    capsuleStop: '停止',
    capsuleOpenApp: '主界面',
    moreConditions: '更多条件',
    otherToolsEntry: '其他工具（抽池/领礼物等）',
    refillsLabel: '吃果',
    ceDropsLabel: '掉礼装',
    ceBombModeLabel: '礼装搓丸子',
    remoteConnected: 'PC 远程连接中',
    remoteRoleObserver: '只读',
    remoteRoleTuner: '可调参',
    remoteRoleOperator: '可控制',
    dragControls: '拖动运行控制',
    refillShortLabels: {
      none: '不吃',
      Copper: '赤铜',
      Bronze: '青铜',
      Silver: '银果',
      Gold: '金果',
      SQ: '圣晶石',
    },
    activePhases: {
      battle: '战斗中',
      support: '选助战',
      navigation: '定位关卡',
      ap_regen: '等待回体',
      attention: '待处理',
      next_run_ready: '准备下一局',
    },
  },
  'zh-TW': {
    unsupportedMode: '暫不支援此頁',
    serverMismatchConfirm: '確認跨區服啟動',
    sqConfirmAction: '確認消耗聖晶石',
    noSavedPresets: '尚無預設任務',
    preparing: '準備中…',
    serverChangedError: '前景區服已切換，請重開懸浮窗',
    foregroundLostError: '遊戲已切離前景，請返回遊戲後重試',
    capsuleResume: '繼續',
    capsuleStopAfterRun: '局後停',
    capsuleStop: '停止',
    capsuleOpenApp: '主畫面',
    moreConditions: '更多條件',
    otherToolsEntry: '其他工具（抽池/領禮物等）',
    refillsLabel: '吃果',
    ceDropsLabel: '掉禮裝',
    ceBombModeLabel: '禮裝搓丸子',
    remoteConnected: 'PC 遠端連線中',
    remoteRoleObserver: '唯讀',
    remoteRoleTuner: '可調參',
    remoteRoleOperator: '可控制',
    dragControls: '拖曳執行控制',
    refillShortLabels: {
      none: '不吃',
      Copper: '赤銅',
      Bronze: '青銅',
      Silver: '銀果',
      Gold: '金果',
      SQ: '聖晶石',
    },
    activePhases: {
      battle: '戰鬥中',
      support: '選助戰',
      navigation: '定位關卡',
      ap_regen: '等待回體',
      attention: '待處理',
      next_run_ready: '準備下一局',
    },
  },
  'en-US': {
    unsupportedMode: 'Unsupported page',
    serverMismatchConfirm: 'Confirm cross-server launch',
    sqConfirmAction: 'Confirm spending Saint Quartz',
    noSavedPresets: 'No saved tasks yet',
    preparing: 'Preparing…',
    serverChangedError: 'Foreground server changed. Reopen the overlay.',
    foregroundLostError: 'Game left the foreground. Return to the game and try again.',
    capsuleResume: 'Resume',
    capsuleStopAfterRun: 'Finish',
    capsuleStop: 'Stop',
    capsuleOpenApp: 'FGAA',
    moreConditions: 'More conditions',
    otherToolsEntry: 'Other tools (FP / Gifts…)',
    refillsLabel: 'Refills',
    ceDropsLabel: 'CEs',
    ceBombModeLabel: 'CE bomb',
    remoteConnected: 'PC remote',
    remoteRoleObserver: 'View only',
    remoteRoleTuner: 'Can adjust',
    remoteRoleOperator: 'Full control',
    dragControls: 'Drag run controls',
    refillShortLabels: {
      none: 'None',
      Copper: 'Copper',
      Bronze: 'Bronze',
      Silver: 'Silver',
      Gold: 'Gold',
      SQ: 'SQ',
    },
    activePhases: {
      battle: 'In battle',
      support: 'Picking support',
      navigation: 'Locating quest',
      ap_regen: 'Waiting for AP',
      attention: 'Needs attention',
      next_run_ready: 'Next run',
    },
  },
  'ja-JP': {
    unsupportedMode: '未対応の画面',
    serverMismatchConfirm: '別サーバーでの起動を確認',
    sqConfirmAction: '聖晶石の消費を確認',
    noSavedPresets: '保存済みタスクはまだありません',
    preparing: '準備中…',
    serverChangedError: '表示中のサーバーが切り替わりました。オーバーレイを開き直してください。',
    foregroundLostError: 'ゲームがバックグラウンドに移りました。戻ってから再試行してください。',
    capsuleResume: '再開',
    capsuleStopAfterRun: '周回後',
    capsuleStop: '停止',
    capsuleOpenApp: 'アプリ',
    moreConditions: '詳細条件',
    otherToolsEntry: 'その他ツール（ガチャ/受取等）',
    refillsLabel: '回復',
    ceDropsLabel: '礼装',
    ceBombModeLabel: '礼装経験値作成',
    remoteConnected: 'PC リモート接続中',
    remoteRoleObserver: '閲覧のみ',
    remoteRoleTuner: '設定変更可',
    remoteRoleOperator: '操作可',
    dragControls: '実行コントロールをドラッグ',
    refillShortLabels: {
      none: 'なし',
      Copper: '赤銅',
      Bronze: '青銅',
      Silver: '銀果',
      Gold: '金果',
      SQ: '聖晶石',
    },
    activePhases: {
      battle: 'バトル中',
      support: 'サポート選択中',
      navigation: 'クエスト移動中',
      ap_regen: 'AP回復待ち',
      attention: '確認待ち',
      next_run_ready: '次周回準備中',
    },
  },
  'ko-KR': {
    unsupportedMode: '미지원 화면',
    serverMismatchConfirm: '다른 서버 실행 확인',
    sqConfirmAction: '성정석 소모 확인',
    noSavedPresets: '저장된 작업이 없습니다',
    preparing: '준비 중…',
    serverChangedError: '전면 서버가 변경되었습니다. 오버레이를 다시 열어 주세요.',
    foregroundLostError: '게임이 백그라운드로 전환되었습니다. 게임으로 돌아가 다시 시도하세요.',
    capsuleResume: '재개',
    capsuleStopAfterRun: '회차후',
    capsuleStop: '중지',
    capsuleOpenApp: '메인',
    moreConditions: '추가 조건',
    otherToolsEntry: '기타 도구 (소환/선물 등)',
    refillsLabel: '회복',
    ceDropsLabel: '예장',
    ceBombModeLabel: '예장 폭탄 제작',
    remoteConnected: 'PC 원격 연결 중',
    remoteRoleObserver: '보기 전용',
    remoteRoleTuner: '설정 조정',
    remoteRoleOperator: '전체 제어',
    dragControls: '실행 컨트롤 드래그',
    refillShortLabels: {
      none: '안 함',
      Copper: '적동',
      Bronze: '청동',
      Silver: '백은',
      Gold: '황금',
      SQ: '성정석',
    },
    activePhases: {
      battle: '전투 중',
      support: '서포트 선택 중',
      navigation: '퀘스트 이동 중',
      ap_regen: 'AP 회복 대기',
      attention: '확인 필요',
      next_run_ready: '다음 회차 준비',
    },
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

  const compactLocale =
    LOCALIZED_OVERLAY_COMPACT_STRINGS[language] ?? LOCALIZED_OVERLAY_COMPACT_STRINGS['en-US'];

  const servers = Object.fromEntries(
    OVERLAY_SERVER_KEYS.map((server) => [
      server,
      resolve(`settings.options.${server}`, DEFAULT_OVERLAY_STRINGS.servers[server]),
    ]),
  ) as Record<OverlayServerKey, string>;

  const modes = Object.fromEntries(
    OVERLAY_MODE_KEYS.map((mode) => [
      mode,
      mode === 'CEBomb'
        ? resolve('overlay.modes.CEBomb', compactLocale.ceBombModeLabel)
        : mode === 'StartGame'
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

  const refillShortLabels = Object.fromEntries(
    OVERLAY_REFILL_RESOURCE_KEYS.map((resource) => [
      resource,
      resolve(
        `overlay.refillShort.${resource}`,
        compactLocale.refillShortLabels[resource],
      ),
    ]),
  ) as Record<OverlayRefillResourceKey, string>;

  const activePhases = Object.fromEntries(
    OVERLAY_ACTIVE_PHASE_KEYS.map((phase) => [
      phase,
      resolve(`overlay.activePhases.${phase}`, compactLocale.activePhases[phase]),
    ]),
  ) as Record<OverlayActivePhaseKey, string>;

  return {
    modeTitle: resolve('overlay.modeTitle', DEFAULT_OVERLAY_STRINGS.modeTitle),
    presetsTab: resolve('overlay.presetsTab', DEFAULT_OVERLAY_STRINGS.presetsTab),
    currentPageTab: resolve('overlay.currentPageTab', DEFAULT_OVERLAY_STRINGS.currentPageTab),
    start: resolve('overlay.start', DEFAULT_OVERLAY_STRINGS.start),
    close: resolve('overlay.close', DEFAULT_OVERLAY_STRINGS.close),
    openApp: resolve('overlay.openApp', DEFAULT_OVERLAY_STRINGS.openApp),
    detecting: resolve('overlay.detecting', DEFAULT_OVERLAY_STRINGS.detecting),
    resetLimits: resolve('overlay.resetLimits', DEFAULT_OVERLAY_STRINGS.resetLimits),
    noPresets: resolve('overlay.noPresets', DEFAULT_OVERLAY_STRINGS.noPresets),
    noMatchingConfig: resolve('overlay.noMatchingConfig', DEFAULT_OVERLAY_STRINGS.noMatchingConfig),
    startFailedTitle: resolve('overlay.startFailedTitle', DEFAULT_OVERLAY_STRINGS.startFailedTitle),
    configChanged: resolve('overlay.configChanged', DEFAULT_OVERLAY_STRINGS.configChanged),
    launchFailedDetail: resolve(
      'overlay.launchFailedDetail',
      DEFAULT_OVERLAY_STRINGS.launchFailedDetail,
    ),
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
    refillsLabel: resolve('overlay.refillsLabelColloquial', compactLocale.refillsLabel),
    ceDropsLabel: resolve('overlay.ceDropsLabelColloquial', compactLocale.ceDropsLabel),
    remoteConnected: resolve('overlay.remoteConnectedPill', compactLocale.remoteConnected),
    remoteRoleObserver: resolve(
      'overlay.remoteRoleObserverPill',
      compactLocale.remoteRoleObserver,
    ),
    remoteRoleTuner: resolve('overlay.remoteRoleTunerPill', compactLocale.remoteRoleTuner),
    remoteRoleOperator: resolve(
      'overlay.remoteRoleOperatorPill',
      compactLocale.remoteRoleOperator,
    ),
    remoteDisconnectDesc: resolve(
      'overlay.remoteDisconnectDesc',
      DEFAULT_OVERLAY_STRINGS.remoteDisconnectDesc,
    ),
    dragControls: resolve('overlay.dragControls', compactLocale.dragControls),
    searchPlaceholder: resolve(
      'overlay.searchPlaceholder',
      DEFAULT_OVERLAY_STRINGS.searchPlaceholder,
    ),
    noSearchResults: resolve('overlay.noSearchResults', DEFAULT_OVERLAY_STRINGS.noSearchResults),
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
    unsupportedMode: resolve(
      'overlay.unsupportedModeShort',
      compactLocale.unsupportedMode,
    ),
    serverMismatchTitle: resolve(
      'overlay.serverMismatchTitle',
      DEFAULT_OVERLAY_STRINGS.serverMismatchTitle,
    ),
    serverMismatchWarning: resolve(
      'overlay.serverMismatchWarning',
      DEFAULT_OVERLAY_STRINGS.serverMismatchWarning,
    ),
    serverMismatchConfirm: resolve(
      'overlay.serverMismatchConfirm',
      compactLocale.serverMismatchConfirm,
    ),
    sqConfirmTitle: resolve('overlay.sqConfirmTitle', DEFAULT_OVERLAY_STRINGS.sqConfirmTitle),
    sqConfirmWarning: resolve(
      'overlay.sqConfirmWarning',
      DEFAULT_OVERLAY_STRINGS.sqConfirmWarning,
    ),
    sqConfirmAction: resolve('overlay.sqConfirmAction', compactLocale.sqConfirmAction),
    noSavedPresets: resolve('overlay.noSavedPresets', compactLocale.noSavedPresets),
    preparing: resolve('overlay.preparing', compactLocale.preparing),
    serverChangedError: resolve('overlay.serverChangedError', compactLocale.serverChangedError),
    foregroundLostError: resolve('overlay.foregroundLostError', compactLocale.foregroundLostError),
    capsuleResume: resolve('overlay.capsuleResume', compactLocale.capsuleResume),
    capsuleStopAfterRun: resolve('overlay.capsuleStopAfterRun', compactLocale.capsuleStopAfterRun),
    capsuleStop: resolve('overlay.capsuleStop', compactLocale.capsuleStop),
    capsuleOpenApp: resolve('overlay.capsuleOpenApp', compactLocale.capsuleOpenApp),
    startWithRuns: resolve('overlay.startWithRuns', DEFAULT_OVERLAY_STRINGS.startWithRuns),
    stopAfterRunPending: resolve(
      'overlay.stopAfterRunPending',
      DEFAULT_OVERLAY_STRINGS.stopAfterRunPending,
    ),
    noBattleConfigsHint: resolve(
      'overlay.noBattleConfigsHint',
      DEFAULT_OVERLAY_STRINGS.noBattleConfigsHint,
    ),
    moreConditions: resolve('overlay.moreConditions', compactLocale.moreConditions),
    otherToolsEntry: resolve('overlay.otherToolsEntry', compactLocale.otherToolsEntry),
    refillShortLabels,
    activePhases,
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
