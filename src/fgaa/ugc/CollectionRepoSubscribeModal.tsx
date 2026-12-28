import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  CheckCircle2,
  Compass,
  Download,
  GitBranch,
  Loader2,
  Lock,
  RefreshCw,
  RotateCcw,
} from 'lucide-react';
import { toast } from 'sonner';
import { CheckboxInput, formButtonClass, formInputClass, primaryButtonClass } from '@/components/FormControls';
import { useAppStore } from '@/stores/appStore';
import { ConfigSubpage } from '../ConfigSubpage';
import type { ProfileAccountSnapshot } from '../ai/accountSnapshot';
import { getSharedAiRuntime } from '../ai/aiHostBridge';
import { resolveActiveProfileScope } from '../ai/profileScopeResolver';
import { NavigationVerificationBadge } from '../navigation/NavigationVerificationBadge';
import { useNavigationCatalogStore } from '../navigation/navigationCatalogStore';
import {
  ugcNavCollectionInspect,
  ugcNavCollectionInstallPack,
  ugcNavCollectionSubscribe,
} from '../navigation/navigationPackBridge';
import {
  HOST_NAV_PACK_CAPABILITY_VERSION,
  isEventWindowExpired,
  type NavCollectionInspectResult,
  type NavPackInstallResult,
} from '../navigation/types';
import { sharedTelemetryStore } from '../telemetry/telemetryStore';
import type { SupportLiquidityProfile, TelemetryServer } from '../telemetry/types';
import { useBattleCollectionsStore } from './battleCollectionsStore';
import { rankCollectionPreviewItems } from './plazaRanker';
import { ugcFetchGitHubCollection, ugcInspectGitHubRepo } from './ugcBridge';
import { VerificationBadge } from './VerificationBadge';
import type {
  CollectionConflictResolution,
  CollectionRemovedResolution,
  CollectionUpdateCheckResult,
  GitHubRepoInspectResult,
  PartyBoxFitTier,
} from './types';

function collectionBoxFitPillClass(tier: PartyBoxFitTier): string {
  switch (tier) {
    case 'ready':
      return 'border-success/30 bg-success/12 text-success';
    case 'buildable_or_support':
      return 'border-accent/35 bg-accent/12 text-[var(--color-accent-text)]';
    case 'missing_core':
      return 'border-warning/30 bg-warning/10 text-warning';
    case 'unknown':
    default:
      return 'border-border bg-bg-tertiary text-text-muted';
  }
}

export interface CollectionRepoSubscribeModalProps {
  mode: 'subscribe' | 'update';
  kind?: 'party_collection' | 'navigation_pack_collection';
  initialUrl?: string;
  initialQuestKeyFilter?: string | null;
  discussionUrl?: string | null;
  collectionId?: string;
  updatePreview?: CollectionUpdateCheckResult | null;
  onClose(): void;
  onCompleted?(collectionId: string): void;
  onInstalledNavPack?(result: NavPackInstallResult): void;
}

export function CollectionRepoSubscribeModal({
  mode,
  kind = 'party_collection',
  initialUrl = '',
  initialQuestKeyFilter = null,
  discussionUrl = null,
  collectionId,
  updatePreview,
  onClose,
  onCompleted,
  onInstalledNavPack,
}: CollectionRepoSubscribeModalProps) {
  const { t } = useTranslation('fgaa');
  const subscribeGitHubCollection = useBattleCollectionsStore((s) => s.subscribeGitHubCollection);
  const applyCollectionUpdate = useBattleCollectionsStore((s) => s.applyCollectionUpdate);
  const instances = useAppStore((s) => s.instances);
  const activeInstanceId = useAppStore((s) => s.activeInstanceId);

  const activeScope = useMemo(
    () => resolveActiveProfileScope({ instances, activeInstanceId }).scope,
    [instances, activeInstanceId],
  );
  const [localSnapshot, setLocalSnapshot] = useState<ProfileAccountSnapshot | null>(null);
  const [localLiquidity, setLocalLiquidity] = useState<SupportLiquidityProfile | null>(null);

  useEffect(() => {
    let alive = true;
    const rt = getSharedAiRuntime();
    void rt.snapshotStore
      .hydrateFromPersistence(activeScope)
      .then(() => {
        if (!alive) return;
        setLocalSnapshot(rt.snapshotStore.getOrCreate(activeScope));
      })
      .catch(() => {
        if (!alive) return;
        setLocalSnapshot(rt.snapshotStore.getOrCreate(activeScope));
      });
    void sharedTelemetryStore
      .hydrate()
      .then(() => {
        if (!alive) return;
        setLocalLiquidity(sharedTelemetryStore.getLiquidityProfile());
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [activeScope]);

  // Subscribe state
  const [repoUrl, setRepoUrl] = useState(initialUrl);
  const [inspecting, setInspecting] = useState(false);
  const [subscribing, setSubscribing] = useState(false);
  const [inspectResult, setInspectResult] = useState<GitHubRepoInspectResult | null>(null);
  const [navInspectResult, setNavInspectResult] = useState<NavCollectionInspectResult | null>(null);
  const [navQuestFilter, setNavQuestFilter] = useState(initialQuestKeyFilter ?? '');
  const [navHideExpired, setNavHideExpired] = useState(false);
  const [navInstallingPackId, setNavInstallingPackId] = useState<string | null>(null);
  const navCanRollback = useNavigationCatalogStore((s) => Boolean(s.snapshot?.canRollback));
  const navRollback = useNavigationCatalogStore((s) => s.rollback);
  const navApplySnapshot = useNavigationCatalogStore((s) => s.applySnapshot);
  const [error, setError] = useState<string | null>(null);
  const [isNotGitHubRepo, setIsNotGitHubRepo] = useState(false);

  // Update diff state
  const [selectedAdded, setSelectedAdded] = useState<string[]>([]);
  const [selectedClean, setSelectedClean] = useState<string[]>([]);
  const [conflictChoices, setConflictChoices] = useState<
    Record<string, CollectionConflictResolution>
  >({});
  const [removedChoices, setRemovedChoices] = useState<Record<string, CollectionRemovedResolution>>(
    {},
  );
  const [applying, setApplying] = useState(false);

  const rankedPreviewItems = useMemo(() => {
    const raw = inspectResult?.collectionSummary?.previewItems ?? [];
    if (raw.length === 0) return [];
    const server: TelemetryServer =
      activeScope.region === 'JP' ||
      activeScope.region === 'NA' ||
      activeScope.region === 'TW' ||
      activeScope.region === 'KR'
        ? activeScope.region
        : 'CN';
    return rankCollectionPreviewItems(raw, {
      sortMode: 'box_smart',
      accountSnapshot: localSnapshot,
      liquidityProfile: localLiquidity,
      server,
      profileId: activeScope.profileId,
    });
  }, [inspectResult, localSnapshot, localLiquidity, activeScope]);

  useEffect(() => {
    if (mode !== 'update' || !updatePreview) return;
    setSelectedAdded(updatePreview.added.map((item) => item.remotePath));
    setSelectedClean(updatePreview.updatedClean.map((item) => item.remotePath));
    const initConflicts: Record<string, CollectionConflictResolution> = {};
    for (const c of updatePreview.updatedConflict) {
      initConflicts[c.remotePath] = 'keep_local_detach';
    }
    setConflictChoices(initConflicts);
    const initRemoved: Record<string, CollectionRemovedResolution> = {};
    for (const r of updatePreview.removedRemote) {
      initRemoved[r.remotePath] = 'remove_from_collection_keep_local';
    }
    setRemovedChoices(initRemoved);
  }, [mode, updatePreview]);

  const handleInspect = async () => {
    const trimmed = repoUrl.trim();
    if (!trimmed || inspecting) return;
    setInspecting(true);
    setError(null);
    setIsNotGitHubRepo(false);
    setInspectResult(null);
    setNavInspectResult(null);
    try {
      if (kind === 'navigation_pack_collection') {
        const res = await ugcNavCollectionInspect(trimmed);
        setNavInspectResult(res);
      } else {
        const res = await ugcInspectGitHubRepo({
          url: trimmed,
          expectedKind: 'party_collection',
        });
        setInspectResult(res);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('NOT_A_GITHUB_REPO')) {
        setIsNotGitHubRepo(true);
      }
      setError(msg);
    } finally {
      setInspecting(false);
    }
  };

  useEffect(() => {
    if (mode === 'subscribe' && initialUrl.trim()) {
      void handleInspect();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, initialUrl]);

  const handleInstallSingleNavPack = async (packId: string) => {
    if (!navInspectResult || navInstallingPackId) return;
    setNavInstallingPackId(packId);
    setError(null);
    try {
      const targetUrl = navInspectResult.repoRef.canonicalUrl || repoUrl.trim();
      const res = await ugcNavCollectionInstallPack(targetUrl, packId);
      if (res.catalog) {
        navApplySnapshot(res.catalog);
      }
      if (res.status === 'rejected') {
        setError(res.message);
      } else {
        toast.success(t('nav.settings.installSuccessToast', { pack: res.packId ?? packId }));
        onInstalledNavPack?.(res);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setNavInstallingPackId(null);
    }
  };

  const handleConfirmSubscribe = async () => {
    if (kind === 'navigation_pack_collection') {
      if (!navInspectResult || subscribing) return;
      setSubscribing(true);
      setError(null);
      try {
        const sub = await ugcNavCollectionSubscribe(
          navInspectResult.repoRef.canonicalUrl || repoUrl.trim(),
          navInspectResult.index.name,
        );
        toast.success(t('nav.ugc.collectionSubscribedToast', { name: sub.name }));
        onCompleted?.(sub.id);
        onClose();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setSubscribing(false);
      }
      return;
    }
    if (!inspectResult || subscribing) return;
    setSubscribing(true);
    setError(null);
    try {
      const fetched = await ugcFetchGitHubCollection({ repoRef: inspectResult.repoRef });
      const created = await subscribeGitHubCollection(fetched, discussionUrl);
      onCompleted?.(created.id);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubscribing(false);
    }
  };

  const handleApplyUpdates = async () => {
    if (!collectionId || !updatePreview || applying) return;
    setApplying(true);
    setError(null);
    try {
      await applyCollectionUpdate(collectionId, {
        applyAddedPaths: selectedAdded,
        applyUpdatedCleanPaths: selectedClean,
        conflictResolutions: conflictChoices,
        removedResolutions: removedChoices,
      });
      onCompleted?.(collectionId);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setApplying(false);
    }
  };

  if (mode === 'update' && updatePreview) {
    const totalChanges =
      updatePreview.added.length +
      updatePreview.updatedClean.length +
      updatePreview.updatedConflict.length +
      updatePreview.removedRemote.length;

    return (
      <ConfigSubpage
        title={t('ugc.collections.checkUpdate')}
        onClose={onClose}
        footer={
          <>
            <button type="button" className={formButtonClass} onClick={onClose}>
              {t('skill.cancel')}
            </button>
            {totalChanges > 0 && (
              <button
                type="button"
                disabled={applying}
                onClick={() => void handleApplyUpdates()}
                className={primaryButtonClass}
              >
                {applying && <Loader2 size={14} className="animate-spin" />}
                <span>{t('ugc.collections.applySync')}</span>
              </button>
            )}
          </>
        }
      >
        <div className="p-4 space-y-4 max-w-2xl mx-auto text-sm">
          {error && (
            <div
              role="alert"
              className="rounded-lg border border-error/30 bg-error/10 p-3 text-xs text-error"
            >
              {error}
            </div>
          )}

          <div className="rounded-xl border border-border bg-bg-secondary p-3 flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="space-y-0.5">
              <div className="font-medium text-text-primary">
                {t('ugc.collections.updateSummary', {
                  added: updatePreview.added.length,
                  clean: updatePreview.updatedClean.length,
                  conflict: updatePreview.updatedConflict.length,
                  removed: updatePreview.removedRemote.length,
                })}
              </div>
              <div className="text-text-muted font-mono">
                {t('ugc.collections.commitLabel', { sha: updatePreview.commitSha.slice(0, 10) })}
              </div>
            </div>
            {!updatePreview.hasUpdates && (
              <span className="inline-flex items-center gap-1 text-success">
                <CheckCircle2 size={14} />
                <span>{t('ugc.collections.noUpdatesFound')}</span>
              </span>
            )}
          </div>

          {updatePreview.warnings.length > 0 && (
            <div className="rounded-lg border border-warning/30 bg-warning/10 p-3 text-xs text-warning">
              <ul className="list-disc pl-4 space-y-1">
                {updatePreview.warnings.map((w, idx) => (
                  <li key={idx}>{w}</li>
                ))}
              </ul>
            </div>
          )}

          {/* Added items */}
          {updatePreview.added.length > 0 && (
            <section className="space-y-1.5">
              <h3 className="text-xs font-semibold text-success">
                {t('ugc.collections.addedSection', { count: updatePreview.added.length })}
              </h3>
              {updatePreview.added.map((item) => (
                <label
                  key={item.remotePath}
                  className="flex items-start gap-2 rounded-lg border border-border bg-bg-secondary p-2.5 text-xs"
                >
                  <CheckboxInput
                    checked={selectedAdded.includes(item.remotePath)}
                    onChange={(e) =>
                      setSelectedAdded((prev) =>
                        e.target.checked
                          ? [...prev, item.remotePath]
                          : prev.filter((p) => p !== item.remotePath),
                      )
                    }
                  />
                  <div className="min-w-0 flex-1">
                    <div className="font-medium text-text-primary">{item.title}</div>
                    <div className="text-text-muted font-mono">{item.remotePath}</div>
                  </div>
                </label>
              ))}
            </section>
          )}

          {/* Clean updates */}
          {updatePreview.updatedClean.length > 0 && (
            <section className="space-y-1.5">
              <h3 className="text-xs font-semibold text-accent">
                {t('ugc.collections.cleanUpdateSection', {
                  count: updatePreview.updatedClean.length,
                })}
              </h3>
              {updatePreview.updatedClean.map((item) => (
                <label
                  key={item.remotePath}
                  className="flex items-start gap-2 rounded-lg border border-border bg-bg-secondary p-2.5 text-xs"
                >
                  <CheckboxInput
                    checked={selectedClean.includes(item.remotePath)}
                    onChange={(e) =>
                      setSelectedClean((prev) =>
                        e.target.checked
                          ? [...prev, item.remotePath]
                          : prev.filter((p) => p !== item.remotePath),
                      )
                    }
                  />
                  <div className="min-w-0 flex-1">
                    <div className="font-medium text-text-primary">{item.title}</div>
                    <div className="text-text-muted font-mono">{item.remotePath}</div>
                  </div>
                </label>
              ))}
            </section>
          )}

          {/* Conflict items (mandatory user choice) */}
          {updatePreview.updatedConflict.length > 0 && (
            <section className="space-y-2">
              <h3 className="text-xs font-semibold text-warning inline-flex items-center gap-1">
                <AlertTriangle size={13} />
                <span>
                  {t('ugc.collections.conflictSection', {
                    count: updatePreview.updatedConflict.length,
                  })}
                </span>
              </h3>
              {updatePreview.updatedConflict.map((item) => (
                <div
                  key={item.remotePath}
                  className="rounded-lg border border-warning/30 bg-warning/10 p-3 space-y-2 text-xs"
                >
                  <div>
                    <div className="font-medium text-text-primary">{item.title}</div>
                    <div className="text-text-muted font-mono">{item.remotePath}</div>
                  </div>
                  <div className="space-y-1">
                    {(
                      [
                        ['keep_local_detach', t('ugc.collections.conflictKeepLocal')],
                        ['overwrite_with_remote', t('ugc.collections.conflictOverwrite')],
                        ['save_remote_as_copy', t('ugc.collections.conflictSaveCopy')],
                      ] as const
                    ).map(([value, label]) => (
                      <label key={value} className="flex items-center gap-2">
                        <input
                          type="radio"
                          name={`conflict-${item.remotePath}`}
                          checked={(conflictChoices[item.remotePath] ?? 'keep_local_detach') === value}
                          onChange={() =>
                            setConflictChoices((prev) => ({ ...prev, [item.remotePath]: value }))
                          }
                        />
                        <span>{label}</span>
                      </label>
                    ))}
                  </div>
                </div>
              ))}
            </section>
          )}

          {/* Removed remote items */}
          {updatePreview.removedRemote.length > 0 && (
            <section className="space-y-2">
              <h3 className="text-xs font-semibold text-text-secondary">
                {t('ugc.collections.removedSection', { count: updatePreview.removedRemote.length })}
              </h3>
              {updatePreview.removedRemote.map((item) => (
                <div
                  key={item.remotePath}
                  className="rounded-lg border border-border bg-bg-secondary p-3 space-y-1.5 text-xs"
                >
                  <div className="font-mono text-text-primary">{item.remotePath}</div>
                  <div className="space-y-1">
                    <label className="flex items-center gap-2">
                      <input
                        type="radio"
                        name={`removed-${item.remotePath}`}
                        checked={
                          (removedChoices[item.remotePath] ?? 'remove_from_collection_keep_local') ===
                          'remove_from_collection_keep_local'
                        }
                        onChange={() =>
                          setRemovedChoices((prev) => ({
                            ...prev,
                            [item.remotePath]: 'remove_from_collection_keep_local',
                          }))
                        }
                      />
                      <span>{t('ugc.collections.removedKeepLocal')}</span>
                    </label>
                    {!item.locallyModified && (
                      <label className="flex items-center gap-2">
                        <input
                          type="radio"
                          name={`removed-${item.remotePath}`}
                          checked={
                            removedChoices[item.remotePath] === 'delete_local_if_unmodified'
                          }
                          onChange={() =>
                            setRemovedChoices((prev) => ({
                              ...prev,
                              [item.remotePath]: 'delete_local_if_unmodified',
                            }))
                          }
                        />
                        <span>{t('ugc.collections.removedDeleteLocal')}</span>
                      </label>
                    )}
                  </div>
                </div>
              ))}
            </section>
          )}
        </div>
      </ConfigSubpage>
    );
  }

  const filteredNavIndexPacks = useMemo(() => {
    const packs = navInspectResult?.index.packs ?? [];
    const q = navQuestFilter.trim().toUpperCase();
    return packs.filter((p) => {
      if (navHideExpired && isEventWindowExpired(p.eventWindow)) return false;
      if (!q) return true;
      return (
        p.questKeys.some((k) => k.toUpperCase().includes(q)) ||
        p.displayName.toUpperCase().includes(q) ||
        p.packId.toUpperCase().includes(q)
      );
    });
  }, [navInspectResult, navQuestFilter, navHideExpired]);

  return (
    <ConfigSubpage
      title={
        kind === 'navigation_pack_collection'
          ? t('nav.ugc.subscribeCollectionTitle')
          : t('ugc.collections.subscribeRepo')
      }
      onClose={onClose}
      footer={
        <>
          <button type="button" className={formButtonClass} onClick={onClose}>
            {t('skill.cancel')}
          </button>
          {kind === 'navigation_pack_collection' && navCanRollback && (
            <button
              type="button"
              className={formButtonClass}
              onClick={() => void navRollback().then(() => toast.success(t('nav.settings.rollbackSuccess')))}
            >
              <RotateCcw size={14} />
              <span>{t('nav.settings.rollbackCatalog')}</span>
            </button>
          )}
          <button
            type="button"
            disabled={
              subscribing ||
              (kind === 'navigation_pack_collection' ? !navInspectResult : !inspectResult)
            }
            onClick={() => void handleConfirmSubscribe()}
            className={primaryButtonClass}
          >
            {subscribing && <Loader2 size={14} className="animate-spin" />}
            <span>{t('ugc.collections.confirmSubscribe')}</span>
          </button>
        </>
      }
    >
      <div className="p-4 space-y-4 max-w-2xl mx-auto text-sm">
        <div className="space-y-1.5">
          <label className="block text-xs font-medium text-text-secondary">
            {t('ugc.collections.repoUrlLabel')}
          </label>
          <div className="flex min-w-0 flex-wrap gap-2">
            <input
              type="url"
              aria-label={t('ugc.collections.repoUrlLabel')}
              value={repoUrl}
              onChange={(e) => setRepoUrl(e.target.value)}
              placeholder={t('ugc.collections.repoUrlPlaceholder')}
              className={`${formInputClass} min-w-0 flex-1 rounded-lg bg-bg-primary py-2 text-xs`}
            />
            <button
              type="button"
              disabled={!repoUrl.trim() || inspecting}
              onClick={() => void handleInspect()}
              className={formButtonClass}
            >
              {inspecting ? <Loader2 size={14} className="animate-spin text-accent" /> : <RefreshCw size={14} />}
              <span>{t('ugc.collections.inspectRepo')}</span>
            </button>
          </div>
          <p className="text-[11px] text-text-muted">
            {t('ugc.collections.repoSubscribeHint')}
          </p>
        </div>

        {inspecting && !inspectResult && (
          <div
            role="status"
            className="flex items-center justify-center gap-2 rounded-xl border border-border bg-bg-secondary p-6 text-xs text-text-secondary"
          >
            <Loader2 size={16} className="animate-spin text-accent" />
            <span>{t('ugc.collections.inspectRepo')}</span>
          </div>
        )}

        {isNotGitHubRepo && (
          <div
            role="alert"
            className="rounded-xl border border-warning/30 bg-warning/10 p-3 text-xs text-warning"
          >
            {t('ugc.collections.notAGitHubRepoHint')}
          </div>
        )}

        {error && !isNotGitHubRepo && (
          <div
            role="alert"
            className="rounded-xl border border-error/30 bg-error/10 p-3 text-xs text-error"
          >
            {error}
          </div>
        )}

        {kind === 'navigation_pack_collection' && navInspectResult && (
          <div
            data-testid="ugc-nav-collection-inspect-card"
            className="rounded-xl border border-border bg-bg-secondary p-3.5 space-y-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex items-center gap-2 font-semibold text-text-primary">
                <Compass size={15} className="text-accent" />
                <span>{navInspectResult.index.name}</span>
              </div>
              <span className="rounded-full bg-bg-tertiary px-2 py-0.5 text-[11px] text-text-secondary">
                {t('nav.ugc.collectionPackCount', { count: navInspectResult.index.packs.length })}
              </span>
            </div>
            {navInspectResult.index.description && (
              <p className="text-xs text-text-secondary">{navInspectResult.index.description}</p>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                aria-label={t('nav.ugc.filterQuestKeyLabel')}
                value={navQuestFilter}
                onChange={(e) => setNavQuestFilter(e.target.value)}
                placeholder={t('nav.ugc.filterQuestKeyPlaceholder')}
                className={`${formInputClass} min-w-[180px] flex-1 rounded-lg bg-bg-primary py-1.5 text-xs`}
              />
              <label className="inline-flex items-center gap-1.5 text-xs text-text-secondary">
                <CheckboxInput
                  checked={navHideExpired}
                  onChange={(e) => setNavHideExpired(e.target.checked)}
                />
                <span>{t('nav.ugc.hideExpired')}</span>
              </label>
            </div>
            <div className="max-h-72 overflow-y-auto divide-y divide-border rounded-lg border border-border bg-bg-primary">
              {filteredNavIndexPacks.map((pack) => {
                const expired = isEventWindowExpired(pack.eventWindow);
                const compatible = pack.minHostCapabilityVersion <= HOST_NAV_PACK_CAPABILITY_VERSION;
                return (
                  <div
                    key={pack.packId}
                    data-testid={`nav-collection-pack-${pack.packId}`}
                    className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-medium text-text-primary truncate">
                          {pack.displayName}
                        </span>
                        <NavigationVerificationBadge
                          badgeKind={
                            !compatible
                              ? 'incompatible'
                              : expired
                                ? 'expired'
                                : pack.verificationTier === 'author_reported_device'
                                  ? 'author_reported_device'
                                  : 'rules_replayed'
                          }
                          compact
                        />
                      </div>
                      <div className="font-mono text-[11px] text-text-muted break-all">
                        {pack.questKeys.join(', ')} · v{pack.packVersion} ·{' '}
                        {(pack.byteLength / 1024).toFixed(1)} KiB
                      </div>
                    </div>
                    <button
                      type="button"
                      data-testid={`nav-collection-install-${pack.packId}`}
                      disabled={!compatible || Boolean(navInstallingPackId)}
                      onClick={() => void handleInstallSingleNavPack(pack.packId)}
                      className={primaryButtonClass}
                    >
                      {navInstallingPackId === pack.packId ? (
                        <Loader2 size={13} className="animate-spin" />
                      ) : (
                        <Download size={13} />
                      )}
                      <span>{t('nav.ugc.installSinglePack')}</span>
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {inspectResult?.collectionSummary && (
          <div className="rounded-xl border border-border bg-bg-secondary p-3.5 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex items-center gap-2 font-semibold text-text-primary">
                <GitBranch size={15} className="text-accent" />
                <span>{inspectResult.collectionSummary.name}</span>
              </div>
              <span className="rounded-full bg-bg-tertiary px-2 py-0.5 text-[11px] text-text-secondary">
                {inspectResult.collectionSummary.discoveryMode === 'explicit_manifest'
                  ? t('ugc.collections.discoveryExplicit')
                  : t('ugc.collections.discoveryAutoScan')}
                {' · '}
                {t('ugc.collections.partyCount', {
                  count: inspectResult.collectionSummary.itemCount,
                })}
              </span>
            </div>
            {inspectResult.collectionSummary.description && (
              <p className="text-xs text-text-secondary">
                {inspectResult.collectionSummary.description}
              </p>
            )}
            <div className="text-[11px] text-text-muted font-mono break-all">
              {inspectResult.repoRef.owner}/{inspectResult.repoRef.repo}@{inspectResult.resolvedRef}
              {inspectResult.repoRef.subpath ? `/${inspectResult.repoRef.subpath}` : ''} (
              {inspectResult.commitSha.slice(0, 8)})
            </div>

            {rankedPreviewItems.length > 0 && (
              <div className="space-y-1.5">
                <div className="flex items-center gap-1.5 text-[11px] text-text-secondary">
                  <Lock size={11} className="shrink-0 text-success" aria-hidden="true" />
                  <span>{t('ugc.smartSort.collectionRankHint')}</span>
                </div>
                <div
                  data-testid="ugc-collection-preview-list"
                  className="max-h-56 overflow-y-auto divide-y divide-border rounded-lg border border-border bg-bg-primary"
                >
                  {rankedPreviewItems.map((entry) => {
                    const item = entry.item;
                    return (
                      <div
                        key={item.path}
                        className="px-3 py-2 text-xs space-y-1 min-w-0"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-1.5 min-w-0">
                          <span className="font-medium text-text-primary truncate">
                            {item.title}
                          </span>
                          <div className="flex flex-wrap items-center gap-1 shrink-0">
                            <VerificationBadge
                              variant="pill"
                              status={entry.verificationStatus}
                              verification={entry.verification}
                              verdict={entry.verdict}
                            />
                            {entry.boxFit.tier !== 'unknown' && (
                              <span
                                className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${collectionBoxFitPillClass(entry.boxFit.tier)}`}
                              >
                                {entry.boxFit.tier === 'ready'
                                  ? t('ugc.smartSort.boxFitReady')
                                  : entry.boxFit.tier === 'buildable_or_support'
                                    ? t('ugc.smartSort.boxFitBuildable')
                                    : t('ugc.smartSort.boxFitMissingCore', {
                                        count: entry.boxFit.missingCount,
                                      })}
                              </span>
                            )}
                          </div>
                        </div>
                        <div className="text-[11px] text-text-muted font-mono truncate">
                          {item.path}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {(inspectResult.warnings.length > 0 ||
              inspectResult.collectionSummary.warnings.length > 0) && (
              <div className="rounded-lg border border-warning/30 bg-warning/10 p-2.5 text-[11px] text-warning">
                <ul className="list-disc pl-4 space-y-0.5">
                  {[...inspectResult.warnings, ...inspectResult.collectionSummary.warnings].map(
                    (w, idx) => (
                      <li key={idx}>{w}</li>
                    ),
                  )}
                </ul>
              </div>
            )}
          </div>
        )}
      </div>
    </ConfigSubpage>
  );
}
