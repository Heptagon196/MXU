import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  FileJson,
  Link2,
  Loader2,
  RefreshCw,
  Send,
  ShieldCheck,
  Upload,
} from 'lucide-react';
import { CheckboxInput, formButtonClass, formInputClass, primaryButtonClass } from '@/components/FormControls';
import { SelectInput } from '@/components/ui/SelectInput';
import { ConfigSubpage } from '../../ConfigSubpage';
import {
  ugcBuildManualSubmission,
  ugcGetSettings,
  ugcListDiscussions,
  ugcLoadDiscussion,
  ugcLoadDiscussionByUrl,
  ugcPublishDiscussion,
  ugcTokenStatus,
} from '../../ugc/ugcBridge';
import type {
  OnlineServantLocalizationMeta,
  UgcDiscussionSummary,
  UgcManualSubmission,
  UgcSourceConfig,
  UgcTokenStatus,
} from '../../ugc/types';
import {
  buildServantLocalizationDiscussionTitle,
  buildServantLocalizationPack,
  countServantPackFields,
  importSingleServantPack,
  parseServantLocalizationPackJson,
} from './wikiLocBridge';
import { useWikiLocalizationStore } from './useWikiLocalizationStore';
import {
  ALL_LOCALIZATION_MODULES,
  type BuiltServantLocalizationPack,
  type LocalizationModule,
  type LocalizationQuality,
  type ServantLocalizationPack,
} from './types';

function formatBytesCompact(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function downloadJsonFile(fileName: string, content: string): void {
  const blob = new Blob([content], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  URL.revokeObjectURL(url);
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

interface CandidatePackItem {
  sourceId: string;
  sourceName: string;
  summary: UgcDiscussionSummary;
  meta: OnlineServantLocalizationMeta | null;
}

function matchesServantCandidate(
  summary: UgcDiscussionSummary,
  svtId: number,
  collectionNo?: number,
  nameJp?: string,
  nameCn?: string,
): boolean {
  if (summary.isRepoReference || summary.itemType === 'localization_repo') return false;
  const meta = summary.meta as Partial<OnlineServantLocalizationMeta> | null;
  if (meta && meta.kind === 'fgaa.onlineServantLocalization') {
    if (meta.svtId === svtId) return true;
    if (collectionNo && meta.collectionNo === collectionNo) return true;
  }
  const hay = `${summary.title} ${summary.tags.join(' ')}`.toLowerCase();
  if (collectionNo && collectionNo > 0 && hay.includes(`no.${collectionNo}`)) return true;
  if (hay.includes(String(svtId))) return true;
  if (nameJp && nameJp.trim().length >= 2 && hay.includes(nameJp.trim().toLowerCase())) return true;
  if (nameCn && nameCn.trim().length >= 2 && hay.includes(nameCn.trim().toLowerCase())) return true;
  return false;
}

export interface ServantLocalizationDownloadModalProps {
  open: boolean;
  onClose: () => void;
  svtId: number;
  collectionNo?: number;
  nameJp?: string;
  nameCn?: string;
  onApplied?: () => void;
}

export function ServantLocalizationDownloadModal({
  open,
  onClose,
  svtId,
  collectionNo,
  nameJp,
  nameCn,
  onApplied,
}: ServantLocalizationDownloadModalProps) {
  const { t } = useTranslation('fgaa');
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const resolved = useWikiLocalizationStore((s) => s.resolvedBySvtId[svtId]);
  const resolveServant = useWikiLocalizationStore((s) => s.resolveServant);
  const loadConfig = useWikiLocalizationStore((s) => s.loadConfig);
  const loadMergedIndex = useWikiLocalizationStore((s) => s.loadMergedIndex);

  const [searching, setSearching] = useState(false);
  const [candidates, setCandidates] = useState<CandidatePackItem[]>([]);
  const [directUrl, setDirectUrl] = useState('');
  const [loadingPack, setLoadingPack] = useState(false);
  const [applying, setApplying] = useState(false);
  const [loadedPack, setLoadedPack] = useState<{
    pack: ServantLocalizationPack;
    sourceKind: 'discussion' | 'local_import';
    originUrl: string | null;
    author: string | null;
    title: string;
  } | null>(null);
  const [selectedModules, setSelectedModules] = useState<LocalizationModule[]>([
    ...ALL_LOCALIZATION_MODULES,
  ]);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const searchCommunity = async () => {
    setSearching(true);
    setErrorMessage(null);
    try {
      const settings = await ugcGetSettings();
      const enabledSources = settings.sources.filter((s) => s.enabled);
      const searchTerms = [
        collectionNo && collectionNo > 0 ? `No.${collectionNo}` : '',
        nameJp?.trim() || '',
        nameCn?.trim() || '',
      ].filter(Boolean);
      const query = searchTerms[0] || String(svtId);

      const perSource = await Promise.all(
        enabledSources.map(async (src: UgcSourceConfig) => {
          try {
            const res = await ugcListDiscussions({
              sourceId: src.id,
              kind: 'localization',
              query,
              page: 1,
            });
            return res.items
              .filter((item) => matchesServantCandidate(item, svtId, collectionNo, nameJp, nameCn))
              .map<CandidatePackItem>((summary) => ({
                sourceId: src.id,
                sourceName: src.displayName,
                summary,
                meta:
                  summary.meta &&
                  typeof summary.meta === 'object' &&
                  (summary.meta as { kind?: string }).kind === 'fgaa.onlineServantLocalization'
                    ? (summary.meta as OnlineServantLocalizationMeta)
                    : null,
              }));
          } catch {
            return [] as CandidatePackItem[];
          }
        }),
      );
      setCandidates(perSource.flat());
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setSearching(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    setLoadedPack(null);
    setStatusMessage(null);
    setErrorMessage(null);
    void resolveServant(svtId).catch(() => {});
    void searchCommunity();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, svtId]);

  const packCounts = useMemo(
    () => (loadedPack ? countServantPackFields(loadedPack.pack) : null),
    [loadedPack],
  );

  const localConflictCount = useMemo(() => {
    if (!loadedPack || !resolved) return 0;
    let conflicts = 0;
    for (const key of Object.keys(loadedPack.pack.textFields ?? {})) {
      if (resolved.manualFields[key] || resolved.textFields[key]?.provenance.sourceKind === 'local_ai') {
        conflicts += 1;
      }
    }
    for (const vKey of Object.keys(loadedPack.pack.voiceTranscripts ?? {})) {
      const localTr = resolved.voiceTranscripts[vKey];
      if (localTr && (localTr.provenance.sourceKind === 'local_manual' || localTr.provenance.sourceKind === 'local_asr')) {
        conflicts += 1;
      }
    }
    return conflicts;
  }, [loadedPack, resolved]);

  const selectLoadedPack = (
    pack: ServantLocalizationPack,
    sourceKind: 'discussion' | 'local_import',
    originUrl: string | null,
    author: string | null,
    title: string,
  ) => {
    setLoadedPack({ pack, sourceKind, originUrl, author, title });
    const avail = pack.meta.modules?.length ? pack.meta.modules : [...ALL_LOCALIZATION_MODULES];
    setSelectedModules(avail);
  };

  const handleLoadCandidate = async (item: CandidatePackItem) => {
    setLoadingPack(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const loaded = await ugcLoadDiscussion({
        sourceId: item.sourceId,
        kind: 'localization',
        discussionId: item.summary.id,
        discussionNumber: item.summary.number,
      });
      if (!loaded.payload || typeof loaded.payload !== 'object') {
        throw new Error(t('wiki.loc.errInvalidDiscussionPack'));
      }
      const pack = loaded.payload as ServantLocalizationPack;
      selectLoadedPack(
        pack,
        'discussion',
        loaded.url,
        loaded.authorLogin || pack.meta.author || null,
        loaded.title,
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingPack(false);
    }
  };

  const handleLoadByUrl = async () => {
    const trimmed = directUrl.trim();
    if (!trimmed) return;
    setLoadingPack(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const loaded = await ugcLoadDiscussionByUrl({ kind: 'localization', url: trimmed });
      if (!loaded.payload || typeof loaded.payload !== 'object') {
        throw new Error(t('wiki.loc.errInvalidUrlPack'));
      }
      const pack = loaded.payload as ServantLocalizationPack;
      selectLoadedPack(
        pack,
        'discussion',
        loaded.url,
        loaded.authorLogin || pack.meta.author || null,
        loaded.title,
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingPack(false);
    }
  };

  const handleFileImport = async (file: File) => {
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const text = await file.text();
      const pack = parseServantLocalizationPackJson(text);
      selectLoadedPack(
        pack,
        'local_import',
        null,
        pack.meta.author ?? null,
        pack.meta.title || file.name,
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const toggleModule = (mod: LocalizationModule) => {
    setSelectedModules((prev) =>
      prev.includes(mod) ? prev.filter((m) => m !== mod) : [...prev, mod],
    );
  };

  const handleApply = async () => {
    if (!loadedPack || selectedModules.length === 0) return;
    setApplying(true);
    setErrorMessage(null);
    try {
      await importSingleServantPack({
        pack: loadedPack.pack,
        sourceMeta: {
          sourceKind: loadedPack.sourceKind,
          originUrl: loadedPack.originUrl,
          author: loadedPack.author,
          title: loadedPack.title,
        },
        selectedModules,
      });
      await Promise.all([
        loadConfig().catch(() => {}),
        loadMergedIndex().catch(() => {}),
        resolveServant(svtId, true).catch(() => {}),
      ]);
      setStatusMessage(
        t('wikiLoc.downloadModal.appliedOk', {
          modules: selectedModules.map((m) => t(`wikiLoc.module.${m}`)).join(' / '),
        }),
      );
      onApplied?.();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setApplying(false);
    }
  };

  if (!open) return null;

  const displayServantLabel = [
    collectionNo ? `No.${collectionNo}` : `ID ${svtId}`,
    nameCn || nameJp || '',
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <ConfigSubpage
      title={`${t('wikiLoc.downloadModal.title')} (${displayServantLabel})`}
      onClose={onClose}
    >
      <div
        className="p-4 max-w-3xl mx-auto space-y-4 text-xs"
        data-testid="servant-localization-download-modal"
      >
        {errorMessage && (
          <div
            role="alert"
            className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 text-rose-600 dark:text-rose-300"
          >
            {errorMessage}
          </div>
        )}
        {statusMessage && (
          <div
            role="status"
            className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-3 text-emerald-700 dark:text-emerald-300 flex items-center gap-2"
          >
            <CheckCircle2 size={14} />
            <span>{statusMessage}</span>
          </div>
        )}

        {/* Direct URL & Local File Import bar */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex flex-1 min-w-[220px] gap-1.5">
            <input
              type="url"
              value={directUrl}
              onChange={(e) => setDirectUrl(e.target.value)}
              placeholder={t('wikiLoc.downloadModal.urlPlaceholder')}
              className={`${formInputClass} flex-1 bg-bg-primary text-xs`}
            />
            <button
              type="button"
              disabled={!directUrl.trim() || loadingPack}
              onClick={() => void handleLoadByUrl()}
              className={formButtonClass}
            >
              <Link2 size={13} />
              <span>{t('wikiLoc.downloadModal.loadUrl')}</span>
            </button>
          </div>
          <input
            ref={fileInputRef}
            type="file"
            accept=".json,.fgaa-svt-loc.json"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void handleFileImport(f);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className={formButtonClass}
          >
            <Upload size={13} />
            <span>{t('wikiLoc.downloadModal.importFile')}</span>
          </button>
          <button
            type="button"
            disabled={searching}
            onClick={() => void searchCommunity()}
            className={formButtonClass}
          >
            <RefreshCw size={13} className={searching ? 'animate-spin' : ''} />
            <span>{t('wikiLoc.downloadModal.refresh')}</span>
          </button>
        </div>

        {/* Selected Pack Preview & Module Selection */}
        {loadedPack && packCounts && (
          <div
            className="rounded-xl border border-accent/40 bg-bg-secondary p-3.5 space-y-3"
            data-testid="servant-loc-download-preview"
          >
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <div className="font-semibold text-sm text-text-primary">{loadedPack.title}</div>
                <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-text-secondary">
                  {loadedPack.author && <span>@{loadedPack.author}</span>}
                  <span className="rounded-full bg-accent/15 px-2 py-0.5 text-accent font-medium">
                    {t(`wikiLoc.quality.${loadedPack.pack.meta.quality}`)}
                  </span>
                  <span>
                    {t('wikiLoc.downloadModal.counts', {
                      skills: packCounts.skillFields,
                      lore: packCounts.loreFields,
                      vjp: packCounts.voiceJpLines,
                      vzh: packCounts.voiceZhLines,
                    })}
                  </span>
                </div>
              </div>
              {loadedPack.originUrl && (
                <a
                  href={loadedPack.originUrl}
                  target="_blank"
                  rel="noreferrer"
                  className={formButtonClass}
                >
                  <ExternalLink size={12} />
                  <span>GitHub</span>
                </a>
              )}
            </div>

            <div className="space-y-1.5">
              <div className="font-medium text-text-primary">{t('wikiLoc.downloadModal.selectModules')}</div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                {ALL_LOCALIZATION_MODULES.map((mod) => {
                  const checked = selectedModules.includes(mod);
                  const count =
                    mod === 'basicAndSkills'
                      ? packCounts.skillFields
                      : mod === 'bondLore'
                        ? packCounts.loreFields
                        : mod === 'voiceTranscriptsJp'
                          ? packCounts.voiceJpLines
                          : packCounts.voiceZhLines;
                  return (
                    <label
                      key={mod}
                      className={`flex items-center gap-2 rounded-lg border px-2.5 py-2 cursor-pointer transition ${
                        checked
                          ? 'border-accent bg-accent/10 text-text-primary'
                          : 'border-border bg-bg-primary text-text-secondary'
                      }`}
                    >
                      <CheckboxInput
                        checked={checked}
                        onChange={() => toggleModule(mod)}
                      />
                      <span className="flex-1 truncate font-medium">
                        {t(`wikiLoc.module.${mod}`)}
                      </span>
                      <span className="font-mono text-[10px] text-text-muted">{count}</span>
                    </label>
                  );
                })}
              </div>
            </div>

            {localConflictCount > 0 && (
              <div className="flex items-start gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 p-2.5 text-amber-700 dark:text-amber-300">
                <AlertTriangle size={14} className="shrink-0 mt-0.5" />
                <span>{t('wikiLoc.downloadModal.conflictWarn', { count: localConflictCount })}</span>
              </div>
            )}

            <div className="flex justify-end gap-2">
              <button
                type="button"
                disabled={applying || selectedModules.length === 0}
                onClick={() => void handleApply()}
                data-testid="servant-loc-apply-btn"
                className={primaryButtonClass}
              >
                {applying ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
                <span>{t('wikiLoc.downloadModal.applyBtn')}</span>
              </button>
            </div>
          </div>
        )}

        {/* Community Search Results */}
        {searching ? (
          <div role="status" className="py-10 text-center text-text-muted">
            <Loader2 size={18} className="mx-auto mb-2 animate-spin text-accent" />
            <div>{t('wikiLoc.downloadModal.searching')}</div>
          </div>
        ) : candidates.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border p-6 text-center text-text-muted">
            {t('wikiLoc.downloadModal.empty')}
          </div>
        ) : (
          <div className="space-y-2" data-testid="servant-loc-candidates">
            {candidates.map((item) => (
              <div
                key={`${item.sourceId}:${item.summary.id}`}
                className="rounded-xl border border-border bg-bg-secondary p-3 flex flex-wrap items-center justify-between gap-2 hover:border-accent/40"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="font-medium text-text-primary truncate">{item.summary.title}</div>
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-text-secondary">
                    <span>@{item.summary.authorLogin}</span>
                    <span>·</span>
                    <span>{item.sourceName}</span>
                    {item.meta && (
                      <>
                        <span className="rounded-full bg-accent/15 px-1.5 py-0.5 text-[10px] text-accent">
                          {t(`wikiLoc.quality.${item.meta.quality}`)}
                        </span>
                        {item.meta.modules.map((m) => (
                          <span
                            key={m}
                            className="rounded bg-bg-tertiary px-1.5 py-0.5 text-[10px]"
                          >
                            {t(`wikiLoc.module.${m}`)}
                          </span>
                        ))}
                      </>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={loadingPack}
                  onClick={() => void handleLoadCandidate(item)}
                  className={primaryButtonClass}
                >
                  {loadingPack ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />}
                  <span>{t('wikiLoc.downloadModal.selectModules')}</span>
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </ConfigSubpage>
  );
}

export interface ServantLocalizationShareModalProps {
  open: boolean;
  onClose: () => void;
  svtId: number;
  collectionNo?: number;
  nameJp?: string;
  nameCn?: string;
}

export function ServantLocalizationShareModal({
  open,
  onClose,
  svtId,
  collectionNo,
  nameJp,
  nameCn,
}: ServantLocalizationShareModalProps) {
  const { t } = useTranslation('fgaa');
  const [modules, setModules] = useState<LocalizationModule[]>([...ALL_LOCALIZATION_MODULES]);
  const [includeBondCe, setIncludeBondCe] = useState(true);
  const [quality, setQuality] = useState<LocalizationQuality>('ai_with_proofread');
  const [title, setTitle] = useState('');
  const [intro, setIntro] = useState('');
  const [tagsText, setTagsText] = useState('');
  const [sourceId, setSourceId] = useState('official');
  const [sources, setSources] = useState<UgcSourceConfig[]>([]);
  const [tokenStatus, setTokenStatus] = useState<UgcTokenStatus>({
    configured: false,
    enabled: false,
    login: null,
    tokenHint: null,
    backend: 'unknown',
  });
  const [building, setBuilding] = useState(false);
  const [built, setBuilt] = useState<BuiltServantLocalizationPack | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [publishedUrl, setPublishedUrl] = useState<string | null>(null);
  const [manualSubmission, setManualSubmission] = useState<UgcManualSubmission | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const rebuildPreview = async (
    nextModules = modules,
    nextIncludeBondCe = includeBondCe,
    nextQuality = quality,
  ) => {
    if (nextModules.length === 0) {
      setBuilt(null);
      return;
    }
    setBuilding(true);
    setErrorMessage(null);
    try {
      const res = await buildServantLocalizationPack({
        svtId,
        modules: nextModules,
        includeBondCe: nextIncludeBondCe,
        quality: nextQuality,
        metaOverrides: {
          title: title.trim() || undefined,
          description: intro.trim() || undefined,
          author: tokenStatus.login ?? undefined,
        },
      });
      setBuilt(res);
    } catch (err) {
      setBuilt(null);
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBuilding(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    setPublishedUrl(null);
    setManualSubmission(null);
    setStatusMessage(null);
    setErrorMessage(null);
    void Promise.all([ugcGetSettings(), ugcTokenStatus()])
      .then(([cfg, tok]) => {
        const enabled = cfg.sources.filter((s) => s.enabled);
        setSources(enabled);
        if (enabled[0]) setSourceId(enabled[0].id);
        setTokenStatus(tok);
      })
      .catch(() => {});
    void rebuildPreview(modules, includeBondCe, quality);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, svtId]);

  const toggleModule = (mod: LocalizationModule) => {
    const next = modules.includes(mod) ? modules.filter((m) => m !== mod) : [...modules, mod];
    setModules(next);
    void rebuildPreview(next, includeBondCe, quality);
  };

  const buildDiscussionPayload = (): {
    finalTitle: string;
    meta: OnlineServantLocalizationMeta;
    pack: ServantLocalizationPack;
  } => {
    if (!built) {
      throw new Error(t('wikiLoc.shareModal.emptyPackWarn'));
    }
    const now = new Date().toISOString();
    const tags = tagsText
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const finalTitle =
      title.trim() ||
      buildServantLocalizationDiscussionTitle({
        svtId,
        collectionNo: collectionNo ?? built.pack.servant.collectionNo,
        nameCn: built.pack.servant.nameCn || nameCn,
        nameJp: built.pack.servant.nameJp || nameJp,
        modules: built.pack.meta.modules,
      });
    const meta: OnlineServantLocalizationMeta = {
      schemaVersion: 1,
      kind: 'fgaa.onlineServantLocalization',
      svtId,
      collectionNo: collectionNo ?? built.pack.servant.collectionNo ?? 0,
      nameJp: built.pack.servant.nameJp || nameJp || '',
      nameCn: built.pack.servant.nameCn || nameCn || '',
      targetLocale: built.pack.meta.targetLocale,
      modules: built.pack.meta.modules,
      quality: built.pack.meta.quality,
      counts: {
        skillFields: built.counts.skillFields,
        loreFields: built.counts.loreFields,
        voiceJpLines: built.counts.voiceJpLines,
        voiceZhLines: built.counts.voiceZhLines,
        hasBondCe: built.counts.relatedEntityCount > 0,
      },
      translatorModel: built.pack.meta.translatorModel ?? null,
      asrModel: built.pack.meta.asrModel ?? null,
      chaldeaDataVersion: built.pack.meta.chaldeaDataVersion ?? null,
      tags,
      createdAt: now,
      updatedAt: now,
    };
    return { finalTitle, meta, pack: built.pack };
  };

  const handlePublishOrManual = async (manualOnly: boolean) => {
    setPublishing(true);
    setErrorMessage(null);
    setPublishedUrl(null);
    setManualSubmission(null);
    try {
      const { finalTitle, meta, pack } = buildDiscussionPayload();
      const payload = {
        marker: 'servant_localization' as const,
        meta,
        data: pack,
      };
      if (manualOnly || !tokenStatus.configured || !tokenStatus.enabled) {
        const res = await ugcBuildManualSubmission({
          kind: 'localization',
          title: finalTitle,
          introduction: intro.trim(),
          payload,
        });
        setManualSubmission(res);
      } else {
        const res = await ugcPublishDiscussion({
          sourceId,
          kind: 'localization',
          title: finalTitle,
          introduction: intro.trim(),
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

  const handleExportLocalJson = () => {
    if (!built) return;
    const noSeg = collectionNo && collectionNo > 0 ? `_${collectionNo}` : '';
    const fileName = `svt_${svtId}${noSeg}.fgaa-svt-loc.json`;
    downloadJsonFile(fileName, JSON.stringify(built.pack, null, 2));
    setStatusMessage(t('wikiLoc.shareModal.exportedOk', { file: fileName }));
  };

  if (!open) return null;

  const totalItems = built
    ? built.counts.skillFields +
      built.counts.loreFields +
      built.counts.voiceJpLines +
      built.counts.voiceZhLines
    : 0;

  return (
    <ConfigSubpage
      title={`${t('wikiLoc.shareModal.title')} (${nameCn || nameJp || `ID ${svtId}`})`}
      onClose={onClose}
    >
      <div
        className="p-4 max-w-3xl mx-auto space-y-4 text-xs"
        data-testid="servant-localization-share-modal"
      >
        {errorMessage && (
          <div
            role="alert"
            className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 text-rose-600 dark:text-rose-300"
          >
            {errorMessage}
          </div>
        )}
        {statusMessage && (
          <div
            role="status"
            className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-3 text-emerald-700 dark:text-emerald-300"
          >
            {statusMessage}
          </div>
        )}

        {/* Module Checkboxes */}
        <div className="space-y-2">
          <div className="font-medium text-text-primary">{t('wikiLoc.shareModal.modulesLabel')}</div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {ALL_LOCALIZATION_MODULES.map((mod) => {
              const checked = modules.includes(mod);
              return (
                <label
                  key={mod}
                  className={`flex items-center gap-2 rounded-lg border px-2.5 py-2 cursor-pointer ${
                    checked
                      ? 'border-accent bg-accent/10 text-text-primary'
                      : 'border-border bg-bg-primary text-text-secondary'
                  }`}
                >
                  <CheckboxInput
                    checked={checked}
                    onChange={() => toggleModule(mod)}
                  />
                  <span>{t(`wikiLoc.module.${mod}`)}</span>
                </label>
              );
            })}
          </div>
          <div className="flex flex-wrap items-center gap-4 pt-1">
            <label className="inline-flex items-center gap-1.5 text-text-primary cursor-pointer">
              <CheckboxInput
                checked={includeBondCe}
                onChange={(e) => {
                  const next = e.target.checked;
                  setIncludeBondCe(next);
                  void rebuildPreview(modules, next, quality);
                }}
              />
              <span>{t('wikiLoc.shareModal.includeBondCe')}</span>
            </label>
            <div className="inline-flex items-center gap-1.5">
              <span className="text-text-secondary">{t('wikiLoc.shareModal.qualityLabel')}:</span>
              <SelectInput
                aria-label={t('wikiLoc.shareModal.qualityLabel')}
                value={quality}
                onValueChange={(val) => {
                  const next = val as LocalizationQuality;
                  setQuality(next);
                  void rebuildPreview(modules, includeBondCe, next);
                }}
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
          </div>
        </div>

        {/* Sanitized Pack Preview */}
        <div className="rounded-xl border border-border bg-bg-secondary p-3 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-medium text-text-primary">
              <ShieldCheck size={14} className="text-emerald-500" />
              <span>
                {building
                  ? t('wiki.loc.buildingPreview')
                  : built
                    ? t('wikiLoc.shareModal.previewStats', {
                        size: formatBytesCompact(built.byteLength),
                        skills: built.counts.skillFields,
                        lore: built.counts.loreFields,
                        vjp: built.counts.voiceJpLines,
                        vzh: built.counts.voiceZhLines,
                      })
                    : t('wikiLoc.shareModal.emptyPackWarn')}
              </span>
            </span>
            <button
              type="button"
              disabled={building}
              onClick={() => void rebuildPreview()}
              className={formButtonClass}
            >
              <RefreshCw size={12} className={building ? 'animate-spin' : ''} />
              <span>{t('wikiLoc.shareModal.previewBtn')}</span>
            </button>
          </div>
          {built && built.sanitizedWarnings.length === 0 ? (
            <div className="text-emerald-600 dark:text-emerald-400">
              {t('wikiLoc.shareModal.sanitizerClean')}
            </div>
          ) : built && built.sanitizedWarnings.length > 0 ? (
            <ul className="space-y-1 text-amber-600 dark:text-amber-300">
              {built.sanitizedWarnings.map((w, idx) => (
                <li key={idx} className="flex items-center gap-1.5">
                  <AlertTriangle size={12} className="shrink-0" />
                  <span>{w}</span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>

        {/* Metadata fields */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          {sources.length > 0 && (
            <div className="space-y-1">
              <label className="block text-text-secondary">{t('ugc.plaza.sourceSelectorLabel')}</label>
              <SelectInput
                aria-label={t('ugc.plaza.sourceSelectorLabel')}
                value={sourceId}
                onValueChange={setSourceId}
                className="w-full"
              >
                {sources.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.id === 'official' ? t('ugc.settings.officialSourceName') : s.displayName}
                  </option>
                ))}
              </SelectInput>
            </div>
          )}
          <div className="space-y-1">
            <label className="block text-text-secondary">{t('ugc.plaza.titleInputLabel')}</label>
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={buildServantLocalizationDiscussionTitle({
                svtId,
                collectionNo,
                nameCn,
                nameJp,
                modules,
              })}
              className={`${formInputClass} w-full bg-bg-primary text-xs`}
            />
          </div>
          <div className="space-y-1 sm:col-span-2">
            <label className="block text-text-secondary">{t('ugc.plaza.tagsInputLabel')}</label>
            <input
              type="text"
              value={tagsText}
              onChange={(e) => setTagsText(e.target.value)}
              placeholder={t('wiki.loc.shareTagsPlaceholder')}
              className={`${formInputClass} w-full bg-bg-primary text-xs`}
            />
          </div>
          <div className="space-y-1 sm:col-span-2">
            <label className="block text-text-secondary">{t('ugc.plaza.introLabel')}</label>
            <textarea
              rows={2}
              value={intro}
              onChange={(e) => setIntro(e.target.value)}
              className={`${formInputClass} w-full bg-bg-primary text-xs`}
            />
          </div>
        </div>

        {/* Actions */}
        <div className="flex flex-wrap items-center gap-2">
          {tokenStatus.configured && tokenStatus.enabled && (
            <button
              type="button"
              disabled={publishing || !built || totalItems === 0}
              onClick={() => void handlePublishOrManual(false)}
              className={primaryButtonClass}
            >
              {publishing ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />}
              <span>{t('wikiLoc.shareModal.publishDirect')}</span>
            </button>
          )}
          <button
            type="button"
            disabled={publishing || !built || totalItems === 0}
            onClick={() => void handlePublishOrManual(true)}
            className={formButtonClass}
          >
            <Copy size={14} />
            <span>{t('wikiLoc.shareModal.buildManual')}</span>
          </button>
          <button
            type="button"
            disabled={!built || totalItems === 0}
            onClick={handleExportLocalJson}
            className={formButtonClass}
          >
            <FileJson size={14} />
            <span>{t('wikiLoc.shareModal.exportJson')}</span>
          </button>
        </div>

        {publishedUrl && (
          <div className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-3 text-emerald-700 dark:text-emerald-300 flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5">
              <CheckCircle2 size={14} />
              <span>{t('wikiLoc.shareModal.publishedOk', { url: publishedUrl })}</span>
            </span>
            <a href={publishedUrl} target="_blank" rel="noreferrer" className="underline font-medium">
              GitHub
            </a>
          </div>
        )}

        {manualSubmission && (
          <div className="rounded-xl border border-border bg-bg-secondary p-3.5 space-y-2">
            <div className="font-medium text-text-primary">
              {t('ugc.plaza.manualPackGenerated', { mode: manualSubmission.storageMode })}
            </div>
            <p className="text-text-secondary whitespace-pre-wrap">{manualSubmission.instructions}</p>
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
    </ConfigSubpage>
  );
}
