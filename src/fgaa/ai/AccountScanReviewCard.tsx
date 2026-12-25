import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Loader2,
  ScanSearch,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { CheckboxInput, formInputClass } from '@/components/FormControls';
import { SelectInput } from '@/components/ui/SelectInput';
import {
  isAccountScanReadOnlySafe,
  type AccountScanDraft,
  type AccountScanReviewStore,
  type AccountScanScope,
} from './accountScanBridge';
import type { AccountSnapshotStore } from './accountSnapshot';
import type { ArtifactStore } from './artifactStore';
import type { ProfileScope } from './types';

export interface AccountScanReviewCardProps {
  reviewStore: AccountScanReviewStore;
  snapshotStore: AccountSnapshotStore;
  artifacts?: ArtifactStore;
  scope: ProfileScope;
  onTriggerScan?: (scanScope: AccountScanScope) => Promise<{ ok: boolean; reason?: string }>;
  onApplied?: (snapshotVersion: number) => void;
}

export function AccountScanReviewCard({
  reviewStore,
  snapshotStore,
  artifacts,
  scope,
  onTriggerScan,
  onApplied,
}: AccountScanReviewCardProps) {
  const { t } = useTranslation('fgaa');
  const [rev, setRev] = useState(0);
  const [scanScope, setScanScope] = useState<AccountScanScope>('materials');
  const [triggering, setTriggering] = useState(false);
  const [statusMessage, setStatusMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(
    null,
  );
  const [acceptedPendingByDraft, setAcceptedPendingByDraft] = useState<Record<string, string[]>>({});
  const [editedQtyByDraft, setEditedQtyByDraft] = useState<Record<string, Record<string, string>>>({});

  useEffect(() => {
    return reviewStore.subscribe(() => setRev((v) => v + 1));
  }, [reviewStore]);

  const drafts = useMemo(() => {
    void rev;
    return reviewStore.listDrafts(scope).filter((d) => d.status !== 'discarded');
  }, [reviewStore, scope, rev]);

  const handleStartScan = async () => {
    if (!onTriggerScan || triggering) return;
    setTriggering(true);
    setStatusMessage(null);
    try {
      const res = await onTriggerScan(scanScope);
      if (res.ok) {
        setStatusMessage({ kind: 'ok', text: t('ai.accountScan.triggeredNotice') });
      } else {
        setStatusMessage({
          kind: 'error',
          text: res.reason ?? t('ai.accountScan.triggerFailed'),
        });
      }
    } catch (err) {
      setStatusMessage({
        kind: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTriggering(false);
    }
  };

  const togglePendingRow = (draftId: string, rowKey: string, checked: boolean) => {
    setAcceptedPendingByDraft((prev) => {
      const curr = new Set(prev[draftId] ?? []);
      if (checked) curr.add(rowKey);
      else curr.delete(rowKey);
      return { ...prev, [draftId]: [...curr] };
    });
  };

  const handleApplyDraft = (draft: AccountScanDraft) => {
    setStatusMessage(null);
    const acceptedKeys = acceptedPendingByDraft[draft.draftId] ?? [];
    const editsRaw = editedQtyByDraft[draft.draftId] ?? {};
    const editedFieldsByRowKey: Record<string, Record<string, string | number | boolean | null>> = {};
    for (const [rowKey, rawVal] of Object.entries(editsRaw)) {
      const trimmed = rawVal.trim();
      if (!trimmed) continue;
      if (draft.scope === 'class_boards' || draft.scope === 'grand_class_boards') {
        if (/^\d+\s*\/\s*\d+$/.test(trimmed)) {
          editedFieldsByRowKey[rowKey] = { ratio: trimmed };
        } else {
          const numeric = Number(trimmed);
          editedFieldsByRowKey[rowKey] = {
            unlocked: Number.isFinite(numeric) ? Math.max(0, Math.round(numeric)) : trimmed,
          };
        }
      } else if (draft.scope === 'servants') {
        const numeric = Number(trimmed);
        editedFieldsByRowKey[rowKey] = {
          level: Number.isFinite(numeric) ? Math.max(1, Math.round(numeric)) : trimmed,
        };
      } else {
        const numeric = Number(trimmed);
        editedFieldsByRowKey[rowKey] = {
          quantity: Number.isFinite(numeric) ? Math.max(0, Math.round(numeric)) : trimmed,
        };
      }
    }

    const res = reviewStore.confirmApply({
      draftId: draft.draftId,
      snapshotStore,
      artifacts,
      scope,
      acceptedPendingRowKeys: acceptedKeys,
      editedFieldsByRowKey,
    });
    if (!res.ok) {
      setStatusMessage({
        kind: 'error',
        text: res.reason ?? t('ai.accountScan.writebackFailed'),
      });
      return;
    }
    setStatusMessage({
      kind: 'ok',
      text: t('ai.accountScan.writebackSuccess', {
        verified: res.appliedVerifiedCount,
        pending: res.appliedPendingCount,
        version: res.snapshotVersion ?? 1,
      }),
    });
    if (res.snapshotVersion !== undefined) {
      onApplied?.(res.snapshotVersion);
    }
  };

  return (
    <section
      data-testid="fgaa-account-scan-section"
      className="rounded-2xl border border-border bg-bg-secondary p-4 space-y-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="inline-flex items-center gap-1.5 text-sm font-semibold text-text-primary">
            <ScanSearch className="h-4 w-4 text-accent" />
            <span>{t('ai.accountScan.title')}</span>
          </div>
          <p className="mt-0.5 text-xs text-text-secondary">{t('ai.accountScan.subtitle')}</p>
        </div>

        {onTriggerScan && (
          <div className="flex flex-wrap items-center gap-2">
            <SelectInput
              aria-label={t('ai.accountScan.scopeAria')}
              value={scanScope}
              onValueChange={(val) => setScanScope(val as AccountScanScope)}
              className="w-32"
            >
              <option value="materials">{t('ai.accountScan.scopeMaterials')}</option>
              <option value="servants">{t('ai.accountScan.scopeServants')}</option>
              <option value="class_boards">{t('ai.accountScan.scopeClassBoards')}</option>
              <option value="grand_class_boards">{t('ai.accountScan.scopeGrandBoards')}</option>
            </SelectInput>
            <button
              type="button"
              disabled={triggering}
              onClick={() => void handleStartScan()}
              className="inline-flex min-h-[38px] sm:min-h-0 items-center gap-1.5 rounded-lg accent-action px-3 py-1.5 text-xs font-medium disabled:opacity-50"
            >
              {triggering ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <ScanSearch className="h-3.5 w-3.5" />
              )}
              <span>{t('ai.accountScan.startReadOnlyScan')}</span>
            </button>
          </div>
        )}
      </div>

      {statusMessage && (
        <div
          role={statusMessage.kind === 'error' ? 'alert' : 'status'}
          className={`flex items-start gap-2 rounded-xl border px-3 py-2 text-xs ${
            statusMessage.kind === 'error'
              ? 'border-error/30 bg-error/10 text-error'
              : 'border-accent/30 bg-accent/10 text-accent'
          }`}
        >
          {statusMessage.kind === 'error' ? (
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          ) : (
            <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          )}
          <span className="min-w-0 break-words">{statusMessage.text}</span>
        </div>
      )}

      {drafts.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border bg-bg-primary/50 p-4 text-center text-xs text-text-secondary">
          {t('ai.accountScan.empty')}
        </div>
      ) : (
        <div className="space-y-3">
          {drafts.map((draft) => {
            const acceptedKeys = acceptedPendingByDraft[draft.draftId] ?? [];
            const edits = editedQtyByDraft[draft.draftId] ?? {};
            const readOnlySafe = isAccountScanReadOnlySafe(draft);
            const navTaps = draft.navigationTapsEmitted ?? 0;
            return (
              <div
                key={draft.draftId}
                data-testid={`account-scan-draft-${draft.draftId}`}
                className="rounded-xl border border-border bg-bg-primary p-3 space-y-2.5 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-text-primary">
                      {t('ai.accountScan.draftSummary', {
                        scope: draft.scope,
                        screens: draft.scannedScreens,
                      })}
                    </span>
                    <span
                      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                        readOnlySafe
                          ? 'bg-accent/10 text-accent'
                          : 'bg-error/10 text-error'
                      }`}
                    >
                      <ShieldCheck className="h-3 w-3" />
                      {readOnlySafe
                        ? navTaps > 0
                          ? t('ai.accountScan.readOnlyVerifiedWithNav', { navTaps })
                          : t('ai.accountScan.readOnlyVerified')
                        : t('ai.accountScan.readOnlyViolated')}
                    </span>
                  </div>
                  <span className="text-[11px] text-text-secondary">
                    {t('ai.accountScan.rowCounts', {
                      verified: draft.verifiedRows.length,
                      pending: draft.pendingReviewRows.length,
                    })}
                  </span>
                </div>

                {draft.pendingReviewRows.length > 0 && draft.status === 'pending_review' && (
                  <div className="space-y-1.5 rounded-lg border border-border/80 bg-bg-secondary p-2.5">
                    <div className="text-[11px] font-medium text-text-secondary">
                      {t('ai.accountScan.pendingRowsHeading')}
                    </div>
                    {draft.pendingReviewRows.slice(0, 12).map((row) => {
                      const checked = acceptedKeys.includes(row.rowKey);
                      const initialVal =
                        row.fields.quantity ??
                        row.fields.count ??
                        row.fields.ratio ??
                        row.fields.unlocked ??
                        row.fields.level ??
                        '';
                      return (
                        <div
                          key={row.rowKey}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-bg-primary px-2 py-1.5"
                        >
                          <label className="flex min-w-0 flex-1 items-center gap-2 cursor-pointer">
                            <CheckboxInput
                              checked={checked}
                              aria-label={row.displayName}
                              onChange={(e) =>
                                togglePendingRow(draft.draftId, row.rowKey, e.target.checked)
                              }
                            />
                            <span className="truncate font-medium text-text-primary">
                              {row.displayName}
                            </span>
                            <span className="text-[10px] text-text-muted">
                              ({Math.round(row.confidence * 100)}%)
                            </span>
                          </label>
                          <input
                            type="text"
                            aria-label={`${row.displayName} value`}
                            value={edits[row.rowKey] ?? String(initialVal ?? '')}
                            onChange={(e) =>
                              setEditedQtyByDraft((prev) => ({
                                ...prev,
                                [draft.draftId]: {
                                  ...(prev[draft.draftId] ?? {}),
                                  [row.rowKey]: e.target.value,
                                },
                              }))
                            }
                            placeholder={t('ai.accountScan.editPlaceholder')}
                            className={`${formInputClass} w-24 bg-bg-secondary px-2 py-1 text-xs`}
                          />
                        </div>
                      );
                    })}
                  </div>
                )}

                {draft.status === 'pending_review' ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={!readOnlySafe}
                      onClick={() => handleApplyDraft(draft)}
                      className="inline-flex min-h-[36px] sm:min-h-0 items-center gap-1 rounded-lg accent-action px-3 py-1.5 text-xs font-medium disabled:opacity-45 disabled:cursor-not-allowed"
                    >
                      <Check className="h-3.5 w-3.5" />
                      <span>{t('ai.accountScan.confirmWriteback')}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => reviewStore.discardDraft(draft.draftId)}
                      className="inline-flex min-h-[36px] sm:min-h-0 items-center gap-1 rounded-lg border border-border bg-bg-secondary px-2.5 py-1.5 text-xs text-text-secondary hover:bg-bg-hover hover:text-error"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      <span>{t('ai.accountScan.discard')}</span>
                    </button>
                  </div>
                ) : (
                  <div className="text-[11px] text-accent">
                    {t('ai.accountScan.appliedBadge', {
                      version: draft.appliedSnapshotVersion ?? 1,
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
