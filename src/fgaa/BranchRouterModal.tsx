import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import { ArrowDown, ArrowUp, Check, GitBranch, Pencil, Plus, Trash2, X } from 'lucide-react';
import { ModalDialog } from '@/components/ui/Modal';
import { useCompactLandscape } from './useCompactLandscape';
import type { MemberInstance } from './actionRoster';
import { queryChaldeaCatalog, type CatalogEntry } from './chaldeaCatalog';
import type { ChaldeaRegion } from './chaldeaConfig';
import {
  resolveEffectiveMaxWaves,
  type ConditionalBranchInstruction,
  type MemberRef,
} from './conditionalBattle';
import {
  buildEffectiveConditionalRoster,
  createDefaultBranchRoute,
  createDefaultBranchTarget,
  type ConditionalFormatContext,
  type ConditionalFormatT,
} from './conditionalBattleEditor';
import { createDefaultBranchInstruction } from './conditionalBattleTree';
import {
  BranchLogicConditionEditor,
  type MemberOption,
} from './ConditionExprBuilder';
import type { Formation } from './formation';
import type { PartySlotMeta } from './partyEditorConfig';

export interface BranchRouterModalProps {
  open: boolean;
  onClose: () => void;
  /** Existing branch node to edit, or null when inserting a brand-new fork at cursor. */
  initialBranch: ConditionalBranchInstruction | null;
  formation?: Formation | null;
  slotMeta?: PartySlotMeta[] | null;
  entries?: Record<string, CatalogEntry>;
  region?: ChaldeaRegion;
  maxWaves?: number;
  questWaveCount?: number | null;
  zIndexClass?: string;
  onConfirm: (nextBranch: ConditionalBranchInstruction) => void;
  onDeleteFork?: () => void;
}

const COMPACT_SELECT_CLASS =
  'min-h-[30px] rounded-lg border border-border bg-bg-primary px-2 py-0.5 text-xs text-text-primary focus:border-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-60 transition-colors';

const COMPACT_INPUT_CLASS =
  'min-h-[30px] rounded-lg border border-border bg-bg-secondary px-2 py-0.5 text-xs text-text-primary focus:outline-none focus:border-accent focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-60 disabled:cursor-not-allowed transition-colors';

const ICON_BTN_CLASS =
  'inline-flex h-8 w-8 sm:h-7 sm:w-7 shrink-0 items-center justify-center rounded-lg border border-transparent text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-40';

const DESKTOP_SPLIT_QUERY = '(min-width: 768px)';

function matchesDesktopSplit(): boolean {
  if (typeof window === 'undefined') return false;
  if (typeof window.matchMedia === 'function') {
    return window.matchMedia(DESKTOP_SPLIT_QUERY).matches;
  }
  return window.innerWidth >= 768;
}

function useDesktopSplit(): boolean {
  const [wide, setWide] = useState<boolean>(matchesDesktopSplit);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const sync = () => setWide(matchesDesktopSplit());
    sync();
    const mql =
      typeof window.matchMedia === 'function' ? window.matchMedia(DESKTOP_SPLIT_QUERY) : null;
    mql?.addEventListener?.('change', sync);
    window.addEventListener('resize', sync);
    return () => {
      mql?.removeEventListener?.('change', sync);
      window.removeEventListener('resize', sync);
    };
  }, []);
  return wide;
}

export function BranchRouterModal({
  open,
  onClose,
  initialBranch,
  formation,
  slotMeta,
  entries,
  region = 'cn',
  maxWaves,
  questWaveCount,
  zIndexClass = 'z-[1320]',
  onConfirm,
  onDeleteFork,
}: BranchRouterModalProps) {
  const { t } = useTranslation('fgaa');
  const compactLandscape = useCompactLandscape();
  const desktopSplit = useDesktopSplit();
  const splitPane = compactLandscape || desktopSplit;
  const formatT: ConditionalFormatT = (key, options) => t(key, options);
  const effectiveMaxWaves = resolveEffectiveMaxWaves({
    questWaveCount: questWaveCount ?? null,
    fallback: maxWaves ?? 3,
  });

  const [draft, setDraft] = useState<ConditionalBranchInstruction>(() =>
    initialBranch
      ? structuredClone(initialBranch)
      : createDefaultBranchInstruction({
          branch1Label: t('conditionalBattle.router.branchDefaultName', { index: 1 }),
          branch2Label: t('conditionalBattle.router.branchDefaultName', { index: 2 }),
        }),
  );
  const [editingBranchId, setEditingBranchId] = useState<string | null>(null);
  const [activeInspectorRouteId, setActiveInspectorRouteId] = useState<string | null>(
    () => draft.routes[0]?.id ?? null,
  );
  const [inspectorHasAtom, setInspectorHasAtom] = useState(false);
  const [inspectorHost, setInspectorHost] = useState<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const nextDraft = initialBranch
      ? structuredClone(initialBranch)
      : createDefaultBranchInstruction({
          branch1Label: t('conditionalBattle.router.branchDefaultName', { index: 1 }),
          branch2Label: t('conditionalBattle.router.branchDefaultName', { index: 2 }),
        });
    setDraft(nextDraft);
    setEditingBranchId(null);
    setActiveInspectorRouteId(nextDraft.routes[0]?.id ?? null);
    setInspectorHasAtom(false);
  }, [open, initialBranch, t]);

  const handleInspectorPresence = useCallback((hasSelected: boolean) => {
    setInspectorHasAtom(hasSelected);
  }, []);

  // Lazy catalog fetch for servant avatars/names when `entries` is omitted
  const [fetchedEntries, setFetchedEntries] = useState<Record<string, CatalogEntry>>({});
  const svtSignature = useMemo(() => {
    if (!formation) return '';
    return [
      ...new Set(
        formation.slots
          .flatMap((s) => [s.svtId, s.transformId])
          .filter((id): id is number => typeof id === 'number' && id > 0),
      ),
    ].join(',');
  }, [formation]);

  useEffect(() => {
    if (!open || !svtSignature || !formation) return;
    const ids = svtSignature.split(',').map(Number);
    const missing = ids.filter(
      (id) => !(entries && `servant:${id}` in entries) && !(`servant:${id}` in fetchedEntries),
    );
    if (missing.length === 0) return;

    const controller = new AbortController();
    void queryChaldeaCatalog(
      { kind: 'servant', region, ids: missing, limit: 100 },
      controller.signal,
    )
      .then((res) => {
        if (controller.signal.aborted) return;
        setFetchedEntries((prev) => ({
          ...prev,
          ...Object.fromEntries(res.entries.map((entry) => [`servant:${entry.id}`, entry])),
        }));
      })
      .catch(() => {
        // Best-effort servant avatar/name enrichment.
      });
    return () => controller.abort();
  }, [open, svtSignature, formation, region, entries, fetchedEntries]);

  const effectiveEntries = useMemo<Record<string, CatalogEntry>>(
    () => ({ ...fetchedEntries, ...(entries ?? {}) }),
    [fetchedEntries, entries],
  );

  const roster = useMemo(
    () => buildEffectiveConditionalRoster(formation, slotMeta),
    [formation, slotMeta],
  );
  const allMembers = useMemo(
    () => [...roster.frontline, ...roster.backline].filter((m): m is MemberInstance => m !== null),
    [roster],
  );

  const resolveServantEntryForMember = (
    member: MemberInstance | null | undefined,
  ): CatalogEntry | undefined => {
    if (!member?.svtId) return undefined;
    return effectiveEntries[`servant:${member.svtId}`];
  };

  const formatMemberShort = (member: MemberInstance | null | undefined): string => {
    if (!member) return t('formation.empty');
    const slotNum = member.initialSlot + 1;
    const entry = resolveServantEntryForMember(member);
    if (entry?.name) {
      return `#${slotNum} ${entry.name}${member.isSupport ? ` (${t('conditionalBattle.member.support')})` : ''}`;
    }
    if (member.svtId) {
      return `#${slotNum} ID ${member.svtId}${member.isSupport ? ` (${t('conditionalBattle.member.support')})` : ''}`;
    }
    return slotNum <= 3
      ? t('conditionalBattle.member.frontSlot', { slot: slotNum })
      : t('conditionalBattle.member.backSlot', { slot: slotNum });
  };

  const formatCtx: ConditionalFormatContext = useMemo(
    () => ({
      t: formatT,
      resolveMemberLabel: (ref: MemberRef) => {
        if (ref.kind === 'frontSlot') {
          const m = roster.frontline[ref.slot - 1];
          const entry = resolveServantEntryForMember(m);
          const base = t('conditionalBattle.member.frontSlot', { slot: ref.slot });
          return entry?.name ? `${base} · ${entry.name}` : base;
        }
        if (ref.kind === 'instance') {
          const m = allMembers.find((item) => item.instanceId === ref.instanceId);
          if (m) return formatMemberShort(m);
        }
        if (ref.kind === 'support') {
          const m = allMembers.find((item) => item.isSupport);
          const entry = resolveServantEntryForMember(m);
          return entry?.name
            ? `${t('conditionalBattle.member.support')} · ${entry.name}`
            : t('conditionalBattle.member.support');
        }
        return '';
      },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [t, roster, allMembers, effectiveEntries],
  );

  const memberOptions = useMemo<MemberOption[]>(() => {
    const opts: MemberOption[] = [];
    for (const slot of [1, 2, 3] as const) {
      const m = roster.frontline[slot - 1];
      const entry = resolveServantEntryForMember(m);
      const base = t('conditionalBattle.member.frontSlot', { slot });
      opts.push({
        value: `frontSlot:${slot}`,
        label: entry?.name ? `${base} · ${entry.name}` : base,
        group: 'front',
        icon: entry?.icon,
      });
    }
    for (const m of allMembers) {
      const entry = resolveServantEntryForMember(m);
      opts.push({
        value: `instance:${m.instanceId}`,
        label: formatMemberShort(m),
        group: 'slot',
        icon: entry?.icon,
      });
    }
    const supportMember = allMembers.find((m) => m.isSupport);
    const supportEntry = resolveServantEntryForMember(supportMember);
    opts.push({
      value: 'support',
      label: supportEntry?.name
        ? `${t('conditionalBattle.member.support')} · ${supportEntry.name}`
        : t('conditionalBattle.member.support'),
      group: 'special',
      icon: supportEntry?.icon,
    });
    return opts;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roster, allMembers, effectiveEntries, t]);

  const handleAddBranch = () => {
    setDraft((prev) => ({
      ...prev,
      branches: [
        ...prev.branches,
        createDefaultBranchTarget(
          t('conditionalBattle.router.branchDefaultName', { index: prev.branches.length + 1 }),
        ),
      ],
    }));
  };

  const handleRenameBranch = (branchId: string, nextLabel: string) => {
    setDraft((prev) => ({
      ...prev,
      branches: prev.branches.map((b) => (b.id === branchId ? { ...b, label: nextLabel } : b)),
    }));
  };

  const handleDeleteBranch = (branchId: string) => {
    setDraft((prev) => {
      if (prev.branches.length <= 1) return prev;
      const remaining = prev.branches.filter((b) => b.id !== branchId);
      const fallbackId = remaining[0].id;
      return {
        ...prev,
        branches: remaining,
        routes: prev.routes.map((r) =>
          r.targetBranchId === branchId ? { ...r, targetBranchId: fallbackId } : r,
        ),
        defaultBranchId:
          prev.defaultBranchId === branchId ? null : (prev.defaultBranchId ?? null),
      };
    });
  };

  const handleAddRoute = () => {
    setDraft((prev) => {
      const firstBranchId = prev.branches[0]?.id;
      if (!firstBranchId) return prev;
      return {
        ...prev,
        routes: [...prev.routes, createDefaultBranchRoute(firstBranchId)],
      };
    });
  };

  const handleMoveRoute = (fromIdx: number, toIdx: number) => {
    setDraft((prev) => {
      if (
        fromIdx < 0 ||
        fromIdx >= prev.routes.length ||
        toIdx < 0 ||
        toIdx >= prev.routes.length ||
        fromIdx === toIdx
      ) {
        return prev;
      }
      const nextRoutes = [...prev.routes];
      const [moved] = nextRoutes.splice(fromIdx, 1);
      nextRoutes.splice(toIdx, 0, moved);
      return { ...prev, routes: nextRoutes };
    });
  };

  const handleRemoveRoute = (routeId: string) => {
    setDraft((prev) => ({
      ...prev,
      routes: prev.routes.filter((r) => r.id !== routeId),
    }));
  };

  const handleConfirm = () => {
    const validIds = new Set(draft.branches.map((b) => b.id));
    const fallbackId = draft.branches[0]?.id ?? null;
    const sanitized: ConditionalBranchInstruction = {
      ...structuredClone(draft),
      routes: draft.routes
        .map((r) => ({
          ...r,
          targetBranchId: validIds.has(r.targetBranchId)
            ? r.targetBranchId
            : (fallbackId ?? r.targetBranchId),
        }))
        .filter((r) => validIds.has(r.targetBranchId)),
      defaultBranchId:
        draft.defaultBranchId && validIds.has(draft.defaultBranchId)
          ? draft.defaultBranchId
          : null,
    };
    onConfirm(sanitized);
  };

  const title = initialBranch
    ? t('conditionalBattle.router.editRouter')
    : t('conditionalBattle.router.title');
  const confirmLabel = initialBranch
    ? t('conditionalBattle.router.saveRouter')
    : t('conditionalBattle.router.insertAtCursor');

  const renderBranchesSection = () => (
    <section
      className={clsx(
        'rounded-2xl border border-border bg-bg-secondary',
        compactLandscape ? 'space-y-2 p-2.5' : 'space-y-2.5 p-3.5',
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-text-secondary">
          {t('conditionalBattle.router.branchesHeading')}
        </h3>
        <button
          type="button"
          onClick={handleAddBranch}
          className={clsx(
            'inline-flex items-center gap-1 rounded-full border border-accent/35 bg-accent/10 px-3 text-xs font-semibold text-accent transition-colors hover:bg-accent/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
            compactLandscape ? 'min-h-[30px]' : 'min-h-[34px]',
          )}
        >
          <Plus className="h-3.5 w-3.5" />
          <span>{t('conditionalBattle.router.addBranch')}</span>
        </button>
      </div>

      <div className="flex flex-wrap gap-1.5">
        {draft.branches.map((b, idx) => {
          const isDefault = draft.defaultBranchId === b.id;
          const defaultName = t('conditionalBattle.router.branchDefaultName', {
            index: idx + 1,
          });
          const displayName = b.label?.trim() || defaultName;
          const isInlineEditing = !compactLandscape || editingBranchId === b.id;
          return (
            <div
              key={b.id}
              className={clsx(
                'flex min-w-0 items-center gap-1 rounded-xl border border-border bg-bg-primary',
                compactLandscape ? 'px-2 py-1' : 'gap-1.5 px-2.5 py-1.5',
              )}
            >
              {isInlineEditing ? (
                <input
                  type="text"
                  autoFocus={compactLandscape && editingBranchId === b.id}
                  aria-label={t('conditionalBattle.router.branchNamePlaceholder')}
                  value={b.label ?? ''}
                  placeholder={defaultName}
                  onChange={(e) => handleRenameBranch(b.id, e.target.value)}
                  onBlur={() => {
                    if (compactLandscape) setEditingBranchId(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return;
                    if (compactLandscape && (e.key === 'Enter' || e.key === 'Escape')) {
                      e.preventDefault();
                      e.stopPropagation();
                      setEditingBranchId(null);
                    }
                  }}
                  className={clsx(
                    COMPACT_INPUT_CLASS,
                    compactLandscape ? 'min-h-[28px] w-24 py-0.5 font-medium' : 'w-28 sm:w-32 font-medium',
                  )}
                />
              ) : (
                <button
                  type="button"
                  onClick={() => setEditingBranchId(b.id)}
                  title={t('conditionalBattle.router.branchNamePlaceholder')}
                  className="inline-flex min-h-[26px] max-w-[116px] items-center gap-1 rounded-lg px-1 text-xs font-medium text-text-primary transition-colors hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  <span className="truncate">{displayName}</span>
                  <Pencil className="h-3 w-3 shrink-0 text-text-muted" />
                </button>
              )}
              {isDefault && (
                <span className="shrink-0 rounded-full border border-amber-500/35 bg-amber-500/12 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300">
                  {t('conditionalBattle.router.defaultBadge')}
                </span>
              )}
              <span className="shrink-0 rounded-full bg-bg-tertiary px-1.5 py-0.5 font-mono text-[10px] text-text-secondary">
                {b.actions.length}
              </span>
              <button
                type="button"
                aria-label={t('conditionalBattle.router.deleteBranch')}
                title={t('conditionalBattle.router.deleteBranch')}
                disabled={draft.branches.length <= 1}
                onClick={() => handleDeleteBranch(b.id)}
                className={clsx(ICON_BTN_CLASS, compactLandscape && 'h-6 w-6', 'hover:text-error')}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          );
        })}
      </div>
    </section>
  );

  const renderRoutesSection = () => (
    <section
      className={clsx(
        'rounded-2xl border border-border bg-bg-secondary',
        compactLandscape ? 'space-y-2 p-2.5' : 'space-y-3 p-3.5',
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-text-secondary">
          {t('conditionalBattle.router.routesHeading')}
        </h3>
        <button
          type="button"
          onClick={handleAddRoute}
          className={clsx(
            'inline-flex items-center gap-1 rounded-full border border-accent/35 bg-accent/10 px-3 text-xs font-semibold text-accent transition-colors hover:bg-accent/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
            compactLandscape ? 'min-h-[30px]' : 'min-h-[34px]',
          )}
        >
          <Plus className="h-3.5 w-3.5" />
          <span>{t('conditionalBattle.router.addRoute')}</span>
        </button>
      </div>

      <div className={clsx(compactLandscape ? 'space-y-2' : 'space-y-2.5')}>
        {draft.routes.map((route, routeIdx) => {
          const isRouteFocused = splitPane && activeInspectorRouteId === route.id && inspectorHasAtom;
          return (
            <div
              key={route.id}
              className={clsx(
                'rounded-xl border bg-bg-primary/75 transition-colors',
                compactLandscape ? 'space-y-1.5 p-2' : 'space-y-2 p-3',
                isRouteFocused ? 'border-accent/55' : 'border-border',
              )}
            >
              <div className="flex flex-wrap items-center justify-between gap-1.5 min-w-0">
                <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                  <span
                    className={clsx(
                      'inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[11px] font-semibold',
                      routeIdx === 0
                        ? 'accent-action'
                        : 'border border-accent/30 bg-accent/12 text-accent',
                    )}
                  >
                    {routeIdx === 0
                      ? t('conditionalBattle.flow.ifLabel')
                      : t('conditionalBattle.flow.elseIfLabel')}
                  </span>
                  <span className="text-xs text-text-muted">→</span>
                  <select
                    aria-label={t('conditionalBattle.router.routeTargetLabel')}
                    value={route.targetBranchId}
                    className={clsx(COMPACT_SELECT_CLASS, compactLandscape && 'min-h-[30px] py-0.5')}
                    onChange={(e) => {
                      const targetBranchId = e.target.value;
                      setDraft((prev) => ({
                        ...prev,
                        routes: prev.routes.map((r) =>
                          r.id === route.id ? { ...r, targetBranchId } : r,
                        ),
                      }));
                    }}
                  >
                    {draft.branches.map((b, bIdx) => (
                      <option key={b.id} value={b.id}>
                        {b.label?.trim() ||
                          t('conditionalBattle.router.branchDefaultName', { index: bIdx + 1 })}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="flex shrink-0 items-center gap-0.5">
                  <button
                    type="button"
                    aria-label={t('conditionalBattle.actions.moveUp')}
                    disabled={routeIdx === 0}
                    onClick={() => handleMoveRoute(routeIdx, routeIdx - 1)}
                    className={ICON_BTN_CLASS}
                  >
                    <ArrowUp className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    aria-label={t('conditionalBattle.actions.moveDown')}
                    disabled={routeIdx === draft.routes.length - 1}
                    onClick={() => handleMoveRoute(routeIdx, routeIdx + 1)}
                    className={ICON_BTN_CLASS}
                  >
                    <ArrowDown className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    aria-label={t('conditionalBattle.actions.remove')}
                    onClick={() => handleRemoveRoute(route.id)}
                    className={clsx(ICON_BTN_CLASS, 'hover:text-error')}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              <BranchLogicConditionEditor
                condition={route.when}
                memberOptions={memberOptions}
                formatCtx={formatCtx}
                advancedMode={false}
                maxWaves={effectiveMaxWaves}
                compact={compactLandscape}
                inspectorHost={splitPane ? inspectorHost : null}
                inspectorActive={!splitPane || activeInspectorRouteId === route.id}
                autoSelectFirst={splitPane && routeIdx === 0 && activeInspectorRouteId === route.id}
                onActivateInspector={() => setActiveInspectorRouteId(route.id)}
                onHasSelectedAtomChange={handleInspectorPresence}
                onChange={(nextCondition) =>
                  setDraft((prev) => ({
                    ...prev,
                    routes: prev.routes.map((r) =>
                      r.id === route.id ? { ...r, when: nextCondition } : r,
                    ),
                  }))
                }
              />
            </div>
          );
        })}
      </div>

      {/* Default Fallback Selector */}
      <div
        className={clsx(
          'flex flex-wrap items-center gap-2 border-t border-border/70',
          compactLandscape ? 'pt-2' : 'pt-3',
        )}
      >
        <span className="inline-flex items-center rounded-full border border-amber-500/35 bg-amber-500/12 px-2.5 py-0.5 text-[11px] font-semibold text-amber-700 dark:text-amber-300">
          {t('conditionalBattle.flow.elseLabel')}
        </span>
        <span className="text-xs font-medium text-text-secondary">
          {t('conditionalBattle.router.defaultFallbackLabel')}
        </span>
        <select
          aria-label={t('conditionalBattle.router.defaultFallbackLabel')}
          value={draft.defaultBranchId ?? ''}
          className={clsx(COMPACT_SELECT_CLASS, compactLandscape && 'min-h-[30px] py-0.5')}
          onChange={(e) =>
            setDraft((prev) => ({
              ...prev,
              defaultBranchId: e.target.value || null,
            }))
          }
        >
          <option value="">{t('conditionalBattle.router.noDefaultOption')}</option>
          {draft.branches.map((b, bIdx) => (
            <option key={b.id} value={b.id}>
              {b.label?.trim() ||
                t('conditionalBattle.router.branchDefaultName', { index: bIdx + 1 })}
            </option>
          ))}
        </select>
      </div>
    </section>
  );

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      ariaLabel={title}
      zIndexClass={zIndexClass}
      mobileVariant={compactLandscape ? 'center' : 'sheet'}
      backdropClassName={compactLandscape ? 'p-0 items-stretch bg-black/55' : undefined}
      panelClassName={
        compactLandscape
          ? 'max-w-none h-dvh max-h-dvh rounded-none border-0'
          : splitPane
            ? 'max-w-5xl h-[min(86vh,720px)] max-h-[90vh]'
            : 'max-w-3xl'
      }
      data-testid="branch-router-modal"
    >
      {/* Compact Single Top Bar in Landscape (merges header + actions); standard Header on Desktop/Portrait */}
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
            <GitBranch className={compactLandscape ? 'h-4 w-4' : 'h-[18px] w-[18px]'} />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className={clsx('truncate font-semibold text-text-primary', compactLandscape ? 'text-[13px]' : 'text-sm')}>
              {title}
            </h2>
            {!compactLandscape && (
              <p className="mt-0.5 truncate text-xs text-text-secondary">
                {t('conditionalBattle.router.subtitle')}
              </p>
            )}
          </div>
        </div>

        {compactLandscape ? (
          <div className="flex shrink-0 items-center gap-1.5">
            {initialBranch && onDeleteFork && (
              <button
                type="button"
                onClick={onDeleteFork}
                className="inline-flex min-h-[32px] items-center gap-1 rounded-lg border border-error/35 bg-error/10 px-2.5 text-xs font-semibold text-error transition-colors hover:bg-error/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-error"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>{t('conditionalBattle.actions.remove')}</span>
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
              onClick={handleConfirm}
              className="inline-flex min-h-[32px] items-center justify-center gap-1 rounded-lg accent-action px-3.5 text-xs font-semibold transition-opacity active:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <Check className="h-3.5 w-3.5 shrink-0" />
              <span>{confirmLabel}</span>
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

      {/* Body: Left Logic / Right Parameters Split on Desktop (>= 768px) & Compact Landscape; Single Column on Narrow Portrait */}
      {splitPane ? (
        <>
          <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1.08fr)_minmax(0,0.92fr)] overflow-hidden bg-bg-primary">
            <div
              className={clsx(
                'min-h-0 overflow-y-auto overflow-x-hidden border-r border-border',
                compactLandscape ? 'space-y-2.5 p-2.5' : 'space-y-3.5 p-4',
              )}
            >
              {renderBranchesSection()}
              {renderRoutesSection()}
            </div>
            <div
              className={clsx(
                'flex min-h-0 flex-col overflow-y-auto overflow-x-hidden bg-bg-secondary/35',
                compactLandscape ? 'p-2.5' : 'p-4',
              )}
            >
              <div ref={setInspectorHost} className="min-w-0" />
              {!inspectorHasAtom && (
                <div className="my-auto flex flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-border bg-bg-primary/60 p-4 text-center">
                  <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-accent/12 text-accent">
                    <Pencil className="h-4 w-4" />
                  </span>
                  <div className="text-xs font-semibold text-text-primary">
                    {t('conditionalBattle.logicEditor.editingChip')}
                  </div>
                  <p className="text-xs text-text-secondary">
                    {t('conditionalBattle.logicEditor.placeholder')}
                  </p>
                </div>
              )}
            </div>
          </div>

          {!compactLandscape && (
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border bg-bg-tertiary/30 px-4 py-2.5">
              <div>
                {initialBranch && onDeleteFork && (
                  <button
                    type="button"
                    onClick={onDeleteFork}
                    className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-error/35 bg-error/10 px-3 text-xs font-semibold text-error transition-colors hover:bg-error/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-error"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>{t('conditionalBattle.actions.remove')}</span>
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
                  onClick={handleConfirm}
                  className="inline-flex min-h-[40px] items-center justify-center rounded-xl accent-action px-5 text-xs font-semibold transition-opacity active:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  {confirmLabel}
                </button>
              </div>
            </div>
          )}
        </>
      ) : (
        <>
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto bg-bg-primary p-3.5 sm:p-5">
            {renderBranchesSection()}
            {renderRoutesSection()}
          </div>

          {/* Compact Sticky Footer (Portrait) */}
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border bg-bg-tertiary/30 px-4 py-2.5">
            <div>
              {initialBranch && onDeleteFork && (
                <button
                  type="button"
                  onClick={onDeleteFork}
                  className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-error/35 bg-error/10 px-3 text-xs font-semibold text-error transition-colors hover:bg-error/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-error"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>{t('conditionalBattle.actions.remove')}</span>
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
                onClick={handleConfirm}
                className="inline-flex min-h-[40px] items-center justify-center rounded-xl accent-action px-5 text-xs font-semibold transition-opacity active:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                {confirmLabel}
              </button>
            </div>
          </div>
        </>
      )}
    </ModalDialog>
  );
}
