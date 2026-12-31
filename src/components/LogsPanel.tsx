import { InspectorHeader } from './app/InspectorHeader';
import { BuiltinSkinDecor } from './skins/BuiltinSkinDecor';
import {
  Fragment,
  useRef,
  useEffect,
  useCallback,
  useState,
  useMemo,
  useLayoutEffect,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  Archive,
  ChevronDown,
  ChevronUp,
  Copy,
  Eraser,
  Sparkles,
  Trash2,
} from 'lucide-react';
import clsx from 'clsx';
import { invoke } from '@tauri-apps/api/core';
import { useAppStore, type LogType } from '@/stores/appStore';
import { ContextMenu, useContextMenu, type MenuItem } from './ContextMenu';
import { isTauri } from '@/utils/paths';
import { useExportLogs } from '@/utils/useExportLogs';
import { ExportLogsModal } from './settings/ExportLogsModal';
import { useIsMobile } from '@/hooks/useIsMobile';
import { useDocumentVisibility } from '@/hooks/useDocumentVisibility';
import { getCurrentLogFileName, loggers } from '@/utils/logger';
import { getAllLogsFromBackend } from '@/utils/logStdout';
import { mergeRuntimeLogs } from '@/utils/runtimeLogMerge';
import { clearRunHistory, SHOW_RUN_LOGS_EVENT } from '@/services/runHistoryService';
import type { LogEntry } from '@/stores/types';
import { ConfirmDialog } from './ConfirmDialog';
import { LogDivider, LogLine } from './LogLine';
import { RunHistoryView } from './RunHistoryView';
import { IncidentLogView } from '@/fgaa/ai/IncidentLogView';
import { sanitizeIncidentText, type RedactionContext } from '@/fgaa/ai/incidentRecorder';
import { useShellNavigationStore } from '@/fgaa/shellNavigationStore';

export interface LogSnippetEntry {
  id?: string;
  timestamp: Date | string;
  type: LogType;
  message: string;
}

const LOG_EXTRA_SENSITIVE_PATTERNS: Array<{ pattern: RegExp; replacement: string }> = [
  {
    pattern: /\b(https?:\/\/)[^/\s@]+:[^/\s@]+@/gi,
    replacement: '$1[REDACTED_CREDENTIAL]@',
  },
  {
    pattern: /([?&](?:token|key|secret|auth|apikey|api_key|sig|signature|password)=)[^&\s"']+/gi,
    replacement: '$1[REDACTED]',
  },
  {
    pattern: /\b(?:sk|pk|ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_\-]{8,}\b/g,
    replacement: '[REDACTED_TOKEN]',
  },
  {
    pattern:
      /\b(api[_-]?key|token|secret|password|passwd|authorization|cookie|cdk|pat)\s*[:=]\s*["']?[^\s"',;}{}]+["']?/gi,
    replacement: '$1=[REDACTED]',
  },
  {
    pattern: /[A-Za-z]:\\(?:Users|Documents and Settings)\\[^\\\s"']+(?:\\[^\s"']*)*/gi,
    replacement: '[REDACTED_LOCAL_PATH]',
  },
  {
    pattern: /\b[A-Za-z]:\\[^\s"';,|<>]+/g,
    replacement: '[REDACTED_LOCAL_PATH]',
  },
  {
    pattern: /\/(?:Users|home)\/[^/\s"']+(?:\/[^\s"']*)*/g,
    replacement: '[REDACTED_LOCAL_PATH]',
  },
  {
    pattern: /\/(?:data\/user\/\d+|storage\/emulated\/\d+|sdcard)\/[^\s"']*/gi,
    replacement: '[REDACTED_APP_PATH]',
  },
  {
    pattern: /\badb\s+-s\s+[A-Za-z0-9._:@\-]+/gi,
    replacement: 'adb -s [REDACTED_DEVICE_SERIAL]',
  },
  {
    pattern: /\bemulator-\d{4,5}\b/gi,
    replacement: '[REDACTED_DEVICE_SERIAL]',
  },
  {
    pattern: /\b(?:adb|serial|device[_-]?id|udid)\s*[:=]\s*["']?[A-Za-z0-9._:@\-]+["']?/gi,
    replacement: '[REDACTED_DEVICE_SERIAL]',
  },
  {
    pattern: /\b(?:\d{1,3}\.){3}\d{1,3}:\d{2,5}\b/g,
    replacement: '[REDACTED_ADB_ADDR]',
  },
  {
    pattern: /\b(?:\d{1,3}\.){3}\d{1,3}\b/g,
    replacement: '[REDACTED_IP]',
  },
];

export function sanitizeLogLine(raw: string, ctx?: RedactionContext): string {
  let out = sanitizeIncidentText(raw, ctx);
  for (const { pattern, replacement } of LOG_EXTRA_SENSITIVE_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out.replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
}

function formatSnippetTimestamp(ts: Date | string): string {
  const date = ts instanceof Date ? ts : new Date(ts);
  if (Number.isNaN(date.getTime())) return '--:--:--';
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export function extractSanitizedAnomalyLogLines(
  logs: readonly LogSnippetEntry[],
  options?: {
    maxLines?: number;
    redaction?: RedactionContext;
    focusEntryId?: string;
  },
): {
  lines: string[];
  errorCount: number;
  warningCount: number;
  usedFallbackRecent: boolean;
} {
  const maxLines = Math.max(1, options?.maxLines ?? 20);
  if (logs.length === 0) {
    return { lines: [], errorCount: 0, warningCount: 0, usedFallbackRecent: false };
  }

  let errorCount = 0;
  let warningCount = 0;
  const anomalyIndices: number[] = [];

  for (let i = 0; i < logs.length; i += 1) {
    const t = logs[i].type;
    if (t === 'error') {
      errorCount += 1;
      anomalyIndices.push(i);
    } else if (t === 'warning') {
      warningCount += 1;
      anomalyIndices.push(i);
    }
  }

  const selectedIndices = new Set<number>();
  let usedFallbackRecent = false;

  if (options?.focusEntryId) {
    const focusIdx = logs.findIndex((entry) => entry.id === options.focusEntryId);
    if (focusIdx >= 0) {
      const start = Math.max(0, focusIdx - 2);
      const end = Math.min(logs.length - 1, focusIdx + 4);
      for (let i = start; i <= end; i += 1) {
        selectedIndices.add(i);
      }
    }
  }

  if (anomalyIndices.length > 0) {
    for (let i = anomalyIndices.length - 1; i >= 0 && selectedIndices.size < maxLines; i -= 1) {
      selectedIndices.add(anomalyIndices[i]);
    }
    // Add immediate preceding line before the most recent anomaly for step context if room remains.
    const latestAnomalyIdx = anomalyIndices[anomalyIndices.length - 1];
    if (latestAnomalyIdx > 0 && selectedIndices.size < maxLines) {
      selectedIndices.add(latestAnomalyIdx - 1);
    }
  } else if (selectedIndices.size === 0) {
    usedFallbackRecent = true;
    const recentCount = Math.min(maxLines, 15, logs.length);
    for (let i = logs.length - recentCount; i < logs.length; i += 1) {
      selectedIndices.add(i);
    }
  }

  const ordered = [...selectedIndices].sort((a, b) => a - b).slice(-maxLines);
  const lines = ordered.map((idx) => {
    const entry = logs[idx];
    const level = entry.type.toUpperCase();
    const cleaned = sanitizeLogLine(entry.message, options?.redaction);
    const truncated = cleaned.length > 320 ? `${cleaned.slice(0, 320)}…` : cleaned;
    return `[${formatSnippetTimestamp(entry.timestamp)}] [${level}] ${truncated}`;
  });

  return {
    lines,
    errorCount,
    warningCount,
    usedFallbackRecent,
  };
}

export function buildAnomalyLogAnalysisPrompt(
  logs: readonly LogSnippetEntry[],
  options?: {
    maxLines?: number;
    redaction?: RedactionContext;
    focusEntryId?: string;
  },
): string | null {
  const extracted = extractSanitizedAnomalyLogLines(logs, options);
  if (extracted.lines.length === 0) return null;

  const summaryHeader = extracted.usedFallbackRecent
    ? `请帮我分析以下 FGAA 最近运行日志（已脱敏，共截取 ${extracted.lines.length} 行，未见显式错误级别但请排查潜在异常或卡顿点）：`
    : `请帮我分析以下 FGAA 运行异常日志（已脱敏，累计错误 ${extracted.errorCount} 条、警告 ${extracted.warningCount} 条，截取关键 ${extracted.lines.length} 行）：`;

  return [
    summaryHeader,
    '```text',
    ...extracted.lines,
    '```',
    '请定位最可能的故障根因（如设备连接/ADB、OCR 或图像识别、导航路径、战斗脚本分歧等）；如涉及周回翻车请调用 runs.review 或 battle.traceDiff 进一步核对，并给出明确可执行的排查与修复步骤。',
  ].join('\n');
}

const DEFAULT_VISIBLE_LOG_LIMIT = 500;
const EXPANDED_LOG_LIMIT = 2000;
const BOTTOM_FOLLOW_THRESHOLD_PX = 24;
const EMPTY_LOGS: LogEntry[] = [];

const uiLog = loggers.ui;

type LogsPanelView = 'logs' | 'history';

export function LogsPanel({
  active = true,
  initialViewForTest = 'logs',
  defaultHistoryOnlyAnomaliesForTest = false,
}: {
  active?: boolean;
  initialViewForTest?: LogsPanelView;
  defaultHistoryOnlyAnomaliesForTest?: boolean;
} = {}) {
  const { t, i18n } = useTranslation();
  const narrow = useIsMobile();
  const isDocumentVisible = useDocumentVisibility();
  const isPanelActive = active && isDocumentVisible;
  const android = '__FGAA_ANDROID__' in window;
  const isMobile = android || narrow;
  const logsContainerRef = useRef<HTMLDivElement>(null);
  const logsEndRef = useRef<HTMLDivElement>(null);
  const isFollowingTailRef = useRef(true);
  const [visibleLogLimit, setVisibleLogLimit] = useState(DEFAULT_VISIBLE_LOG_LIMIT);
  const [isAtTop, setIsAtTop] = useState(false);
  const [isExpandingLogs, setIsExpandingLogs] = useState(false);
  const [view, setView] = useState<LogsPanelView>(initialViewForTest);
  const [historyOnlyAnomalies, setHistoryOnlyAnomalies] = useState(
    defaultHistoryOnlyAnomaliesForTest,
  );
  const [showClearHistoryConfirm, setShowClearHistoryConfirm] = useState(false);

  const sidePanelExpanded = useAppStore((s) => s.sidePanelExpanded);
  const toggleSidePanelExpanded = useAppStore((s) => s.toggleSidePanelExpanded);
  const activeInstanceId = useAppStore((s) => s.activeInstanceId);
  const clearLogs = useAppStore((s) => s.clearLogs);
  const setMaxLogsPerInstance = useAppStore((s) => s.setMaxLogsPerInstance);
  const { state: menuState, show: showMenu, hide: hideMenu } = useContextMenu();
  const { exportModal, handleExportLogs, closeExportModal, openExportedFile } = useExportLogs();

  // 仅在日志面板可见且处于日志视图时订阅 instanceLogs 变更，隐藏/后台时跳过 DOM 重渲染
  const [logs, setLogs] = useState<LogEntry[]>(() =>
    activeInstanceId ? (useAppStore.getState().instanceLogs[activeInstanceId] ?? EMPTY_LOGS) : EMPTY_LOGS,
  );

  useEffect(() => {
    if (!activeInstanceId) {
      setLogs(EMPTY_LOGS);
      return;
    }
    if (!isPanelActive || view !== 'logs') {
      return;
    }
    const syncLatest = () => {
      const latest = useAppStore.getState().instanceLogs[activeInstanceId] ?? EMPTY_LOGS;
      setLogs((prev) => (prev === latest ? prev : latest));
    };
    syncLatest();
    return useAppStore.subscribe(
      (state) => state.instanceLogs[activeInstanceId],
      (nextLogs) => {
        const resolved = nextLogs ?? EMPTY_LOGS;
        setLogs((prev) => (prev === resolved ? prev : resolved));
      },
    );
  }, [activeInstanceId, isPanelActive, view]);

  const visibleLogs = useMemo(() => logs.slice(-visibleLogLimit), [logs, visibleLogLimit]);
  const anomalySummary = useMemo(() => {
    let errorCount = 0;
    let warningCount = 0;
    for (const entry of logs) {
      if (entry.type === 'error') errorCount += 1;
      else if (entry.type === 'warning') warningCount += 1;
    }
    return { errorCount, warningCount, hasAnomaly: errorCount > 0 || warningCount > 0 };
  }, [logs]);

  const handleAnalyzeLogs = useCallback(
    (focusEntryId?: string) => {
      const store = useAppStore.getState();
      const activeInst = store.instances.find((i) => i.id === activeInstanceId);
      const serials = new Set<string>();
      const saved = activeInst?.savedDevice;
      if (saved?.adbDeviceAddress) serials.add(saved.adbDeviceAddress);
      if (saved?.iosUdid) serials.add(saved.iosUdid);
      if (saved?.playcoverAddress) serials.add(saved.playcoverAddress);
      if (saved?.harmonyos?.hdc_serial) serials.add(saved.harmonyos.hdc_serial);
      for (const dev of store.cachedAdbDevices) {
        if (dev.address) serials.add(dev.address);
      }
      const prompt = buildAnomalyLogAnalysisPrompt(logs, {
        focusEntryId,
        redaction: { deviceSerials: [...serials] },
      });
      if (!prompt) return;
      useShellNavigationStore.getState().openAiWithPrompt(prompt, { autoSend: true });
    },
    [activeInstanceId, logs],
  );
  const canShowMoreLogs =
    visibleLogLimit === DEFAULT_VISIBLE_LOG_LIMIT &&
    visibleLogs.length === DEFAULT_VISIBLE_LOG_LIMIT;
  const lastLogId = logs[logs.length - 1]?.id;

  useEffect(() => {
    setVisibleLogLimit(DEFAULT_VISIBLE_LOG_LIMIT);
    setIsAtTop(false);
    isFollowingTailRef.current = true;
  }, [activeInstanceId]);

  useLayoutEffect(() => {
    if (!isPanelActive || view !== 'logs' || !isFollowingTailRef.current) return;

    logsEndRef.current?.scrollIntoView({ block: 'end' });
  }, [lastLogId, visibleLogLimit, view, isPanelActive]);

  useEffect(() => {
    if (view === 'logs') isFollowingTailRef.current = true;
  }, [view]);

  useEffect(() => {
    const handleShowRunLogs = (event: Event) => {
      const detail = (event as CustomEvent<{ instanceId: string }>).detail;
      if (detail?.instanceId === activeInstanceId) setView('logs');
    };
    window.addEventListener(SHOW_RUN_LOGS_EVENT, handleShowRunLogs);
    return () => window.removeEventListener(SHOW_RUN_LOGS_EVENT, handleShowRunLogs);
  }, [activeInstanceId]);

  const handleLogsScroll = useCallback(() => {
    const el = logsContainerRef.current;
    if (!el) return;

    const top = el.scrollTop <= 4;
    const bottom =
      el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_FOLLOW_THRESHOLD_PX * 2;

    setIsAtTop(top);
    isFollowingTailRef.current = bottom;
  }, []);

  const clearLogFiles = useCallback(async () => {
    if (!isTauri()) return;
    try {
      await invoke<number>('clear_log_files', {
        excludeFileName: getCurrentLogFileName(),
      });
    } catch {
      // ignore cleanup errors
    }
  }, []);

  const handleClear = useCallback(() => {
    if (activeInstanceId) {
      clearLogs(activeInstanceId);
    }
    clearLogFiles();
  }, [activeInstanceId, clearLogFiles, clearLogs]);

  const handleClearHistory = useCallback(() => {
    setShowClearHistoryConfirm(false);
    if (!activeInstanceId) return;
    clearRunHistory(activeInstanceId).catch((err) => {
      uiLog.warn('清空运行历史失败:', err);
    });
  }, [activeInstanceId]);

  const handleCopyAll = useCallback(() => {
    const text = visibleLogs
      .map((log) => `[${log.timestamp.toLocaleTimeString()}] ${log.message}`)
      .join('\n');
    navigator.clipboard.writeText(text);
  }, [visibleLogs]);

  const handleShowMoreLogs = useCallback(() => {
    if (isExpandingLogs) return;

    const targetLimit = EXPANDED_LOG_LIMIT;
    setIsExpandingLogs(true);

    void (async () => {
      try {
        const backendLogs = await getAllLogsFromBackend();
        const restoredBackendLogs: Record<string, LogEntry[]> = {};
        for (const [instanceId, entries] of Object.entries(backendLogs || {})) {
          restoredBackendLogs[instanceId] = entries.map((entry) => ({
            id: entry.id,
            timestamp: new Date(entry.timestamp),
            type: entry.type as LogType,
            message: entry.message,
            html: entry.html,
          }));
        }

        const store = useAppStore.getState();
        const mergedLogs = mergeRuntimeLogs(targetLimit, store.instanceLogs, restoredBackendLogs);

        useAppStore.setState({ instanceLogs: mergedLogs });
        setMaxLogsPerInstance(targetLimit);
        setVisibleLogLimit(targetLimit);
      } catch {
        // Rehydration failed; keep the 500-line window and allow retry.
      } finally {
        setIsExpandingLogs(false);
      }
    })();
  }, [isExpandingLogs, setMaxLogsPerInstance]);

  // 右键菜单处理
  const handleContextMenu = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();

      const menuItems: MenuItem[] = [
        {
          id: 'ai-analyze-logs',
          label: t('fgaa:logsExtra.aiAnalyzeLogs'),
          icon: Sparkles,
          disabled: logs.length === 0,
          onClick: () => handleAnalyzeLogs(),
        },
        {
          id: 'export-logs',
          label: t('debug.exportLogs'),
          icon: Archive,
          disabled: !isTauri(),
          onClick: handleExportLogs,
        },
        {
          id: 'copy',
          label: t('logs.copyAll'),
          icon: Copy,
          disabled: logs.length === 0,
          onClick: handleCopyAll,
        },
        {
          id: 'clear',
          label: t('logs.clear'),
          icon: Eraser,
          disabled: logs.length === 0,
          danger: true,
          onClick: handleClear,
        },
        { id: 'divider-1', label: '', divider: true },
        {
          id: 'toggle-panel',
          label: sidePanelExpanded ? t('logs.collapse') : t('logs.expand'),
          icon: sidePanelExpanded ? ChevronUp : ChevronDown,
          onClick: toggleSidePanelExpanded,
        },
      ];

      showMenu(e, menuItems);
    },
    [
      t,
      logs.length,
      sidePanelExpanded,
      handleExportLogs,
      handleAnalyzeLogs,
      handleCopyAll,
      handleClear,
      toggleSidePanelExpanded,
      showMenu,
    ],
  );

  return (
    <div
      id="logs-panel"
      data-skin-slot="logs"
      className={clsx(
        'flex flex-col bg-bg-secondary rounded-lg ring-1 ring-inset ring-border overflow-hidden',
        // 2.5rem = TabBar h-10；若 TabBar 高度变更需同步更新
        isMobile && !android ? 'h-[calc(100dvh-2.5rem)]' : 'flex-1 min-h-0',
      )}
    >
      <InspectorHeader
        title={
          <>
            <span
              className="log-switcher inline-flex items-center"
              role="tablist"
              aria-label={t('logs.title')}
            >
              {(['logs', 'history'] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  id={`activity-tab-${tab}`}
                  role="tab"
                  aria-label={tab === 'logs' ? t('logs.title') : t('logs.history.title')}
                  aria-controls="activity-content"
                  tabIndex={view === tab ? 0 : -1}
                  onKeyDown={(event) => {
                    const order = ['logs', 'history'] as const;
                    const idx = order.indexOf(tab);
                    const next =
                      event.key === 'Home'
                        ? 'logs'
                        : event.key === 'End'
                          ? 'history'
                          : event.key === 'ArrowRight'
                            ? order[(idx + 1) % order.length]
                            : event.key === 'ArrowLeft'
                              ? order[(idx - 1 + order.length) % order.length]
                              : undefined;
                    if (!next) return;
                    event.preventDefault();
                    setView(next);
                    document.getElementById(`activity-tab-${next}`)?.focus();
                  }}
                  aria-selected={view === tab}
                  onClick={() => setView(tab)}
                  className={clsx(
                    'transition-colors',
                    view === tab
                      ? 'accent-action font-medium shadow-xs'
                      : 'text-text-secondary hover:text-text-primary',
                  )}
                >
                  <span className="log-tab-label">
                    {tab === 'logs' ? t('logs.title') : t('logs.history.title')}
                  </span>
                  <span className="log-tab-compact">
                    {tab === 'logs' ? t('logs.compactTitle') : t('logs.compactHistory')}
                  </span>
                </button>
              ))}
            </span>
            <BuiltinSkinDecor slot="logs" />
          </>
        }
        actions={
          <>
            {view === 'history' ? (
              !historyOnlyAnomalies ? (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setShowClearHistoryConfirm(true);
                  }}
                  disabled={!activeInstanceId}
                  className="p-1 rounded-md transition-colors text-text-secondary hover:bg-bg-tertiary hover:text-text-primary"
                  title={t('logs.history.clear')}
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              ) : null
            ) : (
              <>
                {view === 'logs' && (
                  <button
                    type="button"
                    data-testid="fgaa-logs-ai-analyze-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleAnalyzeLogs();
                    }}
                    disabled={logs.length === 0}
                    aria-label={t('fgaa:logsExtra.aiAnalyzeLogs')}
                    title={
                      logs.length === 0
                        ? t('fgaa:logsExtra.aiAnalyzeDisabledHint')
                        : t('fgaa:logsExtra.aiAnalyzeLogs')
                    }
                    className={clsx(
                      'inline-flex min-h-[40px] min-w-[40px] sm:min-h-0 sm:min-w-0 items-center justify-center gap-1 rounded-md px-1.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                      logs.length === 0
                        ? 'text-text-muted cursor-not-allowed opacity-50'
                        : anomalySummary.hasAnomaly
                          ? 'accent-action'
                          : 'border border-border bg-bg-primary text-text-primary hover:bg-bg-hover hover:border-accent/50',
                    )}
                  >
                    <Sparkles className="w-3.5 h-3.5 shrink-0" />
                    <span className="hidden sm:inline">{t('fgaa:logsExtra.aiAnalyzeLogsShort')}</span>
                  </button>
                )}
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    handleExportLogs();
                  }}
                  disabled={!isTauri() || (exportModal.show && exportModal.status === 'exporting')}
                  className={clsx(
                    'p-1 rounded-md transition-colors',
                    !isTauri()
                      ? 'text-text-muted cursor-not-allowed'
                      : 'text-text-secondary hover:bg-bg-tertiary hover:text-text-primary',
                  )}
                  title={t('debug.exportLogs')}
                >
                  <Archive className="w-3.5 h-3.5" />
                </button>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    handleClear();
                  }}
                  disabled={!isTauri() && logs.length === 0}
                  className={clsx(
                    'p-1 rounded-md transition-colors',
                    !isTauri() && logs.length === 0
                      ? 'text-text-muted cursor-not-allowed'
                      : 'text-text-secondary hover:bg-bg-tertiary hover:text-text-primary',
                  )}
                  title={t('logs.clear')}
                >
                  <Eraser className="w-3.5 h-3.5" />
                </button>
              </>
            )}
          </>
        }
        label={t(sidePanelExpanded ? 'logs.collapse' : 'logs.expand')}
        controls="inspector-device-panels"
        expanded={sidePanelExpanded}
        onToggle={isMobile ? undefined : toggleSidePanelExpanded}
      />

      {/* 日志内容 */}
      <div
        id="activity-content"
        role="tabpanel"
        aria-labelledby={`activity-tab-${view}`}
        tabIndex={0}
        ref={logsContainerRef}
        data-skin-slot="log-scroll"
        className="flex-1 min-h-0 overflow-y-auto p-2.5 font-mono text-[12px] leading-4 bg-bg-secondary"
        onScroll={view === 'logs' ? handleLogsScroll : undefined}
        onContextMenu={view === 'logs' ? handleContextMenu : undefined}
      >
        {view === 'history' ? (
          <div className="flex h-full min-h-0 flex-col font-sans">
            <div
              role="group"
              aria-label={t('fgaa:logsExtra.historyFilterAria')}
              data-testid="logs-history-filter-bar"
              className="mb-2 flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border/60 pb-2"
            >
              <button
                type="button"
                data-testid="logs-history-all-filter"
                aria-pressed={!historyOnlyAnomalies}
                onClick={() => setHistoryOnlyAnomalies(false)}
                className={clsx(
                  'inline-flex min-h-[32px] sm:min-h-[26px] items-center rounded-full px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                  !historyOnlyAnomalies
                    ? 'accent-action'
                    : 'border border-border bg-bg-primary text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                )}
              >
                {t('fgaa:logsExtra.historyFilterAll')}
              </button>
              <button
                type="button"
                data-testid="logs-history-anomalies-filter"
                aria-pressed={historyOnlyAnomalies}
                onClick={() => setHistoryOnlyAnomalies((prev) => !prev)}
                className={clsx(
                  'inline-flex min-h-[32px] sm:min-h-[26px] items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                  historyOnlyAnomalies
                    ? 'accent-action'
                    : 'border border-border bg-bg-primary text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                )}
              >
                <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span>{t('fgaa:logsExtra.historyFilterAnomalies')}</span>
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto">
              {historyOnlyAnomalies ? (
                <IncidentLogView />
              ) : (
                activeInstanceId && <RunHistoryView instanceId={activeInstanceId} />
              )}
            </div>
          </div>
        ) : visibleLogs.length === 0 ? (
          <div className="h-full flex items-center justify-center text-text-muted">
            {t('logs.noLogs')}
          </div>
        ) : (
          <>
            {canShowMoreLogs && isAtTop && (
              <div className="flex justify-center py-3">
                <button
                  type="button"
                  onClick={handleShowMoreLogs}
                  disabled={isExpandingLogs}
                  className={clsx(
                    'px-4 py-2 rounded-full border border-border',
                    'bg-bg-secondary text-text-primary shadow-sm',
                    'hover:bg-bg-hover hover:border-accent/50 transition-colors',
                    isExpandingLogs && 'opacity-60 cursor-not-allowed',
                  )}
                >
                  {t('logs.showMoreLogs')}
                </button>
              </div>
            )}
            {visibleLogs.map((entry, index) => (
              <Fragment key={entry.id}>
                {entry.type === 'error' || entry.type === 'warning' ? (
                  <div className="flex items-start gap-1 min-w-0">
                    <div className="min-w-0 flex-1">
                      <LogLine
                        type={entry.type}
                        timestamp={entry.timestamp}
                        message={entry.message}
                        html={entry.html}
                        locale={i18n.language}
                      />
                    </div>
                    <button
                      type="button"
                      data-testid="fgaa-log-entry-ai-btn"
                      onClick={() => handleAnalyzeLogs(entry.id)}
                      aria-label={t('fgaa:logsExtra.aiAnalyzeEntryAria')}
                      title={t('fgaa:logsExtra.aiAnalyzeEntryAria')}
                      className="shrink-0 inline-flex min-h-[40px] min-w-[40px] sm:min-h-0 sm:min-w-0 items-center justify-center rounded-md p-1.5 sm:p-1 text-text-secondary hover:bg-bg-hover hover:text-accent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    >
                      <Sparkles className="w-3.5 h-3.5 shrink-0" />
                    </button>
                  </div>
                ) : (
                  <LogLine
                    type={entry.type}
                    timestamp={entry.timestamp}
                    message={entry.message}
                    html={entry.html}
                    locale={i18n.language}
                  />
                )}
                {index < visibleLogs.length - 1 && <LogDivider />}
              </Fragment>
            ))}
            <div ref={logsEndRef} aria-hidden="true" />
          </>
        )}
      </div>

      {/* 右键菜单 */}
      {menuState.isOpen && (
        <ContextMenu items={menuState.items} position={menuState.position} onClose={hideMenu} />
      )}

      <ConfirmDialog
        open={showClearHistoryConfirm}
        title={t('logs.history.clear')}
        message={t('logs.history.clearConfirm')}
        confirmText={t('common.confirm')}
        cancelText={t('common.cancel')}
        destructive
        onConfirm={handleClearHistory}
        onCancel={() => setShowClearHistoryConfirm(false)}
      />

      {/* 导出日志 Modal */}
      <ExportLogsModal
        show={exportModal.show}
        status={exportModal.status === 'idle' ? 'exporting' : exportModal.status}
        zipPath={exportModal.zipPath}
        error={exportModal.error}
        onClose={closeExportModal}
        onOpen={openExportedFile}
      />
    </div>
  );
}
