import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  GitBranch,
  Link2,
  Loader2,
  Search,
  Send,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import {
  CheckboxInput,
  formButtonClass,
  formInputClass,
  primaryButtonClass,
} from '@/components/FormControls';
import { SelectInput } from '@/components/ui/SelectInput';
import { validateFga, type BattleEntry, type FgaConfig } from '../battleLibrary';
import { useBattleStore } from '../battleStore';
import { ConfigSubpage } from '../ConfigSubpage';
import { useBattleCollectionsStore } from './battleCollectionsStore';
import {
  buildCollectionDiscussionTitle,
  buildPartyCollectionArchive,
  buildPartyDiscussionTitle,
  buildSkillDiscussionTitle,
  extractOnlinePartyMeta,
  matchesUgcRegionFilter,
  parsePartyCollectionArchive,
  resolveDiscussionRegion,
  sanitizePartyForSharing,
} from './partySanitizer';
import {
  createDefaultUgcSettings,
  ugcBuildManualSubmission,
  ugcDeleteDiscussion,
  ugcGetSettings,
  ugcInspectGitHubRepo,
  ugcListDiscussions,
  ugcListExternalSkills,
  ugcLoadDiscussion,
  ugcLoadDiscussionByUrl,
  ugcPublishDiscussion,
  ugcTokenStatus,
} from './ugcBridge';
import type {
  BattleCollectionRecord,
  ExternalSkillDetail,
  ExternalSkillPackageInput,
  GitHubRepoInspectResult,
  GitHubRepoRef,
  OnlineAiSkillMeta,
  OnlineLocalizationRepoMeta,
  OnlinePartyCollectionMeta,
  UgcDiscussionKind,
  UgcDiscussionSummary,
  UgcLoadedDiscussion,
  UgcManualSubmission,
  UgcPublishPayload,
  UgcRegion,
  UgcSettings,
  UgcTokenStatus,
} from './types';
import {
  buildLocalizationRepoDiscussionTitle,
  importSingleServantPack,
  matchesLocalizationFilters,
  subscribeLocalizationRepo,
} from '../chaldea/localization/wikiLocBridge';
export { matchesLocalizationFilters };
import {
  ALL_LOCALIZATION_MODULES,
  type LocalizationModule,
  type ServantLocalizationPack,
} from '../chaldea/localization/types';
import { useWikiLocalizationStore } from '../chaldea/localization/useWikiLocalizationStore';

const UGC_REGION_OPTIONS: ReadonlyArray<'ALL' | UgcRegion> = ['ALL', 'cn', 'jp', 'na', 'tw', 'kr'];

export interface UgcPlazaModalProps {
  kind: UgcDiscussionKind;
  embedded?: boolean;
  initialTab?: 'browse' | 'publish';
  initialShareParty?: BattleEntry | null;
  initialShareCollection?: BattleCollectionRecord | null;
  onClose(): void;
  /** Called when a GitHub repo party collection subscription post is selected for subscription. */
  onSubscribePartyRepo?(repoRef: GitHubRepoRef, discussionUrl: string): void;
  /** Called when a single Discussion AI skill is downloaded for permission audit & one-time install. */
  onImportDiscussionSkill?(pkg: ExternalSkillPackageInput, originUrl: string, authorLogin: string): void;
  /** Called when a GitHub repo AI skill index post is selected for inspection & install. */
  onInspectSkillRepo?(repoRef: GitHubRepoRef, discussionUrl: string): void;
  /** Called when a GitHub localization repo post is selected or subscribed. */
  onSubscribeLocalizationRepo?(repoRef: GitHubRepoRef, discussionUrl: string): void;
  /** Called after a single-servant localization pack is installed from the plaza. */
  onInstalledLocalizationPack?(svtId: number): void;
}

function downloadBase64Attachment(fileName: string, base64: string): void {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const blob = new Blob([bytes], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  URL.revokeObjectURL(url);
}

export function UgcPlazaModal({
  kind,
  embedded = false,
  initialTab = 'browse',
  initialShareParty = null,
  initialShareCollection = null,
  onClose,
  onSubscribePartyRepo,
  onImportDiscussionSkill,
  onInspectSkillRepo,
  onSubscribeLocalizationRepo,
  onInstalledLocalizationPack,
}: UgcPlazaModalProps) {
  const { t } = useTranslation('fgaa');
  const battleEntries = useBattleStore((s) => s.library.entries);
  const addBattle = useBattleStore((s) => s.add);
  const saveBattle = useBattleStore((s) => s.save);
  const importCollectionArchive = useBattleCollectionsStore((s) => s.importCollectionArchive);
  const collections = useBattleCollectionsStore((s) => s.collections);

  const [tab, setTab] = useState<'browse' | 'publish'>(initialTab);
  const [settings, setSettings] = useState<UgcSettings>(() => createDefaultUgcSettings());
  const [tokenStatus, setTokenStatus] = useState<UgcTokenStatus>({
    configured: false,
    enabled: false,
    login: null,
    tokenHint: null,
    backend: 'unknown',
  });
  const [sourceId, setSourceId] = useState('official');

  // Browse state
  const [query, setQuery] = useState('');
  const [regionFilter, setRegionFilter] = useState<'ALL' | UgcRegion>('ALL');
  const [locTypeFilter, setLocTypeFilter] = useState<'all' | 'single_pack' | 'repo'>('all');
  const [locModuleFilter, setLocModuleFilter] = useState<LocalizationModule | null>(null);
  const [mineOnly, setMineOnly] = useState(false);
  const [directUrl, setDirectUrl] = useState('');
  const [listMode, setListMode] = useState<'graphql' | 'public_html' | null>(null);
  const [items, setItems] = useState<UgcDiscussionSummary[]>([]);
  const [hasNextPage, setHasNextPage] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [nextPage, setNextPage] = useState<number | null>(null);
  const [loadingList, setLoadingList] = useState(false);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [downloadingDetail, setDownloadingDetail] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [pendingDeleteItem, setPendingDeleteItem] = useState<UgcDiscussionSummary | null>(null);
  const [selectedDetail, setSelectedDetail] = useState<UgcLoadedDiscussion | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Publish state
  const [publishMode, setPublishMode] = useState<
    | 'single_party'
    | 'collection_archive'
    | 'collection_repo'
    | 'single_skill'
    | 'skill_repo'
    | 'localization_repo'
  >(() => {
    if (kind === 'localization') return 'localization_repo';
    if (kind === 'skill') return 'single_skill';
    if (initialShareCollection) {
      return initialShareCollection.kind === 'github_repo_subscription'
        ? 'collection_repo'
        : 'collection_archive';
    }
    return 'single_party';
  });
  const [selectedPartyId, setSelectedPartyId] = useState<string>(
    initialShareParty?.id ?? battleEntries[0]?.id ?? '',
  );
  const [selectedCollectionId, setSelectedCollectionId] = useState<string>(
    initialShareCollection?.id ?? collections[0]?.id ?? '',
  );
  const [installedSkills, setInstalledSkills] = useState<ExternalSkillDetail[]>([]);
  const [selectedSkillId, setSelectedSkillId] = useState<string>('');
  const [publishRepoUrl, setPublishRepoUrl] = useState<string>(
    initialShareCollection?.subscription?.repoRef.canonicalUrl ?? '',
  );
  const [publishRepoInspect, setPublishRepoInspect] = useState<GitHubRepoInspectResult | null>(
    null,
  );
  const [inspectingPublishRepo, setInspectingPublishRepo] = useState(false);
  const [stripLocalPaths, setStripLocalPaths] = useState(false);
  const [clearNotes, setClearNotes] = useState(false);
  const [publishTitle, setPublishTitle] = useState('');
  const [publishTags, setPublishTags] = useState('');
  const [publishIntro, setPublishIntro] = useState('');
  const [publishing, setPublishing] = useState(false);
  const [publishedUrl, setPublishedUrl] = useState<string | null>(null);
  const [manualSubmission, setManualSubmission] = useState<UgcManualSubmission | null>(null);

  const enabledSources = useMemo(
    () => settings.sources.filter((s) => s.enabled),
    [settings.sources],
  );

  const visibleItems = useMemo(() => {
    if (kind === 'party') {
      return items.filter((item) => matchesUgcRegionFilter(item, regionFilter));
    }
    if (kind === 'localization') {
      return items.filter((item) =>
        matchesLocalizationFilters(item, locTypeFilter, locModuleFilter),
      );
    }
    return items;
  }, [items, kind, regionFilter, locTypeFilter, locModuleFilter]);

  useEffect(() => {
    void Promise.all([ugcGetSettings(), ugcTokenStatus()])
      .then(([cfg, tok]) => {
        setSettings(cfg);
        setTokenStatus(tok);
        const firstEnabled = cfg.sources.find((s) => s.enabled);
        if (firstEnabled) setSourceId(firstEnabled.id);
      })
      .catch(() => {});
    if (kind === 'skill') {
      void ugcListExternalSkills()
        .then((list) => {
          setInstalledSkills(list);
          if (list[0]) setSelectedSkillId(list[0].record.qualifiedId);
        })
        .catch(() => {});
    }
  }, [kind]);

  const fetchList = async (append = false) => {
    setLoadingList(true);
    setErrorMessage(null);
    try {
      const res = await ugcListDiscussions({
        sourceId,
        kind,
        query: query.trim() || undefined,
        page: append ? (nextPage ?? 1) : 1,
        cursor: append ? nextCursor : null,
        mineOnly: tokenStatus.configured && tokenStatus.enabled ? mineOnly : false,
      });
      setListMode(res.mode);
      setItems((prev) => (append ? [...prev, ...res.items] : res.items));
      setHasNextPage(res.hasNextPage);
      setNextCursor(res.nextCursor);
      setNextPage(res.nextPage);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingList(false);
    }
  };

  useEffect(() => {
    if (tab === 'browse') {
      void fetchList(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, sourceId, mineOnly]);

  const handleOpenDetail = async (item: UgcDiscussionSummary) => {
    setLoadingDetail(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const loaded = await ugcLoadDiscussion({
        sourceId,
        kind,
        discussionId: item.id,
        discussionNumber: item.number,
      });
      setSelectedDetail(loaded);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingDetail(false);
    }
  };

  const handleLoadByUrl = async () => {
    const trimmed = directUrl.trim();
    if (!trimmed) return;
    setLoadingDetail(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const loaded = await ugcLoadDiscussionByUrl({ kind, url: trimmed });
      setSelectedDetail(loaded);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingDetail(false);
    }
  };

  const handleDeleteDiscussion = async (discussionId: string) => {
    if (deletingId) return;
    setDeletingId(discussionId);
    setErrorMessage(null);
    try {
      const res = await ugcDeleteDiscussion({ sourceId, discussionId });
      if (res.deleted) {
        setItems((prev) => prev.filter((item) => item.id !== discussionId));
        if (selectedDetail?.id === discussionId) setSelectedDetail(null);
        setStatusMessage(t('ugc.plaza.deletedPost'));
      }
      setPendingDeleteItem(null);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setDeletingId(null);
    }
  };

  const handleDownloadDetail = async () => {
    if (!selectedDetail || downloadingDetail) return;
    setDownloadingDetail(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      if (kind === 'party') {
        if (selectedDetail.isSubscribable && selectedDetail.repoRef) {
          onSubscribePartyRepo?.(selectedDetail.repoRef, selectedDetail.url);
          onClose();
          return;
        }
        if (selectedDetail.marker === 'collection' && selectedDetail.payload) {
          const archive = parsePartyCollectionArchive(JSON.stringify(selectedDetail.payload));
          const { collection } = await importCollectionArchive(archive, selectedDetail.url);
          setStatusMessage(
            t('ugc.plaza.downloadedCollection', {
              name: collection.name,
              count: collection.entryIds.length,
            }),
          );
          return;
        }
        if (selectedDetail.payload && typeof selectedDetail.payload === 'object') {
          const validated = validateFga(selectedDetail.payload as FgaConfig);
          addBattle(validated);
          await saveBattle();
          setStatusMessage(
            t('ugc.plaza.downloadedParty', {
              name: String(validated.autoskill_name || selectedDetail.title),
            }),
          );
          return;
        }
      } else if (kind === 'localization') {
        if (selectedDetail.isSubscribable && selectedDetail.repoRef) {
          if (onSubscribeLocalizationRepo) {
            onSubscribeLocalizationRepo(selectedDetail.repoRef, selectedDetail.url);
            return;
          }
          const meta = selectedDetail.meta as Partial<OnlineLocalizationRepoMeta> | null;
          const res = await subscribeLocalizationRepo({
            repoRef: selectedDetail.repoRef,
            discussionUrl: selectedDetail.url,
            options: {
              name: meta?.displayName || selectedDetail.title,
              description: meta?.description || selectedDetail.introduction || '',
              targetLocale: meta?.targetLocale === 'zh-TW' ? 'zh-TW' : 'zh-CN',
              enabledModules: meta?.moduleCoverage?.length
                ? meta.moduleCoverage
                : [...ALL_LOCALIZATION_MODULES],
              syncScope: 'all_servants',
              autoUpdatePolicy: 'auto_apply_safe',
            },
          });
          await Promise.all([
            useWikiLocalizationStore.getState().loadConfig().catch(() => {}),
            useWikiLocalizationStore.getState().loadMergedIndex().catch(() => {}),
          ]);
          setStatusMessage(
            t('wikiLoc.plaza.subscribedLocRepo', { name: res.subscription.name }),
          );
          return;
        }
        if (selectedDetail.payload && typeof selectedDetail.payload === 'object') {
          const pack = selectedDetail.payload as ServantLocalizationPack;
          const mods = pack.meta?.modules?.length
            ? pack.meta.modules
            : [...ALL_LOCALIZATION_MODULES];
          const record = await importSingleServantPack({
            pack,
            sourceMeta: {
              sourceKind: 'discussion',
              originUrl: selectedDetail.url,
              author: selectedDetail.authorLogin || pack.meta?.author || null,
              title: selectedDetail.title,
            },
            selectedModules: mods,
          });
          await Promise.all([
            useWikiLocalizationStore.getState().loadConfig().catch(() => {}),
            useWikiLocalizationStore.getState().loadMergedIndex().catch(() => {}),
            useWikiLocalizationStore.getState().resolveServant(record.svtId, true).catch(() => {}),
          ]);
          onInstalledLocalizationPack?.(record.svtId);
          setStatusMessage(
            t('wikiLoc.plaza.installedSinglePack', { name: record.servantName || selectedDetail.title }),
          );
          return;
        }
      } else {
        if (selectedDetail.isSubscribable && selectedDetail.repoRef) {
          onInspectSkillRepo?.(selectedDetail.repoRef, selectedDetail.url);
          onClose();
          return;
        }
        if (selectedDetail.payload && typeof selectedDetail.payload === 'object') {
          const pkg = selectedDetail.payload as ExternalSkillPackageInput;
          onImportDiscussionSkill?.(pkg, selectedDetail.url, selectedDetail.authorLogin || 'community');
          onClose();
          return;
        }
      }
      setErrorMessage(t('ugc.plaza.invalidPayload'));
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setDownloadingDetail(false);
    }
  };

  // Pre-share sanitization preview for party / collection archive
  const selectedPartyEntry = useMemo(
    () => battleEntries.find((e) => e.id === selectedPartyId) ?? initialShareParty ?? null,
    [battleEntries, selectedPartyId, initialShareParty],
  );
  const selectedCollection = useMemo(
    () => collections.find((c) => c.id === selectedCollectionId) ?? initialShareCollection ?? null,
    [collections, selectedCollectionId, initialShareCollection],
  );
  const partySanitization = useMemo(() => {
    if (publishMode !== 'single_party' || !selectedPartyEntry) return null;
    try {
      return sanitizePartyForSharing(selectedPartyEntry.data, {
        clearFriendNames: true,
        stripLocalPaths,
        clearNotes,
      });
    } catch {
      return null;
    }
  }, [publishMode, selectedPartyEntry, stripLocalPaths, clearNotes]);

  const collectionArchivePreview = useMemo(() => {
    if (publishMode !== 'collection_archive' || !selectedCollection) return null;
    const byId = new Map(battleEntries.map((e) => [e.id, e]));
    const memberEntries = selectedCollection.entryIds
      .map((id) => byId.get(id))
      .filter((e): e is BattleEntry => Boolean(e));
    if (memberEntries.length === 0) return null;
    try {
      return buildPartyCollectionArchive(selectedCollection, memberEntries, {
        clearFriendNames: true,
        stripLocalPaths,
        clearNotes,
      });
    } catch {
      return null;
    }
  }, [publishMode, selectedCollection, battleEntries, stripLocalPaths, clearNotes]);

  const handleInspectPublishRepo = async () => {
    if (!publishRepoUrl.trim() || inspectingPublishRepo) return;
    setInspectingPublishRepo(true);
    setErrorMessage(null);
    try {
      const res = await ugcInspectGitHubRepo({
        url: publishRepoUrl.trim(),
        expectedKind:
          publishMode === 'collection_repo'
            ? 'party_collection'
            : publishMode === 'localization_repo'
              ? 'wiki_localization_repo'
              : 'ai_skill',
      });
      setPublishRepoInspect(res);
      if (!publishTitle.trim()) {
        if (res.localizationRepoSummary) {
          setPublishTitle(
            buildLocalizationRepoDiscussionTitle({
              displayName: res.localizationRepoSummary.name,
              targetLocale: res.localizationRepoSummary.targetLocale,
              servantCount: res.localizationRepoSummary.servantCount,
            }),
          );
        } else if (res.collectionSummary) {
          setPublishTitle(
            buildCollectionDiscussionTitle({
              schemaVersion: 1,
              kind: 'fgaa.onlinePartyCollection',
              id: res.collectionSummary.id,
              displayName: res.collectionSummary.name,
              description: res.collectionSummary.description,
              region: res.collectionSummary.region,
              tags: res.collectionSummary.tags,
              itemCount: res.collectionSummary.itemCount,
              isRepoSubscription: true,
              previewItems: res.collectionSummary.previewItems.map((p) => ({ title: p.title })),
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            }),
          );
        } else if (res.skillItems[0]) {
          const first = res.skillItems[0];
          setPublishTitle(
            buildSkillDiscussionTitle({
              schemaVersion: 1,
              kind: 'fgaa.onlineAiSkill',
              id: first.rawId,
              version: first.version,
              title: first.title,
              when: first.when,
              tools: first.tools,
              effects: first.effects,
              tags: [],
              isRepoReference: true,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            }),
          );
        }
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setInspectingPublishRepo(false);
    }
  };

  const handleCopyManualText = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(t('ugc.plaza.copiedNotice'));
    } catch {
      toast.error(t('ugc.plaza.copyFailedNotice'));
    }
  };

  const buildPublishInput = (): { title: string; payload: UgcPublishPayload } => {
    const tags = publishTags
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const now = new Date().toISOString();

    if (publishMode === 'single_party') {
      if (!partySanitization) throw new Error(t('ugc.plaza.errSelectParty'));
      const meta = extractOnlinePartyMeta(partySanitization.sanitized, {
        tags,
        description: publishIntro.trim(),
      });
      return {
        title: publishTitle.trim() || buildPartyDiscussionTitle(meta),
        payload: {
          marker: 'party',
          meta,
          data: partySanitization.sanitized,
        },
      };
    }

    if (publishMode === 'collection_archive') {
      if (!selectedCollection || !collectionArchivePreview) {
        throw new Error(t('ugc.plaza.errSelectCollection'));
      }
      const meta: OnlinePartyCollectionMeta = {
        schemaVersion: 1,
        kind: 'fgaa.onlinePartyCollection',
        id: selectedCollection.id,
        displayName: selectedCollection.name,
        description: publishIntro.trim() || selectedCollection.description,
        region: selectedCollection.region ?? null,
        tags: tags.length ? tags : selectedCollection.tags,
        itemCount: collectionArchivePreview.archive.entries.length,
        isRepoSubscription: false,
        previewItems: collectionArchivePreview.archive.entries.slice(0, 8).map((e) => ({
          title: e.title || String(e.data.autoskill_name || ''),
        })),
        createdAt: selectedCollection.createdAt,
        updatedAt: now,
      };
      return {
        title: publishTitle.trim() || buildCollectionDiscussionTitle(meta),
        payload: {
          marker: 'collection',
          meta,
          data: collectionArchivePreview.archive,
        },
      };
    }

    if (publishMode === 'collection_repo') {
      if (!publishRepoInspect?.collectionSummary) {
        throw new Error(t('ugc.plaza.errInspectPartyRepo'));
      }
      const cs = publishRepoInspect.collectionSummary;
      const meta: OnlinePartyCollectionMeta = {
        schemaVersion: 1,
        kind: 'fgaa.onlinePartyCollection',
        id: cs.id,
        displayName: cs.name,
        description: publishIntro.trim() || cs.description,
        region: cs.region,
        tags: tags.length ? tags : cs.tags,
        itemCount: cs.itemCount,
        isRepoSubscription: true,
        previewItems: cs.previewItems.slice(0, 10).map((p) => ({ title: p.title })),
        createdAt: now,
        updatedAt: now,
      };
      return {
        title: publishTitle.trim() || buildCollectionDiscussionTitle(meta),
        payload: {
          marker: 'collection',
          meta,
          repoRef: publishRepoInspect.repoRef,
          expectedRepoKind: 'party_collection',
        },
      };
    }

    if (publishMode === 'localization_repo') {
      if (!publishRepoInspect?.localizationRepoSummary) {
        throw new Error(t('wikiLoc.plaza.errInspectLocRepo'));
      }
      const ls = publishRepoInspect.localizationRepoSummary;
      const meta: OnlineLocalizationRepoMeta = {
        schemaVersion: 1,
        kind: 'fgaa.onlineLocalizationRepo',
        id: ls.id,
        displayName: ls.name,
        description: publishIntro.trim() || ls.description,
        targetLocale: ls.targetLocale === 'zh-TW' ? 'zh-TW' : 'zh-CN',
        servantCount: ls.servantCount,
        entityCount: ls.entityCount,
        moduleCoverage: ls.moduleCoverage.length ? ls.moduleCoverage : [...ALL_LOCALIZATION_MODULES],
        isRepoSubscription: true,
        previewServants: ls.previewServants.slice(0, 12).map((p) => ({
          svtId: p.svtId,
          collectionNo: p.collectionNo,
          nameCn: p.nameCn || p.nameJp || `ID ${p.svtId}`,
          modules: p.modules,
        })),
        tags,
        createdAt: now,
        updatedAt: now,
      };
      return {
        title:
          publishTitle.trim() ||
          buildLocalizationRepoDiscussionTitle({
            displayName: meta.displayName,
            targetLocale: meta.targetLocale,
            servantCount: meta.servantCount,
          }),
        payload: {
          marker: 'localization_repo',
          meta,
          repoRef: publishRepoInspect.repoRef,
          expectedRepoKind: 'wiki_localization_repo',
        },
      };
    }

    if (publishMode === 'single_skill') {
      const skill = installedSkills.find((s) => s.record.qualifiedId === selectedSkillId);
      if (!skill) throw new Error(t('ugc.plaza.errSelectSkill'));
      const meta: OnlineAiSkillMeta = {
        schemaVersion: 1,
        kind: 'fgaa.onlineAiSkill',
        id: skill.pkg.manifest.id,
        version: skill.pkg.manifest.version,
        title: skill.pkg.manifest.title,
        when: skill.pkg.manifest.when,
        tools: skill.pkg.manifest.tools,
        effects: skill.pkg.manifest.effects,
        tags,
        isRepoReference: false,
        createdAt: skill.record.installedAt,
        updatedAt: now,
      };
      return {
        title: publishTitle.trim() || buildSkillDiscussionTitle(meta),
        payload: {
          marker: 'skill',
          meta,
          data: skill.pkg,
        },
      };
    }

    if (!publishRepoInspect || publishRepoInspect.skillItems.length === 0) {
      throw new Error(t('ugc.plaza.errInspectSkillRepo'));
    }
    const first = publishRepoInspect.skillItems[0];
    const expectedRepoKind =
      publishRepoInspect.detectedKind === 'ai_skill_directory'
        ? 'ai_skill_directory'
        : 'ai_skill_single';
    const meta: OnlineAiSkillMeta = {
      schemaVersion: 1,
      kind: 'fgaa.onlineAiSkill',
      id: first.rawId,
      version: first.version,
      title: first.title,
      when: first.when,
      tools: first.tools,
      effects: first.effects,
      tags,
      isRepoReference: true,
      repoEntryKind: expectedRepoKind,
      createdAt: now,
      updatedAt: now,
    };
    return {
      title: publishTitle.trim() || buildSkillDiscussionTitle(meta),
      payload: {
        marker: 'skill',
        meta,
        repoRef: publishRepoInspect.repoRef,
        expectedRepoKind,
      },
    };
  };

  const handlePublishOrBuildManual = async (manualOnly: boolean) => {
    setPublishing(true);
    setErrorMessage(null);
    setPublishedUrl(null);
    setManualSubmission(null);
    try {
      const { title, payload } = buildPublishInput();
      if (manualOnly || !tokenStatus.configured || !tokenStatus.enabled) {
        const manual = await ugcBuildManualSubmission({
          kind,
          title,
          introduction: publishIntro.trim(),
          payload,
        });
        setManualSubmission(manual);
      } else {
        const res = await ugcPublishDiscussion({
          sourceId,
          kind,
          title,
          introduction: publishIntro.trim(),
          payload,
        });
        setPublishedUrl(res.url);
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setPublishing(false);
    }
  };

  const activeSanitizerWarnings =
    publishMode === 'single_party'
      ? (partySanitization?.warnings ?? [])
      : publishMode === 'collection_archive'
        ? (collectionArchivePreview?.warnings ?? [])
        : [];
  const hasLocalPathWarning = activeSanitizerWarnings.some((w) => w.kind === 'local_path');

  const modalTitle =
    kind === 'party'
      ? t('ugc.plaza.titleParty')
      : kind === 'localization'
        ? t('wikiLoc.plaza.titleLocalization')
        : t('ugc.plaza.titleSkill');

  const bodyContent = (
      <div className={embedded ? 'space-y-4 text-sm' : 'p-4 max-w-4xl mx-auto space-y-4 text-sm'}>
        {/* Top bar: tabs + source selector */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
          <div role="tablist" aria-label={modalTitle} className="flex items-center gap-1.5">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'browse'}
              onClick={() => setTab('browse')}
              className={`${formButtonClass} min-h-[40px] sm:min-h-0 ${tab === 'browse' ? 'bg-accent/15 text-accent border-accent/40' : ''}`}
            >
              {t('ugc.plaza.browseTab')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'publish'}
              onClick={() => setTab('publish')}
              className={`${formButtonClass} min-h-[40px] sm:min-h-0 ${tab === 'publish' ? 'bg-accent/15 text-accent border-accent/40' : ''}`}
            >
              {t('ugc.plaza.publishTab')}
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <SelectInput
              aria-label={t('ugc.plaza.sourceSelectorLabel')}
              value={sourceId}
              onValueChange={setSourceId}
              className="min-w-[160px]"
            >
              {enabledSources.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.id === 'official' ? t('ugc.settings.officialSourceName') : s.displayName}
                </option>
              ))}
            </SelectInput>
            {listMode && (
              <span className="rounded-full bg-bg-tertiary px-2 py-0.5 text-[11px] text-text-secondary">
                {listMode === 'graphql'
                  ? t('ugc.plaza.modeGraphql')
                  : t('ugc.plaza.modePublicHtml')}
              </span>
            )}
          </div>
        </div>

        {errorMessage && (
          <div
            role="alert"
            className="rounded-xl border border-error/30 bg-error/10 p-3 text-xs text-error"
          >
            {errorMessage}
          </div>
        )}
        {statusMessage && (
          <div
            role="status"
            className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-3 text-xs text-emerald-700 dark:text-emerald-300"
          >
            {statusMessage}
          </div>
        )}

        {/* BROWSE TAB */}
        {tab === 'browse' && (
          <div className="space-y-3">
            {/* Search & direct URL import */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
              <div className="flex min-w-0 flex-wrap gap-1.5">
                <input
                  type="text"
                  aria-label={t('ugc.plaza.searchButtonAria')}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void fetchList(false);
                  }}
                  placeholder={t('ugc.plaza.searchPlaceholder')}
                  className={`${formInputClass} min-w-0 flex-1 rounded-lg bg-bg-primary text-xs`}
                />
                <button
                  type="button"
                  aria-label={t('ugc.plaza.searchButtonAria')}
                  title={t('ugc.plaza.searchButtonAria')}
                  disabled={loadingList}
                  onClick={() => void fetchList(false)}
                  className={formButtonClass}
                >
                  <Search size={14} />
                </button>
              </div>
              <div className="flex min-w-0 flex-wrap gap-1.5">
                <input
                  type="url"
                  aria-label={t('ugc.plaza.importByUrl')}
                  value={directUrl}
                  onChange={(e) => setDirectUrl(e.target.value)}
                  placeholder={t('ugc.plaza.importByUrlPlaceholder')}
                  className={`${formInputClass} min-w-0 flex-1 rounded-lg bg-bg-primary text-xs`}
                />
                <button
                  type="button"
                  disabled={!directUrl.trim() || loadingDetail}
                  onClick={() => void handleLoadByUrl()}
                  className={formButtonClass}
                >
                  {loadingDetail ? <Loader2 size={14} className="animate-spin text-accent" /> : <Link2 size={14} />}
                  <span>{t('ugc.plaza.importByUrl')}</span>
                </button>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              {kind === 'party' && (
                <div
                  className="flex flex-wrap items-center gap-1"
                  data-testid="fgaa-ugc-region-filter"
                  role="group"
                  aria-label={t('ugc.plaza.regionGroupAria')}
                >
                  <span className="text-text-secondary mr-1">
                    {t('ugc.plaza.regionFilterLabel')}
                  </span>
                  {UGC_REGION_OPTIONS.map((reg) => {
                    const active = regionFilter === reg;
                    return (
                      <button
                        key={reg}
                        type="button"
                        aria-pressed={active}
                        data-testid={`fgaa-ugc-region-btn-${reg.toLowerCase()}`}
                        onClick={() => setRegionFilter(reg)}
                        className={`min-h-[40px] sm:min-h-0 rounded-lg border px-2 py-0.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                          active
                            ? 'border-accent bg-accent/15 text-accent'
                            : 'border-border bg-bg-primary text-text-secondary hover:bg-bg-hover'
                        }`}
                      >
                        {reg === 'ALL' ? t('ugc.plaza.regionAll') : reg.toUpperCase()}
                      </button>
                    );
                  })}
                </div>
              )}
              {kind === 'localization' && (
                <div className="flex flex-wrap items-center gap-2">
                  <div
                    className="flex flex-wrap items-center gap-1"
                    data-testid="fgaa-ugc-loc-type-filter"
                    role="group"
                    aria-label={t('ugc.plaza.typeGroupAria')}
                  >
                    {(
                      [
                        ['all', t('wikiLoc.plaza.typeAll')],
                        ['single_pack', t('wikiLoc.plaza.typeSinglePack')],
                        ['repo', t('wikiLoc.plaza.typeRepo')],
                      ] as const
                    ).map(([typeKey, label]) => (
                      <button
                        key={typeKey}
                        type="button"
                        aria-pressed={locTypeFilter === typeKey}
                        data-testid={`fgaa-ugc-loc-type-${typeKey}`}
                        onClick={() => setLocTypeFilter(typeKey)}
                        className={`min-h-[40px] sm:min-h-0 rounded-lg border px-2 py-0.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                          locTypeFilter === typeKey
                            ? 'border-accent bg-accent/15 text-accent'
                            : 'border-border bg-bg-primary text-text-secondary hover:bg-bg-hover'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <div
                    className="flex flex-wrap items-center gap-1"
                    data-testid="fgaa-ugc-loc-module-filter"
                    role="group"
                    aria-label={t('ugc.plaza.moduleGroupAria')}
                  >
                    <span className="text-text-secondary">{t('wikiLoc.plaza.moduleFilterLabel')}</span>
                    {ALL_LOCALIZATION_MODULES.map((mod) => {
                      const active = locModuleFilter === mod;
                      return (
                        <button
                          key={mod}
                          type="button"
                          aria-pressed={active}
                          data-testid={`fgaa-ugc-loc-mod-${mod}`}
                          onClick={() => setLocModuleFilter(active ? null : mod)}
                          className={`min-h-[40px] sm:min-h-0 rounded-lg border px-2 py-0.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                            active
                              ? 'border-accent bg-accent/15 text-accent'
                              : 'border-border bg-bg-primary text-text-secondary hover:bg-bg-hover'
                          }`}
                        >
                          {t(`wikiLoc.module.${mod}`)}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
              <label
                className={`inline-flex items-center gap-1.5 ${
                  tokenStatus.configured && tokenStatus.enabled
                    ? 'text-text-primary'
                    : 'text-text-muted opacity-60'
                }`}
                title={
                  tokenStatus.configured && tokenStatus.enabled
                    ? undefined
                    : t('ugc.plaza.mineOnlyNeedToken')
                }
              >
                <CheckboxInput
                  disabled={!tokenStatus.configured || !tokenStatus.enabled}
                  checked={mineOnly}
                  onChange={(e) => setMineOnly(e.target.checked)}
                />
                <span>{t('ugc.plaza.mineOnly')}</span>
              </label>
            </div>

            {/* Detail preview panel */}
            {selectedDetail && (
              <div className="rounded-xl border border-accent/40 bg-bg-secondary p-4 space-y-3">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-semibold text-text-primary">{selectedDetail.title}</div>
                    <div className="mt-0.5 text-xs text-text-secondary flex flex-wrap items-center gap-2">
                      <span>@{selectedDetail.authorLogin}</span>
                      <span>·</span>
                      <span>
                        {t('ugc.plaza.storageMode', { mode: selectedDetail.manifest.mode })}
                      </span>
                      {selectedDetail.isSubscribable ? (
                        <span className="inline-flex items-center gap-1 rounded-full bg-accent/15 px-2 py-0.5 text-[11px] text-accent">
                          <GitBranch size={11} />
                          {t('ugc.plaza.supportsRepoUpdates')}
                        </span>
                      ) : (
                        <span className="rounded-full bg-bg-tertiary px-2 py-0.5 text-[11px] text-text-secondary">
                          {t('ugc.plaza.oneTimeDownloadBadge')}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <a
                      href={selectedDetail.url}
                      target="_blank"
                      rel="noreferrer"
                      className={formButtonClass}
                    >
                      <ExternalLink size={13} />
                      <span>{t('ugc.plaza.originalPost')}</span>
                    </a>
                    <button
                      type="button"
                      disabled={downloadingDetail}
                      onClick={() => void handleDownloadDetail()}
                      className={primaryButtonClass}
                    >
                      {downloadingDetail ? (
                        <Loader2 size={14} className="animate-spin" />
                      ) : (
                        <Download size={14} />
                      )}
                      <span>
                        {kind === 'party'
                          ? selectedDetail.isSubscribable
                            ? t('ugc.plaza.subscribeCollection')
                            : selectedDetail.marker === 'collection'
                              ? t('ugc.plaza.downloadArchive')
                              : t('ugc.plaza.downloadParty')
                          : kind === 'localization'
                            ? selectedDetail.isSubscribable
                              ? t('wikiLoc.plaza.subscribeLocRepo')
                              : t('wikiLoc.plaza.downloadSinglePack')
                            : selectedDetail.isSubscribable
                              ? t('ugc.plaza.inspectRepoSkill')
                              : t('ugc.plaza.importSingleSkill')}
                      </span>
                    </button>
                  </div>
                </div>
                {selectedDetail.introduction && (
                  <p className="rounded-lg border border-border bg-bg-primary/60 p-2.5 text-xs text-text-secondary whitespace-pre-wrap">
                    {selectedDetail.introduction}
                  </p>
                )}
              </div>
            )}

            {/* Discussion cards */}
            {loadingList && items.length === 0 ? (
              <div role="status" className="py-10 text-center text-xs text-text-muted">
                <Loader2 size={18} className="mx-auto mb-2 animate-spin text-accent" />
                {t('ugc.plaza.loadingPosts')}
              </div>
            ) : visibleItems.length === 0 ? (
              <div className="py-10 text-center text-xs text-text-muted space-y-2">
                <div>
                  {kind === 'party' && regionFilter !== 'ALL' && items.length > 0
                    ? t('ugc.plaza.emptyForRegion', { region: regionFilter.toUpperCase() })
                    : t('ugc.plaza.empty')}
                </div>
                {kind === 'party' && regionFilter !== 'ALL' && items.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setRegionFilter('ALL')}
                    className={formButtonClass}
                  >
                    {t('ugc.plaza.showAllRegions')}
                  </button>
                )}
              </div>
            ) : (
              <div className="space-y-2">
                {visibleItems.map((item) => {
                  const itemRegion = resolveDiscussionRegion(item);
                  return (
                  <div
                    key={item.id}
                    className="rounded-xl border border-border bg-bg-secondary p-3 flex flex-wrap items-center justify-between gap-2 hover:border-accent/40 transition-colors"
                  >
                    <button
                      type="button"
                      onClick={() => void handleOpenDetail(item)}
                      className="min-w-0 flex-1 text-left"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-medium text-text-primary truncate">{item.title}</span>
                        {item.isRepoReference && (
                          <span className="inline-flex items-center gap-0.5 rounded-full bg-accent/15 px-1.5 py-0.5 text-[11px] text-accent">
                            <GitBranch size={10} />
                            {t('ugc.plaza.githubRepoBadge')}
                          </span>
                        )}
                        {itemRegion && (
                          <span className="rounded bg-bg-tertiary px-1.5 py-0.5 text-[11px] text-text-secondary">
                            {itemRegion.toUpperCase()}
                          </span>
                        )}
                      </div>
                      <div className="mt-1 text-[11px] text-text-secondary">
                        @{item.authorLogin} · #{item.number} · {item.updatedAt.slice(0, 10)}
                        {item.tags.length > 0 ? ` · ${item.tags.join(' / ')}` : ''}
                      </div>
                    </button>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void handleOpenDetail(item)}
                        className={formButtonClass}
                      >
                        {t('ugc.plaza.viewPost')}
                      </button>
                      {item.isMine && tokenStatus.configured && tokenStatus.enabled && (
                        <button
                          type="button"
                          title={t('ugc.plaza.deletePost')}
                          aria-label={t('ugc.plaza.deletePost')}
                          disabled={deletingId === item.id}
                          onClick={() => setPendingDeleteItem(item)}
                          className="inline-flex min-h-[40px] min-w-[40px] sm:min-h-0 sm:min-w-0 items-center justify-center gap-1 rounded-lg border border-error/30 px-2 py-1.5 text-xs text-error hover:bg-error/10 disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                          {deletingId === item.id ? (
                            <Loader2 size={13} className="animate-spin" />
                          ) : (
                            <Trash2 size={13} />
                          )}
                        </button>
                      )}
                    </div>
                  </div>
                  );
                })}
                {hasNextPage && (
                  <div className="pt-2 text-center">
                    <button
                      type="button"
                      disabled={loadingList}
                      onClick={() => void fetchList(true)}
                      className={formButtonClass}
                    >
                      {loadingList && <Loader2 size={13} className="animate-spin text-accent" />}
                      <span>{t('ugc.plaza.loadMore')}</span>
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* PUBLISH TAB */}
        {tab === 'publish' && (
          <div className="space-y-4">
            <div className="flex flex-wrap gap-2" role="group" aria-label={t('ugc.plaza.publishTab')}>
              {kind === 'party' ? (
                <>
                  {(
                    [
                      ['single_party', t('ugc.plaza.modeSingleParty')],
                      ['collection_archive', t('ugc.plaza.modeCollectionArchive')],
                      ['collection_repo', t('ugc.plaza.modeCollectionRepo')],
                    ] as const
                  ).map(([m, label]) => (
                    <button
                      key={m}
                      type="button"
                      aria-pressed={publishMode === m}
                      onClick={() => setPublishMode(m)}
                      className={`${formButtonClass} ${publishMode === m ? 'bg-accent/15 text-accent border-accent/40' : ''}`}
                    >
                      {label}
                    </button>
                  ))}
                </>
              ) : kind === 'localization' ? (
                <button
                  type="button"
                  aria-pressed={publishMode === 'localization_repo'}
                  onClick={() => setPublishMode('localization_repo')}
                  className={`${formButtonClass} bg-accent/15 text-accent border-accent/40`}
                >
                  {t('wikiLoc.plaza.modeLocRepo')}
                </button>
              ) : (
                <>
                  {(
                    [
                      ['single_skill', t('ugc.plaza.modeSingleSkill')],
                      ['skill_repo', t('ugc.plaza.modeSkillRepo')],
                    ] as const
                  ).map(([m, label]) => (
                    <button
                      key={m}
                      type="button"
                      aria-pressed={publishMode === m}
                      onClick={() => setPublishMode(m)}
                      className={`${formButtonClass} ${publishMode === m ? 'bg-accent/15 text-accent border-accent/40' : ''}`}
                    >
                      {label}
                    </button>
                  ))}
                </>
              )}
            </div>

            {publishMode === 'single_party' && (
              <div className="space-y-2">
                <label className="block text-xs font-medium text-text-secondary">
                  {t('ugc.plaza.selectPartyLabel')}
                </label>
                <SelectInput
                  aria-label={t('ugc.plaza.selectPartyLabel')}
                  value={selectedPartyId}
                  onValueChange={setSelectedPartyId}
                  className="w-full"
                >
                  {battleEntries.map((entry) => (
                    <option key={entry.id} value={entry.id}>
                      {String(entry.data.autoskill_name || entry.id)}
                    </option>
                  ))}
                </SelectInput>
              </div>
            )}

            {publishMode === 'collection_archive' && (
              <div className="space-y-2">
                <label className="block text-xs font-medium text-text-secondary">
                  {t('ugc.plaza.selectCollectionLabel')}
                </label>
                <SelectInput
                  aria-label={t('ugc.plaza.selectCollectionLabel')}
                  value={selectedCollectionId}
                  onValueChange={setSelectedCollectionId}
                  className="w-full"
                >
                  {collections.map((c) => (
                    <option key={c.id} value={c.id}>
                      {t('ugc.plaza.collectionOptionCount', {
                        name: c.name,
                        count: c.entryIds.length,
                      })}
                    </option>
                  ))}
                </SelectInput>
              </div>
            )}

            {(publishMode === 'collection_repo' ||
              publishMode === 'skill_repo' ||
              publishMode === 'localization_repo') && (
              <div className="space-y-2">
                <label className="block text-xs font-medium text-text-secondary">
                  {t('ugc.plaza.repoUrlInputLabel')}
                </label>
                <div className="flex min-w-0 flex-wrap gap-2">
                  <input
                    type="url"
                    aria-label={t('ugc.plaza.repoUrlInputLabel')}
                    value={publishRepoUrl}
                    onChange={(e) => setPublishRepoUrl(e.target.value)}
                    placeholder={t('ugc.plaza.repoUrlPlaceholder')}
                    className={`${formInputClass} min-w-0 flex-1 rounded-lg bg-bg-primary py-2 text-xs`}
                  />
                  <button
                    type="button"
                    disabled={!publishRepoUrl.trim() || inspectingPublishRepo}
                    onClick={() => void handleInspectPublishRepo()}
                    className={formButtonClass}
                  >
                    {inspectingPublishRepo && <Loader2 size={14} className="animate-spin text-accent" />}
                    <span>{t('ugc.collections.inspectRepo')}</span>
                  </button>
                </div>
                {publishRepoInspect && (
                  <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-2.5 text-xs text-emerald-700 dark:text-emerald-300">
                    {publishRepoInspect.localizationRepoSummary
                      ? t('wikiLoc.plaza.repoInspectPassedLoc', {
                          url: publishRepoInspect.repoRef.canonicalUrl,
                          count: publishRepoInspect.localizationRepoSummary.servantCount,
                        })
                      : publishRepoInspect.collectionSummary
                        ? t('ugc.plaza.repoInspectPassedParties', {
                            url: publishRepoInspect.repoRef.canonicalUrl,
                            count: publishRepoInspect.collectionSummary.itemCount,
                          })
                        : t('ugc.plaza.repoInspectPassedSkills', {
                            url: publishRepoInspect.repoRef.canonicalUrl,
                            count: publishRepoInspect.skillItems.length,
                          })}
                  </div>
                )}
              </div>
            )}

            {publishMode === 'single_skill' && (
              <div className="space-y-2">
                <label className="block text-xs font-medium text-text-secondary">
                  {t('ugc.plaza.selectSkillLabel')}
                </label>
                <SelectInput
                  aria-label={t('ugc.plaza.selectSkillLabel')}
                  value={selectedSkillId}
                  onValueChange={setSelectedSkillId}
                  className="w-full"
                >
                  {installedSkills.map((s) => (
                    <option key={s.record.qualifiedId} value={s.record.qualifiedId}>
                      {`${s.record.title} (${s.record.qualifiedId})`}
                    </option>
                  ))}
                </SelectInput>
              </div>
            )}

            {/* Pre-share sanitization panel */}
            {(publishMode === 'single_party' || publishMode === 'collection_archive') && (
              <div className="rounded-xl border border-border bg-bg-secondary p-3 space-y-2 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 font-medium text-text-primary">
                    <ShieldCheck size={14} className="text-emerald-500" />
                    <span>{t('ugc.plaza.sanitizerTitle')}</span>
                  </span>
                  <div className="flex items-center gap-3">
                    {hasLocalPathWarning && !stripLocalPaths && (
                      <button
                        type="button"
                        onClick={() => setStripLocalPaths(true)}
                        className="rounded border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300"
                      >
                        {t('ugc.plaza.stripPaths')}
                      </button>
                    )}
                    <label className="inline-flex items-center gap-1.5 text-text-secondary">
                      <CheckboxInput
                        checked={clearNotes}
                        onChange={(e) => setClearNotes(e.target.checked)}
                      />
                      <span>{t('ugc.plaza.clearNotesCheckbox')}</span>
                    </label>
                  </div>
                </div>
                {activeSanitizerWarnings.length === 0 ? (
                  <p className="text-emerald-600 dark:text-emerald-400">
                    {t('ugc.plaza.sanitizerClean')}
                  </p>
                ) : (
                  <ul className="space-y-1 text-amber-700 dark:text-amber-300">
                    {activeSanitizerWarnings.map((w, idx) => (
                      <li key={idx} className="flex items-center gap-1.5">
                        <AlertTriangle size={12} className="shrink-0" />
                        <span>
                          {w.message} ({w.sample})
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="block text-xs text-text-secondary">
                  {t('ugc.plaza.titleInputLabel')}
                </label>
                <input
                  type="text"
                  aria-label={t('ugc.plaza.titleInputLabel')}
                  value={publishTitle}
                  onChange={(e) => setPublishTitle(e.target.value)}
                  className={`${formInputClass} w-full rounded-lg bg-bg-primary text-xs`}
                />
              </div>
              <div className="space-y-1">
                <label className="block text-xs text-text-secondary">
                  {t('ugc.plaza.tagsInputLabel')}
                </label>
                <input
                  type="text"
                  aria-label={t('ugc.plaza.tagsInputLabel')}
                  value={publishTags}
                  onChange={(e) => setPublishTags(e.target.value)}
                  placeholder={t('ugc.plaza.tagsPlaceholder')}
                  className={`${formInputClass} w-full rounded-lg bg-bg-primary text-xs`}
                />
              </div>
            </div>

            <div className="space-y-1">
              <label className="block text-xs text-text-secondary">
                {t('ugc.plaza.introLabel')}
              </label>
              <textarea
                rows={3}
                aria-label={t('ugc.plaza.introLabel')}
                value={publishIntro}
                onChange={(e) => setPublishIntro(e.target.value)}
                placeholder={t('ugc.plaza.introPlaceholder')}
                className={`${formInputClass} w-full rounded-lg bg-bg-primary py-2 text-xs`}
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {tokenStatus.configured && tokenStatus.enabled && (
                <button
                  type="button"
                  disabled={publishing}
                  onClick={() => void handlePublishOrBuildManual(false)}
                  className={primaryButtonClass}
                >
                  {publishing ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />}
                  <span>{t('ugc.plaza.publishDirect')}</span>
                </button>
              )}
              <button
                type="button"
                disabled={publishing}
                onClick={() => void handlePublishOrBuildManual(true)}
                className={formButtonClass}
              >
                <Copy size={14} />
                <span>{t('ugc.plaza.buildManual')}</span>
              </button>
            </div>

            {publishedUrl && (
              <div className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-3 text-xs text-emerald-700 dark:text-emerald-300 flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5">
                  <CheckCircle2 size={14} />
                  <span>{t('ugc.plaza.publishSuccess', { url: publishedUrl })}</span>
                </span>
                <a
                  href={publishedUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="underline font-medium"
                >
                  {t('ugc.plaza.openPost')}
                </a>
              </div>
            )}

            {manualSubmission && (
              <div className="rounded-xl border border-border bg-bg-secondary p-3.5 space-y-2.5 text-xs">
                <div className="font-medium text-text-primary">
                  {t('ugc.plaza.manualPackGenerated', { mode: manualSubmission.storageMode })}
                </div>
                <p className="text-text-secondary whitespace-pre-wrap">
                  {manualSubmission.instructions}
                </p>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => void handleCopyManualText(manualSubmission.body)}
                    className={formButtonClass}
                  >
                    <Copy size={13} />
                    <span>{t('ugc.plaza.manualCopyBody')}</span>
                  </button>
                  {manualSubmission.commentParts.map((part, idx) => (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => void handleCopyManualText(part)}
                      className={formButtonClass}
                    >
                      <Copy size={13} />
                      <span>{t('ugc.plaza.manualCopyPart', { index: idx + 1 })}</span>
                    </button>
                  ))}
                  {manualSubmission.attachmentFileName && manualSubmission.attachmentBase64 && (
                    <button
                      type="button"
                      onClick={() =>
                        downloadBase64Attachment(
                          manualSubmission.attachmentFileName!,
                          manualSubmission.attachmentBase64!,
                        )
                      }
                      className={primaryButtonClass}
                    >
                      <Download size={13} />
                      <span>{t('ugc.plaza.manualDownloadAttachment')}</span>
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        <ConfirmDialog
          open={Boolean(pendingDeleteItem)}
          destructive
          zIndexClass="z-[150]"
          title={t('ugc.plaza.deletePostConfirmTitle')}
          message={t('ugc.plaza.deletePostConfirmDesc', {
            title: pendingDeleteItem?.title ?? '',
          })}
          confirmText={t('ugc.plaza.deletePost')}
          cancelText={t('skill.cancel')}
          confirmDisabled={Boolean(deletingId)}
          onConfirm={() => {
            if (pendingDeleteItem) {
              void handleDeleteDiscussion(pendingDeleteItem.id);
            }
          }}
          onCancel={() => {
            if (!deletingId) setPendingDeleteItem(null);
          }}
        />
      </div>
  );

  if (embedded) return bodyContent;

  return (
    <ConfigSubpage title={modalTitle} onClose={onClose}>
      {bodyContent}
    </ConfigSubpage>
  );
}
