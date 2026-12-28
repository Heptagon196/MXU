/**
 * 后端状态桥接模块
 * - 将前端 UI 日志转发到后端 stdout（仅桌面开发构建启用，Android 与发布构建跳过）
 * - 将运行日志批量推送到后端缓冲区（250ms 合并窗口），支持跨页面刷新持久化
 */

import { isTauri } from '@/utils/paths';
import { apiDelete, apiGet, apiPost } from '@/utils/backendApi';

type InvokeFn = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

export interface LogEntryDto {
  id: string;
  timestamp: string;
  type: string;
  message: string;
  html?: string;
}

export const LOG_BATCH_FLUSH_MS = 250;
const LOG_BATCH_MAX_SIZE = 100;

interface LogTransportConfig {
  flushIntervalMs: number;
  allowStdoutOverride: boolean | null;
  isTauriOverride: boolean | null;
  invokeOverride: InvokeFn | null;
  apiPostOverride: ((path: string, body?: unknown) => Promise<unknown>) | null;
  apiDeleteOverride: ((path: string) => Promise<unknown>) | null;
}

const config: LogTransportConfig = {
  flushIntervalMs: LOG_BATCH_FLUSH_MS,
  allowStdoutOverride: null,
  isTauriOverride: null,
  invokeOverride: null,
  apiPostOverride: null,
  apiDeleteOverride: null,
};

let _invoke: InvokeFn | null = null;
let _initPromise: Promise<InvokeFn | null> | null = null;
let _flushTimer: ReturnType<typeof setTimeout> | null = null;
let _pendingStdoutLines: string[] = [];
const _pendingBackendLogs = new Map<string, LogEntryDto[]>();
let _batchPushSupported: boolean | null = null;
let _httpBatchSupported: boolean | null = null;

function checkIsTauri(): boolean {
  return config.isTauriOverride !== null ? config.isTauriOverride : isTauri();
}

function isAndroidRuntime(): boolean {
  return typeof window !== 'undefined' && '__FGAA_ANDROID__' in window;
}

function isDevBuild(): boolean {
  try {
    return Boolean((import.meta as { env?: { DEV?: boolean } }).env?.DEV);
  } catch {
    return false;
  }
}

/**
 * Only forward frontend logs to backend stdout on non-Android dev builds.
 * Android and release builds skip `log_to_stdout` entirely to eliminate per-line IPC overhead.
 */
export function shouldForwardLogToStdout(): boolean {
  if (config.allowStdoutOverride !== null) {
    return config.allowStdoutOverride;
  }
  return !isAndroidRuntime() && isDevBuild();
}

function getCachedInvokeSync(): InvokeFn | null {
  if (config.invokeOverride) return config.invokeOverride;
  if (!checkIsTauri()) return null;
  return _invoke;
}

async function getInvoke(): Promise<InvokeFn | null> {
  if (config.invokeOverride) return config.invokeOverride;
  if (_invoke) return _invoke;
  if (_initPromise) return _initPromise;
  _initPromise = (async () => {
    if (!checkIsTauri()) return null;
    const { invoke } = await import('@tauri-apps/api/core');
    _invoke = invoke;
    return _invoke;
  })();
  return _initPromise;
}

function warmInvoke(): void {
  if (config.invokeOverride || _invoke || !checkIsTauri()) return;
  void getInvoke().catch(() => {});
}

function clearFlushTimer(): void {
  if (_flushTimer !== null) {
    clearTimeout(_flushTimer);
    _flushTimer = null;
  }
}

function scheduleFlush(): void {
  if (_flushTimer !== null) return;
  _flushTimer = setTimeout(() => {
    _flushTimer = null;
    void flushPendingLogs();
  }, config.flushIntervalMs);
}

function dispatchFlush(
  inv: InvokeFn | null,
  stdoutLines: string[],
  backendBatches: Array<[string, LogEntryDto[]]>,
): Promise<void> {
  const tasks: Promise<unknown>[] = [];

  if (stdoutLines.length > 0 && inv) {
    tasks.push(inv('log_to_stdout', { message: stdoutLines.join('\n') }).catch(() => {}));
  }

  const postFn = config.apiPostOverride ?? apiPost;

  for (const [instanceId, entries] of backendBatches) {
    if (entries.length === 0) continue;

    if (inv) {
      if (_batchPushSupported !== false && entries.length > 1) {
        tasks.push(
          inv('push_logs', { instanceId, entries })
            .then(() => {
              _batchPushSupported = true;
            })
            .catch(() => {
              // Older host or mock without `push_logs`: fall back cleanly to `push_log`.
              _batchPushSupported = false;
              return Promise.all(
                entries.map((entry) => inv('push_log', { instanceId, entry }).catch(() => {})),
              );
            }),
        );
      } else if (_batchPushSupported === true) {
        tasks.push(
          inv('push_logs', { instanceId, entries }).catch(() => {
            _batchPushSupported = false;
            return Promise.all(
              entries.map((entry) => inv('push_log', { instanceId, entry }).catch(() => {})),
            );
          }),
        );
      } else if (entries.length === 1) {
        tasks.push(inv('push_log', { instanceId, entry: entries[0] }).catch(() => {}));
      } else {
        tasks.push(
          Promise.all(
            entries.map((entry) => inv('push_log', { instanceId, entry }).catch(() => {})),
          ),
        );
      }
    } else {
      const encodedId = encodeURIComponent(instanceId);
      if (_httpBatchSupported !== false && entries.length > 1) {
        tasks.push(
          postFn(`/logs/${encodedId}/batch`, entries)
            .then(() => {
              _httpBatchSupported = true;
            })
            .catch(() => {
              _httpBatchSupported = false;
              return Promise.all(
                entries.map((entry) => postFn(`/logs/${encodedId}`, entry).catch(() => {})),
              );
            }),
        );
      } else {
        tasks.push(
          Promise.all(
            entries.map((entry) => postFn(`/logs/${encodedId}`, entry).catch(() => {})),
          ),
        );
      }
    }
  }

  if (tasks.length === 0) return Promise.resolve();
  return Promise.all(tasks).then(() => undefined);
}

/**
 * Flushes all coalesced stdout & backend log entries immediately.
 * Initiates IPC calls synchronously when Tauri invoke is already resolved (safe for `beforeunload`).
 */
export function flushPendingLogs(): Promise<void> {
  clearFlushTimer();
  if (_pendingStdoutLines.length === 0 && _pendingBackendLogs.size === 0) {
    return Promise.resolve();
  }

  const stdoutLines = _pendingStdoutLines;
  _pendingStdoutLines = [];

  const backendBatches = [..._pendingBackendLogs.entries()];
  _pendingBackendLogs.clear();

  const syncInvoke = getCachedInvokeSync();
  if (syncInvoke || !checkIsTauri()) {
    return dispatchFlush(syncInvoke, stdoutLines, backendBatches);
  }

  return getInvoke().then((inv) => dispatchFlush(inv, stdoutLines, backendBatches));
}

export function logToStdout(message: string) {
  if (!message || !shouldForwardLogToStdout()) return;
  warmInvoke();
  _pendingStdoutLines.push(message);
  if (_pendingStdoutLines.length >= LOG_BATCH_MAX_SIZE) {
    void flushPendingLogs();
  } else {
    scheduleFlush();
  }
}

/** 将一条运行日志加入批量缓冲并按 250ms 窗口推送到后端（fire-and-forget） */
export function pushLogToBackend(instanceId: string, entry: LogEntryDto) {
  warmInvoke();
  let list = _pendingBackendLogs.get(instanceId);
  if (!list) {
    list = [];
    _pendingBackendLogs.set(instanceId, list);
  }
  list.push(entry);
  if (list.length >= LOG_BATCH_MAX_SIZE) {
    void flushPendingLogs();
  } else {
    scheduleFlush();
  }
}

/** 获取后端缓冲区中所有实例的运行日志 */
export async function getAllLogsFromBackend(): Promise<Record<string, LogEntryDto[]>> {
  await flushPendingLogs();
  const inv = await getInvoke();
  if (inv) {
    return (await inv('get_all_logs')) as Record<string, LogEntryDto[]>;
  }
  return apiGet<Record<string, LogEntryDto[]>>('/logs');
}

/** 清空后端缓冲区中指定实例的运行日志（fire-and-forget） */
export function clearLogsOnBackend(instanceId: string) {
  // Drop any unsent buffered logs for this instance so they cannot arrive after clear.
  _pendingBackendLogs.delete(instanceId);
  const deleteFn = config.apiDeleteOverride ?? apiDelete;
  const syncInvoke = getCachedInvokeSync();
  if (syncInvoke) {
    void syncInvoke('clear_instance_logs', { instanceId }).catch(() => {});
    return;
  }
  if (!checkIsTauri()) {
    void deleteFn(`/logs/${encodeURIComponent(instanceId)}`).catch(() => {});
    return;
  }
  void getInvoke().then((inv) => {
    if (inv) {
      void inv('clear_instance_logs', { instanceId }).catch(() => {});
    } else {
      void deleteFn(`/logs/${encodeURIComponent(instanceId)}`).catch(() => {});
    }
  });
}

export function configureLogBatchingForTests(overrides: {
  flushIntervalMs?: number;
  allowStdout?: boolean | null;
  isTauri?: boolean | null;
  invoke?: InvokeFn | null;
  apiPost?: ((path: string, body?: unknown) => Promise<unknown>) | null;
  apiDelete?: ((path: string) => Promise<unknown>) | null;
}): void {
  if (overrides.flushIntervalMs !== undefined) config.flushIntervalMs = overrides.flushIntervalMs;
  if (overrides.allowStdout !== undefined) config.allowStdoutOverride = overrides.allowStdout;
  if (overrides.isTauri !== undefined) config.isTauriOverride = overrides.isTauri;
  if (overrides.invoke !== undefined) config.invokeOverride = overrides.invoke;
  if (overrides.apiPost !== undefined) config.apiPostOverride = overrides.apiPost;
  if (overrides.apiDelete !== undefined) config.apiDeleteOverride = overrides.apiDelete;
}

export function resetLogBatchingForTests(): void {
  clearFlushTimer();
  _pendingStdoutLines = [];
  _pendingBackendLogs.clear();
  _batchPushSupported = null;
  _httpBatchSupported = null;
  _invoke = null;
  _initPromise = null;
  config.flushIntervalMs = LOG_BATCH_FLUSH_MS;
  config.allowStdoutOverride = null;
  config.isTauriOverride = null;
  config.invokeOverride = null;
  config.apiPostOverride = null;
  config.apiDeleteOverride = null;
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  const flushOnUnload = () => {
    void flushPendingLogs();
  };
  window.addEventListener('beforeunload', flushOnUnload);
  window.addEventListener('pagehide', flushOnUnload);
}
