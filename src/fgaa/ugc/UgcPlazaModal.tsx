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
import { formButtonClass, primaryButtonClass } from '@/components/FormControls';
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
  parsePartyCollectionArchive,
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
  OnlinePartyCollectionMeta,
  UgcDiscussionKind,
  UgcDiscussionSummary,
  UgcLoadedDiscussion,
  UgcManualSubmission,
  UgcPublishPayload,
  UgcSettings,
  UgcTokenStatus,
} from './types';

export interface UgcPlazaModalProps {
  kind: UgcDiscussionKind;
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
  initialTab = 'browse',
  initialShareParty = null,
  initialShareCollection = null,
  onClose,
  onSubscribePartyRepo,
  onImportDiscussionSkill,
  onInspectSkillRepo,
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
  const [mineOnly, setMineOnly] = useState(false);
  const [directUrl, setDirectUrl] = useState('');
  const [listMode, setListMode] = useState<'graphql' | 'public_html' | null>(null);
  const [items, setItems] = useState<UgcDiscussionSummary[]>([]);
  const [hasNextPage, setHasNextPage] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [nextPage, setNextPage] = useState<number | null>(null);
  const [loadingList, setLoadingList] = useState(false);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [selectedDetail, setSelectedDetail] = useState<UgcLoadedDiscussion | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Publish state
  const [publishMode, setPublishMode] = useState<
    'single_party' | 'collection_archive' | 'collection_repo' | 'single_skill' | 'skill_repo'
  >(() => {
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
    setErrorMessage(null);
    try {
      const res = await ugcDeleteDiscussion({ sourceId, discussionId });
      if (res.deleted) {
        setItems((prev) => prev.filter((item) => item.id !== discussionId));
        if (selectedDetail?.id === discussionId) setSelectedDetail(null);
        setStatusMessage('已删除本人投稿帖');
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDownloadDetail = async () => {
    if (!selectedDetail) return;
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
            `已下载为本地合集「${collection.name}」（共 ${collection.entryIds.length} 队；一次性导入，无远程订阅轮询）`,
          );
          return;
        }
        if (selectedDetail.payload && typeof selectedDetail.payload === 'object') {
          const validated = validateFga(selectedDetail.payload as FgaConfig);
          addBattle(validated);
          await saveBattle();
          setStatusMessage(
            `已下载为本地配队「${String(validated.autoskill_name || selectedDetail.title)}」`,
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
      setErrorMessage('该帖子未包含可识别的数据载荷');
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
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
    if (!publishRepoUrl.trim()) return;
    setErrorMessage(null);
    try {
      const res = await ugcInspectGitHubRepo({
        url: publishRepoUrl.trim(),
        expectedKind: publishMode === 'collection_repo' ? 'party_collection' : 'ai_skill',
      });
      setPublishRepoInspect(res);
      if (!publishTitle.trim()) {
        if (res.collectionSummary) {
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
    }
  };

  const buildPublishInput = (): { title: string; payload: UgcPublishPayload } => {
    const tags = publishTags
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const now = new Date().toISOString();

    if (publishMode === 'single_party') {
      if (!partySanitization) throw new Error('请选择要分享的配队');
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
        throw new Error('请选择包含有效配队的合集');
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
        throw new Error('请先预检 GitHub 配队仓库地址');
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

    if (publishMode === 'single_skill') {
      const skill = installedSkills.find((s) => s.record.qualifiedId === selectedSkillId);
      if (!skill) throw new Error('请选择要分享的外部 AI 技能');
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
      throw new Error('请先预检 GitHub 技能仓库地址');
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

  return (
    <ConfigSubpage
      title={kind === 'party' ? t('ugc.plaza.titleParty') : t('ugc.plaza.titleSkill')}
      onClose={onClose}
    >
      <div className="p-4 max-w-4xl mx-auto space-y-4 text-sm">
        {/* Top bar: tabs + source selector */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setTab('browse')}
              className={`${formButtonClass} ${tab === 'browse' ? 'bg-accent/15 text-accent border-accent/40' : ''}`}
            >
              {t('ugc.plaza.browseTab')}
            </button>
            <button
              type="button"
              onClick={() => setTab('publish')}
              className={`${formButtonClass} ${tab === 'publish' ? 'bg-accent/15 text-accent border-accent/40' : ''}`}
            >
              {t('ugc.plaza.publishTab')}
            </button>
          </div>
          <div className="flex items-center gap-2 text-xs">
            <select
              aria-label="社区源"
              value={sourceId}
              onChange={(e) => setSourceId(e.target.value)}
              className="rounded-lg border border-border bg-bg-primary px-2.5 py-1.5 text-xs"
            >
              {enabledSources.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.displayName}
                </option>
              ))}
            </select>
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
            className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-600 dark:text-rose-300"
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
              <div className="flex gap-1.5">
                <input
                  type="text"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void fetchList(false);
                  }}
                  placeholder={t('ugc.plaza.searchPlaceholder')}
                  className="flex-1 rounded-lg border border-border bg-bg-primary px-3 py-1.5 text-xs"
                />
                <button
                  type="button"
                  disabled={loadingList}
                  onClick={() => void fetchList(false)}
                  className={formButtonClass}
                >
                  <Search size={14} />
                </button>
              </div>
              <div className="flex gap-1.5">
                <input
                  type="url"
                  value={directUrl}
                  onChange={(e) => setDirectUrl(e.target.value)}
                  placeholder={t('ugc.plaza.importByUrlPlaceholder')}
                  className="flex-1 rounded-lg border border-border bg-bg-primary px-3 py-1.5 text-xs"
                />
                <button
                  type="button"
                  disabled={!directUrl.trim() || loadingDetail}
                  onClick={() => void handleLoadByUrl()}
                  className={formButtonClass}
                >
                  <Link2 size={14} />
                  <span>{t('ugc.plaza.importByUrl')}</span>
                </button>
              </div>
            </div>

            <div className="flex items-center justify-between text-xs">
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
                <input
                  type="checkbox"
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
                  <div>
                    <div className="font-semibold text-text-primary">{selectedDetail.title}</div>
                    <div className="mt-0.5 text-xs text-text-secondary flex flex-wrap items-center gap-2">
                      <span>@{selectedDetail.authorLogin}</span>
                      <span>·</span>
                      <span>存储模式：{selectedDetail.manifest.mode}</span>
                      {selectedDetail.isSubscribable ? (
                        <span className="inline-flex items-center gap-1 rounded-full bg-accent/15 px-2 py-0.5 text-[11px] text-accent">
                          <GitBranch size={11} />
                          支持 GitHub 仓库更新检测
                        </span>
                      ) : (
                        <span className="rounded-full bg-bg-tertiary px-2 py-0.5 text-[11px] text-text-secondary">
                          一次性下载（无订阅轮询）
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <a
                      href={selectedDetail.url}
                      target="_blank"
                      rel="noreferrer"
                      className={formButtonClass}
                    >
                      <ExternalLink size={13} />
                      <span>原帖</span>
                    </a>
                    <button
                      type="button"
                      onClick={() => void handleDownloadDetail()}
                      className={primaryButtonClass}
                    >
                      <Download size={14} />
                      <span>
                        {kind === 'party'
                          ? selectedDetail.isSubscribable
                            ? t('ugc.plaza.subscribeCollection')
                            : selectedDetail.marker === 'collection'
                              ? t('ugc.plaza.downloadArchive')
                              : t('ugc.plaza.downloadParty')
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
              <div className="py-10 text-center text-xs text-text-muted">
                <Loader2 size={18} className="mx-auto mb-2 animate-spin" />
                正在加载社区帖子…
              </div>
            ) : items.length === 0 ? (
              <div className="py-10 text-center text-xs text-text-muted">
                {t('ugc.plaza.empty')}
              </div>
            ) : (
              <div className="space-y-2">
                {items.map((item) => (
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
                          <span className="inline-flex items-center gap-0.5 rounded-full bg-accent/15 px-1.5 py-0.5 text-[10px] text-accent">
                            <GitBranch size={10} />
                            GitHub 仓库
                          </span>
                        )}
                        {item.region && (
                          <span className="rounded bg-bg-tertiary px-1.5 py-0.5 text-[10px] text-text-secondary">
                            {item.region.toUpperCase()}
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
                        查看
                      </button>
                      {item.isMine && tokenStatus.configured && tokenStatus.enabled && (
                        <button
                          type="button"
                          title={t('ugc.plaza.deletePost')}
                          onClick={() => void handleDeleteDiscussion(item.id)}
                          className="inline-flex items-center gap-1 rounded-lg border border-rose-500/30 px-2 py-1.5 text-xs text-rose-500 hover:bg-rose-500/10"
                        >
                          <Trash2 size={13} />
                        </button>
                      )}
                    </div>
                  </div>
                ))}
                {hasNextPage && (
                  <div className="pt-2 text-center">
                    <button
                      type="button"
                      disabled={loadingList}
                      onClick={() => void fetchList(true)}
                      className={formButtonClass}
                    >
                      {loadingList && <Loader2 size={13} className="animate-spin" />}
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
            <div className="flex flex-wrap gap-2">
              {kind === 'party' ? (
                <>
                  {(
                    [
                      ['single_party', '单配队投稿'],
                      ['collection_archive', '合集归档快照（一次性）'],
                      ['collection_repo', 'GitHub 仓库合集订阅帖'],
                    ] as const
                  ).map(([m, label]) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setPublishMode(m)}
                      className={`${formButtonClass} ${publishMode === m ? 'bg-accent/15 text-accent border-accent/40' : ''}`}
                    >
                      {label}
                    </button>
                  ))}
                </>
              ) : (
                <>
                  {(
                    [
                      ['single_skill', '单 AI Skill 投稿'],
                      ['skill_repo', 'GitHub 仓库技能索引帖'],
                    ] as const
                  ).map(([m, label]) => (
                    <button
                      key={m}
                      type="button"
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
                <label className="block text-xs font-medium text-text-secondary">选择配队</label>
                <select
                  value={selectedPartyId}
                  onChange={(e) => setSelectedPartyId(e.target.value)}
                  className="w-full rounded-lg border border-border bg-bg-primary px-3 py-2 text-xs"
                >
                  {battleEntries.map((entry) => (
                    <option key={entry.id} value={entry.id}>
                      {String(entry.data.autoskill_name || entry.id)}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {publishMode === 'collection_archive' && (
              <div className="space-y-2">
                <label className="block text-xs font-medium text-text-secondary">选择本地合集</label>
                <select
                  value={selectedCollectionId}
                  onChange={(e) => setSelectedCollectionId(e.target.value)}
                  className="w-full rounded-lg border border-border bg-bg-primary px-3 py-2 text-xs"
                >
                  {collections.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}（{c.entryIds.length} 队）
                    </option>
                  ))}
                </select>
              </div>
            )}

            {(publishMode === 'collection_repo' || publishMode === 'skill_repo') && (
              <div className="space-y-2">
                <label className="block text-xs font-medium text-text-secondary">
                  GitHub 仓库 / 子文件夹地址
                </label>
                <div className="flex gap-2">
                  <input
                    type="url"
                    value={publishRepoUrl}
                    onChange={(e) => setPublishRepoUrl(e.target.value)}
                    placeholder="https://github.com/owner/repo/tree/main/..."
                    className="flex-1 rounded-lg border border-border bg-bg-primary px-3 py-2 text-xs"
                  />
                  <button
                    type="button"
                    onClick={() => void handleInspectPublishRepo()}
                    className={formButtonClass}
                  >
                    预检仓库
                  </button>
                </div>
                {publishRepoInspect && (
                  <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-2.5 text-xs text-emerald-700 dark:text-emerald-300">
                    预检通过：{publishRepoInspect.repoRef.canonicalUrl}（
                    {publishRepoInspect.collectionSummary
                      ? `${publishRepoInspect.collectionSummary.itemCount} 队`
                      : `${publishRepoInspect.skillItems.length} 项技能`}
                    ）
                  </div>
                )}
              </div>
            )}

            {publishMode === 'single_skill' && (
              <div className="space-y-2">
                <label className="block text-xs font-medium text-text-secondary">
                  选择已安装外部技能
                </label>
                <select
                  value={selectedSkillId}
                  onChange={(e) => setSelectedSkillId(e.target.value)}
                  className="w-full rounded-lg border border-border bg-bg-primary px-3 py-2 text-xs"
                >
                  {installedSkills.map((s) => (
                    <option key={s.record.qualifiedId} value={s.record.qualifiedId}>
                      {s.record.title} ({s.record.qualifiedId})
                    </option>
                  ))}
                </select>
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
                    <label className="inline-flex items-center gap-1 text-text-secondary">
                      <input
                        type="checkbox"
                        checked={clearNotes}
                        onChange={(e) => setClearNotes(e.target.checked)}
                      />
                      <span>同时清空备注</span>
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
                      <li key={idx} className="inline-flex items-center gap-1.5 block">
                        <AlertTriangle size={12} className="shrink-0 inline" />
                        <span>
                          {w.message}（{w.sample}）
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="block text-xs text-text-secondary">标题（留空按规范自动生成）</label>
                <input
                  type="text"
                  value={publishTitle}
                  onChange={(e) => setPublishTitle(e.target.value)}
                  className="w-full rounded-lg border border-border bg-bg-primary px-3 py-1.5 text-xs"
                />
              </div>
              <div className="space-y-1">
                <label className="block text-xs text-text-secondary">标签（逗号分隔）</label>
                <input
                  type="text"
                  value={publishTags}
                  onChange={(e) => setPublishTags(e.target.value)}
                  placeholder="90++, 6加成, 无限池"
                  className="w-full rounded-lg border border-border bg-bg-primary px-3 py-1.5 text-xs"
                />
              </div>
            </div>

            <div className="space-y-1">
              <label className="block text-xs text-text-secondary">说明简介（Markdown）</label>
              <textarea
                rows={3}
                value={publishIntro}
                onChange={(e) => setPublishIntro(e.target.value)}
                placeholder="打法说明、练度门槛、替代思路…"
                className="w-full rounded-lg border border-border bg-bg-primary px-3 py-2 text-xs"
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
                  <span>发布成功：{publishedUrl}</span>
                </span>
                <a
                  href={publishedUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="underline font-medium"
                >
                  打开帖子
                </a>
              </div>
            )}

            {manualSubmission && (
              <div className="rounded-xl border border-border bg-bg-secondary p-3.5 space-y-2.5 text-xs">
                <div className="font-medium text-text-primary">
                  手动投稿包已生成（存储模式：{manualSubmission.storageMode}）
                </div>
                <p className="text-text-secondary whitespace-pre-wrap">
                  {manualSubmission.instructions}
                </p>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => void navigator.clipboard?.writeText(manualSubmission.body)}
                    className={formButtonClass}
                  >
                    <Copy size={13} />
                    <span>{t('ugc.plaza.manualCopyBody')}</span>
                  </button>
                  {manualSubmission.commentParts.map((part, idx) => (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => void navigator.clipboard?.writeText(part)}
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
      </div>
    </ConfigSubpage>
  );
}
