import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  Check,
  CheckCheck,
  GitCompare,
  History,
  Layers,
  RotateCcw,
  X,
} from 'lucide-react';
import { CheckboxInput } from '@/components/FormControls';
import { SelectInput } from '@/components/ui/SelectInput';
import type { SandboxWorkspaceManager } from './sandboxWorkspace';
import type { ProfileScope, SandboxCandidate, SandboxPatchOperation, SandboxWorkspace } from './types';

function formatDiffValue(val: unknown): string {
  if (val === undefined) return '∅';
  if (val === null) return 'null';
  if (typeof val === 'string') return val.length > 64 ? `${val.slice(0, 61)}…` : val;
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  try {
    const json = JSON.stringify(val);
    return json.length > 72 ? `${json.slice(0, 69)}…` : json;
  } catch {
    return String(val);
  }
}

/**
 * Computes unmet dependencies for a selected subset of operations in a candidate.
 */
export function findUnmetSandboxDependencies(
  operations: readonly SandboxPatchOperation[],
  selectedOpIds: readonly string[],
): Array<{ opId: string; opLabel: string; missingDepId: string }> {
  const selected = new Set(selectedOpIds);
  const issues: Array<{ opId: string; opLabel: string; missingDepId: string }> = [];
  for (const op of operations) {
    if (!selected.has(op.opId)) continue;
    for (const dep of op.dependsOn ?? []) {
      if (!selected.has(dep)) {
        issues.push({ opId: op.opId, opLabel: op.label, missingDepId: dep });
      }
    }
  }
  return issues;
}

export interface SandboxWorkspacePanelProps {
  manager: SandboxWorkspaceManager;
  scope: ProfileScope;
  /** Optional external live baseline version resolver (defaults to workspace.baselineVersion). */
  getLiveBaselineVersion?: (workspace: SandboxWorkspace) => string;
  onCommitted?: (workspaceId: string, nextDraft: Record<string, unknown>, newVersion: number) => void;
}

export function SandboxWorkspacePanel({
  manager,
  scope,
  getLiveBaselineVersion,
  onCommitted,
}: SandboxWorkspacePanelProps) {
  const { t } = useTranslation('fgaa');
  const [rev, setRev] = useState(0);
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string>('');
  const [selectedOpsByCandidate, setSelectedOpsByCandidate] = useState<Record<string, string[]>>({});
  const [feedback, setFeedback] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  useEffect(() => {
    return manager.subscribe(() => setRev((v) => v + 1));
  }, [manager]);

  const workspaces = useMemo(() => {
    void rev;
    return manager.listWorkspaces(scope);
  }, [manager, scope, rev]);

  const activeWorkspace = useMemo(() => {
    if (workspaces.length === 0) return null;
    return workspaces.find((w) => w.workspaceId === selectedWorkspaceId) ?? workspaces[0];
  }, [workspaces, selectedWorkspaceId]);

  useEffect(() => {
    if (activeWorkspace && activeWorkspace.workspaceId !== selectedWorkspaceId) {
      setSelectedWorkspaceId(activeWorkspace.workspaceId);
    }
  }, [activeWorkspace, selectedWorkspaceId]);

  const getSelectedOpIds = (cand: SandboxCandidate): string[] => {
    const existing = selectedOpsByCandidate[cand.candidateId];
    if (existing !== undefined) return existing;
    return cand.operations.map((op) => op.opId);
  };

  const toggleOperation = (cand: SandboxCandidate, op: SandboxPatchOperation, checked: boolean) => {
    const current = new Set(getSelectedOpIds(cand));
    if (checked) {
      current.add(op.opId);
      // Auto-select declared prerequisites for smoother dependency-aware UX.
      for (const dep of op.dependsOn ?? []) {
        current.add(dep);
      }
    } else {
      current.delete(op.opId);
    }
    setSelectedOpsByCandidate((prev) => ({
      ...prev,
      [cand.candidateId]: [...current],
    }));
  };

  const handleApply = (cand: SandboxCandidate, selectedOpIds?: string[]) => {
    if (!activeWorkspace) return;
    setFeedback(null);
    const liveBaselineVersion = getLiveBaselineVersion
      ? getLiveBaselineVersion(activeWorkspace)
      : activeWorkspace.baselineVersion;
    const res = manager.applyCandidate({
      workspaceId: activeWorkspace.workspaceId,
      scope,
      candidateId: cand.candidateId,
      currentLiveBaselineVersion: liveBaselineVersion,
      ...(selectedOpIds ? { selectedOpIds } : {}),
    });
    if (!res.ok) {
      const detail =
        res.validationIssues.map((i) => i.message).join('; ') ||
        res.reason ||
        t('ai.sandbox.applyFailed');
      setFeedback({ kind: 'error', text: detail });
      return;
    }
    setFeedback({
      kind: 'success',
      text: t('ai.sandbox.appliedNotice', {
        count: res.appliedOpIds.length,
        version: res.newVersion ?? 1,
      }),
    });
    if (res.nextDraft && res.newVersion !== undefined) {
      onCommitted?.(activeWorkspace.workspaceId, res.nextDraft, res.newVersion);
    }
  };

  const handleReject = (cand: SandboxCandidate) => {
    if (!activeWorkspace) return;
    setFeedback(null);
    const removed = manager.rejectCandidate(activeWorkspace.workspaceId, scope, cand.candidateId);
    if (removed) {
      setFeedback({ kind: 'success', text: t('ai.sandbox.rejectedNotice', { label: cand.label }) });
    }
  };

  const handleRollback = (version: number) => {
    if (!activeWorkspace) return;
    setFeedback(null);
    const res = manager.restoreHistoryVersion(activeWorkspace.workspaceId, scope, version);
    if (!res.ok) {
      setFeedback({ kind: 'error', text: res.reason ?? t('ai.sandbox.rollbackFailed') });
      return;
    }
    setFeedback({
      kind: 'success',
      text: t('ai.sandbox.rolledBackNotice', { version, nextVersion: res.newVersion ?? version }),
    });
    if (res.nextDraft && res.newVersion !== undefined) {
      onCommitted?.(activeWorkspace.workspaceId, res.nextDraft, res.newVersion);
    }
  };

  if (!activeWorkspace) {
    return (
      <div
        data-testid="fgaa-sandbox-empty"
        className="rounded-xl border border-dashed border-border bg-bg-primary/50 p-4 text-center text-xs text-text-secondary space-y-1.5"
      >
        <Layers className="mx-auto h-5 w-5 text-text-muted" />
        <div className="font-medium text-text-primary">{t('ai.sandbox.emptyTitle')}</div>
        <p className="text-[11px] text-text-muted">{t('ai.sandbox.emptyDesc')}</p>
      </div>
    );
  }

  return (
    <div data-testid="fgaa-sandbox-panel" className="space-y-3 text-xs">
      <div className="rounded-xl border border-border bg-bg-primary p-3 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="inline-flex items-center gap-1.5 font-semibold text-text-primary">
            <GitCompare className="h-3.5 w-3.5 text-accent" />
            <span>{t('ai.sandbox.workspaceHeader')}</span>
          </div>
        </div>

        {workspaces.length > 1 && (
          <SelectInput
            aria-label={t('ai.sandbox.selectWorkspace')}
            value={activeWorkspace.workspaceId}
            onValueChange={setSelectedWorkspaceId}
            className="w-full"
          >
            {workspaces.map((ws, idx) => (
              <option key={ws.workspaceId} value={ws.workspaceId}>
                {t('ai.sandbox.workspaceOptionLabel', {
                  index: idx + 1,
                  count: ws.candidates.length,
                })}
              </option>
            ))}
          </SelectInput>
        )}

        <details
          data-testid="sandbox-workspace-tech-details"
          className="rounded-lg border border-border/70 bg-bg-secondary/60 px-2.5 py-1.5 text-[11px] text-text-secondary"
        >
          <summary className="cursor-pointer select-none font-medium text-text-secondary hover:text-text-primary">
            {t('ai.sandbox.techDetails')}
          </summary>
          <div className="mt-1.5 space-y-0.5 font-mono text-[10px] text-text-muted break-all">
            <div>{t('ai.sandbox.targetLabel', { target: activeWorkspace.targetId })}</div>
            <div>
              {t('ai.sandbox.baselineVersionLabel', { version: activeWorkspace.baselineVersion })}
            </div>
          </div>
        </details>
      </div>

      {feedback && (
        <div
          role={feedback.kind === 'error' ? 'alert' : 'status'}
          className={`flex items-start gap-2 rounded-xl border px-3 py-2 text-xs ${
            feedback.kind === 'error'
              ? 'border-error/30 bg-error/10 text-error'
              : 'border-accent/30 bg-accent/10 text-accent'
          }`}
        >
          {feedback.kind === 'error' ? (
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          ) : (
            <Check className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          )}
          <span className="min-w-0 break-words">{feedback.text}</span>
        </div>
      )}

      {/* Staged Candidates */}
      <div className="space-y-2.5">
        <div className="flex items-center justify-between text-[11px] font-medium text-text-secondary">
          <span>
            {t('ai.sandbox.candidatesHeading', { count: activeWorkspace.candidates.length })}
          </span>
        </div>

        {activeWorkspace.candidates.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border bg-bg-primary/40 p-3 text-center text-[11px] text-text-muted">
            {t('ai.sandbox.noCandidates')}
          </div>
        ) : (
          activeWorkspace.candidates.map((cand) => {
            const selectedIds = getSelectedOpIds(cand);
            const unmetDeps = findUnmetSandboxDependencies(cand.operations, selectedIds);
            return (
              <div
                key={cand.candidateId}
                data-testid={`sandbox-candidate-${cand.candidateId}`}
                className="rounded-xl border border-border bg-bg-primary p-3 space-y-2.5"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-semibold text-text-primary break-words">{cand.label}</div>
                    {cand.sourceNote && (
                      <div className="text-[11px] text-text-secondary">{cand.sourceNote}</div>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-1 text-[10px]">
                    {cand.metrics.turns !== undefined && (
                      <span className="rounded bg-bg-tertiary px-1.5 py-0.5 text-text-secondary">
                        {cand.metrics.turns}T
                      </span>
                    )}
                    {cand.metrics.minDamage !== undefined && (
                      <span className="rounded bg-bg-tertiary px-1.5 py-0.5 text-text-secondary">
                        min {cand.metrics.minDamage.toLocaleString()}
                      </span>
                    )}
                  </div>
                </div>

                {/* Readable per-operation checklist (technical paths & JSON diffs folded below) */}
                <div className="space-y-1.5">
                  {cand.operations.map((op) => {
                    const checked = selectedIds.includes(op.opId);
                    return (
                      <label
                        key={op.opId}
                        className="flex items-start gap-2 rounded-lg border border-border/80 bg-bg-secondary p-2 cursor-pointer hover:bg-bg-hover/60"
                      >
                        <CheckboxInput
                          checked={checked}
                          aria-label={op.label}
                          onChange={(e) => toggleOperation(cand, op, e.target.checked)}
                        />
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="font-medium text-text-primary break-words">
                            {op.label}
                          </div>
                        </div>
                      </label>
                    );
                  })}
                </div>

                {cand.operations.length > 0 && (
                  <details
                    data-testid={`sandbox-tech-details-${cand.candidateId}`}
                    className="rounded-lg border border-border/70 bg-bg-secondary/60 px-2.5 py-1.5 text-[11px] text-text-secondary"
                  >
                    <summary className="cursor-pointer select-none font-medium text-text-secondary hover:text-text-primary">
                      {t('ai.sandbox.techDetails')}
                    </summary>
                    <div className="mt-2 space-y-2">
                      {cand.operations.map((op) => (
                        <div
                          key={`tech-${op.opId}`}
                          className="rounded-md border border-border/60 bg-bg-primary p-2 space-y-1"
                        >
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-medium text-text-primary">{op.label}</span>
                            <span className="rounded bg-bg-tertiary px-1.5 py-0.5 font-mono text-[10px] text-text-secondary">
                              {op.category}
                            </span>
                          </div>
                          <div className="font-mono text-[10px] text-text-muted break-all">
                            {op.path}
                          </div>
                          <div className="flex flex-wrap items-center gap-1 font-mono text-[10px]">
                            <span className="rounded bg-error/10 px-1 py-0.5 text-error line-through">
                              {formatDiffValue(op.before)}
                            </span>
                            <span className="text-text-muted">→</span>
                            <span className="rounded bg-accent/10 px-1 py-0.5 text-accent">
                              {formatDiffValue(op.after)}
                            </span>
                          </div>
                          {op.dependsOn && op.dependsOn.length > 0 && (
                            <div className="text-[10px] text-text-muted">
                              {t('ai.sandbox.dependsOn', { deps: op.dependsOn.join(', ') })}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  </details>
                )}

                {unmetDeps.length > 0 && (
                  <div
                    role="alert"
                    className="rounded-lg border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-[11px] text-warning"
                  >
                    {t('ai.sandbox.missingDepWarning', {
                      count: unmetDeps.length,
                      dep:
                        cand.operations.find((o) => o.opId === unmetDeps[0].missingDepId)?.label ??
                        unmetDeps[0].missingDepId,
                    })}
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-1.5 pt-1">
                  <button
                    type="button"
                    disabled={selectedIds.length === 0}
                    onClick={() => handleApply(cand, selectedIds)}
                    className="inline-flex min-h-[36px] sm:min-h-0 items-center gap-1 rounded-lg border border-accent/40 bg-accent/10 px-2.5 py-1 text-xs font-medium text-accent hover:bg-accent/15 disabled:opacity-45 disabled:cursor-not-allowed"
                  >
                    <Check className="h-3.5 w-3.5" />
                    <span>
                      {t('ai.sandbox.acceptSelected', { count: selectedIds.length })}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleApply(cand)}
                    className="inline-flex min-h-[36px] sm:min-h-0 items-center gap-1 rounded-lg accent-action px-2.5 py-1 text-xs font-medium"
                  >
                    <CheckCheck className="h-3.5 w-3.5" />
                    <span>{t('ai.sandbox.acceptAll')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleReject(cand)}
                    className="inline-flex min-h-[36px] sm:min-h-0 items-center gap-1 rounded-lg border border-border bg-bg-secondary px-2 py-1 text-xs text-text-secondary hover:bg-bg-hover hover:text-error"
                  >
                    <X className="h-3.5 w-3.5" />
                    <span>{t('ai.sandbox.reject')}</span>
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* History & Rollback */}
      {activeWorkspace.history.length > 0 && (
        <div className="rounded-xl border border-border bg-bg-primary p-3 space-y-2">
          <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-text-primary">
            <History className="h-3.5 w-3.5 text-text-secondary" />
            <span>
              {t('ai.sandbox.historyHeading', { count: activeWorkspace.history.length })}
            </span>
          </div>
          <div className="space-y-1.5">
            {[...activeWorkspace.history].reverse().map((entry, idx) => {
              const isLatest = idx === 0;
              return (
                <div
                  key={entry.version}
                  className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-bg-secondary px-2.5 py-1.5"
                >
                  <div className="min-w-0">
                    <div className="font-medium text-text-primary truncate">
                      v{entry.version} · {entry.note}
                    </div>
                    <div className="text-[10px] text-text-muted">
                      {new Date(entry.savedAt).toLocaleTimeString()}
                    </div>
                  </div>
                  {!isLatest && (
                    <button
                      type="button"
                      onClick={() => handleRollback(entry.version)}
                      className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-border bg-bg-primary px-2 py-1 text-[11px] text-text-secondary hover:bg-bg-hover hover:text-text-primary"
                    >
                      <RotateCcw className="h-3 w-3" />
                      <span>{t('ai.sandbox.rollback')}</span>
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
