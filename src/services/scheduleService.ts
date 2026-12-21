import { useAppStore } from '@/stores/appStore';
import { loggers } from '@/utils';
import type { Instance, SchedulePolicy, ScheduleTriggerResultRecord } from '@/types/interface';

const log = loggers.task;

const STORAGE_KEY_TRIGGERED = 'mxu_schedule_triggeredSlots';
const STORAGE_KEY_LOCAL_DEVICE_ID = 'fgaa_schedule_local_device_id';
const GLOBAL_DEVICE_ID_SLOT = '__FGAA_LOCAL_DEVICE_ID__';

function readSharedGlobalDeviceId(): string | null {
  const g = globalThis as Record<string, unknown>;
  return typeof g[GLOBAL_DEVICE_ID_SLOT] === 'string' && (g[GLOBAL_DEVICE_ID_SLOT] as string).trim()
    ? (g[GLOBAL_DEVICE_ID_SLOT] as string)
    : null;
}

function writeSharedGlobalDeviceId(deviceId: string): void {
  (globalThis as Record<string, unknown>)[GLOBAL_DEVICE_ID_SLOT] = deviceId;
}

export function getLocalScheduleDeviceId(): string {
  const shared = readSharedGlobalDeviceId();
  if (shared) return shared;
  try {
    if (typeof localStorage !== 'undefined') {
      const existing = localStorage.getItem(STORAGE_KEY_LOCAL_DEVICE_ID);
      if (existing) {
        writeSharedGlobalDeviceId(existing);
        return existing;
      }
      const generated =
        typeof crypto !== 'undefined' && 'randomUUID' in crypto
          ? `dev_${crypto.randomUUID().slice(0, 12)}`
          : `dev_${Date.now().toString(36)}`;
      localStorage.setItem(STORAGE_KEY_LOCAL_DEVICE_ID, generated);
      writeSharedGlobalDeviceId(generated);
      return generated;
    }
  } catch {
    // Fallback below
  }
  writeSharedGlobalDeviceId('local-device');
  return 'local-device';
}

export function setLocalScheduleDeviceId(deviceId: string): void {
  writeSharedGlobalDeviceId(deviceId);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(STORAGE_KEY_LOCAL_DEVICE_ID, deviceId);
    }
  } catch {
    // Ignore storage error
  }
}

export function getLocalTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function computeStableBatchId(
  policyId: string,
  slotStr: string,
  timezone?: string,
): string {
  return `batch:${policyId}:${slotStr}:${timezone || 'local'}`;
}

export function applyScheduleEditFromDevice(
  policy: SchedulePolicy,
  updates: Partial<SchedulePolicy>,
  editorDeviceId: string,
  nowIso = new Date().toISOString(),
): SchedulePolicy {
  const executor = policy.executorDeviceId;
  const isNonExecutorEdit = Boolean(executor && executor !== editorDeviceId);
  return {
    ...policy,
    ...updates,
    updatedAt: nowIso,
    ...(isNonExecutorEdit
      ? {
          pendingExecutorAck: true,
          pendingEditByDeviceId: editorDeviceId,
        }
      : {
          pendingExecutorAck: false,
          pendingEditByDeviceId: undefined,
        }),
  };
}

export function acknowledgeScheduleOnExecutor(
  policy: SchedulePolicy,
  currentDeviceId: string,
): SchedulePolicy {
  if (!policy.executorDeviceId || policy.executorDeviceId !== currentDeviceId) {
    return policy;
  }
  if (!policy.pendingExecutorAck) return policy;
  return {
    ...policy,
    pendingExecutorAck: false,
    pendingEditByDeviceId: undefined,
  };
}

export function confirmScheduleDeactivation(
  policy: SchedulePolicy,
  currentDeviceId: string,
  nowIso = new Date().toISOString(),
): { ok: boolean; policy: SchedulePolicy; reason?: string } {
  if (policy.executorDeviceId && policy.executorDeviceId !== currentDeviceId) {
    return {
      ok: false,
      policy,
      reason: 'ONLY_EXECUTOR_CAN_CONFIRM_DEACTIVATION',
    };
  }
  return {
    ok: true,
    policy: {
      ...policy,
      deactivationConfirmedBy: currentDeviceId,
      deactivationConfirmedAt: nowIso,
      updatedAt: nowIso,
    },
  };
}

export function canTransferScheduleExecutor(
  policy: SchedulePolicy,
  nextExecutorDeviceId: string,
): { allowed: boolean; reason?: string } {
  if (!policy.executorDeviceId || policy.executorDeviceId === nextExecutorDeviceId) {
    return { allowed: true };
  }
  if (policy.deactivationConfirmedBy !== policy.executorDeviceId) {
    return {
      allowed: false,
      reason: 'DEACTIVATION_CONFIRMATION_REQUIRED_FROM_ORIGINAL_EXECUTOR',
    };
  }
  return { allowed: true };
}

export function transferScheduleExecutor(
  policy: SchedulePolicy,
  nextExecutorDeviceId: string,
  nextExecutorDeviceName?: string,
  nowIso = new Date().toISOString(),
): { ok: boolean; policy: SchedulePolicy; reason?: string } {
  const check = canTransferScheduleExecutor(policy, nextExecutorDeviceId);
  if (!check.allowed) {
    return { ok: false, policy, reason: check.reason };
  }
  return {
    ok: true,
    policy: {
      ...policy,
      executorDeviceId: nextExecutorDeviceId,
      executorDeviceName: nextExecutorDeviceName ?? nextExecutorDeviceId,
      deactivationConfirmedBy: undefined,
      deactivationConfirmedAt: undefined,
      pendingExecutorAck: false,
      pendingEditByDeviceId: undefined,
      updatedAt: nowIso,
    },
  };
}

export function evaluateSchedulePolicyExecution(params: {
  policy: SchedulePolicy;
  localDeviceId: string;
  now: Date;
  triggeredBatchIds: Set<string>;
}): {
  shouldExecute: boolean;
  batchId: string;
  slotStr: string;
  skipReason?:
    | 'disabled'
    | 'not_executor_device'
    | 'executor_deactivated'
    | 'slot_mismatch'
    | 'already_triggered_locally'
    | 'already_triggered_in_policy';
} {
  const currentSlot = minuteStart(params.now);
  const slotStr = formatSlotKey(currentSlot);
  const batchId = computeStableBatchId(
    params.policy.id || params.policy.name || 'policy',
    slotStr,
    params.policy.timezone,
  );

  if (!params.policy?.enabled) {
    return { shouldExecute: false, batchId, slotStr, skipReason: 'disabled' };
  }
  if (
    params.policy.executorDeviceId &&
    params.policy.executorDeviceId !== params.localDeviceId
  ) {
    return { shouldExecute: false, batchId, slotStr, skipReason: 'not_executor_device' };
  }
  if (
    params.policy.executorDeviceId &&
    params.policy.deactivationConfirmedBy === params.policy.executorDeviceId
  ) {
    return { shouldExecute: false, batchId, slotStr, skipReason: 'executor_deactivated' };
  }

  const weekday = currentSlot.getDay();
  const dateStr = `${currentSlot.getFullYear()}-${String(currentSlot.getMonth() + 1).padStart(2, '0')}-${String(currentSlot.getDate()).padStart(2, '0')}`;
  const timeStr = `${String(currentSlot.getHours()).padStart(2, '0')}:${String(currentSlot.getMinutes()).padStart(2, '0')}`;

  if (!Array.isArray(params.policy.times) || !params.policy.times.includes(timeStr)) {
    return { shouldExecute: false, batchId, slotStr, skipReason: 'slot_mismatch' };
  }
  const hasOneShot =
    typeof params.policy.oneShotDate === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(params.policy.oneShotDate);
  if (hasOneShot) {
    if (params.policy.oneShotDate !== dateStr) {
      return { shouldExecute: false, batchId, slotStr, skipReason: 'slot_mismatch' };
    }
  } else {
    if (!Array.isArray(params.policy.weekdays) || !params.policy.weekdays.includes(weekday)) {
      return { shouldExecute: false, batchId, slotStr, skipReason: 'slot_mismatch' };
    }
  }

  if (params.triggeredBatchIds.has(batchId)) {
    return { shouldExecute: false, batchId, slotStr, skipReason: 'already_triggered_locally' };
  }
  if (
    params.policy.stableBatchId === batchId ||
    params.policy.lastTriggerResult?.batchId === batchId
  ) {
    return { shouldExecute: false, batchId, slotStr, skipReason: 'already_triggered_in_policy' };
  }

  return { shouldExecute: true, batchId, slotStr };
}

const CHECK_INTERVAL_MS = 30_000; // 每 30 秒轮询一次（分钟精度下降低到点延迟）
const SLOT_TTL_MS = 48 * 60 * 60 * 1000; // 触发记录保留 48 小时
const DEBOUNCE_MS = 2_000; // 事件触发后 2 秒内去重

export type ScheduleTriggerCallback = (
  instance: Instance,
  policyName: string,
  slotLabel: string,
) => Promise<boolean>;

export type ScheduleNotifyCallback = (
  instance: Instance,
  policy: SchedulePolicy,
  slotLabel: string,
) => Promise<void> | void;

export type PlanReminderCheckCallback = (now: Date) => Promise<void> | void;

function formatSlotKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const h = String(date.getHours()).padStart(2, '0');
  const mi = String(date.getMinutes()).padStart(2, '0');
  return `${y}-${m}-${d}-${h}-${mi}`;
}

function minuteStart(date: Date): Date {
  return new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
    date.getHours(),
    date.getMinutes(),
  );
}

function buildTriggeredSlotKey(instanceId: string, slotStr: string): string {
  return `${instanceId}:${slotStr}`;
}

function buildTriggeredNotifySlotKey(instanceId: string, policyId: string, slotStr: string): string {
  return `notify:${instanceId}:${policyId}:${slotStr}`;
}

function normalizeTriggeredSlotKey(key: string): string | null {
  if (key.startsWith('batch:')) {
    return key;
  }
  const lastColon = key.lastIndexOf(':');
  if (lastColon <= 0) {
    return null;
  }

  const slotStr = key.substring(lastColon + 1);
  if (!/^\d{4}-\d{2}-\d{2}-\d{2}-\d{2}$/.test(slotStr)) {
    return null;
  }

  const prefix = key.substring(0, lastColon);
  if (prefix.startsWith('notify:')) {
    const parts = prefix.split(':');
    if (parts.length >= 3 && parts[1] && parts[2]) {
      return buildTriggeredNotifySlotKey(parts[1], parts[2], slotStr);
    }
    return null;
  }
  const firstColon = prefix.indexOf(':');
  const instanceId = firstColon === -1 ? prefix : prefix.substring(0, firstColon);

  return instanceId ? buildTriggeredSlotKey(instanceId, slotStr) : null;
}

class ScheduleService {
  private intervalId: ReturnType<typeof setInterval> | null = null;
  private nativeClock: AbortController | null = null;
  private checking = false;
  private checkPending = false;
  private triggerFn: ScheduleTriggerCallback | null = null;
  private notifyFn: ScheduleNotifyCallback | null = null;
  private planReminderCheckFn: PlanReminderCheckCallback | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;

  private getTriggeredSlots(): Set<string> {
    try {
      const val = localStorage.getItem(STORAGE_KEY_TRIGGERED);
      if (!val) {
        return new Set();
      }

      const rawSlots: unknown = JSON.parse(val);
      if (!Array.isArray(rawSlots)) {
        return new Set();
      }

      const normalized = new Set<string>();
      let changed = false;

      for (const item of rawSlots) {
        if (typeof item !== 'string') {
          changed = true;
          continue;
        }

        const normalizedKey = normalizeTriggeredSlotKey(item);
        if (!normalizedKey) {
          changed = true;
          continue;
        }

        normalized.add(normalizedKey);
        if (normalizedKey !== item) {
          changed = true;
        }
      }

      if (changed) {
        this.setTriggeredSlots(normalized);
      }

      return normalized;
    } catch {
      return new Set();
    }
  }

  private setTriggeredSlots(slots: Set<string>) {
    localStorage.setItem(STORAGE_KEY_TRIGGERED, JSON.stringify([...slots]));
  }

  private cleanupOldSlots() {
    const slots = this.getTriggeredSlots();
    if (slots.size === 0) return;

    const cutoff = Date.now() - SLOT_TTL_MS;
    const cleaned = new Set<string>();

    for (const key of slots) {
      if (key.startsWith('batch:')) {
        // Format: batch:<policyId>:YYYY-MM-DD-HH-mm:<tz>
        const parts = key.split(':');
        const slotStr = parts[2];
        if (slotStr && /^\d{4}-\d{2}-\d{2}-\d{2}-\d{2}$/.test(slotStr)) {
          const [y, mo, d, h, mi] = slotStr.split('-').map(Number);
          const slotTs = new Date(y, mo - 1, d, h, mi).getTime();
          if (slotTs >= cutoff) cleaned.add(key);
        }
        continue;
      }
      // 当前格式: instanceId:YYYY-MM-DD-HH-mm
      const lastColon = key.lastIndexOf(':');
      const slotStr = key.substring(lastColon + 1);
      const [y, mo, d, h, mi] = slotStr.split('-').map(Number);
      const slotTs = new Date(y, mo - 1, d, h, mi).getTime();
      if (slotTs >= cutoff) {
        cleaned.add(key);
      }
    }

    if (cleaned.size !== slots.size) {
      this.setTriggeredSlots(cleaned);
    }
  }

  setTriggerCallback(fn: ScheduleTriggerCallback | null) {
    this.triggerFn = fn;
  }

  setNotifyCallback(fn: ScheduleNotifyCallback | null) {
    this.notifyFn = fn;
  }

  setPlanReminderCheckCallback(fn: PlanReminderCheckCallback | null) {
    this.planReminderCheckFn = fn;
  }

  start(waitForMinute?: () => Promise<void>) {
    if (this.intervalId || this.nativeClock) return;

    if (waitForMinute) {
      log.info('[调度器] 使用 macOS 原生分钟计时器');
      this.nativeClock = new AbortController();
      void this.runNativeClock(waitForMinute, this.nativeClock.signal);
    } else {
      this.startPolling();
    }
    void this.check();

    document.addEventListener('visibilitychange', this.handleVisibilityChange);
    window.addEventListener('focus', this.handleFocus);
  }

  private startPolling() {
    log.info('[调度器] 启动，轮询间隔', CHECK_INTERVAL_MS / 1000, '秒');
    this.intervalId = setInterval(() => this.check(), CHECK_INTERVAL_MS);
  }

  // 原生等待最多一个自然分钟。稍晚于目标边界仍未收到 IPC 回应时切回轮询。
  private async waitWithTimeout(wait: () => Promise<void>, signal: AbortSignal) {
    let timer: ReturnType<typeof setTimeout>;
    let cancel: () => void;
    const deadline = new Promise<void>((resolve, reject) => {
      cancel = resolve;
      timer = setTimeout(
        () => reject(new Error('minute timer IPC timeout')),
        60_000 - (Date.now() % 60_000) + 5_000,
      );
      signal.addEventListener('abort', cancel, { once: true });
    });
    try {
      await Promise.race([wait(), deadline]);
    } finally {
      clearTimeout(timer!);
      signal.removeEventListener('abort', cancel!);
    }
  }

  private async runNativeClock(waitForMinute: () => Promise<void>, signal: AbortSignal) {
    while (!signal.aborted) {
      try {
        await this.waitWithTimeout(waitForMinute, signal);
      } catch (error) {
        if (signal.aborted) return;
        log.warn('[调度器] 原生计时不可用，恢复前端轮询', error);
        this.nativeClock = null;
        this.startPolling();
        void this.check();
        return;
      }
      // 原生等待可能在策略关闭或重新注册后才返回。
      if (!signal.aborted) void this.check();
    }
  }

  stop() {
    this.checkPending = false;
    this.nativeClock?.abort();
    this.nativeClock = null;
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }

    document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    window.removeEventListener('focus', this.handleFocus);

    log.info('[调度器] 已停止');
  }

  private handleVisibilityChange = () => {
    if (document.visibilityState === 'visible') {
      log.info('[调度器] 窗口可见，触发检查');
      this.debouncedCheck();
    }
  };

  private handleFocus = () => {
    log.info('[调度器] 窗口获得焦点，触发检查');
    this.debouncedCheck();
  };

  private debouncedCheck() {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.check();
    }, DEBOUNCE_MS);
  }

  async check() {
    if (!this.triggerFn && !this.notifyFn && !this.planReminderCheckFn) return;
    if (this.checking) {
      // 启动前置操作可能跨分钟，结束后只重新检查当下，不追补过去的时间槽。
      this.checkPending = true;
      return;
    }
    this.checking = true;

    try {
      const now = new Date();
      const currentSlot = minuteStart(now);
      const timeStr = `${String(currentSlot.getHours()).padStart(2, '0')}:${String(
        currentSlot.getMinutes(),
      ).padStart(2, '0')}`;
      const slotStr = formatSlotKey(currentSlot);

      if (this.planReminderCheckFn) {
        try {
          await this.planReminderCheckFn(now);
        } catch (err) {
          log.warn('[调度器] 长期计划提醒检查失败:', err);
        }
      }

      this.cleanupOldSlots();
      const triggeredSlots = this.getTriggeredSlots();
      let slotsModified = false;

      const { instances } = useAppStore.getState();
      const localDeviceId = getLocalScheduleDeviceId();

      for (const inst of instances) {
        // 上一个实例可能在等待前置操作时跨过分钟边界。
        if (formatSlotKey(new Date()) !== slotStr) {
          this.checkPending = true;
          break;
        }
        const policies = inst.schedulePolicies || [];
        let runTaskFiredForInstance = false;

        for (const policy of policies) {
          const evalResult = evaluateSchedulePolicyExecution({
            policy,
            localDeviceId,
            now,
            triggeredBatchIds: triggeredSlots,
          });
          if (!evalResult.shouldExecute) continue;

          const hasOneShot =
            typeof policy.oneShotDate === 'string' &&
            /^\d{4}-\d{2}-\d{2}$/.test(policy.oneShotDate);
          const stableBatchId = evalResult.batchId;

          const recordTriggerResult = (status: ScheduleTriggerResultRecord['status']) => {
            const appState = useAppStore.getState();
            if (typeof appState.updateInstance !== 'function') return;
            const latestInst = appState.instances.find((i) => i.id === inst.id);
            if (!latestInst?.schedulePolicies) return;
            const triggerRecord: ScheduleTriggerResultRecord = {
              batchId: stableBatchId,
              triggeredAt: new Date().toISOString(),
              status,
              deviceId: localDeviceId,
            };
            appState.updateInstance(inst.id, {
              schedulePolicies: latestInst.schedulePolicies.map((p) =>
                p.id === policy.id
                  ? {
                      ...p,
                      stableBatchId,
                      lastTriggerResult: triggerRecord,
                      ...(hasOneShot && status === 'notified' ? { enabled: false } : {}),
                    }
                  : p,
              ),
            });
          };

          const isNotify = policy.actionType === 'notify';

          if (isNotify) {
            if (!this.notifyFn) continue;
            const notifyKey = buildTriggeredNotifySlotKey(inst.id, policy.id, slotStr);
            if (triggeredSlots.has(notifyKey)) continue;

            const freshInst = useAppStore.getState().instances.find((i) => i.id === inst.id);
            if (!freshInst) continue;

            log.info(
              `[调度器] 准时弹出提醒: 时间槽 ${slotStr}, 实例 "${inst.name}", 提醒 "${policy.name}"`,
            );
            triggeredSlots.add(notifyKey);
            triggeredSlots.add(stableBatchId);
            slotsModified = true;

            try {
              await this.notifyFn(freshInst, policy, timeStr);
              recordTriggerResult('notified');
            } catch (err) {
              log.error(`[调度器] 定时提醒发送失败:`, err);
              recordTriggerResult('failed');
            }
            continue;
          }

          // actionType === 'run_task' (default)
          if (!this.triggerFn || runTaskFiredForInstance) continue;

          const slotKey = buildTriggeredSlotKey(inst.id, slotStr);
          if (triggeredSlots.has(slotKey)) {
            runTaskFiredForInstance = true;
            continue;
          }

          const freshInst = useAppStore.getState().instances.find((i) => i.id === inst.id);
          if (!freshInst) continue;

          if (freshInst.isRunning || useAppStore.getState().instanceStarting[inst.id]) {
            log.info(
              `[调度器] 实例 "${inst.name}" 正在运行，跳过时间槽 ${slotStr} 策略 "${policy.name}"`,
            );
            triggeredSlots.add(slotKey);
            triggeredSlots.add(stableBatchId);
            slotsModified = true;
            runTaskFiredForInstance = true;
            recordTriggerResult('skipped_running');
            continue;
          }

          log.info(
            `[调度器] 准时触发: 时间槽 ${slotStr}, 实例 "${inst.name}", 策略 "${policy.name}"`,
          );

          triggeredSlots.add(slotKey);
          triggeredSlots.add(stableBatchId);
          slotsModified = true;
          runTaskFiredForInstance = true;

          try {
            await this.triggerFn(freshInst, policy.name, timeStr);
            recordTriggerResult('triggered');
          } catch (err) {
            log.error(`[调度器] 触发失败:`, err);
            recordTriggerResult('failed');
          }
        }
      }

      if (slotsModified) {
        this.setTriggeredSlots(triggeredSlots);
      }
    } finally {
      this.checking = false;
      if (this.checkPending) {
        this.checkPending = false;
        if (this.nativeClock || this.intervalId) void this.check();
      }
    }
  }
}

export const scheduleService = new ScheduleService();
