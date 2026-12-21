import { useState, useRef, useEffect, useCallback, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Clock,
  Bell,
  Play,
  Plus,
  X,
  ChevronDown,
  ChevronRight,
  Trash2,
  ToggleLeft,
  ToggleRight,
} from 'lucide-react';
import { useAppStore } from '@/stores/appStore';
import type { SchedulePolicy } from '@/types/interface';
import {
  applyScheduleEditFromDevice,
  canTransferScheduleExecutor,
  confirmScheduleDeactivation,
  getLocalScheduleDeviceId,
  getLocalTimezone,
  transferScheduleExecutor,
} from '@/services/scheduleService';
import { notifySyncDirty } from '@/fgaa/sync/syncCoordinator';
import clsx from 'clsx';
import { ConfirmDialog } from './ConfirmDialog';

// 生成唯一 ID
const generateId = () => Math.random().toString(36).substring(2, 9);

// 原生时间输入可能包含零秒，定时策略统一使用 HH:mm。
const MINUTE_TIME_PATTERN = /^((?:[01]\d|2[0-3]):[0-5]\d)(?::00(?:\.0{1,3})?)?$/;

interface SchedulePanelProps {
  instanceId: string;
  onClose: () => void;
}

/** 策略卡片组件 */
function PolicyCard({
  policy,
  onUpdate,
  onDelete,
  isExpanded,
  onToggleExpand,
}: {
  policy: SchedulePolicy;
  onUpdate: (updates: Partial<SchedulePolicy>) => void;
  onDelete: () => void;
  isExpanded: boolean;
  onToggleExpand: () => void;
}) {
  const { t } = useTranslation();
  const { confirmBeforeDelete } = useAppStore();
  const localDeviceId = getLocalScheduleDeviceId();
  const isExecutorDevice = !policy.executorDeviceId || policy.executorDeviceId === localDeviceId;
  const transferCheck = canTransferScheduleExecutor(policy, localDeviceId);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [timeDraft, setTimeDraft] = useState('08:00');
  const timeToAdd = MINUTE_TIME_PATTERN.exec(timeDraft)?.[1];
  const canAddTime = timeToAdd !== undefined && !policy.times.includes(timeToAdd);

  const weekdayLabels = t('schedule.weekdays', { returnObjects: true }) as string[];

  const handleToggleWeekday = (day: number) => {
    const newWeekdays = policy.weekdays.includes(day)
      ? policy.weekdays.filter((d) => d !== day)
      : [...policy.weekdays, day].sort((a, b) => a - b);
    onUpdate({ weekdays: newWeekdays });
  };

  const handleTimeInput = (event: SyntheticEvent<HTMLInputElement>) => {
    setTimeDraft(event.currentTarget.value);
  };

  const handleAddTime = () => {
    if (!canAddTime) return;
    const newTimes = [...policy.times, timeToAdd].sort((a, b) => a.localeCompare(b));
    onUpdate({ times: newTimes });
  };

  const handleRemoveTime = (time: string) => {
    onUpdate({ times: policy.times.filter((t) => t !== time) });
  };

  const handleSelectAllWeekdays = () => {
    // 已全选时取消全选，否则全选
    if (policy.weekdays.length === 7) {
      onUpdate({ weekdays: [] });
    } else {
      onUpdate({ weekdays: [0, 1, 2, 3, 4, 5, 6] });
    }
  };

  // 格式化显示已选周几
  const formatWeekdays = () => {
    if (policy.weekdays.length === 0) return t('schedule.noWeekdays');
    if (policy.weekdays.length === 7) return t('schedule.everyday');
    return policy.weekdays.map((d) => weekdayLabels[d]).join(', ');
  };

  // 格式化显示已选时间
  const formatTimes = () => {
    if (policy.times.length === 0) return t('schedule.noTimes');
    if (policy.times.length <= 3) {
      return policy.times.join(', ');
    }
    return `${policy.times.length} ${t('schedule.timesSelected')}`;
  };

  return (
    <div
      className={clsx(
        'bg-bg-secondary rounded-lg border border-border overflow-hidden',
        !policy.enabled && 'opacity-60',
      )}
    >
      {/* 卡片头部 */}
      <div className="flex items-center gap-2 p-3">
        {/* 策略名称与动作徽章 */}
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-1.5">
            <span
              className={clsx(
                'inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-medium',
                policy.actionType === 'notify'
                  ? 'bg-amber-500/15 text-amber-600 dark:text-amber-300'
                  : 'bg-accent/15 text-accent',
              )}
            >
              {policy.actionType === 'notify' ? (
                <>
                  <Bell className="h-2.5 w-2.5" />
                  {t('fgaa:scheduleExtra.badgeNotify')}
                </>
              ) : (
                <>
                  <Play className="h-2.5 w-2.5" />
                  {t('fgaa:scheduleExtra.badgeRunTask')}
                </>
              )}
            </span>
            <span className="text-sm font-medium text-text-primary truncate block">
              {policy.name}
            </span>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            <span className="inline-flex items-center rounded bg-bg-tertiary px-1.5 py-0.5 text-[10px] text-text-secondary">
              {isExecutorDevice
                ? t('fgaa:scheduleExtra.executorThisDevice')
                : t('fgaa:scheduleExtra.executorNamedDevice', {
                    device: policy.executorDeviceName ?? policy.executorDeviceId,
                  })}
            </span>
            {policy.pendingExecutorAck && (
              <span className="inline-flex items-center rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-300">
                {t('fgaa:scheduleExtra.pendingExecutorSync')}
              </span>
            )}
          </div>
          {policy.oneShotDate && (
            <span className="text-[11px] text-text-muted block mt-0.5">
              {t('fgaa:scheduleExtra.oneShotSummary', {
                date: policy.oneShotDate,
                times: formatTimes(),
              })}
            </span>
          )}
        </div>

        {/* 单个策略启用开关（靠右，位于展开按钮左侧） */}
        <button
          onClick={() => onUpdate({ enabled: !policy.enabled })}
          className="p-1 rounded hover:bg-bg-hover"
          title={policy.enabled ? t('schedule.disable') : t('schedule.enable')}
        >
          {policy.enabled ? (
            <ToggleRight className="w-5 h-5 text-accent" />
          ) : (
            <ToggleLeft className="w-5 h-5 text-text-muted" />
          )}
        </button>

        {/* 展开/折叠 */}
        <button onClick={onToggleExpand} className="p-1 rounded hover:bg-bg-hover">
          {isExpanded ? (
            <ChevronDown className="w-4 h-4 text-text-secondary" />
          ) : (
            <ChevronRight className="w-4 h-4 text-text-secondary" />
          )}
        </button>

        {/* 删除按钮 */}
        <button
          onClick={() => {
            if (confirmBeforeDelete) {
              setShowDeleteConfirm(true);
            } else {
              onDelete();
            }
          }}
          className="p-1 rounded hover:bg-error/10 text-text-muted hover:text-error"
          title={t('common.delete')}
        >
          <Trash2 className="w-4 h-4" />
        </button>
      </div>

      {/* 展开的配置面板 */}
      {isExpanded && (
        <div className="border-t border-border bg-bg-tertiary p-3 space-y-3">
          {/* 策略名称 */}
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-text-secondary">
              {t('schedule.policyName')}
            </label>
            <input
              type="text"
              value={policy.name}
              onChange={(e) => onUpdate({ name: e.target.value })}
              onBlur={(e) => {
                if (!e.target.value.trim()) {
                  onUpdate({ name: t('schedule.defaultPolicyName') });
                }
              }}
              className={clsx(
                'w-full px-2 py-1.5 text-sm rounded border',
                'bg-bg-primary text-text-primary border-border',
                'focus:outline-none focus:border-accent focus:ring-1 focus:ring-accent/20',
              )}
            />
          </div>

          {/* 触发动作类型：执行任务 vs 弹窗通知提醒 */}
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-text-secondary">
              {t('fgaa:scheduleExtra.triggerActionLabel')}
            </label>
            <div className="grid grid-cols-2 gap-1.5">
              <button
                type="button"
                onClick={() => onUpdate({ actionType: 'run_task' })}
                className={clsx(
                  'flex items-center justify-center gap-1.5 rounded border px-2 py-1.5 text-xs transition-colors',
                  (policy.actionType ?? 'run_task') === 'run_task'
                    ? 'border-accent bg-accent text-on-accent'
                    : 'border-border bg-bg-primary text-text-secondary hover:border-accent',
                )}
              >
                <Play className="h-3.5 w-3.5" />
                {t('fgaa:scheduleExtra.actionRunTask')}
              </button>
              <button
                type="button"
                onClick={() =>
                  onUpdate({
                    actionType: 'notify',
                    notificationTitle: policy.notificationTitle || policy.name,
                  })
                }
                className={clsx(
                  'flex items-center justify-center gap-1.5 rounded border px-2 py-1.5 text-xs transition-colors',
                  policy.actionType === 'notify'
                    ? 'border-accent bg-accent text-on-accent'
                    : 'border-border bg-bg-primary text-text-secondary hover:border-accent',
                )}
              >
                <Bell className="h-3.5 w-3.5" />
                {t('fgaa:scheduleExtra.actionNotify')}
              </button>
            </div>
          </div>

          {policy.actionType === 'notify' && (
            <div className="space-y-2 rounded border border-border bg-bg-primary/60 p-2.5">
              <div className="space-y-1">
                <label className="text-xs font-medium text-text-secondary">
                  {t('fgaa:scheduleExtra.notificationTitleLabel')}
                </label>
                <input
                  type="text"
                  value={policy.notificationTitle ?? ''}
                  placeholder={policy.name || t('fgaa:scheduleExtra.defaultReminderName')}
                  onChange={(e) => onUpdate({ notificationTitle: e.target.value })}
                  className="w-full rounded border border-border bg-bg-primary px-2 py-1 text-xs text-text-primary focus:border-accent focus:outline-none"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-medium text-text-secondary">
                  {t('fgaa:scheduleExtra.notificationBodyLabel')}
                </label>
                <textarea
                  rows={2}
                  value={policy.notificationBody ?? ''}
                  placeholder={t('fgaa:scheduleExtra.notificationBodyPlaceholder')}
                  onChange={(e) => onUpdate({ notificationBody: e.target.value })}
                  className="w-full rounded border border-border bg-bg-primary px-2 py-1 text-xs text-text-primary focus:border-accent focus:outline-none"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-medium text-text-secondary">
                  {t('fgaa:scheduleExtra.oneShotDateLabel')}
                </label>
                <div className="flex items-center gap-1.5">
                  <input
                    type="date"
                    value={policy.oneShotDate ?? ''}
                    onChange={(e) =>
                      onUpdate({ oneShotDate: e.target.value.trim() || undefined })
                    }
                    className="flex-1 rounded border border-border bg-bg-primary px-2 py-1 text-xs text-text-primary focus:border-accent focus:outline-none"
                  />
                  {policy.oneShotDate && (
                    <button
                      type="button"
                      onClick={() => onUpdate({ oneShotDate: undefined })}
                      className="rounded border border-border px-2 py-1 text-xs text-text-secondary hover:bg-bg-hover"
                    >
                      {t('fgaa:scheduleExtra.switchToRecurring')}
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* 重复日期选择 */}
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-text-secondary">
              {t('schedule.repeatDays')}
            </label>
            {/* 选择按钮 */}
            <div className="flex flex-wrap gap-1">
              <button
                onClick={handleSelectAllWeekdays}
                className={clsx(
                  'px-2 py-1 text-xs rounded border transition-colors',
                  policy.weekdays.length === 7
                    ? 'bg-accent text-on-accent border-accent'
                    : 'bg-bg-primary text-text-secondary border-border hover:border-accent hover:text-accent',
                )}
              >
                {t('schedule.everyday')}
              </button>
              {[1, 2, 3, 4, 5, 6, 0].map((day) => (
                <button
                  key={day}
                  onClick={() => handleToggleWeekday(day)}
                  className={clsx(
                    'px-2 py-1 text-xs rounded border transition-colors',
                    policy.weekdays.includes(day)
                      ? 'bg-accent text-on-accent border-accent'
                      : 'bg-bg-primary text-text-secondary border-border hover:border-accent hover:text-accent',
                  )}
                >
                  {weekdayLabels[day]}
                </button>
              ))}
            </div>
          </div>

          {/* 开始时间选择 */}
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-text-secondary">
              {t('schedule.startTime')}
              <span className="text-text-muted font-normal ml-1">
                ({t('schedule.multiSelect')})
              </span>
            </label>
            {/* 时间点添加 */}
            <div className="flex items-center gap-1.5">
              <input
                type="time"
                value={timeDraft}
                onInput={handleTimeInput}
                onChange={handleTimeInput}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleAddTime();
                  }
                }}
                className={clsx(
                  'flex-1 px-2 py-1.5 text-sm rounded border',
                  'bg-bg-primary text-text-primary border-border',
                  'focus:outline-none focus:border-accent focus:ring-1 focus:ring-accent/20',
                )}
              />
              <button
                onClick={handleAddTime}
                disabled={!canAddTime}
                className={clsx(
                  'flex items-center gap-1 px-2 py-1.5 text-xs rounded border transition-colors',
                  'border-border text-text-secondary',
                  'hover:border-accent hover:text-accent',
                  'disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:border-border disabled:hover:text-text-secondary',
                )}
                title={t('schedule.addTime')}
              >
                <Plus className="w-3.5 h-3.5" />
                <span>{t('schedule.addTime')}</span>
              </button>
            </div>
            {/* 已选时间点 */}
            {policy.times.length > 0 ? (
              <div className="flex flex-wrap gap-1">
                {policy.times.map((time) => (
                  <span
                    key={time}
                    className="flex items-center gap-1 pl-2 pr-1 py-1 text-xs rounded border border-accent bg-accent/10 text-accent"
                  >
                    {time}
                    <button
                      onClick={() => handleRemoveTime(time)}
                      className="p-0.5 rounded hover:bg-accent/20"
                      title={t('common.delete')}
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                ))}
              </div>
            ) : (
              <p className="text-xs text-text-muted">{t('schedule.noTimes')}</p>
            )}
            <p className="text-xs text-text-muted">
              {t('schedule.timeZoneHint')} (
              {(() => {
                const off = -new Date().getTimezoneOffset() / 60;
                return `UTC${off >= 0 ? '+' : ''}${off}`;
              })()}
              )
            </p>
          </div>

          {/* 跨端执行设备与停用确认 */}
          <div className="space-y-1.5 rounded border border-border bg-bg-primary/60 p-2.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-text-secondary">
                {t('fgaa:scheduleExtra.soleExecutorLabel')}
              </span>
              <span className="text-text-primary">
                {isExecutorDevice
                  ? t('fgaa:scheduleExtra.thisDevice')
                  : (policy.executorDeviceName ?? policy.executorDeviceId)}
              </span>
            </div>
            {policy.pendingExecutorAck && (
              <p className="text-[11px] text-amber-600 dark:text-amber-300">
                {t('fgaa:scheduleExtra.pendingExecutorAckHint')}
              </p>
            )}
            {policy.lastTriggerResult && (
              <p className="text-[11px] text-text-muted">
                {t('fgaa:scheduleExtra.lastTriggerSummary', {
                  time: policy.lastTriggerResult.triggeredAt,
                  status: policy.lastTriggerResult.status,
                })}
              </p>
            )}
            {isExecutorDevice ? (
              <button
                type="button"
                onClick={() => {
                  const res = confirmScheduleDeactivation(policy, localDeviceId);
                  if (res.ok) onUpdate(res.policy);
                }}
                className="rounded border border-border bg-bg-secondary px-2 py-1 text-[11px] text-text-secondary hover:bg-bg-hover"
              >
                {policy.deactivationConfirmedBy === localDeviceId
                  ? t('fgaa:scheduleExtra.deactivationConfirmed')
                  : t('fgaa:scheduleExtra.confirmDeactivation')}
              </button>
            ) : transferCheck.allowed ? (
              <button
                type="button"
                onClick={() => {
                  const res = transferScheduleExecutor(
                    policy,
                    localDeviceId,
                    t('fgaa:scheduleExtra.thisDevice'),
                  );
                  if (res.ok) onUpdate(res.policy);
                }}
                className="rounded border border-accent bg-accent/15 px-2 py-1 text-[11px] font-medium text-accent hover:bg-accent/25"
              >
                {t('fgaa:scheduleExtra.takeOverExecutor')}
              </button>
            ) : (
              <p className="text-[11px] text-text-muted">
                {t('fgaa:scheduleExtra.transferRequirementHint')}
              </p>
            )}
          </div>

          {/* 摘要显示 */}
          <div className="pt-2 border-t border-border">
            <p className="text-xs text-text-secondary">
              {formatWeekdays()} · {formatTimes()}
            </p>
          </div>
        </div>
      )}

      {/* 未展开时显示简要信息 */}
      {!isExpanded && (
        <div className="px-3 pb-2">
          <p className="text-xs text-text-muted truncate">
            {formatWeekdays()} · {formatTimes()}
          </p>
        </div>
      )}

      {/* 删除确认弹窗 */}
      <ConfirmDialog
        open={showDeleteConfirm}
        title={t('schedule.deletePolicyTitle')}
        message={t('schedule.deletePolicyConfirm', { name: policy.name })}
        cancelText={t('common.cancel')}
        confirmText={t('common.confirm')}
        destructive
        onCancel={() => setShowDeleteConfirm(false)}
        onConfirm={() => {
          setShowDeleteConfirm(false);
          onDelete();
        }}
      />
    </div>
  );
}

/** 嵌入式定时执行策略列表（供 AI 助手「定时」引擎页与桌面端弹出面板共用） */
export function SchedulePolicyEditor({ instanceId }: { instanceId: string }) {
  const { t } = useTranslation();
  const instances = useAppStore((state) => state.instances);
  const updateInstance = useAppStore((state) => state.updateInstance);
  const [expandedPolicyId, setExpandedPolicyId] = useState<string | null>(null);

  const instance = instances.find((item) => item.id === instanceId);
  const policies = instance?.schedulePolicies || [];
  const anyEnabled = policies.some((p) => p.enabled);

  const handleAddPolicy = useCallback(
    (actionType: 'run_task' | 'notify' = 'run_task') => {
      const isNotify = actionType === 'notify';
      const localDeviceId = getLocalScheduleDeviceId();
      const newPolicy: SchedulePolicy = {
        id: generateId(),
        name: isNotify
          ? `${t('fgaa:scheduleExtra.defaultReminderName')} ${policies.length + 1}`
          : `${t('schedule.defaultPolicyName')} ${policies.length + 1}`,
        enabled: true,
        weekdays: isNotify ? [0, 1, 2, 3, 4, 5, 6] : [1, 2, 3, 4, 5],
        times: ['08:00'],
        timezone: getLocalTimezone(),
        executorDeviceId: localDeviceId,
        executorDeviceName: t('fgaa:scheduleExtra.thisDevice'),
        pendingExecutorAck: false,
        updatedAt: new Date().toISOString(),
        actionType,
        ...(isNotify
          ? {
              notificationTitle: `${t('fgaa:scheduleExtra.defaultReminderName')} ${policies.length + 1}`,
              notificationBody: t('fgaa:scheduleExtra.defaultReminderBody'),
            }
          : {}),
      };
      updateInstance(instanceId, {
        schedulePolicies: [...policies, newPolicy],
      });
      notifySyncDirty('schedule');
      setExpandedPolicyId(newPolicy.id);
    },
    [instanceId, policies, t, updateInstance],
  );

  const handleUpdatePolicy = useCallback(
    (policyId: string, updates: Partial<SchedulePolicy>) => {
      const localDeviceId = getLocalScheduleDeviceId();
      const updatedPolicies = policies.map((p) =>
        p.id === policyId ? applyScheduleEditFromDevice(p, updates, localDeviceId) : p,
      );
      updateInstance(instanceId, { schedulePolicies: updatedPolicies });
      notifySyncDirty('schedule');
    },
    [instanceId, policies, updateInstance],
  );

  const handleDeletePolicy = useCallback(
    (policyId: string) => {
      const updatedPolicies = policies.filter((p) => p.id !== policyId);
      updateInstance(instanceId, { schedulePolicies: updatedPolicies });
      notifySyncDirty('schedule');
      if (expandedPolicyId === policyId) {
        setExpandedPolicyId(null);
      }
    },
    [instanceId, policies, expandedPolicyId, updateInstance],
  );

  const handleToggleAll = useCallback(() => {
    if (policies.length === 0) return;
    const nextEnabled = !anyEnabled;
    const updatedPolicies = policies.map((p) => ({ ...p, enabled: nextEnabled }));
    updateInstance(instanceId, { schedulePolicies: updatedPolicies });
  }, [anyEnabled, instanceId, policies, updateInstance]);

  return (
    <div className="space-y-3">
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs text-text-secondary whitespace-nowrap">
            {policies.filter((p) => p.enabled).length} / {policies.length} {t('schedule.enable')}
          </span>
          {policies.length > 0 && (
            <button
              type="button"
              onClick={handleToggleAll}
              className="inline-flex items-center gap-1 rounded-lg border border-border bg-bg-primary px-2.5 py-1.5 text-xs text-text-secondary hover:bg-bg-hover hover:text-text-primary transition-colors whitespace-nowrap sm:hidden"
            >
              {anyEnabled ? (
                <ToggleRight className="h-4 w-4 text-accent" />
              ) : (
                <ToggleLeft className="h-4 w-4 text-text-muted" />
              )}
              <span>{anyEnabled ? t('schedule.disableAll') : t('schedule.enableAll')}</span>
            </button>
          )}
        </div>
        <div className="grid grid-cols-2 gap-2 sm:flex sm:items-center">
          {policies.length > 0 && (
            <button
              type="button"
              onClick={handleToggleAll}
              className="hidden sm:inline-flex items-center gap-1 rounded-lg border border-border bg-bg-primary px-2.5 py-1.5 text-xs text-text-secondary hover:bg-bg-hover hover:text-text-primary transition-colors whitespace-nowrap"
            >
              {anyEnabled ? (
                <ToggleRight className="h-4 w-4 text-accent" />
              ) : (
                <ToggleLeft className="h-4 w-4 text-text-muted" />
              )}
              <span>{anyEnabled ? t('schedule.disableAll') : t('schedule.enableAll')}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => handleAddPolicy('notify')}
            className="inline-flex items-center justify-center gap-1 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-xs font-medium text-amber-600 dark:text-amber-300 hover:bg-amber-500/20 transition-colors whitespace-nowrap"
          >
            <Bell className="h-3.5 w-3.5 shrink-0" />
            <span>{t('fgaa:scheduleExtra.addReminder')}</span>
          </button>
          <button
            type="button"
            onClick={() => handleAddPolicy('run_task')}
            className="inline-flex items-center justify-center gap-1 rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-white hover:opacity-90 transition-opacity whitespace-nowrap"
          >
            <Plus className="h-3.5 w-3.5 shrink-0" />
            <span>{t('schedule.addPolicy')}</span>
          </button>
        </div>
      </div>

      {policies.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border bg-bg-secondary/50 px-4 py-6 text-center">
          <Clock className="mx-auto mb-2 h-7 w-7 text-text-muted" />
          <p className="text-sm text-text-secondary">{t('schedule.noPolicies')}</p>
          <p className="mt-1 text-xs text-text-muted">{t('schedule.noPoliciesHint')}</p>
        </div>
      ) : (
        <div className="space-y-2">
          {policies.map((policy) => (
            <PolicyCard
              key={policy.id}
              policy={policy}
              onUpdate={(updates) => handleUpdatePolicy(policy.id, updates)}
              onDelete={() => handleDeletePolicy(policy.id)}
              isExpanded={expandedPolicyId === policy.id}
              onToggleExpand={() =>
                setExpandedPolicyId(expandedPolicyId === policy.id ? null : policy.id)
              }
            />
          ))}
        </div>
      )}

      {policies.length > 0 && <p className="text-xs text-text-muted">{t('schedule.hint')}</p>}
    </div>
  );
}

export function SchedulePanel({ instanceId, onClose }: SchedulePanelProps) {
  const { t } = useTranslation();
  const panelRef = useRef<HTMLDivElement>(null);
  const { getActiveInstance, updateInstance } = useAppStore();
  const [expandedPolicyId, setExpandedPolicyId] = useState<string | null>(null);

  const instance = getActiveInstance();
  const policies = instance?.schedulePolicies || [];
  const anyEnabled = policies.some((p) => p.enabled);

  // 点击外部关闭面板
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (panelRef.current && !panelRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [onClose]);

  const handleAddPolicy = useCallback(() => {
    const localDeviceId = getLocalScheduleDeviceId();
    const newPolicy: SchedulePolicy = {
      id: generateId(),
      name: `${t('schedule.defaultPolicyName')} ${policies.length + 1}`,
      enabled: true,
      weekdays: [1, 2, 3, 4, 5], // 默认工作日
      times: ['08:00'], // 默认早上 8 点
      timezone: getLocalTimezone(),
      executorDeviceId: localDeviceId,
      executorDeviceName: t('fgaa:scheduleExtra.thisDevice'),
      pendingExecutorAck: false,
      updatedAt: new Date().toISOString(),
    };
    updateInstance(instanceId, {
      schedulePolicies: [...policies, newPolicy],
    });
    notifySyncDirty('schedule');
    setExpandedPolicyId(newPolicy.id);
  }, [instanceId, policies, t, updateInstance]);

  const handleUpdatePolicy = useCallback(
    (policyId: string, updates: Partial<SchedulePolicy>) => {
      const localDeviceId = getLocalScheduleDeviceId();
      const updatedPolicies = policies.map((p) =>
        p.id === policyId ? applyScheduleEditFromDevice(p, updates, localDeviceId) : p,
      );
      updateInstance(instanceId, { schedulePolicies: updatedPolicies });
      notifySyncDirty('schedule');
    },
    [instanceId, policies, updateInstance],
  );

  const handleDeletePolicy = useCallback(
    (policyId: string) => {
      const updatedPolicies = policies.filter((p) => p.id !== policyId);
      updateInstance(instanceId, { schedulePolicies: updatedPolicies });
      notifySyncDirty('schedule');
      if (expandedPolicyId === policyId) {
        setExpandedPolicyId(null);
      }
    },
    [instanceId, policies, expandedPolicyId, updateInstance],
  );

  const handleToggleAll = useCallback(() => {
    if (policies.length === 0) return;
    const nextEnabled = !anyEnabled;
    const updatedPolicies = policies.map((p) => ({ ...p, enabled: nextEnabled }));
    updateInstance(instanceId, { schedulePolicies: updatedPolicies });
  }, [anyEnabled, instanceId, policies, updateInstance]);

  return (
    <div
      ref={panelRef}
      className={clsx(
        'mxu-overlay-surface',
        'absolute bottom-full right-0 mb-2 w-80',
        'bg-bg-primary border border-border rounded-lg shadow-lg',
        'z-50',
      )}
    >
      {/* 头部 */}
      <div className="flex items-center justify-between px-4 py-3 border-b border-border">
        <div className="flex items-center gap-2">
          <Clock className="w-4 h-4 text-accent" />
          <span className="text-sm font-medium text-text-primary">{t('schedule.title')}</span>
        </div>
        <div className="flex items-center gap-1.5">
          {/* 总开关：启用/禁用所有策略 */}
          <button
            onClick={handleToggleAll}
            disabled={policies.length === 0}
            className={clsx(
              'p-1 rounded hover:bg-bg-hover',
              policies.length === 0 && 'opacity-50 cursor-not-allowed',
            )}
            title={anyEnabled ? t('schedule.disableAll') : t('schedule.enableAll')}
          >
            {anyEnabled ? (
              <ToggleRight className="w-5 h-5 text-accent" />
            ) : (
              <ToggleLeft className="w-5 h-5 text-text-muted" />
            )}
          </button>
          <button onClick={onClose} className="p-1 rounded hover:bg-bg-hover">
            <X className="w-4 h-4 text-text-muted" />
          </button>
        </div>
      </div>

      {/* 策略列表 */}
      <div className="p-3 space-y-2 max-h-96 overflow-y-auto">
        {policies.length === 0 ? (
          <div className="text-center py-6">
            <Clock className="w-8 h-8 text-text-muted mx-auto mb-2" />
            <p className="text-sm text-text-muted">{t('schedule.noPolicies')}</p>
            <p className="text-xs text-text-muted mt-1">{t('schedule.noPoliciesHint')}</p>
          </div>
        ) : (
          policies.map((policy) => (
            <PolicyCard
              key={policy.id}
              policy={policy}
              onUpdate={(updates) => handleUpdatePolicy(policy.id, updates)}
              onDelete={() => handleDeletePolicy(policy.id)}
              isExpanded={expandedPolicyId === policy.id}
              onToggleExpand={() =>
                setExpandedPolicyId(expandedPolicyId === policy.id ? null : policy.id)
              }
            />
          ))
        )}
      </div>

      {/* 添加按钮 */}
      <div className="px-3 pb-3">
        <button
          onClick={handleAddPolicy}
          className={clsx(
            'w-full flex items-center justify-center gap-2 px-3 py-2 rounded-lg',
            'text-sm text-text-secondary',
            'border border-dashed border-border',
            'hover:bg-bg-hover hover:border-border-strong',
            'transition-colors',
          )}
        >
          <Plus className="w-4 h-4" />
          <span>{t('schedule.addPolicy')}</span>
        </button>
      </div>

      {/* 提示信息 */}
      <div className="px-4 py-2 border-t border-border bg-bg-tertiary rounded-b-lg">
        <p className="text-xs text-text-muted">{t('schedule.hint')}</p>
      </div>
    </div>
  );
}
