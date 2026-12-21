import { useState } from 'react';
import { ShieldAlert, HelpCircle, CheckCircle2, Clock } from 'lucide-react';
import type { UserInteractionAnswer } from './interactionTools';
import type { PendingUserInteraction } from './types';

export interface HostInteractionCardProps {
  interaction: PendingUserInteraction;
  readOnly?: boolean;
  onResolve?: (answer: UserInteractionAnswer) => void;
}

/**
 * Host-rendered interactive selection / permission card for `user.ask` and `permission.request`.
 * Historical cards are strictly read-only and never replay past approvals.
 */
export function HostInteractionCard({
  interaction,
  readOnly = false,
  onResolve,
}: HostInteractionCardProps) {
  const defaultSelected = interaction.options.find((o) => !o.disabled && o.recommended)?.id ??
    interaction.options.find((o) => !o.disabled)?.id;
  const [selectedIds, setSelectedIds] = useState<string[]>(defaultSelected ? [defaultSelected] : []);
  const [groupSelections, setGroupSelections] = useState<Record<string, string[]>>(() => {
    const init: Record<string, string[]> = {};
    for (const g of interaction.groups ?? []) {
      const def = g.options.find((o) => !o.disabled && o.recommended)?.id ?? g.options[0]?.id;
      if (def) init[g.groupId] = [def];
    }
    return init;
  });
  const [freeText, setFreeText] = useState('');

  const isClosed = readOnly || interaction.status !== 'pending';

  const toggleOption = (id: string) => {
    if (isClosed) return;
    if (interaction.selectionMode === 'multi') {
      setSelectedIds((prev) =>
        prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
      );
    } else {
      setSelectedIds([id]);
    }
  };

  const toggleGroupOption = (groupId: string, mode: 'single' | 'multi', optId: string) => {
    if (isClosed) return;
    setGroupSelections((prev) => {
      const cur = prev[groupId] ?? [];
      if (mode === 'multi') {
        return {
          ...prev,
          [groupId]: cur.includes(optId) ? cur.filter((x) => x !== optId) : [...cur, optId],
        };
      }
      return { ...prev, [groupId]: [optId] };
    });
  };

  const submit = (action: UserInteractionAnswer['action']) => {
    if (isClosed || !onResolve) return;
    const dest = (groupSelections.data_destination?.[0] as
      | 'local_only'
      | 'allow_summary_to_model'
      | undefined) ?? interaction.dataDestination ?? 'local_only';
    onResolve({
      requestId: interaction.requestId,
      action,
      selectedOptionIds: selectedIds,
      groupSelections,
      dataDestination: dest,
      freeText: freeText.trim() || undefined,
      confirmedByHostUi: true,
    });
  };

  return (
    <div className="rounded-xl border border-amber-500/35 bg-bg-secondary p-3.5 text-xs shadow-sm space-y-3">
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2 font-semibold text-text-primary">
          {interaction.kind === 'permission' ? (
            <ShieldAlert className="h-4 w-4 shrink-0 text-amber-500" />
          ) : (
            <HelpCircle className="h-4 w-4 shrink-0 text-accent" />
          )}
          <span>{interaction.title}</span>
        </div>
        {isClosed && (
          <span className="inline-flex items-center gap-1 rounded-full bg-bg-tertiary px-2 py-0.5 text-[11px] text-text-secondary">
            <CheckCircle2 className="h-3 w-3 text-emerald-500" />
            {interaction.status === 'resolved'
              ? '已处理'
              : interaction.status === 'cancelled'
                ? '已取消'
                : '历史记录'}
          </span>
        )}
      </div>

      <p className="text-text-secondary leading-relaxed">{interaction.description}</p>

      {(interaction.targetProfileLabel || interaction.targetDeviceLabel || interaction.estimatedPages?.length) && (
        <div className="rounded-lg border border-border bg-bg-primary/70 px-2.5 py-2 space-y-1 text-[11px] text-text-secondary">
          {interaction.targetProfileLabel && <div>目标档案：{interaction.targetProfileLabel}</div>}
          {interaction.targetDeviceLabel && <div>目标设备：{interaction.targetDeviceLabel}</div>}
          {interaction.estimatedPages && interaction.estimatedPages.length > 0 && (
            <div>预计读取页面：{interaction.estimatedPages.join('、')}</div>
          )}
        </div>
      )}

      <div className="space-y-1.5">
        <div className="font-medium text-text-primary">选择方式</div>
        <div className="space-y-1.5">
          {interaction.options.map((opt) => {
            const checked = selectedIds.includes(opt.id);
            return (
              <button
                key={opt.id}
                type="button"
                disabled={isClosed || opt.disabled}
                onClick={() => toggleOption(opt.id)}
                className={`w-full rounded-lg border px-3 py-2 text-left transition-colors ${
                  opt.disabled
                    ? 'cursor-not-allowed border-border/60 bg-bg-primary/40 opacity-55'
                    : checked
                      ? 'border-accent bg-accent/10 text-text-primary'
                      : 'border-border bg-bg-primary hover:bg-bg-hover text-text-primary'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium">{opt.label}</span>
                  {opt.recommended && !opt.disabled && (
                    <span className="rounded bg-accent/15 px-1.5 py-0.5 text-[10px] text-accent">
                      推荐
                    </span>
                  )}
                </div>
                {opt.description && !opt.disabled && (
                  <div className="mt-0.5 text-[11px] text-text-secondary">{opt.description}</div>
                )}
                {opt.disabled && opt.disabledReason && (
                  <div className="mt-0.5 text-[11px] text-amber-600 dark:text-amber-300">
                    不可用：{opt.disabledReason}
                  </div>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {interaction.groups?.map((group) => (
        <div key={group.groupId} className="space-y-1.5">
          <div className="font-medium text-text-primary">{group.label}</div>
          <div className="flex flex-wrap gap-1.5">
            {group.options.map((opt) => {
              const active = (groupSelections[group.groupId] ?? []).includes(opt.id);
              return (
                <button
                  key={opt.id}
                  type="button"
                  disabled={isClosed || opt.disabled}
                  onClick={() => toggleGroupOption(group.groupId, group.selectionMode, opt.id)}
                  className={`rounded-lg border px-2.5 py-1 text-[11px] transition-colors ${
                    active
                      ? 'border-accent bg-accent/15 font-medium text-accent'
                      : 'border-border bg-bg-primary text-text-secondary hover:bg-bg-hover'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>
      ))}

      {interaction.allowFreeText && !isClosed && (
        <input
          type="text"
          value={freeText}
          onChange={(e) => setFreeText(e.target.value)}
          placeholder="补充说明（可选）…"
          className="w-full rounded-lg border border-border bg-bg-primary px-2.5 py-1.5 text-xs text-text-primary focus:border-accent focus:outline-none"
        />
      )}

      {interaction.riskNotice && (
        <div className="text-[11px] text-text-secondary leading-relaxed">
          安全说明：{interaction.riskNotice}
        </div>
      )}

      {!isClosed && (
        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={() => submit('cancel')}
            className="rounded-lg border border-border bg-bg-primary px-3 py-1.5 text-xs text-text-secondary hover:bg-bg-hover"
          >
            取消
          </button>
          <button
            type="button"
            onClick={() => submit('later')}
            className="inline-flex items-center gap-1 rounded-lg border border-border bg-bg-primary px-3 py-1.5 text-xs text-text-primary hover:bg-bg-hover"
          >
            <Clock className="h-3 w-3" />
            稍后处理
          </button>
          <button
            type="button"
            disabled={selectedIds.length === 0}
            onClick={() => submit('confirm')}
            className="rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50"
          >
            确认本次选择
          </button>
        </div>
      )}
    </div>
  );
}
