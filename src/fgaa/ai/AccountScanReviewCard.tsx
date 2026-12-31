import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  Loader2,
  Lock,
  ScanSearch,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react';
import { CheckboxInput, formInputClass } from '@/components/FormControls';
import {
  DEFAULT_ACCOUNT_SCAN_MAX_SCREENS,
  PRIMARY_ACCOUNT_SCAN_SCOPES,
  SERVANT_DEEP_SCAN_SCOPES,
  getAccountScanScopeLabelKey,
  isAccountScanReadOnlySafe,
  isServantAccountScanScope,
  resolveAccountScanRowForDisplay,
  type AccountScanCatalogIndex,
  type AccountScanDraft,
  type AccountScanReviewStore,
  type AccountScanScope,
  type EnrichedAccountScanRowDisplay,
} from './accountScanBridge';
export { getAccountScanScopeLabelKey };
import type { AccountSnapshotStore } from './accountSnapshot';
import type { ArtifactStore } from './artifactStore';
import type { ProfileScope } from './types';

export const ACCOUNT_SCAN_SCOPE_ORDER: readonly AccountScanScope[] = PRIMARY_ACCOUNT_SCAN_SCOPES;
export const ACCOUNT_SCAN_DEEP_SCOPE_ORDER: readonly AccountScanScope[] = SERVANT_DEEP_SCAN_SCOPES;

export const DEFAULT_ACCOUNT_SCAN_SCOPES: readonly AccountScanScope[] = [
  'materials',
  'servants',
];

export const ACCOUNT_SCAN_MAX_SCREENS_PRESETS: ReadonlyArray<{
  value: number;
  labelKey: string;
}> = [
  { value: 8, labelKey: 'ai.accountScan.maxScreensPresetPreview' },
  { value: DEFAULT_ACCOUNT_SCAN_MAX_SCREENS, labelKey: 'ai.accountScan.maxScreensPresetFull' },
  { value: 160, labelKey: 'ai.accountScan.maxScreensPresetLarge' },
];

const KNOWN_CLASS_BOARD_KEYS = new Set([
  'saber',
  'archer',
  'lancer',
  'rider',
  'caster',
  'assassin',
  'berserker',
  'extra1',
  'extra2',
]);

export interface AccountScanTriggerOptions {
  maxScreens: number;
}

export interface AccountScanReviewCardProps {
  reviewStore: AccountScanReviewStore;
  snapshotStore: AccountSnapshotStore;
  artifacts?: ArtifactStore;
  scope: ProfileScope;
  /** Optional Chaldea WikiIndex for localizing Servant/CE names and correcting OCR material names. */
  wikiIndex?: AccountScanCatalogIndex | null;
  /** Trigger one or multiple scopes sequentially (preferred for multi-select scan). */
  onTriggerScans?: (
    scanScopes: AccountScanScope[],
    options?: AccountScanTriggerOptions,
  ) => Promise<{ ok: boolean; reason?: string }>;
  /** Legacy single-scope trigger fallback (invoked sequentially when multiple scopes are selected). */
  onTriggerScan?: (
    scanScope: AccountScanScope,
    options?: AccountScanTriggerOptions,
  ) => Promise<{ ok: boolean; reason?: string }>;
  onApplied?: (snapshotVersion: number) => void;
}

function resolveInitialPendingEditValue(
  draftScope: AccountScanScope,
  item: EnrichedAccountScanRowDisplay,
): string {
  const b = item.badges;
  if (draftScope === 'materials') {
    return b.quantity !== null && b.quantity !== undefined ? String(b.quantity) : '';
  }
  if (draftScope === 'servant_skills') {
    return b.skills ?? (b.level !== null && b.level !== undefined ? String(b.level) : '');
  }
  if (draftScope === 'servant_append_skills') {
    return b.appendSkills ?? (b.level !== null && b.level !== undefined ? String(b.level) : '');
  }
  if (draftScope === 'servant_np') {
    return b.npLevel !== null && b.npLevel !== undefined ? String(b.npLevel) : '';
  }
  if (draftScope === 'servant_bond') {
    return b.bondLevel !== null && b.bondLevel !== undefined ? String(b.bondLevel) : '';
  }
  if (draftScope === 'servants' || draftScope === 'craft_essences') {
    return b.level !== null && b.level !== undefined ? String(b.level) : '';
  }
  return b.ratio ?? b.effectValue ?? '';
}

function buildEditedFieldForScope(
  draftScope: AccountScanScope,
  trimmed: string,
): Record<string, string | number | boolean | null> {
  if (draftScope === 'class_boards' || draftScope === 'grand_class_boards') {
    if (/^\d+\s*\/\s*\d+$/.test(trimmed)) {
      return { ratio: trimmed };
    }
    const numeric = Number(trimmed);
    return {
      unlocked: Number.isFinite(numeric) ? Math.max(0, Math.round(numeric)) : trimmed,
    };
  }
  if (draftScope === 'servant_skills') {
    if (/^(?:\d{1,2}|-)\s*\/\s*(?:\d{1,2}|-)\s*\/\s*(?:\d{1,2}|-)$/.test(trimmed)) {
      return { skills: trimmed.replace(/\s+/g, '') };
    }
    const numeric = Number(trimmed);
    return {
      level: Number.isFinite(numeric) ? Math.max(1, Math.round(numeric)) : trimmed,
    };
  }
  if (draftScope === 'servant_append_skills') {
    if (trimmed.includes('/')) {
      return { appendSkills: trimmed.replace(/\s+/g, '') };
    }
    const numeric = Number(trimmed);
    return {
      level: Number.isFinite(numeric) ? Math.max(1, Math.round(numeric)) : trimmed,
    };
  }
  if (draftScope === 'servant_np') {
    const numeric = Number(trimmed);
    return {
      npLevel: Number.isFinite(numeric) ? Math.max(1, Math.min(5, Math.round(numeric))) : trimmed,
    };
  }
  if (draftScope === 'servant_bond') {
    const numeric = Number(trimmed);
    return {
      bondLevel: Number.isFinite(numeric)
        ? Math.max(0, Math.min(15, Math.round(numeric)))
        : trimmed,
    };
  }
  if (draftScope === 'servants' || draftScope === 'craft_essences') {
    const numeric = Number(trimmed);
    return {
      level: Number.isFinite(numeric) ? Math.max(1, Math.round(numeric)) : trimmed,
    };
  }
  const numeric = Number(trimmed);
  return {
    quantity: Number.isFinite(numeric) ? Math.max(0, Math.round(numeric)) : trimmed,
  };
}

export function AccountScanReviewCard({
  reviewStore,
  snapshotStore,
  artifacts,
  scope,
  wikiIndex = null,
  onTriggerScans,
  onTriggerScan,
  onApplied,
}: AccountScanReviewCardProps) {
  const { t, i18n } = useTranslation('fgaa');
  const [rev, setRev] = useState(0);
  const [selectedPrimaryScopes, setSelectedPrimaryScopes] = useState<AccountScanScope[]>([
    ...DEFAULT_ACCOUNT_SCAN_SCOPES,
  ]);
  const [selectedDeepScopes, setSelectedDeepScopes] = useState<AccountScanScope[]>([]);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [maxScreens, setMaxScreens] = useState<number>(DEFAULT_ACCOUNT_SCAN_MAX_SCREENS);
  const [triggering, setTriggering] = useState(false);
  const [statusMessage, setStatusMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(
    null,
  );
  const [acceptedPendingByDraft, setAcceptedPendingByDraft] = useState<Record<string, string[]>>({});
  const [editedQtyByDraft, setEditedQtyByDraft] = useState<Record<string, Record<string, string>>>({});
  const [expandedVerifiedByDraft, setExpandedVerifiedByDraft] = useState<Record<string, boolean>>({});

  useEffect(() => {
    return reviewStore.subscribe(() => setRev((v) => v + 1));
  }, [reviewStore]);

  const drafts = useMemo(() => {
    void rev;
    return reviewStore.listDrafts(scope).filter((d) => d.status !== 'discarded');
  }, [reviewStore, scope, rev]);

  const selectedScopes = useMemo<AccountScanScope[]>(() => {
    const combined = new Set<AccountScanScope>([
      ...selectedPrimaryScopes,
      ...selectedDeepScopes,
    ]);
    const ordered: AccountScanScope[] = [
      ...ACCOUNT_SCAN_SCOPE_ORDER.filter((s) => combined.has(s)),
      ...ACCOUNT_SCAN_DEEP_SCOPE_ORDER.filter((s) => combined.has(s)),
    ];
    return ordered;
  }, [selectedPrimaryScopes, selectedDeepScopes]);

  const canTriggerScan = Boolean(onTriggerScans || onTriggerScan);

  const togglePrimaryScope = (target: AccountScanScope) => {
    setSelectedPrimaryScopes((prev) => {
      const next = prev.includes(target)
        ? prev.filter((item) => item !== target)
        : [...prev, target];
      return ACCOUNT_SCAN_SCOPE_ORDER.filter((s) => next.includes(s));
    });
  };

  const toggleDeepScope = (target: AccountScanScope) => {
    setSelectedDeepScopes((prev) => {
      const next = prev.includes(target)
        ? prev.filter((item) => item !== target)
        : [...prev, target];
      return ACCOUNT_SCAN_DEEP_SCOPE_ORDER.filter((s) => next.includes(s));
    });
  };

  const handleStartScan = async () => {
    if (!canTriggerScan || triggering || selectedScopes.length === 0) return;
    setTriggering(true);
    setStatusMessage(null);
    const options: AccountScanTriggerOptions = { maxScreens };
    try {
      let res: { ok: boolean; reason?: string };
      if (onTriggerScans) {
        res = await onTriggerScans(selectedScopes, options);
      } else if (onTriggerScan) {
        res = { ok: true };
        for (const itemScope of selectedScopes) {
          const stepRes = await onTriggerScan(itemScope, options);
          if (!stepRes.ok) {
            res = stepRes;
            break;
          }
        }
      } else {
        return;
      }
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
      editedFieldsByRowKey[rowKey] = buildEditedFieldForScope(draft.scope, trimmed);
    }

    const res = reviewStore.confirmApply({
      draftId: draft.draftId,
      snapshotStore,
      artifacts,
      scope,
      acceptedPendingRowKeys: acceptedKeys,
      editedFieldsByRowKey,
      wikiIndex,
      language: i18n.language,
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

  const renderRowBadges = (
    draftScope: AccountScanScope,
    item: EnrichedAccountScanRowDisplay,
  ) => {
    const b = item.badges;
    const pills: React.ReactNode[] = [];

    if (draftScope === 'materials' && b.quantity !== null && b.quantity !== undefined) {
      pills.push(
        <span
          key="qty"
          className="rounded-md bg-bg-tertiary px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-text-primary"
        >
          ×{b.quantity.toLocaleString()}
        </span>,
      );
    }

    if (
      (draftScope === 'class_boards' || draftScope === 'grand_class_boards') &&
      item.boardKey
    ) {
      const classText = KNOWN_CLASS_BOARD_KEYS.has(item.boardKey)
        ? t(`ai.accountScan.classLabel.${item.boardKey}`)
        : item.boardKey;
      pills.push(
        <span
          key="cls"
          className="rounded-md bg-accent/12 px-1.5 py-0.5 text-[11px] font-medium text-accent"
        >
          {classText}
        </span>,
      );
    }

    if (b.level !== null && b.level !== undefined) {
      pills.push(
        <span
          key="lv"
          className="rounded-md bg-bg-tertiary px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-text-primary"
        >
          {t('ai.accountScan.badgeLv', { level: b.level })}
        </span>,
      );
    }

    if (b.npLevel !== null && b.npLevel !== undefined) {
      pills.push(
        <span
          key="np"
          className="rounded-md bg-accent/12 px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-accent"
        >
          {t('ai.accountScan.badgeNp', { np: b.npLevel })}
        </span>,
      );
    }

    if (b.skills) {
      pills.push(
        <span
          key="skills"
          className="rounded-md bg-bg-tertiary px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-text-secondary"
        >
          {t('ai.accountScan.badgeSkills', { skills: b.skills })}
        </span>,
      );
    }

    if (b.appendSkills) {
      pills.push(
        <span
          key="append"
          className="rounded-md bg-bg-tertiary px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-text-secondary"
        >
          {t('ai.accountScan.badgeAppend', { skills: b.appendSkills })}
        </span>,
      );
    }

    if (b.bondLevel !== null && b.bondLevel !== undefined) {
      pills.push(
        <span
          key="bond"
          className="rounded-md bg-amber-500/12 px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-amber-700 dark:text-amber-300"
        >
          {t('ai.accountScan.badgeBond', { bond: b.bondLevel })}
        </span>,
      );
    }

    if (b.mlb === true) {
      pills.push(
        <span
          key="mlb"
          className="rounded-md bg-emerald-500/12 px-1.5 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400"
        >
          {t('ai.accountScan.badgeMlb')}
        </span>,
      );
    }

    if (b.acquiredDate && b.level === null) {
      pills.push(
        <span
          key="date"
          className="rounded-md bg-bg-tertiary px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-text-secondary"
        >
          {b.acquiredDate}
        </span>,
      );
    }

    if (b.ratio) {
      pills.push(
        <span
          key="ratio"
          className="rounded-md bg-bg-tertiary px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-text-primary"
        >
          {b.ratio}
        </span>,
      );
    } else if (b.effectValue) {
      pills.push(
        <span
          key="effectVal"
          className="rounded-md bg-bg-tertiary px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-text-primary"
        >
          {b.effectValue}
        </span>,
      );
    }

    if (b.locked) {
      pills.push(
        <span
          key="lock"
          title={t('ai.accountScan.badgeLocked')}
          aria-label={t('ai.accountScan.badgeLocked')}
          className="inline-flex items-center text-text-muted"
        >
          <Lock className="h-3 w-3" />
        </span>,
      );
    }

    return pills;
  };

  return (
    <section
      data-testid="fgaa-account-scan-section"
      className="rounded-2xl border border-border bg-bg-secondary p-4 space-y-3"
    >
      <div className="space-y-2.5">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="inline-flex items-center gap-1.5 text-sm font-semibold text-text-primary">
              <ScanSearch className="h-4 w-4 text-accent" />
              <span>{t('ai.accountScan.title')}</span>
            </div>
            <p className="mt-0.5 text-xs text-text-secondary leading-relaxed">
              {t('ai.accountScan.subtitle')}
            </p>
          </div>

          {canTriggerScan && (
            <button
              type="button"
              data-testid="account-scan-start-btn"
              disabled={triggering || selectedScopes.length === 0}
              onClick={() => void handleStartScan()}
              className="inline-flex min-h-[40px] sm:min-h-[34px] shrink-0 items-center gap-1.5 rounded-lg accent-action px-3 py-1.5 text-xs font-medium disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              {triggering ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <ScanSearch className="h-3.5 w-3.5" />
              )}
              <span>
                {selectedScopes.length > 1
                  ? t('ai.accountScan.startReadOnlyScanCount', { count: selectedScopes.length })
                  : t('ai.accountScan.startReadOnlyScan')}
              </span>
            </button>
          )}
        </div>

        {canTriggerScan && (
          <div className="space-y-2">
            <div
              role="group"
              aria-label={t('ai.accountScan.scopeAria')}
              className="flex flex-wrap items-center gap-1.5"
            >
              {ACCOUNT_SCAN_SCOPE_ORDER.map((itemScope) => {
                const checked = selectedPrimaryScopes.includes(itemScope);
                return (
                  <label
                    key={itemScope}
                    data-testid={`account-scan-scope-${itemScope}`}
                    className={`inline-flex min-h-[40px] sm:min-h-[32px] cursor-pointer items-center gap-1.5 rounded-xl border px-2.5 py-1 text-xs font-medium transition-colors ${
                      checked
                        ? 'border-accent/50 bg-accent/12 text-text-primary'
                        : 'border-border bg-bg-primary text-text-secondary hover:bg-bg-hover'
                    }`}
                  >
                    <CheckboxInput
                      checked={checked}
                      onChange={() => togglePrimaryScope(itemScope)}
                    />
                    <span>{t(getAccountScanScopeLabelKey(itemScope))}</span>
                  </label>
                );
              })}
            </div>
            <p className="text-[11px] text-text-muted">{t('ai.accountScan.scopeHint')}</p>

            {/* Progressive disclosure: deep servant scans & page-limit presets collapsed by default */}
            <div
              data-testid="account-scan-advanced-options"
              className="overflow-hidden rounded-xl border border-border/80 bg-bg-primary/60"
            >
              <button
                type="button"
                data-testid="account-scan-advanced-toggle"
                aria-expanded={advancedOpen}
                onClick={() => setAdvancedOpen((prev) => !prev)}
                className="flex min-h-[40px] sm:min-h-[34px] w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-xs text-text-secondary hover:bg-bg-hover/70 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-text-primary">
                  <SlidersHorizontal className="h-3.5 w-3.5 shrink-0 text-accent" />
                  <span className="truncate">{t('ai.accountScan.advancedTitle')}</span>
                </span>
                <span className="inline-flex shrink-0 items-center gap-1.5">
                  <span className="rounded-full bg-bg-tertiary px-2 py-0.5 text-[11px] font-medium text-text-secondary">
                    {selectedDeepScopes.length > 0
                      ? t('ai.accountScan.advancedSummaryWithDeep', {
                          deep: selectedDeepScopes.length,
                          pages: maxScreens,
                        })
                      : t('ai.accountScan.advancedSummary', { pages: maxScreens })}
                  </span>
                  <ChevronDown
                    className={`h-3.5 w-3.5 text-text-muted transition-transform duration-150 ${
                      advancedOpen ? 'rotate-180' : ''
                    }`}
                  />
                </span>
              </button>

              {advancedOpen && (
                <div className="border-t border-border/70 p-3 space-y-3">
                  <div className="space-y-1.5">
                    <div className="text-xs font-medium text-text-primary">
                      {t('ai.accountScan.deepScanHeading')}
                    </div>
                    <div
                      role="group"
                      aria-label={t('ai.accountScan.deepScanHeading')}
                      className="flex flex-wrap items-center gap-1.5"
                    >
                      {ACCOUNT_SCAN_DEEP_SCOPE_ORDER.map((deepScope) => {
                        const checked = selectedDeepScopes.includes(deepScope);
                        return (
                          <label
                            key={deepScope}
                            data-testid={`account-scan-scope-${deepScope}`}
                            className={`inline-flex min-h-[40px] sm:min-h-[32px] cursor-pointer items-center gap-1.5 rounded-xl border px-2.5 py-1 text-xs font-medium transition-colors ${
                              checked
                                ? 'border-accent/50 bg-accent/12 text-text-primary'
                                : 'border-border bg-bg-secondary text-text-secondary hover:bg-bg-hover'
                            }`}
                          >
                            <CheckboxInput
                              checked={checked}
                              onChange={() => toggleDeepScope(deepScope)}
                            />
                            <span>{t(getAccountScanScopeLabelKey(deepScope))}</span>
                          </label>
                        );
                      })}
                    </div>
                    <p className="text-[11px] text-text-muted leading-relaxed">
                      {t('ai.accountScan.deepScanHint')}
                    </p>
                  </div>

                  <div className="space-y-1.5">
                    <div className="text-xs font-medium text-text-primary">
                      {t('ai.accountScan.maxScreensLabel')}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {ACCOUNT_SCAN_MAX_SCREENS_PRESETS.map((preset) => {
                        const active = maxScreens === preset.value;
                        return (
                          <button
                            key={preset.value}
                            type="button"
                            aria-pressed={active}
                            data-testid={`account-scan-max-screens-${preset.value}`}
                            onClick={() => setMaxScreens(preset.value)}
                            className={`inline-flex min-h-[36px] sm:min-h-[30px] items-center rounded-full px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                              active
                                ? 'accent-action'
                                : 'border border-border bg-bg-secondary text-text-secondary hover:bg-bg-hover'
                            }`}
                          >
                            {t(preset.labelKey)}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>
              )}
            </div>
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
            const sortNotRestored = draft.restoredFilterState === false;
            const verifiedDisplay = draft.verifiedRows.map((row) =>
              resolveAccountScanRowForDisplay({
                scope: draft.scope,
                row,
                wikiIndex,
                language: i18n.language,
              }),
            );
            const pendingDisplay = draft.pendingReviewRows.map((row) =>
              resolveAccountScanRowForDisplay({
                scope: draft.scope,
                row,
                wikiIndex,
                language: i18n.language,
              }),
            );
            const actionablePending = pendingDisplay.filter((item) => !item.isUnidentifiedTile);
            const unidentifiedPendingCount = pendingDisplay.length - actionablePending.length;
            const showAllVerified = Boolean(expandedVerifiedByDraft[draft.draftId]);
            const visibleVerified = showAllVerified
              ? verifiedDisplay
              : verifiedDisplay.slice(0, 6);

            return (
              <div
                key={draft.draftId}
                data-testid={`account-scan-draft-${draft.draftId}`}
                className="rounded-xl border border-border bg-bg-primary p-3 space-y-2.5 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="font-semibold text-text-primary">
                      {t('ai.accountScan.draftSummary', {
                        scope: t(getAccountScanScopeLabelKey(draft.scope), {
                          defaultValue: draft.scope,
                        }),
                        screens: draft.scannedScreens,
                      })}
                    </span>
                    <span
                      title={
                        readOnlySafe && navTaps > 0
                          ? t('ai.accountScan.readOnlyNavTooltip', { navTaps })
                          : undefined
                      }
                      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                        readOnlySafe
                          ? 'bg-accent/10 text-accent'
                          : 'bg-error/10 text-error'
                      }`}
                    >
                      <ShieldCheck className="h-3 w-3" />
                      {readOnlySafe
                        ? navTaps > 0
                          ? t('ai.accountScan.readOnlyVerifiedWithNav')
                          : t('ai.accountScan.readOnlyVerified')
                        : t('ai.accountScan.readOnlyViolated')}
                    </span>
                    {sortNotRestored && (
                      <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">
                        <AlertTriangle className="h-3 w-3 shrink-0" />
                        <span>{t('ai.accountScan.sortNotRestoredWarning')}</span>
                      </span>
                    )}
                  </div>
                  <span className="text-[11px] text-text-secondary">
                    {t('ai.accountScan.rowCounts', {
                      verified: draft.verifiedRows.length,
                      pending: draft.pendingReviewRows.length,
                    })}
                  </span>
                </div>

                {verifiedDisplay.length > 0 && (
                  <div className="space-y-1.5 rounded-lg border border-border/70 bg-bg-secondary/70 p-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-medium text-text-secondary">
                        {t('ai.accountScan.verifiedPreviewHeading')}
                      </span>
                      {verifiedDisplay.length > 6 && (
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedVerifiedByDraft((prev) => ({
                              ...prev,
                              [draft.draftId]: !prev[draft.draftId],
                            }))
                          }
                          className="text-[11px] font-medium text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent rounded"
                        >
                          {showAllVerified
                            ? t('ai.accountScan.collapseRows')
                            : t('ai.accountScan.showAllRows', { count: verifiedDisplay.length })}
                        </button>
                      )}
                    </div>
                    <div className="space-y-1">
                      {visibleVerified.map((item) => (
                        <div
                          key={item.row.rowKey}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-bg-primary px-2 py-1.5"
                        >
                          <div className="flex min-w-0 flex-1 items-center gap-1.5">
                            <span className="truncate font-medium text-text-primary">
                              {item.displayName}
                            </span>
                            {item.correctedFrom && (
                              <span className="shrink-0 rounded bg-bg-tertiary px-1.5 py-0.5 text-[10px] text-text-muted">
                                {t('ai.accountScan.correctedFromHint', {
                                  raw: item.correctedFrom,
                                })}
                              </span>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-1">
                            {renderRowBadges(draft.scope, item)}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {draft.pendingReviewRows.length > 0 && draft.status === 'pending_review' && (
                  <div className="space-y-1.5 rounded-lg border border-border/80 bg-bg-secondary p-2.5">
                    {actionablePending.length > 0 && (
                      <>
                        <div className="text-[11px] font-medium text-text-secondary">
                          {t('ai.accountScan.pendingRowsHeading')}
                        </div>
                        {actionablePending.slice(0, 12).map((item) => {
                          const row = item.row;
                          const checked = acceptedKeys.includes(row.rowKey);
                          const initialVal = resolveInitialPendingEditValue(draft.scope, item);
                          const labelText = item.displayName;
                          const rowBadges = renderRowBadges(draft.scope, item);
                          return (
                            <div
                              key={row.rowKey}
                              className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-bg-primary px-2 py-1.5"
                            >
                              <label className="flex min-w-0 flex-1 items-center gap-2 cursor-pointer">
                                <CheckboxInput
                                  checked={checked}
                                  aria-label={labelText}
                                  onChange={(e) =>
                                    togglePendingRow(draft.draftId, row.rowKey, e.target.checked)
                                  }
                                />
                                <span className="truncate font-medium text-text-primary">
                                  {labelText}
                                </span>
                                {item.correctedFrom && (
                                  <span className="shrink-0 rounded bg-bg-tertiary px-1 py-0.5 text-[10px] text-text-muted">
                                    {t('ai.accountScan.correctedFromHint', {
                                      raw: item.correctedFrom,
                                    })}
                                  </span>
                                )}
                                <span className="shrink-0 text-[10px] text-text-muted">
                                  ({Math.round(row.confidence * 100)}%)
                                </span>
                              </label>
                              <div className="flex items-center gap-1.5">
                                {isServantAccountScanScope(draft.scope) && rowBadges.length > 0 && (
                                  <div className="hidden sm:flex items-center gap-1">
                                    {rowBadges}
                                  </div>
                                )}
                                <input
                                  type="text"
                                  aria-label={t('ai.accountScan.editValueAria', {
                                    name: labelText,
                                  })}
                                  value={edits[row.rowKey] ?? initialVal}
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
                            </div>
                          );
                        })}
                      </>
                    )}
                    {unidentifiedPendingCount > 0 && (
                      <div
                        data-testid="account-scan-unidentified-summary"
                        className="flex items-center gap-1.5 text-[11px] text-text-muted"
                      >
                        <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-warning" />
                        <span>
                          {t('ai.accountScan.unidentifiedTilesSummary', {
                            count: unidentifiedPendingCount,
                          })}
                        </span>
                      </div>
                    )}
                  </div>
                )}

                {draft.status === 'pending_review' ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={!readOnlySafe}
                      onClick={() => handleApplyDraft(draft)}
                      className="inline-flex min-h-[40px] sm:min-h-[34px] items-center gap-1 rounded-lg accent-action px-3 py-1.5 text-xs font-medium disabled:opacity-45 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    >
                      <Check className="h-3.5 w-3.5" />
                      <span>{t('ai.accountScan.confirmWriteback')}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => reviewStore.discardDraft(draft.draftId)}
                      className="inline-flex min-h-[40px] sm:min-h-[34px] items-center gap-1 rounded-lg border border-border bg-bg-secondary px-2.5 py-1.5 text-xs text-text-secondary hover:bg-bg-hover hover:text-error focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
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
