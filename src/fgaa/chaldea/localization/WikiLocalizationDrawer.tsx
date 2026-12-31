import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  Download,
  ExternalLink,
  FolderOutput,
  GitBranch,
  Globe,
  Loader2,
  Package,
  Plus,
  RefreshCw,
  Trash2,
  Upload,
} from 'lucide-react';
import { CheckboxInput, formButtonClass, formInputClass, primaryButtonClass } from '@/components/FormControls';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { SelectInput } from '@/components/ui/SelectInput';
import { ConfigSubpage } from '../../ConfigSubpage';
import { UgcPlazaModal } from '../../ugc/UgcPlazaModal';
import { ugcInspectGitHubRepo } from '../../ugc/ugcBridge';
import type { ExportBundleResult, GitHubRepoInspectResult, GitHubRepoRef } from '../../ugc/types';
import { useChaldeaDataStore } from '../chaldeaDataStore';
import {
  exportLocalizationRepoBundle,
  importSingleServantPack,
  parseServantLocalizationPackJson,
  removeSingleServantPack,
  subscribeLocalizationRepo,
  syncLocalizationRepo,
  unsubscribeLocalizationRepo,
  updateLocalizationSubscription,
} from './wikiLocBridge';
import { useWikiLocalizationStore } from './useWikiLocalizationStore';
import {
  ALL_LOCALIZATION_MODULES,
  type LocalizationAutoUpdatePolicy,
  type LocalizationModule,
  type LocalizationQuality,
  type LocalizationRepoSubscriptionRecord,
  type LocalizationSyncScope,
} from './types';

function downloadBase64Zip(fileName: string, base64: string): void {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const blob = new Blob([bytes], { type: 'application/zip' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  URL.revokeObjectURL(url);
}

export interface WikiLocalizationDrawerProps {
  open: boolean;
  initialTab?: 'repos' | 'plaza' | 'packs';
  onClose: () => void;
}

export function WikiLocalizationDrawer({
  open,
  initialTab = 'repos',
  onClose,
}: WikiLocalizationDrawerProps) {
  const config = useWikiLocalizationStore((s) => s.config);
  const mergedIndex = useWikiLocalizationStore((s) => s.mergedIndex);
  const syncing = useWikiLocalizationStore((s) => s.syncing);
  const loadConfig = useWikiLocalizationStore((s) => s.loadConfig);
  const saveConfig = useWikiLocalizationStore((s) => s.saveConfig);
  const loadMergedIndex = useWikiLocalizationStore((s) => s.loadMergedIndex);
  const syncAll = useWikiLocalizationStore((s) => s.syncAll);
  const invalidateAllResolved = useWikiLocalizationStore((s) => s.invalidateAllResolved);

  const { t } = useTranslation('fgaa');
  const wikiIndex = useChaldeaDataStore((s) => s.wikiIndex);

  const [tab, setTab] = useState<'repos' | 'plaza' | 'packs'>(initialTab);
  const [notice, setNotice] = useState<{ text: string; isError: boolean } | null>(null);
  const [busySubId, setBusySubId] = useState<string | null>(null);
  const [pendingUnsubSub, setPendingUnsubSub] =
    useState<LocalizationRepoSubscriptionRecord | null>(null);
  const [pendingRemovePack, setPendingRemovePack] = useState<
    (typeof config.singlePacks)[number] | null
  >(null);

  // Subscribe GitHub Repo sub-form state
  const [subscribeOpen, setSubscribeOpen] = useState(false);
  const [repoUrl, setRepoUrl] = useState('');
  const [repoDiscussionUrl, setRepoDiscussionUrl] = useState<string | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [inspected, setInspected] = useState<GitHubRepoInspectResult | null>(null);
  const [subModules, setSubModules] = useState<LocalizationModule[]>([...ALL_LOCALIZATION_MODULES]);
  const [subScope, setSubScope] = useState<LocalizationSyncScope>('all_servants');
  const [subPolicy, setSubPolicy] = useState<LocalizationAutoUpdatePolicy>('auto_apply_safe');
  const [subscribing, setSubscribing] = useState(false);

  // Single-pack local file import
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Batch export wizard state
  const [exportRepoName, setExportRepoName] = useState('my-fgo-wiki-localization');
  const [exportRepoDesc, setExportRepoDesc] = useState(() =>
    t('wiki.loc.defaultRepoDesc'),
  );
  const [exportMaintainer, setExportMaintainer] = useState('');
  const [exportQuality, setExportQuality] = useState<LocalizationQuality>('ai_with_proofread');
  const [exportModules, setExportModules] = useState<LocalizationModule[]>([
    ...ALL_LOCALIZATION_MODULES,
  ]);
  const [exportIncludeBondCe, setExportIncludeBondCe] = useState(true);
  const [exportSearch, setExportSearch] = useState('');
  const [exportSelectedIds, setExportSelectedIds] = useState<number[]>([]);
  const [exporting, setExporting] = useState(false);
  const [exportResult, setExportResult] = useState<ExportBundleResult | null>(null);

  useEffect(() => {
    if (!open) return;
    setTab(initialTab);
    setNotice(null);
    void Promise.all([loadConfig().catch(() => {}), loadMergedIndex().catch(() => {})]);
  }, [open, initialTab, loadConfig, loadMergedIndex]);

  const sortedSubscriptions = useMemo(
    () => [...config.subscriptions].sort((a, b) => a.priority - b.priority),
    [config.subscriptions],
  );

  const exportCandidates = useMemo(() => {
    const list = (wikiIndex?.servants ?? []).filter((s) => s.collectionNo > 0);
    const q = exportSearch.trim().toLowerCase();
    const filtered = q
      ? list.filter(
          (s) =>
            s.nameCn.toLowerCase().includes(q) ||
            s.nameJp.toLowerCase().includes(q) ||
            String(s.collectionNo).includes(q) ||
            String(s.id).includes(q),
        )
      : list;
    // Sort servants that already have localization coverage to the top
    return [...filtered]
      .sort((a, b) => {
        const aCov = mergedIndex.servants[String(a.id)] ? 1 : 0;
        const bCov = mergedIndex.servants[String(b.id)] ? 1 : 0;
        if (aCov !== bCov) return bCov - aCov;
        return b.collectionNo - a.collectionNo;
      })
      .slice(0, 80);
  }, [wikiIndex, exportSearch, mergedIndex]);

  const handleCheckAll = async () => {
    setNotice(null);
    try {
      const summary = await syncAll('manual');
      if (summary.totalAddedServants + summary.totalUpdatedServants > 0) {
        setNotice({
          text: t('wikiLoc.drawer.batchSyncDone', {
            checked: summary.checkedCount,
            added: summary.totalAddedServants,
            updated: summary.totalUpdatedServants,
          }),
          isError: false,
        });
      } else {
        setNotice({
          text: t('wikiLoc.drawer.batchSyncNoChange', { checked: summary.checkedCount }),
          isError: false,
        });
      }
    } catch (err) {
      setNotice({ text: err instanceof Error ? err.message : String(err), isError: true });
    }
  };

  const handleMovePriority = async (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= sortedSubscriptions.length) return;
    const reordered = [...sortedSubscriptions];
    const [moved] = reordered.splice(index, 1);
    reordered.splice(target, 0, moved);
    const updatedSubs: LocalizationRepoSubscriptionRecord[] = reordered.map((sub, i) => ({
      ...sub,
      priority: i,
    }));
    try {
      await saveConfig({ ...config, subscriptions: updatedSubs });
    } catch (err) {
      setNotice({ text: err instanceof Error ? err.message : String(err), isError: true });
    }
  };

  const handleToggleSubEnabled = async (sub: LocalizationRepoSubscriptionRecord) => {
    setBusySubId(sub.id);
    setNotice(null);
    try {
      await updateLocalizationSubscription(sub.id, { enabled: !sub.enabled });
      invalidateAllResolved();
      await Promise.all([loadConfig(), loadMergedIndex()]);
    } catch (err) {
      setNotice({ text: err instanceof Error ? err.message : String(err), isError: true });
    } finally {
      setBusySubId(null);
    }
  };

  const handleChangeSubPolicy = async (
    sub: LocalizationRepoSubscriptionRecord,
    autoUpdatePolicy: LocalizationAutoUpdatePolicy,
  ) => {
    setBusySubId(sub.id);
    try {
      await updateLocalizationSubscription(sub.id, { autoUpdatePolicy });
      await loadConfig();
    } catch (err) {
      setNotice({ text: err instanceof Error ? err.message : String(err), isError: true });
    } finally {
      setBusySubId(null);
    }
  };

  const handleSyncSingleRepo = async (sub: LocalizationRepoSubscriptionRecord) => {
    setBusySubId(sub.id);
    setNotice(null);
    try {
      const res = await syncLocalizationRepo({ subId: sub.id, force: true });
      invalidateAllResolved();
      await Promise.all([loadConfig(), loadMergedIndex()]);
      if (res.notModified) {
        setNotice({ text: t('wikiLoc.drawer.repoUpToDate', { name: sub.name }), isError: false });
      } else {
        const parts = [
          t('wikiLoc.drawer.repoSyncedNotice', {
            name: sub.name,
            added: res.addedServantIds.length,
            updated: res.updatedServantIds.length,
            removed: res.removedServantIds.length,
          }),
        ];
        if (res.conflicts.length > 0) {
          parts.push(t('wikiLoc.drawer.repoConflictsNotice', { count: res.conflicts.length }));
        }
        setNotice({ text: parts.join(' · '), isError: false });
      }
    } catch (err) {
      setNotice({ text: err instanceof Error ? err.message : String(err), isError: true });
    } finally {
      setBusySubId(null);
    }
  };

  const handleUnsubscribe = async (sub: LocalizationRepoSubscriptionRecord) => {
    setBusySubId(sub.id);
    setNotice(null);
    try {
      await unsubscribeLocalizationRepo(sub.id);
      invalidateAllResolved();
      await Promise.all([loadConfig(), loadMergedIndex()]);
      setNotice({
        text: t('wikiLoc.drawer.repoUnsubscribeDone', { name: sub.name }),
        isError: false,
      });
    } catch (err) {
      setNotice({ text: err instanceof Error ? err.message : String(err), isError: true });
    } finally {
      setBusySubId(null);
    }
  };

  const handleInspectRepoUrl = async (overrideUrl?: string) => {
    const target = (overrideUrl ?? repoUrl).trim();
    if (!target) return;
    setInspecting(true);
    setInspected(null);
    setNotice(null);
    try {
      const res = await ugcInspectGitHubRepo({
        url: target,
        expectedKind: 'wiki_localization_repo',
      });
      setInspected(res);
      if (res.localizationRepoSummary?.moduleCoverage?.length) {
        setSubModules(res.localizationRepoSummary.moduleCoverage);
      }
    } catch (err) {
      setNotice({ text: err instanceof Error ? err.message : String(err), isError: true });
    } finally {
      setInspecting(false);
    }
  };

  const handleConfirmSubscribe = async () => {
    if (!inspected) return;
    setSubscribing(true);
    setNotice(null);
    try {
      const summary = inspected.localizationRepoSummary;
      const res = await subscribeLocalizationRepo({
        repoRef: inspected.repoRef,
        discussionUrl: repoDiscussionUrl,
        options: {
          name: summary?.name || `${inspected.repoRef.owner}/${inspected.repoRef.repo}`,
          description: summary?.description || '',
          targetLocale: summary?.targetLocale === 'zh-TW' ? 'zh-TW' : 'zh-CN',
          enabledModules: subModules.length ? subModules : [...ALL_LOCALIZATION_MODULES],
          syncScope: subScope,
          autoUpdatePolicy: subPolicy,
        },
      });
      invalidateAllResolved();
      await Promise.all([loadConfig(), loadMergedIndex()]);
      setSubscribeOpen(false);
      setRepoUrl('');
      setRepoDiscussionUrl(null);
      setInspected(null);
      setNotice({
        text: t('wikiLoc.drawer.subscribeModal.subscribedOk', {
          name: res.subscription.name,
          count: res.subscription.stats.servantCount,
        }),
        isError: false,
      });
    } catch (err) {
      setNotice({ text: err instanceof Error ? err.message : String(err), isError: true });
    } finally {
      setSubscribing(false);
    }
  };

  const handleSubscribeFromPlaza = (repoRef: GitHubRepoRef, discussionUrl: string) => {
    setTab('repos');
    setSubscribeOpen(true);
    setRepoUrl(repoRef.canonicalUrl);
    setRepoDiscussionUrl(discussionUrl);
    void handleInspectRepoUrl(repoRef.canonicalUrl);
  };

  const handleImportLocalSinglePack = async (file: File) => {
    setNotice(null);
    try {
      const text = await file.text();
      const pack = parseServantLocalizationPackJson(text);
      const record = await importSingleServantPack({
        pack,
        sourceMeta: {
          sourceKind: 'local_import',
          originUrl: null,
          author: pack.meta.author ?? null,
          title: pack.meta.title || file.name,
        },
        selectedModules: pack.meta.modules?.length
          ? pack.meta.modules
          : [...ALL_LOCALIZATION_MODULES],
      });
      invalidateAllResolved();
      await Promise.all([loadConfig(), loadMergedIndex()]);
      setNotice({
        text: t('wikiLoc.drawer.packs.imported', { name: record.servantName || record.title }),
        isError: false,
      });
    } catch (err) {
      setNotice({ text: err instanceof Error ? err.message : String(err), isError: true });
    }
  };

  const handleRemoveSinglePack = async (packId: string) => {
    setNotice(null);
    try {
      await removeSingleServantPack(packId);
      invalidateAllResolved();
      await Promise.all([loadConfig(), loadMergedIndex()]);
      setNotice({ text: t('wikiLoc.drawer.packs.removed'), isError: false });
    } catch (err) {
      setNotice({ text: err instanceof Error ? err.message : String(err), isError: true });
    }
  };

  const handleExportRepoBundle = async () => {
    if (exportSelectedIds.length === 0 || !exportRepoName.trim()) return;
    setExporting(true);
    setExportResult(null);
    setNotice(null);
    try {
      const res = await exportLocalizationRepoBundle({
        svtIds: exportSelectedIds,
        modules: exportModules.length ? exportModules : [...ALL_LOCALIZATION_MODULES],
        includeBondCe: exportIncludeBondCe,
        repoMeta: {
          name: exportRepoName.trim(),
          description: exportRepoDesc.trim(),
          targetLocale: 'zh-CN',
          maintainers: exportMaintainer.trim() ? [exportMaintainer.trim()] : [],
          quality: exportQuality,
        },
      });
      setExportResult(res);
      setNotice({
        text: t('wikiLoc.drawer.export.exportSuccess', {
          files: res.fileCount,
          path: res.outputPath,
        }),
        isError: false,
      });
    } catch (err) {
      setNotice({ text: err instanceof Error ? err.message : String(err), isError: true });
    } finally {
      setExporting(false);
    }
  };

  if (!open) return null;

  return (
    <ConfigSubpage title={t('wikiLoc.drawer.title')} onClose={onClose}>
      <div
        className="p-4 max-w-5xl mx-auto space-y-4 text-xs"
        data-testid="wiki-localization-drawer"
      >
        {/* Top Tabs */}
        <div
          className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3"
          role="tablist"
        >
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                ['repos', t('wikiLoc.drawer.tab.repos'), GitBranch],
                ['plaza', t('wikiLoc.drawer.tab.plaza'), Globe],
                ['packs', t('wikiLoc.drawer.tab.packs'), Package],
              ] as const
            ).map(([key, label, Icon]) => {
              const active = tab === key;
              return (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-testid={`wiki-loc-tab-${key}`}
                  onClick={() => setTab(key)}
                  className={`${formButtonClass} ${
                    active ? 'bg-accent/15 text-accent border-accent/40 font-semibold' : ''
                  }`}
                >
                  <Icon size={13} />
                  <span>{label}</span>
                  {key === 'repos' && sortedSubscriptions.length > 0 && (
                    <span className="rounded-full bg-accent/15 px-1.5 py-0.2 text-[10px] font-mono">
                      {sortedSubscriptions.length}
                    </span>
                  )}
                  {key === 'packs' && config.singlePacks.length > 0 && (
                    <span className="rounded-full bg-bg-tertiary px-1.5 py-0.2 text-[10px] font-mono">
                      {config.singlePacks.length}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          {tab === 'repos' && (
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                data-testid="wiki-loc-open-subscribe-btn"
                onClick={() => setSubscribeOpen((v) => !v)}
                className={primaryButtonClass}
              >
                <Plus size={13} />
                <span>{t('wikiLoc.drawer.subscribeBtn')}</span>
              </button>
              <button
                type="button"
                disabled={syncing || sortedSubscriptions.length === 0}
                data-testid="wiki-loc-check-all-btn"
                onClick={() => void handleCheckAll()}
                className={formButtonClass}
              >
                <RefreshCw size={13} className={syncing ? 'animate-spin' : ''} />
                <span>{syncing ? t('wikiLoc.drawer.checking') : t('wikiLoc.drawer.checkAllBtn')}</span>
              </button>
            </div>
          )}
        </div>

        {notice && (
          <div
            role={notice.isError ? 'alert' : 'status'}
            className={`rounded-xl border px-3.5 py-2.5 text-xs ${
              notice.isError
                ? 'border-rose-500/40 bg-rose-500/10 text-rose-600 dark:text-rose-300'
                : 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
            }`}
          >
            {notice.text}
          </div>
        )}

        {/* TAB 1: SUBSCRIBED REPOS */}
        {tab === 'repos' && (
          <div className="space-y-3" data-testid="wiki-loc-repos-panel">
            {subscribeOpen && (
              <div
                className="rounded-xl border border-accent/40 bg-bg-secondary p-3.5 space-y-3"
                data-testid="wiki-loc-subscribe-form"
              >
                <div className="font-semibold text-sm text-text-primary">
                  {t('wikiLoc.drawer.subscribeModal.title')}
                </div>
                <div className="flex flex-wrap gap-2">
                  <input
                    type="url"
                    value={repoUrl}
                    onChange={(e) => setRepoUrl(e.target.value)}
                    placeholder={t('wikiLoc.drawer.subscribeModal.urlPlaceholder')}
                    className={`${formInputClass} flex-1 min-w-[240px] bg-bg-primary text-xs`}
                  />
                  <button
                    type="button"
                    disabled={inspecting || !repoUrl.trim()}
                    onClick={() => void handleInspectRepoUrl()}
                    className={formButtonClass}
                  >
                    {inspecting ? <Loader2 size={13} className="animate-spin" /> : null}
                    <span>{t('wikiLoc.drawer.subscribeModal.inspectBtn')}</span>
                  </button>
                </div>

                {inspected && (
                  <div className="rounded-lg border border-emerald-500/35 bg-emerald-500/10 p-3 space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="font-semibold text-emerald-700 dark:text-emerald-300">
                        {inspected.localizationRepoSummary?.name || inspected.repoRef.canonicalUrl}
                      </div>
                      <span className="text-[11px] text-emerald-700 dark:text-emerald-300">
                        {t('wikiLoc.drawer.subscribeModal.inspectedSummary', {
                          count: inspected.localizationRepoSummary?.servantCount ?? 0,
                        })}
                      </span>
                    </div>
                    {inspected.localizationRepoSummary?.description && (
                      <p className="text-text-secondary">
                        {inspected.localizationRepoSummary.description}
                      </p>
                    )}
                    <details
                      data-testid="wiki-loc-inspect-tech-details"
                      className="rounded-lg border border-border/70 bg-bg-primary/70 px-2.5 py-1.5 text-[11px] text-text-secondary"
                    >
                      <summary className="cursor-pointer select-none font-medium text-text-secondary hover:text-text-primary">
                        {t('wikiLoc.drawer.techDetails')}
                      </summary>
                      <div className="mt-1.5 space-y-0.5 font-mono text-[10px] text-text-muted break-all">
                        <div>
                          {t('wikiLoc.drawer.techModeLabel', {
                            mode: inspected.localizationRepoSummary?.discoveryMode ?? 'auto_scan',
                          })}
                        </div>
                        <div>
                          {t('wikiLoc.drawer.techRepoRefLabel', {
                            url: `${inspected.repoRef.owner}/${inspected.repoRef.repo}@${inspected.resolvedRef} (${inspected.commitSha.slice(0, 8)})`,
                          })}
                        </div>
                      </div>
                    </details>

                    {/* Module checkboxes */}
                    <div className="space-y-1">
                      <div className="font-medium text-text-primary">
                        {t('wikiLoc.drawer.subscribeModal.modulesLabel')}
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {ALL_LOCALIZATION_MODULES.map((mod) => {
                          const checked = subModules.includes(mod);
                          return (
                            <label
                              key={mod}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-bg-primary px-2.5 py-1 cursor-pointer"
                            >
                              <CheckboxInput
                                checked={checked}
                                onChange={() =>
                                  setSubModules((prev) =>
                                    prev.includes(mod)
                                      ? prev.filter((m) => m !== mod)
                                      : [...prev, mod],
                                  )
                                }
                              />
                              <span>{t(`wikiLoc.module.${mod}`)}</span>
                            </label>
                          );
                        })}
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <div className="space-y-1">
                        <span className="block text-text-secondary">
                          {t('wikiLoc.drawer.subscribeModal.scopeLabel')}
                        </span>
                        <SelectInput
                          aria-label={t('wikiLoc.drawer.subscribeModal.scopeLabel')}
                          value={subScope}
                          onValueChange={(v) => setSubScope(v as LocalizationSyncScope)}
                          className="w-full"
                        >
                          <option value="all_servants">{t('wikiLoc.drawer.scope.all_servants')}</option>
                          <option value="missing_official_only">
                            {t('wikiLoc.drawer.scope.missing_official_only')}
                          </option>
                        </SelectInput>
                      </div>
                      <div className="space-y-1">
                        <span className="block text-text-secondary">
                          {t('wikiLoc.drawer.subscribeModal.policyLabel')}
                        </span>
                        <SelectInput
                          aria-label={t('wikiLoc.drawer.subscribeModal.policyLabel')}
                          value={subPolicy}
                          onValueChange={(v) =>
                            setSubPolicy(v as LocalizationAutoUpdatePolicy)
                          }
                          className="w-full"
                        >
                          <option value="auto_apply_safe">
                            {t('wikiLoc.drawer.policy.auto_apply_safe')}
                          </option>
                          <option value="notify_only">{t('wikiLoc.drawer.policy.notify_only')}</option>
                          <option value="manual_only">{t('wikiLoc.drawer.policy.manual_only')}</option>
                        </SelectInput>
                      </div>
                    </div>

                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setSubscribeOpen(false)}
                        className={formButtonClass}
                      >
                        {t('wikiLoc.common.cancel')}
                      </button>
                      <button
                        type="button"
                        disabled={subscribing || subModules.length === 0}
                        onClick={() => void handleConfirmSubscribe()}
                        className={primaryButtonClass}
                      >
                        {subscribing ? (
                          <Loader2 size={13} className="animate-spin" />
                        ) : (
                          <Download size={13} />
                        )}
                        <span>{t('wikiLoc.drawer.subscribeModal.confirmBtn')}</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {sortedSubscriptions.length === 0 ? (
              <div className="rounded-xl border border-dashed border-border p-8 text-center text-text-muted">
                {t('wikiLoc.drawer.emptyRepos')}
              </div>
            ) : (
              <div className="space-y-2.5">
                {sortedSubscriptions.map((sub, idx) => {
                  const isBusy = busySubId === sub.id;
                  return (
                    <div
                      key={sub.id}
                      data-testid={`wiki-loc-sub-card-${sub.id}`}
                      className={`rounded-xl border p-3.5 space-y-2.5 transition ${
                        sub.enabled
                          ? 'border-border bg-bg-secondary'
                          : 'border-border/60 bg-bg-secondary/40 opacity-70'
                      }`}
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-accent/15 font-mono text-[10px] font-bold text-accent">
                              #{idx + 1}
                            </span>
                            <span className="font-semibold text-sm text-text-primary truncate">
                              {sub.name}
                            </span>
                            <span className="rounded-full bg-bg-tertiary px-2 py-0.5 text-[10px] text-text-secondary">
                              {t('wikiLoc.drawer.repoServantCount', { count: sub.stats.servantCount })}
                            </span>
                            <span className="rounded bg-bg-tertiary px-1.5 py-0.5 text-[10px] text-text-secondary">
                              {t(`wikiLoc.drawer.scope.${sub.syncScope}`)}
                            </span>
                          </div>
                          {sub.description && (
                            <p className="text-text-secondary">{sub.description}</p>
                          )}
                          <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-text-muted">
                            {sub.enabledModules.map((m) => (
                              <span
                                key={m}
                                className="rounded bg-bg-primary px-1.5 py-0.5 border border-border/60 text-text-secondary"
                              >
                                {t(`wikiLoc.module.${m}`)}
                              </span>
                            ))}
                            <span>·</span>
                            <span>
                              {sub.tracking.lastSyncedAt
                                ? t('wikiLoc.drawer.repoLastSync', {
                                    time: sub.tracking.lastSyncedAt.slice(0, 16).replace('T', ' '),
                                  })
                                : t('wikiLoc.drawer.repoNeverSynced')}
                            </span>
                            {(sub.stats.lastBatchAdded > 0 ||
                              sub.stats.lastBatchUpdated > 0 ||
                              sub.stats.lastBatchRemoved > 0) && (
                              <>
                                <span>·</span>
                                <span>
                                  {t('wikiLoc.drawer.repoLastBatch', {
                                    added: sub.stats.lastBatchAdded,
                                    updated: sub.stats.lastBatchUpdated,
                                    removed: sub.stats.lastBatchRemoved,
                                  })}
                                </span>
                              </>
                            )}
                          </div>
                          <details className="pt-0.5 text-[11px] text-text-muted">
                            <summary className="cursor-pointer select-none hover:text-text-primary">
                              {t('wikiLoc.drawer.techDetails')}
                            </summary>
                            <div className="mt-1 space-y-0.5 font-mono text-[10px] break-all">
                              <a
                                href={sub.repoRef.canonicalUrl}
                                target="_blank"
                                rel="noreferrer"
                                className="inline-flex items-center gap-1 hover:text-accent hover:underline"
                              >
                                <GitBranch size={11} />
                                <span>{sub.repoRef.canonicalUrl}</span>
                                <ExternalLink size={10} />
                              </a>
                            </div>
                          </details>
                          {sub.tracking.lastError && (
                            <div className="inline-flex items-center gap-1 text-[11px] text-amber-600 dark:text-amber-400">
                              <AlertTriangle size={12} />
                              <span>{sub.tracking.lastError}</span>
                            </div>
                          )}
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            disabled={idx === 0 || isBusy}
                            title={t('wikiLoc.drawer.repoMoveUp')}
                            aria-label={t('wikiLoc.drawer.repoMoveUp')}
                            onClick={() => void handleMovePriority(idx, -1)}
                            className={formButtonClass}
                          >
                            <ArrowUp size={12} />
                          </button>
                          <button
                            type="button"
                            disabled={idx === sortedSubscriptions.length - 1 || isBusy}
                            title={t('wikiLoc.drawer.repoMoveDown')}
                            aria-label={t('wikiLoc.drawer.repoMoveDown')}
                            onClick={() => void handleMovePriority(idx, 1)}
                            className={formButtonClass}
                          >
                            <ArrowDown size={12} />
                          </button>
                          <SelectInput
                            aria-label={t('wikiLoc.drawer.subscribeModal.policyLabel')}
                            disabled={isBusy}
                            value={sub.autoUpdatePolicy}
                            onValueChange={(v) =>
                              void handleChangeSubPolicy(
                                sub,
                                v as LocalizationAutoUpdatePolicy,
                              )
                            }
                            className="min-w-[160px]"
                          >
                            <option value="auto_apply_safe">
                              {t('wikiLoc.drawer.policy.auto_apply_safe')}
                            </option>
                            <option value="notify_only">{t('wikiLoc.drawer.policy.notify_only')}</option>
                            <option value="manual_only">{t('wikiLoc.drawer.policy.manual_only')}</option>
                          </SelectInput>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleSyncSingleRepo(sub)}
                            className={formButtonClass}
                          >
                            <RefreshCw size={12} className={isBusy ? 'animate-spin' : ''} />
                            <span>{t('wikiLoc.drawer.repoSyncNow')}</span>
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleToggleSubEnabled(sub)}
                            className={formButtonClass}
                          >
                            {sub.enabled ? t('wikiLoc.drawer.repoDisable') : t('wikiLoc.drawer.repoEnable')}
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => setPendingUnsubSub(sub)}
                            className="inline-flex items-center gap-1 rounded-lg border border-rose-500/35 px-2.5 py-1.5 text-xs text-rose-500 hover:bg-rose-500/10"
                          >
                            <Trash2 size={12} />
                            <span>{t('wikiLoc.drawer.repoUnsubscribe')}</span>
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* TAB 2: LOCALIZATION PLAZA */}
        {tab === 'plaza' && (
          <div data-testid="wiki-loc-plaza-panel">
            <UgcPlazaModal
              kind="localization"
              embedded
              onClose={onClose}
              onSubscribeLocalizationRepo={handleSubscribeFromPlaza}
              onInstalledLocalizationPack={() => {
                void Promise.all([loadConfig(), loadMergedIndex()]);
              }}
            />
          </div>
        )}

        {/* TAB 3: INSTALLED SINGLE PACKS & BATCH EXPORT WIZARD */}
        {tab === 'packs' && (
          <div className="space-y-5" data-testid="wiki-loc-packs-panel">
            {/* Installed Single Packs */}
            <div className="rounded-xl border border-border bg-bg-secondary p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="font-semibold text-sm text-text-primary">
                  {t('wikiLoc.drawer.packs.title')} ({config.singlePacks.length})
                </h3>
                <div>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".json,.fgaa-svt-loc.json"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) void handleImportLocalSinglePack(f);
                      e.target.value = '';
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className={formButtonClass}
                  >
                    <Upload size={13} />
                    <span>{t('wikiLoc.drawer.packs.importLocal')}</span>
                  </button>
                </div>
              </div>

              {config.singlePacks.length === 0 ? (
                <div className="rounded-lg border border-dashed border-border p-4 text-center text-text-muted">
                  {t('wikiLoc.drawer.packs.empty')}
                </div>
              ) : (
                <div className="space-y-2">
                  {config.singlePacks.map((pack) => (
                    <div
                      key={pack.packId}
                      data-testid={`wiki-loc-single-pack-${pack.packId}`}
                      className="rounded-lg border border-border bg-bg-primary/70 p-3 flex flex-wrap items-center justify-between gap-2"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-semibold text-text-primary">
                            {pack.collectionNo ? `No.${pack.collectionNo} ` : ''}
                            {pack.servantName}
                          </span>
                          <span className="rounded-full bg-accent/15 px-2 py-0.5 text-[10px] text-accent">
                            {t(`wikiLoc.quality.${pack.quality}`)}
                          </span>
                          <span className="rounded-full bg-bg-tertiary px-2 py-0.5 text-[10px] text-text-secondary">
                            {t('wikiLoc.drawer.packs.oneTimeTag')}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-text-secondary">
                          <span>{pack.title}</span>
                          {pack.author && <span>· @{pack.author}</span>}
                          <span>· {pack.enabledModules.map((m) => t(`wikiLoc.module.${m}`)).join(' / ')}</span>
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5">
                        {pack.originUrl && (
                          <a
                            href={pack.originUrl}
                            target="_blank"
                            rel="noreferrer"
                            aria-label={t('wiki.loc.openOriginLinkAria')}
                            title={t('wiki.loc.openOriginLinkAria')}
                            className={formButtonClass}
                          >
                            <ExternalLink size={12} />
                          </a>
                        )}
                        <button
                          type="button"
                          onClick={() => setPendingRemovePack(pack)}
                          className="inline-flex items-center gap-1 rounded-lg border border-rose-500/35 px-2.5 py-1 text-xs text-rose-500 hover:bg-rose-500/10"
                        >
                          <Trash2 size={12} />
                          <span>{t('wikiLoc.drawer.packs.remove')}</span>
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Contributor Tools (Collapsed by default): Batch Export GitHub Localization Repo Wizard */}
            <details
              data-testid="wiki-loc-contributor-tools"
              className="rounded-xl border border-border bg-bg-secondary"
            >
              <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-4 py-3 select-none hover:bg-bg-hover/50">
                <div className="min-w-0 space-y-0.5">
                  <div className="inline-flex items-center gap-1.5 text-sm font-semibold text-text-primary">
                    <FolderOutput size={15} className="text-accent shrink-0" />
                    <span>{t('wikiLoc.drawer.contributorToolsTitle')}</span>
                  </div>
                  <p className="text-[11px] text-text-secondary">
                    {t('wikiLoc.drawer.contributorToolsDesc')}
                  </p>
                </div>
              </summary>
              <div
                className="border-t border-border p-4 space-y-3"
                data-testid="wiki-loc-export-wizard"
              >
                <p className="text-text-secondary">{t('wikiLoc.drawer.export.subtitle')}</p>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <label className="space-y-1">
                  <span className="block text-text-secondary">{t('wikiLoc.drawer.export.repoName')}</span>
                  <input
                    type="text"
                    value={exportRepoName}
                    onChange={(e) => setExportRepoName(e.target.value)}
                    className={`${formInputClass} w-full bg-bg-primary text-xs`}
                  />
                </label>
                <label className="space-y-1">
                  <span className="block text-text-secondary">{t('wikiLoc.drawer.export.repoDesc')}</span>
                  <input
                    type="text"
                    value={exportRepoDesc}
                    onChange={(e) => setExportRepoDesc(e.target.value)}
                    className={`${formInputClass} w-full bg-bg-primary text-xs`}
                  />
                </label>
                <label className="space-y-1">
                  <span className="block text-text-secondary">{t('wikiLoc.drawer.export.maintainer')}</span>
                  <input
                    type="text"
                    value={exportMaintainer}
                    onChange={(e) => setExportMaintainer(e.target.value)}
                    placeholder="@github_user"
                    className={`${formInputClass} w-full bg-bg-primary text-xs`}
                  />
                </label>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                {ALL_LOCALIZATION_MODULES.map((mod) => {
                  const checked = exportModules.includes(mod);
                  return (
                    <label key={mod} className="inline-flex items-center gap-1.5 cursor-pointer">
                      <CheckboxInput
                        checked={checked}
                        onChange={() =>
                          setExportModules((prev) =>
                            prev.includes(mod) ? prev.filter((m) => m !== mod) : [...prev, mod],
                          )
                        }
                      />
                      <span>{t(`wikiLoc.module.${mod}`)}</span>
                    </label>
                  );
                })}
                <label className="inline-flex items-center gap-1.5 cursor-pointer ml-auto">
                  <CheckboxInput
                    checked={exportIncludeBondCe}
                    onChange={(e) => setExportIncludeBondCe(e.target.checked)}
                  />
                  <span>{t('wikiLoc.drawer.export.includeBondCe')}</span>
                </label>
                <SelectInput
                  aria-label={t('wikiLoc.shareModal.qualityLabel')}
                  value={exportQuality}
                  onValueChange={(v) => setExportQuality(v as LocalizationQuality)}
                  className="min-w-[160px]"
                >
                  {(
                    ['human_proofread', 'ai_with_proofread', 'ai_generated', 'asr_raw'] as const
                  ).map((q) => (
                    <option key={q} value={q}>
                      {t(`wikiLoc.quality.${q}`)}
                    </option>
                  ))}
                </SelectInput>
              </div>

              {/* Servant Picker */}
              <div className="space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    value={exportSearch}
                    onChange={(e) => setExportSearch(e.target.value)}
                    placeholder={t('wikiLoc.drawer.export.searchServants')}
                    className={`${formInputClass} flex-1 min-w-[200px] bg-bg-primary text-xs`}
                  />
                  <button
                    type="button"
                    onClick={() =>
                      setExportSelectedIds((prev) => {
                        const set = new Set(prev);
                        exportCandidates.forEach((s) => set.add(s.id));
                        return [...set];
                      })
                    }
                    className={formButtonClass}
                  >
                    {t('wikiLoc.drawer.export.selectAll')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setExportSelectedIds([])}
                    className={formButtonClass}
                  >
                    {t('wikiLoc.drawer.export.clearAll')}
                  </button>
                  <span className="font-mono text-accent">
                    {t('wikiLoc.drawer.export.selectedCount', { count: exportSelectedIds.length })}
                  </span>
                </div>

                <div className="max-h-48 overflow-y-auto grid grid-cols-2 sm:grid-cols-4 gap-1.5 rounded-lg border border-border bg-bg-primary/60 p-2">
                  {exportCandidates.map((s) => {
                    const checked = exportSelectedIds.includes(s.id);
                    const cov = mergedIndex.servants[String(s.id)];
                    const label = cov?.nameCn || s.nameCn || s.nameJp;
                    return (
                      <label
                        key={s.id}
                        className={`flex items-center gap-1.5 rounded-md border px-2 py-1 cursor-pointer truncate ${
                          checked
                            ? 'border-accent bg-accent/10 text-text-primary'
                            : 'border-border/60 bg-bg-secondary/60 text-text-secondary'
                        }`}
                      >
                        <CheckboxInput
                          checked={checked}
                          onChange={() =>
                            setExportSelectedIds((prev) =>
                              prev.includes(s.id)
                                ? prev.filter((id) => id !== s.id)
                                : [...prev, s.id],
                            )
                          }
                        />
                        <span className="truncate">
                          No.{s.collectionNo} {label}
                        </span>
                      </label>
                    );
                  })}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={
                    exporting ||
                    exportSelectedIds.length === 0 ||
                    !exportRepoName.trim() ||
                    exportModules.length === 0
                  }
                  onClick={() => void handleExportRepoBundle()}
                  data-testid="wiki-loc-export-btn"
                  className={primaryButtonClass}
                >
                  {exporting ? (
                    <Loader2 size={14} className="animate-spin" />
                  ) : (
                    <FolderOutput size={14} />
                  )}
                  <span>
                    {exporting ? t('wikiLoc.drawer.export.exporting') : t('wikiLoc.drawer.export.exportBtn')}
                  </span>
                </button>
                {exportResult?.zipBase64 && (
                  <button
                    type="button"
                    onClick={() =>
                      downloadBase64Zip(
                        `${exportRepoName.trim() || 'fgaa-localization-repo'}.zip`,
                        exportResult.zipBase64!,
                      )
                    }
                    className={formButtonClass}
                  >
                    <Download size={13} />
                    <span>{t('wikiLoc.drawer.export.downloadZip')}</span>
                  </button>
                )}
              </div>

              {exportResult && (
                <div className="rounded-lg border border-emerald-500/35 bg-emerald-500/10 p-2.5 space-y-1 text-emerald-700 dark:text-emerald-300">
                  <div className="inline-flex items-center gap-1.5 font-medium">
                    <CheckCircle2 size={13} />
                    <span>
                      {t('wikiLoc.drawer.export.exportSuccess', {
                        files: exportResult.fileCount,
                        path: exportResult.outputPath,
                      })}
                    </span>
                  </div>
                  {exportResult.sanitizedWarnings.length > 0 && (
                    <div className="text-[11px] text-amber-700 dark:text-amber-300">
                      {t('wikiLoc.drawer.export.sanitizedWarnings', {
                        warnings: exportResult.sanitizedWarnings.join('; '),
                      })}
                    </div>
                  )}
                </div>
              )}
              </div>
            </details>
          </div>
        )}
      </div>
      <ConfirmDialog
        open={Boolean(pendingUnsubSub)}
        zIndexClass="z-[150]"
        title={t('wiki.loc.unsubscribeConfirmTitle')}
        message={
          pendingUnsubSub
            ? t('wiki.loc.unsubscribeConfirmDesc', { name: pendingUnsubSub.name })
            : undefined
        }
        confirmText={t('wikiLoc.drawer.repoUnsubscribe')}
        cancelText={t('wikiLoc.common.cancel')}
        destructive
        onCancel={() => setPendingUnsubSub(null)}
        onConfirm={() => {
          if (!pendingUnsubSub) return;
          const target = pendingUnsubSub;
          setPendingUnsubSub(null);
          void handleUnsubscribe(target);
        }}
      />
      <ConfirmDialog
        open={Boolean(pendingRemovePack)}
        zIndexClass="z-[150]"
        title={t('wiki.loc.removePackConfirmTitle')}
        message={
          pendingRemovePack
            ? t('wiki.loc.removePackConfirmDesc', {
                name: pendingRemovePack.servantName || pendingRemovePack.title,
              })
            : undefined
        }
        confirmText={t('wikiLoc.drawer.packs.remove')}
        cancelText={t('wikiLoc.common.cancel')}
        destructive
        onCancel={() => setPendingRemovePack(null)}
        onConfirm={() => {
          if (!pendingRemovePack) return;
          const targetId = pendingRemovePack.packId;
          setPendingRemovePack(null);
          void handleRemoveSinglePack(targetId);
        }}
      />
    </ConfigSubpage>
  );
}
