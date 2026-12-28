import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import { AlertTriangle, Check, GitMerge, Trash2, X } from 'lucide-react';
import { CheckboxInput, formInputClass } from '@/components/FormControls';
import { ModalDialog } from '@/components/ui/Modal';
import { useCompactLandscape } from './useCompactLandscape';
import {
  resolveEffectiveMaxWaves,
  type ConditionalTurnBlock,
} from './conditionalBattle';
import {
  collectTurnBranches,
  createTurnMerge,
  formatWaveList,
  removeTurnMerge,
  updateTurnMergeSources,
  type TurnBranchEndpoint,
  type TurnBranchRef,
} from './conditionalBattleTree';

export interface BranchConvergeModalProps {
  open: boolean;
  onClose: () => void;
  turn: ConditionalTurnBlock;
  editingMergeId: string | null;
  maxWaves?: number;
  questWaveCount?: number | null;
  zIndexClass?: string;
  onConfirm: (nextTurn: ConditionalTurnBlock, mergeId: string) => void;
  onRemoveMerge?: (nextTurn: ConditionalTurnBlock) => void;
}

function endpointKey(ep: TurnBranchRef): string {
  return `${ep.branchInstId}:${ep.branchId}`;
}

export function BranchConvergeModal({
  open,
  onClose,
  turn,
  editingMergeId,
  maxWaves,
  questWaveCount,
  zIndexClass = 'z-[1320]',
  onConfirm,
  onRemoveMerge,
}: BranchConvergeModalProps) {
  const { t } = useTranslation('fgaa');
  const compactLandscape = useCompactLandscape();
  const [label, setLabel] = useState('');
  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
  const effectiveMaxWaves = resolveEffectiveMaxWaves({
    questWaveCount: questWaveCount ?? null,
    fallback: maxWaves ?? 3,
  });

  // Strictly enforce forward-only acyclic DAG sources when editing an existing merge:
  // only branches in turn.actions or earlier merges (index < editingMergeIdx) are eligible.
  const eligibleEndpoints = useMemo<TurnBranchEndpoint[]>(() => {
    if (!editingMergeId) {
      return collectTurnBranches(turn, { maxWaves: effectiveMaxWaves });
    }
    const merges = turn.merges ?? [];
    const editIdx = merges.findIndex((m) => m.id === editingMergeId);
    if (editIdx < 0) return collectTurnBranches(turn, { maxWaves: effectiveMaxWaves });
    const acyclicScope: ConditionalTurnBlock = {
      ...turn,
      merges: merges.slice(0, editIdx),
    };
    return collectTurnBranches(acyclicScope, { maxWaves: effectiveMaxWaves });
  }, [turn, editingMergeId, effectiveMaxWaves]);

  useEffect(() => {
    if (!open) return;
    if (editingMergeId) {
      const merges = turn.merges ?? [];
      const existingIdx = merges.findIndex((m) => m.id === editingMergeId);
      const existing = existingIdx >= 0 ? merges[existingIdx] : undefined;
      setLabel(
        existing?.label ??
          t('conditionalBattle.router.convergeDefaultName', {
            index: Math.max(1, existingIdx + 1),
          }),
      );
      setSelectedKeys(
        eligibleEndpoints
          .filter((ep) => ep.convergeTo === editingMergeId)
          .map((ep) => endpointKey(ep)),
      );
    } else {
      const nextIdx = (turn.merges?.length ?? 0) + 1;
      setLabel(t('conditionalBattle.router.convergeDefaultName', { index: nextIdx }));
      const unmerged = eligibleEndpoints.filter((ep) => !ep.convergeTo);
      const initialSelection =
        unmerged.length >= 2 ? unmerged.slice(0, 2) : eligibleEndpoints.slice(0, 2);
      setSelectedKeys(initialSelection.map((ep) => endpointKey(ep)));
    }
  }, [open, editingMergeId, turn, eligibleEndpoints, t]);

  const toggleSource = (key: string) => {
    setSelectedKeys((prev) =>
      prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key],
    );
  };

  const selectedEndpoints = useMemo<TurnBranchEndpoint[]>(() => {
    const selectedSet = new Set(selectedKeys);
    return eligibleEndpoints.filter((ep) => selectedSet.has(endpointKey(ep)));
  }, [selectedKeys, eligibleEndpoints]);

  const selectedRefs = useMemo<TurnBranchRef[]>(
    () =>
      selectedEndpoints.map((ep) => ({
        branchInstId: ep.branchInstId,
        branchId: ep.branchId,
      })),
    [selectedEndpoints],
  );

  const waveMismatchUnion = useMemo<number[] | null>(() => {
    if (selectedEndpoints.length < 2) return null;
    const signatures = new Set(
      selectedEndpoints.map((ep) => [...ep.exitWaves].sort((a, b) => a - b).join(',')),
    );
    if (signatures.size <= 1) return null;
    return [...new Set(selectedEndpoints.flatMap((ep) => ep.exitWaves))].sort((a, b) => a - b);
  }, [selectedEndpoints]);

  const canSubmit = selectedRefs.length >= 2;
  const title = editingMergeId
    ? t('conditionalBattle.router.editMerge')
    : t('conditionalBattle.router.convergeTitle');

  const handleConfirm = () => {
    if (!canSubmit) return;
    const trimmed = label.trim() || undefined;
    if (editingMergeId) {
      const nextTurn = updateTurnMergeSources(turn, editingMergeId, selectedRefs, trimmed);
      onConfirm(nextTurn, editingMergeId);
    } else {
      const { turn: nextTurn, mergeId } = createTurnMerge(turn, selectedRefs, trimmed);
      onConfirm(nextTurn, mergeId);
    }
  };

  const renderSourceRow = (ep: TurnBranchEndpoint) => {
    const key = endpointKey(ep);
    const checked = selectedKeys.includes(key);
    const otherMerge =
      ep.convergeTo && ep.convergeTo !== editingMergeId
        ? (turn.merges ?? []).find((m) => m.id === ep.convergeTo)
        : null;
    return (
      <label
        key={key}
        data-testid={`converge-source-${ep.branchInstId}-${ep.branchId}`}
        className={clsx(
          'flex cursor-pointer items-center justify-between gap-2 rounded-xl border transition-colors min-w-0',
          compactLandscape ? 'min-h-[40px] px-2.5 py-1.5' : 'min-h-[44px] px-3 py-2',
          checked
            ? 'border-accent/50 bg-accent/10'
            : 'border-border bg-bg-secondary hover:bg-bg-hover',
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <CheckboxInput checked={checked} onChange={() => toggleSource(key)} />
          <span
            className={clsx(
              'min-w-0 truncate font-medium text-text-primary',
              compactLandscape ? 'text-xs' : 'text-sm',
            )}
          >
            {ep.pathLabel}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {ep.exitWaves.length > 0 && (
            <span className="rounded-full border border-border bg-bg-tertiary px-1.5 py-0.5 font-mono text-[10px] font-medium text-text-secondary">
              {formatWaveList(ep.exitWaves)}
            </span>
          )}
          {otherMerge && (
            <span className="rounded-full border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
              {otherMerge.label || t('conditionalBattle.router.convergeRowBadge')}
            </span>
          )}
        </div>
      </label>
    );
  };

  const renderAlerts = () => (
    <>
      {!canSubmit && (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300"
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span>{t('conditionalBattle.router.convergeNeedTwo')}</span>
        </div>
      )}

      {canSubmit && waveMismatchUnion && waveMismatchUnion.length > 0 && (
        <div
          role="status"
          data-testid="converge-wave-mismatch-warn"
          className="flex items-start gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300"
        >
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="min-w-0 flex-1 leading-relaxed">
            {t('conditionalBattle.router.waveMismatchWarn', {
              waves: formatWaveList(waveMismatchUnion),
            })}
          </span>
        </div>
      )}
    </>
  );

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      ariaLabel={title}
      zIndexClass={zIndexClass}
      mobileVariant={compactLandscape ? 'center' : 'sheet'}
      size={compactLandscape ? undefined : 'md'}
      backdropClassName={compactLandscape ? 'p-0 items-stretch bg-black/55' : undefined}
      panelClassName={
        compactLandscape
          ? 'max-w-none h-dvh max-h-dvh rounded-none border-0'
          : undefined
      }
      data-testid="branch-converge-modal"
    >
      {/* Header (merges actions in compact landscape to eliminate bottom bar) */}
      <div
        className={clsx(
          'flex shrink-0 items-center justify-between gap-2 border-b border-border bg-bg-secondary',
          compactLandscape ? 'min-h-[44px] px-3 py-1.5' : 'px-4 py-3',
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {compactLandscape && (
            <button
              type="button"
              onClick={onClose}
              aria-label={t('conditionalBattle.actions.close')}
              title={t('conditionalBattle.actions.close')}
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-border bg-bg-primary text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <X className="h-4 w-4" />
            </button>
          )}
          <span
            className={clsx(
              'flex shrink-0 items-center justify-center rounded-xl bg-accent/12 text-accent',
              compactLandscape ? 'h-7 w-7' : 'h-9 w-9',
            )}
          >
            <GitMerge className={compactLandscape ? 'h-4 w-4' : 'h-[18px] w-[18px]'} />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className={clsx('truncate font-semibold text-text-primary', compactLandscape ? 'text-[13px]' : 'text-sm')}>
              {title}
            </h2>
            {!compactLandscape && (
              <p className="mt-0.5 truncate text-xs text-text-secondary">
                {t('conditionalBattle.router.convergeSelectAny')}
              </p>
            )}
          </div>
        </div>

        {compactLandscape ? (
          <div className="flex shrink-0 items-center gap-1.5">
            {editingMergeId && onRemoveMerge && (
              <button
                type="button"
                onClick={() => onRemoveMerge(removeTurnMerge(turn, editingMergeId))}
                className="inline-flex min-h-[32px] items-center gap-1 rounded-lg border border-error/35 bg-error/10 px-2.5 text-xs font-semibold text-error transition-colors hover:bg-error/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-error"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>{t('conditionalBattle.router.removeMerge')}</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="inline-flex min-h-[32px] items-center justify-center rounded-lg border border-border bg-bg-primary px-3 text-xs font-medium text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              {t('formation.cancel')}
            </button>
            <button
              type="button"
              disabled={!canSubmit}
              onClick={handleConfirm}
              className="inline-flex min-h-[32px] items-center justify-center gap-1 rounded-lg accent-action px-3.5 text-xs font-semibold transition-opacity disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <Check className="h-3.5 w-3.5 shrink-0" />
              <span>{t('conditionalBattle.actions.done')}</span>
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={onClose}
            aria-label={t('conditionalBattle.actions.close')}
            title={t('conditionalBattle.actions.close')}
            className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-border/80 bg-bg-primary/80 text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        )}
      </div>

      {/* Body: 2-Column Landscape Workspace vs Vertical Desktop/Portrait Card */}
      {compactLandscape ? (
        <div className="grid min-h-0 flex-1 grid-cols-[minmax(200px,0.36fr)_minmax(0,0.64fr)] overflow-hidden bg-bg-primary">
          <div className="min-h-0 overflow-y-auto overflow-x-hidden border-r border-border bg-bg-secondary/35 p-3 space-y-2.5">
            <div className="space-y-1">
              <label className="block text-xs font-medium text-text-secondary">
                {t('conditionalBattle.router.convergeRowBadge')}
              </label>
              <input
                type="text"
                aria-label={t('conditionalBattle.router.convergeRowBadge')}
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                className="w-full min-h-[30px] rounded-lg border border-border bg-bg-secondary px-2.5 py-1 text-xs text-text-primary focus:outline-none focus:border-accent focus-visible:ring-2 focus-visible:ring-accent"
              />
            </div>
            <p className="text-xs leading-relaxed text-text-secondary">
              {t('conditionalBattle.router.convergeSelectAny')}
            </p>
            {renderAlerts()}
          </div>

          <div className="min-h-0 overflow-y-auto overflow-x-hidden p-3 space-y-2">
            <div className="text-xs font-semibold text-text-secondary">
              {t('conditionalBattle.router.convergeSelectSources')}
            </div>
            <div className="grid grid-cols-2 gap-2">
              {eligibleEndpoints.map((ep) => renderSourceRow(ep))}
            </div>
          </div>
        </div>
      ) : (
        <>
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto bg-bg-primary p-4">
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-text-secondary">
                {t('conditionalBattle.router.convergeRowBadge')}
              </label>
              <input
                type="text"
                aria-label={t('conditionalBattle.router.convergeRowBadge')}
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                className={clsx(formInputClass, 'w-full min-h-[40px]')}
              />
            </div>

            <div className="space-y-2">
              <div className="text-xs font-semibold text-text-secondary">
                {t('conditionalBattle.router.convergeSelectSources')}
              </div>
              <div className="space-y-1.5">
                {eligibleEndpoints.map((ep) => renderSourceRow(ep))}
              </div>
            </div>

            {renderAlerts()}
          </div>

          {/* Footer (Desktop & Portrait) */}
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border bg-bg-tertiary/30 px-4 py-2.5">
            <div>
              {editingMergeId && onRemoveMerge && (
                <button
                  type="button"
                  onClick={() => onRemoveMerge(removeTurnMerge(turn, editingMergeId))}
                  className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-error/35 bg-error/10 px-3 text-xs font-semibold text-error transition-colors hover:bg-error/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-error"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>{t('conditionalBattle.router.removeMerge')}</span>
                </button>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="inline-flex min-h-[40px] items-center justify-center rounded-xl border border-border bg-bg-secondary px-4 text-xs font-medium text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                {t('formation.cancel')}
              </button>
              <button
                type="button"
                disabled={!canSubmit}
                onClick={handleConfirm}
                className="inline-flex min-h-[40px] items-center justify-center rounded-xl accent-action px-5 text-xs font-semibold transition-opacity disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                {t('conditionalBattle.actions.done')}
              </button>
            </div>
          </div>
        </>
      )}
    </ModalDialog>
  );
}
