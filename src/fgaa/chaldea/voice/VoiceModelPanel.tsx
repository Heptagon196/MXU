import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Cpu,
  Download,
  FolderOpen,
  Globe,
  HardDrive,
  Info,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  ShieldAlert,
  Trash2,
  Volume2,
  X,
} from 'lucide-react';
import { CheckboxInput } from '@/components/FormControls';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import {
  SettingsCollapsibleCard,
  SettingsSwitchRow,
  settingsInputClass,
  settingsPrimaryButtonClass,
  settingsSecondaryButtonClass,
  settingsSelectClass,
} from '@/components/settings/SettingsPrimitives';
import { formatBytes } from '../wikiHelpers';
import {
  BOTH_MODELS_STORAGE_MIB_LABEL,
  VOICE_MODEL_ORDER,
  VOICE_MODEL_SPECS,
  type VoiceAsrStatus,
  type VoiceBenchmarkRecord,
  type VoiceDownloadProgressEvent,
  type VoiceDownloadProvider,
  type VoiceModelId,
  type VoiceModelStatus,
  type VoiceSelfTestCandidate,
} from './types';
import {
  createDefaultVoiceAsrStatus,
  getVoiceBridge,
  MultiSegmentAudioPlayer,
  validateCustomVoiceSourceUrl,
} from './voiceBridge';

export type VoiceRuntimePlatform = 'android' | 'desktop';

export function detectVoiceModelPlatform(): VoiceRuntimePlatform {
  return typeof window !== 'undefined' && '__FGAA_ANDROID__' in window ? 'android' : 'desktop';
}

export interface VoiceModelPanelProps {
  /** Render inline inside ChaldeaSettingsPage instead of modal header styling. */
  embedded?: boolean;
  /** Explicit platform override for testing; auto-detects Android vs Desktop when omitted. */
  platform?: VoiceRuntimePlatform;
  /** Keep advanced settings collapsed by default; exposed for testing expanded content. */
  defaultAdvancedOpen?: boolean;
  /** Optional pre-loaded status from parent to avoid flash. */
  initialStatus?: VoiceAsrStatus | null;
  /** Optional list of voice lines from the current servant for 「本机试转」. */
  selfTestCandidates?: VoiceSelfTestCandidate[];
  /** Optional handler to jump to Servant Wiki from the embedded self-test guide. */
  onOpenServantsWiki?: () => void;
  /** Called whenever status changes (selection, download, delete, source update). */
  onStatusChange?: (status: VoiceAsrStatus) => void;
  /** Called when closing the modal variant. */
  onClose?: () => void;
}

function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0 ms';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

export function VoiceModelPanel({
  embedded = false,
  platform,
  defaultAdvancedOpen = false,
  initialStatus = null,
  selfTestCandidates = [],
  onOpenServantsWiki,
  onStatusChange,
  onClose,
}: VoiceModelPanelProps) {
  const { t } = useTranslation('fgaa');
  const resolvedPlatform: VoiceRuntimePlatform = platform ?? detectVoiceModelPlatform();
  const isAndroid = resolvedPlatform === 'android';
  const [status, setStatus] = useState<VoiceAsrStatus>(
    () => initialStatus ?? createDefaultVoiceAsrStatus(),
  );
  const [loading, setLoading] = useState(!initialStatus);
  const [progressByModel, setProgressByModel] = useState<
    Partial<Record<VoiceModelId, VoiceDownloadProgressEvent>>
  >({});
  const [busyModelId, setBusyModelId] = useState<VoiceModelId | null>(null);

  // Download source configuration (independent from GitHub proxy)
  const [sourceProvider, setSourceProvider] = useState<VoiceDownloadProvider>(
    initialStatus?.downloadSource.provider ?? 'huggingface',
  );
  const [customBaseUrl, setCustomBaseUrl] = useState<string>(
    initialStatus?.downloadSource.customBaseUrl ?? '',
  );
  const [savingSource, setSavingSource] = useState(false);

  // Offline import state (tucked inside Advanced Settings & Benchmark)
  const [importModelId, setImportModelId] = useState<VoiceModelId>('small');
  const [importPath, setImportPath] = useState('');
  const [importActivate, setImportActivate] = useState(true);
  const [importing, setImporting] = useState(false);
  const [savingPromptSetting, setSavingPromptSetting] = useState(false);

  // Delete confirmation modal state
  const [pendingDeleteModel, setPendingDeleteModel] = useState<VoiceModelStatus | null>(null);

  // Local self-test state
  const [selectedCandidateIdx, setSelectedCandidateIdx] = useState(0);
  const [selfTestModelId, setSelfTestModelId] = useState<VoiceModelId | ''>('');
  const [selfTesting, setSelfTesting] = useState(false);
  const [selfTestResult, setSelfTestResult] = useState<VoiceBenchmarkRecord | null>(null);
  const [playingTestAudio, setPlayingTestAudio] = useState(false);
  const playerRef = useRef<MultiSegmentAudioPlayer | null>(null);

  const publishStatus = useCallback(
    (next: VoiceAsrStatus) => {
      setStatus(next);
      setSourceProvider(next.downloadSource.provider);
      setCustomBaseUrl(next.downloadSource.customBaseUrl ?? '');
      onStatusChange?.(next);
    },
    [onStatusChange],
  );

  const refreshStatus = useCallback(async () => {
    setLoading(true);
    try {
      const next = await getVoiceBridge().getStatus();
      publishStatus(next);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [publishStatus]);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let mounted = true;
    void getVoiceBridge()
      .listenDownloadProgress((ev) => {
        if (!mounted) return;
        setProgressByModel((prev) => ({ ...prev, [ev.modelId]: ev }));
        if (ev.phase === 'completed' || ev.phase === 'cancelled' || ev.phase === 'error') {
          void refreshStatus();
        }
      })
      .then((fn) => {
        if (mounted) unlisten = fn;
        else fn();
      })
      .catch(() => {});
    return () => {
      mounted = false;
      unlisten?.();
    };
  }, [refreshStatus]);

  useEffect(() => {
    return () => {
      playerRef.current?.stop();
    };
  }, []);

  const modelsById = useMemo(() => {
    const map: Record<VoiceModelId, VoiceModelStatus> = {} as Record<
      VoiceModelId,
      VoiceModelStatus
    >;
    const defaults = createDefaultVoiceAsrStatus().models;
    for (const def of defaults) {
      map[def.id] = status.models.find((m) => m.id === def.id) ?? def;
    }
    return map;
  }, [status.models]);

  const installedModels = useMemo(
    () => VOICE_MODEL_ORDER.map((id) => modelsById[id]).filter((m) => m.installed),
    [modelsById],
  );

  useEffect(() => {
    if (!selfTestModelId) {
      if (status.activeModelId) setSelfTestModelId(status.activeModelId);
      else if (installedModels[0]) setSelfTestModelId(installedModels[0].id);
    }
  }, [status.activeModelId, installedModels, selfTestModelId]);

  const handleSaveSource = async () => {
    let normalizedCustom: string | null = null;
    if (sourceProvider === 'custom') {
      const check = validateCustomVoiceSourceUrl(customBaseUrl);
      if (!check.ok || !check.normalized) {
        toast.error(t('voiceAsr.source.invalidCustomUrl'));
        return;
      }
      normalizedCustom = check.normalized;
    }
    setSavingSource(true);
    try {
      const saved = await getVoiceBridge().setDownloadSource({
        provider: sourceProvider,
        customBaseUrl: normalizedCustom,
        allowAutoFallback: false,
      });
      publishStatus({ ...status, downloadSource: saved });
      toast.success(t('voiceAsr.source.saved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingSource(false);
    }
  };

  const handleDownload = async (modelId: VoiceModelId, activateAfterDownload: boolean) => {
    setBusyModelId(modelId);
    try {
      await getVoiceBridge().downloadModel({
        modelId,
        activateAfterDownload,
      });
      await refreshStatus();
      const modelTitle = t(`voiceAsr.models.${modelId}.title`, {
        defaultValue: VOICE_MODEL_SPECS[modelId].titleZh,
      });
      toast.success(
        activateAfterDownload
          ? t('voiceAsr.toast.downloadAndActivated', {
              defaultValue: '{{name}} 下载并校验完成，已启用',
              name: modelTitle,
            })
          : t('voiceAsr.toast.downloadOnlyDone', {
              defaultValue: '{{name}} 仅下载完成，可随时切换使用',
              name: modelTitle,
            }),
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
      await refreshStatus();
    } finally {
      setBusyModelId(null);
    }
  };

  const handlePauseDownload = async (modelId: VoiceModelId) => {
    try {
      await getVoiceBridge().pauseDownload(modelId);
      await refreshStatus();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCancelDownload = async (modelId: VoiceModelId) => {
    try {
      await getVoiceBridge().cancelDownload(modelId, true);
      setProgressByModel((prev) => {
        const next = { ...prev };
        delete next[modelId];
        return next;
      });
      await refreshStatus();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSelectModel = async (modelId: VoiceModelId) => {
    if (status.busy) {
      toast.warning(
        t('voiceAsr.toast.busySwitchWarning', '当前有语音正在转写，请等待完成或先取消后再切换模型'),
      );
      return;
    }
    setBusyModelId(modelId);
    try {
      const res = await getVoiceBridge().selectModel(modelId);
      await refreshStatus();
      const modelTitle = t(`voiceAsr.models.${modelId}.title`, {
        defaultValue: VOICE_MODEL_SPECS[modelId].titleZh,
      });
      if (res.ok) {
        toast.success(
          res.loadTimeMs
            ? t('voiceAsr.toast.switchedModelWithTime', {
                defaultValue: '已切换为 {{name}}（试加载 {{duration}}）',
                name: modelTitle,
                duration: formatDurationMs(res.loadTimeMs),
              })
            : t('voiceAsr.toast.switchedModel', {
                defaultValue: '已切换为 {{name}}',
                name: modelTitle,
              }),
        );
      } else {
        toast.error(
          res.error
            ? t('voiceAsr.toast.switchFailedWithReason', {
                defaultValue: '切换模型失败，已恢复原选择：{{reason}}',
                reason: res.error,
              })
            : t('voiceAsr.toast.switchFailed', '切换模型失败，已恢复原选择'),
        );
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
      await refreshStatus();
    } finally {
      setBusyModelId(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (!pendingDeleteModel) return;
    const target = pendingDeleteModel;
    setPendingDeleteModel(null);
    setBusyModelId(target.id);
    try {
      const next = await getVoiceBridge().deleteModel(target.id);
      publishStatus(next);
      const targetTitle = t(`voiceAsr.models.${target.id}.title`, {
        defaultValue: VOICE_MODEL_SPECS[target.id].titleZh,
      });
      toast.success(
        target.active
          ? t('voiceAsr.toast.deletedActive', {
              defaultValue: '已删除 {{name}}（已保存字幕均已保留，当前为未启用状态）',
              name: targetTitle,
            })
          : t('voiceAsr.toast.deletedInactive', {
              defaultValue: '已删除 {{name}}（已保存字幕均已保留）',
              name: targetTitle,
            }),
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyModelId(null);
    }
  };

  const handlePickOfflineFile = async () => {
    try {
      const { open } = await import('@tauri-apps/plugin-dialog');
      const selected = await open({
        multiple: false,
        filters: [{ name: 'Whisper GGML Model', extensions: ['bin'] }],
      });
      if (typeof selected === 'string') {
        setImportPath(selected);
      }
    } catch {
      // Fallback: user can paste file path directly.
    }
  };

  const handleToggleDefaultPrompt = async (enabled: boolean) => {
    setSavingPromptSetting(true);
    try {
      const next = await getVoiceBridge().updateSettings({ defaultUseInitialPrompt: enabled });
      publishStatus(next);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingPromptSetting(false);
    }
  };

  const handleImportOffline = async () => {
    if (!importPath.trim()) return;
    setImporting(true);
    try {
      await getVoiceBridge().importModel({
        modelId: importModelId,
        sourcePath: importPath.trim(),
        activateAfterImport: importActivate,
      });
      setImportPath('');
      await refreshStatus();
      toast.success(t('voiceAsr.toast.importSuccess', '离线模型校验与导入成功'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setImporting(false);
    }
  };

  const selectedCandidate = selfTestCandidates[selectedCandidateIdx] ?? selfTestCandidates[0] ?? null;

  const handleRunSelfTest = async () => {
    const modelId = (selfTestModelId || status.activeModelId || installedModels[0]?.id) as
      | VoiceModelId
      | undefined;
    if (!modelId) {
      toast.warning(t('voiceAsr.toast.needModelForSelfTest', '请先下载或导入至少一个转写模型'));
      return;
    }
    if (!selectedCandidate) {
      toast.warning(t('voiceAsr.selfTest.emptyAudio'));
      return;
    }
    setSelfTesting(true);
    try {
      const record = await getVoiceBridge().benchmark({
        svtId: selectedCandidate.svtId,
        voiceKey: selectedCandidate.voiceKey,
        groupType: selectedCandidate.groupType,
        audioAssets: selectedCandidate.audioAssets,
        delay: selectedCandidate.delay,
        modelId,
        useInitialPrompt: status.defaultUseInitialPrompt,
        relatedSvtIds: selectedCandidate.relatedSvtIds,
      });
      setSelfTestResult(record);
      await refreshStatus();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSelfTesting(false);
    }
  };

  const handleToggleSelfTestAudio = () => {
    if (!selectedCandidate) return;
    if (!playerRef.current) {
      playerRef.current = new MultiSegmentAudioPlayer();
    }
    if (playingTestAudio) {
      playerRef.current.stop();
      setPlayingTestAudio(false);
      return;
    }
    setPlayingTestAudio(true);
    const segments = selectedCandidate.audioAssets
      .filter((u) => Boolean(u && u.trim()))
      .map((url, idx) => ({
        index: idx,
        url,
        delaySecs: selectedCandidate.delay?.[idx] ?? 0,
      }));
    void playerRef.current
      .play(
        `selftest:${selectedCandidate.voiceKey}`,
        { segments, isEmptyTrack: segments.length === 0 },
        {
          onSegmentError: (idx, total) => {
            toast.error(t('voiceAsr.line.segmentPlayFailed', { index: idx + 1, total }));
          },
          onFinish: () => {
            setPlayingTestAudio(false);
          },
        },
      )
      .catch(() => setPlayingTestAudio(false));
  };

  const renderStatusBadge = (model: VoiceModelStatus) => {
    if (model.active && model.installed) {
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
          <CheckCircle2 size={11} />
          {t('voiceAsr.status.active')}
        </span>
      );
    }
    if (model.installed) {
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-sky-500/15 px-2 py-0.5 text-[11px] font-semibold text-sky-700 dark:text-sky-300">
          <Check size={11} />
          {t('voiceAsr.status.installed')}
        </span>
      );
    }
    if (model.state === 'downloading') {
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-accent/15 px-2 py-0.5 text-[11px] font-semibold text-accent">
          <Loader2 size={11} className="animate-spin" />
          {t('voiceAsr.status.downloading')}
        </span>
      );
    }
    if (model.state === 'paused') {
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-semibold text-amber-700 dark:text-amber-300">
          {t('voiceAsr.status.paused')}
        </span>
      );
    }
    if (model.state === 'verifying') {
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-violet-500/15 px-2 py-0.5 text-[11px] font-semibold text-violet-700 dark:text-violet-300">
          <Loader2 size={11} className="animate-spin" />
          {t('voiceAsr.status.verifying')}
        </span>
      );
    }
    if (model.state === 'error') {
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/15 px-2 py-0.5 text-[11px] font-semibold text-rose-700 dark:text-rose-300">
          {t('voiceAsr.status.error')}
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-bg-tertiary px-2 py-0.5 text-[11px] font-medium text-text-muted">
        {t('voiceAsr.status.notInstalled')}
      </span>
    );
  };

  return (
    <div className="space-y-4">
      {/* Header bar when rendered in modal */}
      {!embedded && (
        <div className="flex items-center justify-between gap-2 border-b border-border pb-3">
          <div className="min-w-0">
            <h3 className="text-sm font-bold text-text-primary">{t('voiceAsr.sectionTitle')}</h3>
            <p className="mt-0.5 text-xs text-text-secondary">{t('voiceAsr.firstVisitNotice')}</p>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => void refreshStatus()}
              disabled={loading}
              className="rounded-lg border border-border bg-bg-primary p-1.5 text-text-secondary hover:bg-bg-hover"
              aria-label={t('voiceAsr.actions.refreshStatus', '刷新状态')}
              title={t('voiceAsr.actions.refreshStatus', '刷新状态')}
            >
              <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
            </button>
            {onClose && (
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg border border-border bg-bg-primary p-1.5 text-text-secondary hover:bg-bg-hover"
                aria-label={t('voiceAsr.actions.close')}
              >
                <X size={14} />
              </button>
            )}
          </div>
        </div>
      )}

      {/* Advisory notices */}
      <div className="rounded-2xl border border-border bg-bg-secondary p-3.5 space-y-2 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 font-semibold text-text-primary">
            <Cpu size={14} className="text-accent shrink-0" />
            <span>{t('voiceAsr.deviceSpecNotice')}</span>
          </div>
          <div className="flex flex-wrap items-center gap-3 text-[11px] text-text-muted">
            {status.availableStorageBytes > 0 && (
              <span className="inline-flex items-center gap-1">
                <HardDrive size={11} />
                {t('voiceAsr.storage.availableStorage', {
                  defaultValue: '可用存储：{{size}}',
                  size: formatBytes(status.availableStorageBytes),
                })}
              </span>
            )}
            {status.availableMemoryBytes > 0 && (
              <span>
                {t('voiceAsr.storage.availableMemory', {
                  defaultValue: '可用内存：{{avail}} / {{total}}',
                  avail: formatBytes(status.availableMemoryBytes),
                  total: formatBytes(status.totalMemoryBytes),
                })}
              </span>
            )}
          </div>
        </div>
        <p className="text-[11px] text-text-secondary leading-relaxed">
          {t('voiceAsr.storageBothHint')} ({BOTH_MODELS_STORAGE_MIB_LABEL})
        </p>
        <p className="text-[11px] text-text-muted">{t('voiceAsr.scopeNotice')}</p>

        {status.lowMemoryWarning && (
          <div
            role="status"
            className="flex items-start gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-800 dark:text-amber-200"
          >
            <AlertTriangle size={14} className="mt-0.5 shrink-0" />
            <span>{t('voiceAsr.storage.lowMemoryWarning')}</span>
          </div>
        )}

        {!status.runtimeAvailable && status.runtimeError && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-xl border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-700 dark:text-rose-300"
          >
            <ShieldAlert size={14} className="mt-0.5 shrink-0" />
            <span>
              {t('voiceAsr.runtimeUnavailable', {
                defaultValue: '原生语音推理库未就绪：{{error}}',
                error: status.runtimeError,
              })}
            </span>
          </div>
        )}
      </div>

      {/* Side-by-side Model Cards (stacked vertically on mobile portrait) */}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        {VOICE_MODEL_ORDER.map((id) => {
          const spec = VOICE_MODEL_SPECS[id];
          const model = modelsById[id];
          const ev = progressByModel[id];
          const isBusy = busyModelId === id;
          const isDownloading = model.state === 'downloading' || ev?.phase === 'downloading';
          const isPaused = model.state === 'paused' || ev?.phase === 'paused';
          const isVerifying =
            model.state === 'verifying' ||
            ev?.phase === 'verifying' ||
            ev?.phase === 'trial_loading' ||
            ev?.phase === 'publishing';
          const downloadedBytes = ev?.downloadedBytes ?? model.partialBytes ?? 0;
          const totalBytes = ev?.totalBytes || model.expectedBytes || spec.expectedBytes;
          const pct =
            totalBytes > 0 ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)) : 0;
          const missingBytes = ev?.missingStorageBytes ?? model.missingStorageBytes ?? null;
          const savedBench = status.deviceBenchmarks?.[id];

          return (
            <div
              key={id}
              data-testid={`voice-model-card-${id}`}
              className={`flex flex-col justify-between rounded-2xl border p-4 transition ${
                model.active
                  ? 'border-accent bg-accent/5 shadow-xs'
                  : 'border-border bg-bg-secondary'
              }`}
            >
              <div className="space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <h4 className="text-sm font-bold text-text-primary">
                      {t(`voiceAsr.models.${id}.title`, { defaultValue: spec.titleZh })}
                    </h4>
                    <p className="text-[11px] font-mono text-text-muted">
                      {t(`voiceAsr.models.${id}.actualModel`, { defaultValue: spec.actualModelName })}
                    </p>
                  </div>
                  {renderStatusBadge(model)}
                </div>

                {/* Platform-filtered Spec Table (shows only current platform hardware advice) */}
                <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-[11px]">
                  <dt className="text-text-muted">{t('voiceAsr.fields.whoFor')}</dt>
                  <dd className="text-text-primary">
                    {t(`voiceAsr.models.${id}.whoFor`, { defaultValue: spec.whoFor })}
                  </dd>

                  <dt className="text-text-muted">{t('voiceAsr.fields.downloadSize')}</dt>
                  <dd className="font-mono text-text-primary">
                    {t(`voiceAsr.models.${id}.downloadSize`, { defaultValue: spec.downloadSizeLabel })}
                  </dd>

                  {(model.localBytes > 0 || model.partialBytes > 0) && (
                    <>
                      <dt className="text-text-muted">{t('voiceAsr.fields.currentUsage')}</dt>
                      <dd className="font-mono text-text-secondary">
                        {model.localBytes > 0
                          ? formatBytes(model.localBytes)
                          : t('voiceAsr.storage.incompleteBytes', {
                              defaultValue: '未完成 {{size}}',
                              size: formatBytes(model.partialBytes),
                            })}
                      </dd>
                    </>
                  )}

                  <dt className="text-text-muted">{t('voiceAsr.fields.recommendedFreeStorage')}</dt>
                  <dd className="text-text-secondary">
                    {t(`voiceAsr.models.${id}.recommendedFreeStorage`, {
                      defaultValue: spec.recommendedFreeStorageLabel,
                    })}
                  </dd>

                  {isAndroid ? (
                    <>
                      <dt className="text-text-muted">{t('voiceAsr.fields.androidSpec')}</dt>
                      <dd className="text-text-secondary">
                        {t(`voiceAsr.models.${id}.androidSpec`, { defaultValue: spec.androidSpec })}
                      </dd>
                    </>
                  ) : (
                    <>
                      <dt className="text-text-muted">{t('voiceAsr.fields.windowsSpec')}</dt>
                      <dd className="text-text-secondary">
                        {t(`voiceAsr.models.${id}.windowsSpec`, { defaultValue: spec.windowsSpec })}
                      </dd>
                    </>
                  )}

                  <dt className="text-text-muted">{t('voiceAsr.fields.recommendedAvailRam')}</dt>
                  <dd className="text-text-secondary">
                    {t(`voiceAsr.models.${id}.recommendedAvailRam`, {
                      defaultValue: spec.recommendedFreeMemoryLabel,
                    })}
                  </dd>

                  <dt className="text-text-muted">{t('voiceAsr.fields.usageTip')}</dt>
                  <dd className="text-text-primary">
                    {t(`voiceAsr.models.${id}.usageTip`, { defaultValue: spec.usageTip })}
                  </dd>
                </dl>

                {/* Progress bar when downloading or paused */}
                {(isDownloading || isPaused || isVerifying) && (
                  <div className="space-y-1 rounded-xl border border-border bg-bg-primary/70 p-2.5">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-text-secondary">
                        {isVerifying
                          ? t('voiceAsr.progress.verifyingSha', '正在校验 SHA-256 与试加载…')
                          : isPaused
                            ? t('voiceAsr.progress.pausedBytes', {
                                defaultValue: '已暂停 · {{done}} / {{total}}',
                                done: formatBytes(downloadedBytes),
                                total: formatBytes(totalBytes),
                              })
                            : `${formatBytes(downloadedBytes)} / ${formatBytes(totalBytes)}`}
                      </span>
                      <span className="font-mono text-text-muted">
                        {pct}%
                        {ev && ev.speedBytesPerSec > 0 && isDownloading
                          ? ` · ${formatBytes(ev.speedBytesPerSec)}/s`
                          : ''}
                      </span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-border">
                      <div
                        className="h-full rounded-full bg-accent transition-all duration-200"
                        style={{ width: `${Math.max(2, pct)}%` }}
                      />
                    </div>
                  </div>
                )}

                {/* Insufficient storage notice */}
                {missingBytes && missingBytes > 0 && (
                  <div
                    role="alert"
                    className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-2.5 py-2 text-[11px] text-rose-700 dark:text-rose-300"
                  >
                    <strong>{t('voiceAsr.storage.insufficientTitle')}：</strong>
                    {t('voiceAsr.storage.insufficientDetail', {
                      missing: formatBytes(missingBytes),
                    })}
                  </div>
                )}

                {/* Last error */}
                {model.lastError && !missingBytes && (
                  <div
                    role="alert"
                    className="rounded-xl border border-rose-500/35 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-700 dark:text-rose-300"
                  >
                    {model.lastError}
                  </div>
                )}

                {/* Saved benchmark summary */}
                {savedBench && (
                  <div className="rounded-xl border border-border/70 bg-bg-primary/60 px-2.5 py-1.5 text-[11px] text-text-secondary">
                    {t('voiceAsr.selfTest.savedSummary', {
                      defaultValue: '本机试转记录：加载 {{load}} · 转写 {{transcribe}} · 音频 {{audio}}',
                      load: formatDurationMs(savedBench.loadTimeMs),
                      transcribe: formatDurationMs(savedBench.transcribeTimeMs),
                      audio: formatDurationMs(savedBench.audioDurationMs),
                    })}
                  </div>
                )}
              </div>

              {/* Action Buttons (single primary Download & Enable button; offline import lives in Advanced) */}
              <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-border/70 pt-3">
                {!model.installed && !isDownloading && !isPaused && !isVerifying && (
                  <>
                    <button
                      type="button"
                      data-testid={`voice-model-download-${id}`}
                      disabled={isBusy}
                      onClick={() => void handleDownload(id, true)}
                      className={settingsPrimaryButtonClass}
                    >
                      <Download size={13} />
                      <span>{t('voiceAsr.actions.downloadAndUse')}</span>
                    </button>
                    {model.partialBytes > 0 && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleCancelDownload(id)}
                        className={settingsSecondaryButtonClass}
                      >
                        <Trash2 size={13} />
                        <span>{t('voiceAsr.actions.cleanPartial', '清理未完成文件')}</span>
                      </button>
                    )}
                  </>
                )}

                {isDownloading && (
                  <>
                    <button
                      type="button"
                      onClick={() => void handlePauseDownload(id)}
                      className={settingsSecondaryButtonClass}
                    >
                      <Pause size={13} />
                      <span>{t('voiceAsr.actions.pause')}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleCancelDownload(id)}
                      className={settingsSecondaryButtonClass}
                    >
                      <span>{t('voiceAsr.actions.cancelDownload')}</span>
                    </button>
                  </>
                )}

                {isPaused && (
                  <>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleDownload(id, !status.activeModelId)}
                      className={settingsPrimaryButtonClass}
                    >
                      <Play size={13} />
                      <span>{t('voiceAsr.actions.resume')}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleCancelDownload(id)}
                      className={settingsSecondaryButtonClass}
                    >
                      <span>{t('voiceAsr.actions.cancelDownload')}</span>
                    </button>
                  </>
                )}

                {model.installed && (
                  <>
                    {model.active ? (
                      <button
                        type="button"
                        disabled
                        className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-3.5 py-2 text-xs font-semibold text-emerald-700 dark:text-emerald-300"
                      >
                        <CheckCircle2 size={13} />
                        <span>{t('voiceAsr.actions.inUse')}</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={isBusy || status.busy}
                        onClick={() => void handleSelectModel(id)}
                        className={settingsPrimaryButtonClass}
                      >
                        {isBusy ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
                        <span>{t('voiceAsr.actions.use')}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={isBusy || status.busy}
                      onClick={() => setPendingDeleteModel(model)}
                      className={settingsSecondaryButtonClass}
                    >
                      <Trash2 size={13} />
                      <span>{t('voiceAsr.actions.delete')}</span>
                    </button>
                  </>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Advanced Settings & Benchmark (default-collapsed to keep primary view clean) */}
      <div data-testid="voice-model-advanced-card">
        <SettingsCollapsibleCard
          title={t('voiceAsr.advanced.title')}
          subtitle={t('voiceAsr.advanced.subtitle')}
          defaultOpen={defaultAdvancedOpen}
        >
          {/* 1. Independent Download Source Configuration */}
          <div className="p-4 space-y-3" data-testid="voice-advanced-source-section">
            <div className="flex items-center gap-1.5 text-xs font-bold text-text-primary">
              <Globe size={14} className="text-accent" aria-hidden="true" />
              <span>{t('voiceAsr.source.title')}</span>
            </div>
            <p className="text-[11px] text-text-secondary">{t('voiceAsr.source.hint')}</p>
            <div className="flex flex-wrap gap-2">
              {(
                [
                  { id: 'huggingface', label: t('voiceAsr.source.official') },
                  { id: 'hf_mirror', label: t('voiceAsr.source.hfMirror') },
                  { id: 'custom', label: t('voiceAsr.source.custom') },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setSourceProvider(opt.id)}
                  className={`rounded-xl border px-3 py-1.5 text-xs font-medium transition ${
                    sourceProvider === opt.id
                      ? 'border-accent bg-accent/12 text-accent'
                      : 'border-border bg-bg-primary text-text-secondary hover:bg-bg-hover'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            {sourceProvider === 'custom' && (
              <input
                type="url"
                value={customBaseUrl}
                onChange={(e) => setCustomBaseUrl(e.target.value)}
                placeholder={t('voiceAsr.source.customPlaceholder')}
                className={settingsInputClass}
              />
            )}
            <div className="flex items-center justify-end">
              <button
                type="button"
                disabled={savingSource}
                onClick={() => void handleSaveSource()}
                className={settingsSecondaryButtonClass}
              >
                {savingSource && <Loader2 size={13} className="animate-spin" />}
                <span>{t('voiceAsr.source.saveSource')}</span>
              </button>
            </div>
          </div>

          {/* 2. Offline Local Model Import */}
          <div className="p-4 space-y-3" data-testid="voice-advanced-import-section">
            <div className="flex items-center gap-1.5 text-xs font-bold text-text-primary">
              <FolderOpen size={14} className="text-accent" aria-hidden="true" />
              <span>{t('voiceAsr.advanced.importSectionTitle')}</span>
            </div>
            <p className="text-[11px] text-text-secondary">
              {t(
                'voiceAsr.import.hint',
                '导入后会执行精确字节数与 SHA-256 核验并试加载，校验失败会拒绝发布并保留原有状态。',
              )}
            </p>
            <div className="space-y-2">
              <select
                aria-label={t('voiceAsr.advanced.selectModelToImport')}
                value={importModelId}
                onChange={(e) => setImportModelId(e.target.value as VoiceModelId)}
                className={`${settingsSelectClass} w-full`}
              >
                {VOICE_MODEL_ORDER.map((id) => (
                  <option key={id} value={id}>
                    {t(`voiceAsr.models.${id}.title`, { defaultValue: VOICE_MODEL_SPECS[id].titleZh })}
                    {` (${VOICE_MODEL_SPECS[id].filename})`}
                  </option>
                ))}
              </select>
              <div className="flex flex-col gap-2 sm:flex-row">
                <input
                  type="text"
                  value={importPath}
                  onChange={(e) => setImportPath(e.target.value)}
                  placeholder={t('voiceAsr.import.pathPlaceholder', '本地 .bin 模型文件路径…')}
                  className={settingsInputClass}
                />
                <button
                  type="button"
                  onClick={() => void handlePickOfflineFile()}
                  className={settingsSecondaryButtonClass}
                >
                  <FolderOpen size={13} />
                  <span>{t('voiceAsr.import.browseFile', '浏览文件')}</span>
                </button>
              </div>
              <label className="flex cursor-pointer items-center gap-2 text-xs text-text-secondary">
                <CheckboxInput
                  checked={importActivate}
                  onChange={(e) => setImportActivate(e.target.checked)}
                />
                <span>{t('voiceAsr.import.activateAfterImport', '导入并通过试加载后立即启用此模型')}</span>
              </label>
              <div className="flex items-center justify-end">
                <button
                  type="button"
                  disabled={importing || !importPath.trim()}
                  onClick={() => void handleImportOffline()}
                  className={settingsPrimaryButtonClass}
                >
                  {importing && <Loader2 size={13} className="animate-spin" />}
                  <span>{t('voiceAsr.import.verifyAndImport', '校验并导入')}</span>
                </button>
              </div>
            </div>
          </div>

          {/* 3. Local Self-Test (concise guide when embedded in Settings with no candidates) */}
          <div className="p-4 space-y-3" data-testid="voice-advanced-selftest-section">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-xs font-bold text-text-primary">{t('voiceAsr.selfTest.title')}</h4>
              <span className="text-[11px] text-text-muted">{t('voiceAsr.deviceSpecNotice')}</span>
            </div>

            {embedded && selfTestCandidates.length === 0 ? (
              <div
                data-testid="voice-selftest-embedded-guide"
                className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-border bg-bg-primary/70 px-3 py-2.5 text-xs text-text-secondary"
              >
                <span className="flex min-w-0 flex-1 items-center gap-2">
                  <Info size={14} className="shrink-0 text-accent" aria-hidden="true" />
                  <span className="break-words">{t('voiceAsr.selfTest.embeddedGuide')}</span>
                </span>
                {onOpenServantsWiki && (
                  <button
                    type="button"
                    data-testid="voice-selftest-goto-wiki-btn"
                    onClick={onOpenServantsWiki}
                    className={settingsSecondaryButtonClass}
                  >
                    <span>{t('voiceAsr.selfTest.goToServantsWiki')}</span>
                  </button>
                )}
              </div>
            ) : selfTestCandidates.length === 0 ? (
              <p className="text-xs text-text-muted">{t('voiceAsr.selfTest.emptyAudio')}</p>
            ) : (
              <div className="space-y-3">
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <select
                    aria-label={t('voiceAsr.selfTest.selectLine')}
                    value={selectedCandidateIdx}
                    onChange={(e) => setSelectedCandidateIdx(Number(e.target.value))}
                    className={`${settingsSelectClass} w-full`}
                  >
                    {selfTestCandidates.map((cand, idx) => (
                      <option key={`${cand.svtId}:${cand.voiceKey}`} value={idx}>
                        {cand.label}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label={t('voiceAsr.selfTest.selectModel', '选择试转模型')}
                    value={selfTestModelId}
                    onChange={(e) => setSelfTestModelId(e.target.value as VoiceModelId)}
                    className={`${settingsSelectClass} w-full`}
                  >
                    {VOICE_MODEL_ORDER.map((id) => (
                      <option key={id} value={id} disabled={!modelsById[id].installed}>
                        {t(`voiceAsr.models.${id}.title`, { defaultValue: VOICE_MODEL_SPECS[id].titleZh })}
                        {modelsById[id].installed ? '' : ` (${t('voiceAsr.status.notInstalled')})`}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={selfTesting || installedModels.length === 0}
                    onClick={() => void handleRunSelfTest()}
                    className={settingsPrimaryButtonClass}
                  >
                    {selfTesting ? (
                      <Loader2 size={13} className="animate-spin" />
                    ) : (
                      <Play size={13} />
                    )}
                    <span>
                      {selfTesting ? t('voiceAsr.actions.selfTesting') : t('voiceAsr.actions.selfTest')}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={handleToggleSelfTestAudio}
                    className={settingsSecondaryButtonClass}
                  >
                    {playingTestAudio ? <Pause size={13} /> : <Volume2 size={13} />}
                    <span>
                      {playingTestAudio
                        ? t('voiceAsr.selfTest.stopAudio')
                        : t('voiceAsr.selfTest.playAudio')}
                    </span>
                  </button>
                </div>
              </div>
            )}

            {selfTestResult && (
              <div className="space-y-2 rounded-xl border border-border bg-bg-primary/80 p-3 text-xs">
                <div className="flex flex-wrap gap-3 text-[11px] text-text-secondary">
                  <span>
                    {t('voiceAsr.selfTest.loadTime')}：
                    <strong className="font-mono text-text-primary">
                      {formatDurationMs(selfTestResult.loadTimeMs)}
                    </strong>
                  </span>
                  <span>
                    {t('voiceAsr.selfTest.transcribeTime')}：
                    <strong className="font-mono text-text-primary">
                      {formatDurationMs(selfTestResult.transcribeTimeMs)}
                    </strong>
                  </span>
                  <span>
                    {t('voiceAsr.selfTest.audioDuration')}：
                    <strong className="font-mono text-text-primary">
                      {formatDurationMs(selfTestResult.audioDurationMs)}
                    </strong>
                  </span>
                </div>
                {selfTestResult.unreliable && (
                  <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-800 dark:text-amber-200">
                    {t('voiceAsr.selfTest.unreliableNotice')}
                  </div>
                )}
                <div className="rounded-lg border border-border/70 bg-bg-secondary px-3 py-2 text-text-primary whitespace-pre-line">
                  {selfTestResult.text || t('voiceAsr.line.emptyText', '（空文本）')}
                </div>
              </div>
            )}
          </div>

          {/* 4. Proper-noun Initial Prompt Setting (default enabled) */}
          <SettingsSwitchRow
            title={t('voiceAsr.line.promptShort')}
            subtitle={t('voiceAsr.advanced.promptOptionSubtitle')}
            checked={status.defaultUseInitialPrompt}
            disabled={savingPromptSetting}
            onChange={(checked) => void handleToggleDefaultPrompt(checked)}
          />

          {/* 5. Underlying Model Repository & Filename Details */}
          <div className="p-4 space-y-2" data-testid="voice-advanced-meta-section">
            <h4 className="text-xs font-bold text-text-primary">
              {t('voiceAsr.advanced.modelMetaTitle')}
            </h4>
            <div className="space-y-2">
              {VOICE_MODEL_ORDER.map((id) => {
                const spec = VOICE_MODEL_SPECS[id];
                const model = modelsById[id];
                return (
                  <div
                    key={id}
                    className="rounded-xl border border-border/70 bg-bg-primary/60 px-3 py-2 text-[11px] space-y-1"
                  >
                    <div className="font-semibold text-text-primary">
                      {t(`voiceAsr.models.${id}.title`, { defaultValue: spec.titleZh })}
                    </div>
                    <div className="truncate font-mono text-text-muted">
                      {t('voiceAsr.advanced.repoLabel')}: {model.sourceLabel || spec.repo}
                    </div>
                    <div className="truncate font-mono text-text-muted">
                      {t('voiceAsr.advanced.filenameLabel')}: {spec.filename}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </SettingsCollapsibleCard>
      </div>

      {/* Delete Confirmation Dialog */}
      <ConfirmDialog
        open={Boolean(pendingDeleteModel)}
        title={
          pendingDeleteModel
            ? t('voiceAsr.deleteConfirm.title', {
                name: t(`voiceAsr.models.${pendingDeleteModel.id}.title`, {
                  defaultValue: VOICE_MODEL_SPECS[pendingDeleteModel.id].titleZh,
                }),
              })
            : ''
        }
        message={
          pendingDeleteModel
            ? pendingDeleteModel.active
              ? t('voiceAsr.deleteConfirm.bodyActive')
              : t('voiceAsr.deleteConfirm.bodyInactive')
            : undefined
        }
        confirmText={t('voiceAsr.actions.confirm')}
        cancelText={t('voiceAsr.actions.cancel')}
        destructive
        onCancel={() => setPendingDeleteModel(null)}
        onConfirm={() => void handleConfirmDelete()}
      />
    </div>
  );
}
