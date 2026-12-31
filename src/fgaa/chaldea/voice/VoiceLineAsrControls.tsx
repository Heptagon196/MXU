import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import {
  AlertTriangle,
  Check,
  Columns2,
  Copy,
  Download,
  Edit3,
  ExternalLink,
  Info,
  Languages,
  Layers,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  Settings2,
  Sparkles,
  Square,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { CheckboxInput } from '@/components/FormControls';
import { SettingsCollapsibleCard, SettingsSwitchRow } from '@/components/settings/SettingsPrimitives';
import { ModalDialog, ModalFooter, ModalHeader } from '@/components/ui/Modal';
import type { LongTaskRecord } from '../../ai/types';
import {
  normalizeWikiAiTargetLang,
  type WikiServantLore,
  type WikiVoiceLine,
} from '../chaldeaDataStore';
import type { ResolvedTextField, ResolvedVoiceTranscript } from '../localization/types';
import {
  VOICE_MODEL_SPECS,
  type VoiceAsrStatus,
  type VoiceCaptionSourceKind,
  type VoiceModelId,
  type VoiceSourceProvenanceInfo,
  type VoiceTranscriptRecord,
  type VoiceZhSourceKind,
} from './types';
import { resolveVoiceAudioPlan, resolveVoiceLineDisplay } from './voiceBridge';
import { planVoiceBatch } from './voiceBatchRunner';

// ============================================================================
// 1. Top Bar for Servant Voice Tab
// ============================================================================

export interface VoiceAsrTopBarProps {
  status: VoiceAsrStatus;
  useInitialPrompt?: boolean;
  onToggleInitialPrompt?: (enabled: boolean) => void;
  onOpenModelPanel: () => void;
  onOpenBatchModal: () => void;
  onOpenCommunityDownload?: () => void;
  communityCoveredCount?: number;
  batchTask: LongTaskRecord | null;
  onPauseBatch: (taskId: string) => void;
  onResumeBatch: (taskId: string) => void;
  onCancelBatch: (taskId: string) => void;
  missingJpCount: number;
}

export function VoiceAsrTopBar({
  status,
  onOpenModelPanel,
  onOpenBatchModal,
  onOpenCommunityDownload,
  communityCoveredCount = 0,
  batchTask,
  onPauseBatch,
  onResumeBatch,
  onCancelBatch,
  missingJpCount,
}: VoiceAsrTopBarProps) {
  const { t } = useTranslation('fgaa');
  const activeSpec = status.activeModelId ? VOICE_MODEL_SPECS[status.activeModelId] : null;
  const hasAnyModelInstalled = status.models.some((m) => m.installed);
  const batchRunning = batchTask?.status === 'running' || batchTask?.status === 'pausing';
  const batchPaused = batchTask?.status === 'paused' || batchTask?.status === 'failed';

  return (
    <div className="border-b border-border bg-bg-tertiary/30 px-3.5 py-2.5 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="font-semibold text-text-secondary">{t('voiceAsr.modelBarLabel')}：</span>
          <button
            type="button"
            onClick={onOpenModelPanel}
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-semibold transition ${
              activeSpec
                ? 'border-emerald-500/40 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/20'
                : 'border-border bg-bg-primary text-text-secondary hover:border-accent/60 hover:text-accent'
            }`}
          >
            <Settings2 size={12} />
            <span>
              {activeSpec
                ? t(`voiceAsr.models.${activeSpec.id}.title`, { defaultValue: activeSpec.titleZh })
                : t('voiceAsr.modelNotEnabled')}
            </span>
          </button>
          <span className="text-[10px] text-text-muted hidden sm:inline">
            {t('voiceAsr.deviceSpecNotice')}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {onOpenCommunityDownload && (
            <button
              type="button"
              onClick={onOpenCommunityDownload}
              data-testid="voice-import-community-btn"
              className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-semibold transition ${
                !hasAnyModelInstalled
                  ? 'border-accent accent-action shadow-xs hover:opacity-95'
                  : 'border-teal-500/40 bg-teal-500/12 text-teal-700 dark:text-teal-300 hover:bg-teal-500/20'
              }`}
            >
              <Download size={12} />
              <span>
                {t('voiceAsr.line.importCommunityShortcut', '导入本从者语音转写 / 汉化')}
                {communityCoveredCount > 0 ? ` (${communityCoveredCount})` : ''}
              </span>
            </button>
          )}
          <button
            type="button"
            onClick={onOpenBatchModal}
            className="inline-flex items-center gap-1 rounded-full border border-accent/40 bg-accent/10 px-2.5 py-1 text-[11px] font-semibold text-accent hover:bg-accent/20 transition"
          >
            <Layers size={12} />
            <span>
              {t('voiceAsr.batch.button')}
              {missingJpCount > 0 ? ` (${missingJpCount})` : ''}
            </span>
          </button>
        </div>
      </div>

      {/* Concise Community Hint when Whisper model is not downloaded yet (single CTA stays in top row) */}
      {onOpenCommunityDownload && !hasAnyModelInstalled && missingJpCount > 0 && (
        <div
          data-testid="voice-import-community-hint"
          className="flex items-center gap-1.5 rounded-xl border border-accent/30 bg-accent/8 px-3 py-1.5 text-[11px] text-text-secondary"
        >
          <Info size={12} className="shrink-0 text-accent" aria-hidden="true" />
          <span>
            {t(
              'voiceAsr.line.importCommunityHintNoModel',
              '可先直接从社区下载他人已转写台词，无需下载本地 Whisper 模型',
            )}
          </span>
        </div>
      )}

      {/* Active / Paused Batch Progress Banner */}
      {batchTask && (batchRunning || batchPaused) && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-accent/30 bg-bg-primary/90 px-3 py-2 text-[11px]">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex items-center gap-1.5 font-medium text-text-primary">
              {batchRunning && <Loader2 size={12} className="animate-spin text-accent shrink-0" />}
              <span className="truncate">
                {t('voiceAsr.batch.progress', {
                  done: batchTask.completed ?? 0,
                  total: batchTask.total ?? 0,
                  status: batchTask.currentStep,
                })}
              </span>
            </div>
            {batchTask.total && batchTask.total > 0 && (
              <div className="h-1 w-full overflow-hidden rounded-full bg-border">
                <div
                  className="h-full rounded-full bg-accent transition-all duration-200"
                  style={{
                    width: `${Math.min(
                      100,
                      Math.round(((batchTask.completed ?? 0) / batchTask.total) * 100),
                    )}%`,
                  }}
                />
              </div>
            )}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {batchRunning ? (
              <button
                type="button"
                onClick={() => onPauseBatch(batchTask.taskId)}
                className="inline-flex items-center gap-1 rounded-lg border border-border bg-bg-secondary px-2 py-1 text-[11px] text-text-primary hover:bg-bg-hover"
              >
                <Pause size={11} />
                <span>{t('voiceAsr.batch.pause')}</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => onResumeBatch(batchTask.taskId)}
                className="inline-flex items-center gap-1 rounded-lg border border-accent/40 accent-action px-2 py-1 text-[11px] hover:opacity-90"
              >
                <Play size={11} />
                <span>{t('voiceAsr.batch.resume')}</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => onCancelBatch(batchTask.taskId)}
              className="inline-flex items-center gap-1 rounded-lg border border-border bg-bg-secondary px-2 py-1 text-[11px] text-text-secondary hover:text-rose-600"
            >
              <Square size={10} />
              <span>{t('voiceAsr.batch.cancel')}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// ============================================================================
// 2. Per-Line Voice Controls (Playback + ASR + Dual Compare + Revision + AI ZH)
// ============================================================================

export interface VoiceLineAsrControlsProps {
  line: WikiVoiceLine;
  lineName: string;
  transcript: VoiceTranscriptRecord | null;
  aiTranslatedZh: string | null;
  communityVoice?: ResolvedVoiceTranscript | null;
  resolvedZhField?: ResolvedTextField | null;
  manualZhText?: string | null;
  overlayEnabled?: boolean;
  voiceJpPriority?: 'community_proofread_first' | 'local_asr_first';
  status: VoiceAsrStatus;
  isPlaying: boolean;
  playingSegmentLabel?: string | null;
  isTranscribing: boolean;
  isTranslatingAi: boolean;
  onToggleAudio: (line: WikiVoiceLine) => void;
  onTranscribe: (
    line: WikiVoiceLine,
    options?: {
      modelId?: VoiceModelId;
      useInitialPrompt?: boolean;
      forceRetranscribe?: boolean;
    },
  ) => void;
  onSaveRevision: (line: WikiVoiceLine, revisedText: string, baseModelId?: VoiceModelId | null) => Promise<void>;
  onRestoreOriginal: (line: WikiVoiceLine, preferredModelId?: VoiceModelId | null) => Promise<void>;
  onTranslateAi: (line: WikiVoiceLine, japaneseText: string) => Promise<void>;
  onSaveManualZh?: (line: WikiVoiceLine, text: string | null) => Promise<void>;
}

function buildProvenanceTooltip(
  provenance: VoiceSourceProvenanceInfo | null | undefined,
  t: (key: string, defaultValue: string) => string,
): string | undefined {
  if (!provenance) return undefined;
  const parts: string[] = [];
  if (provenance.sourceLabel) {
    parts.push(`${t('voiceAsr.line.provenanceSource', '来源')}: ${provenance.sourceLabel}`);
  }
  if (provenance.author) {
    parts.push(`${t('voiceAsr.line.provenanceAuthor', '作者')}: ${provenance.author}`);
  }
  if (provenance.model) {
    parts.push(`${t('voiceAsr.line.provenanceModel', '模型')}: ${provenance.model}`);
  }
  if (provenance.updatedAt) {
    parts.push(`${t('voiceAsr.line.provenanceUpdatedAt', '更新')}: ${provenance.updatedAt.slice(0, 10)}`);
  }
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

function SourceTag({
  kind,
  provenance,
  isZh = false,
}: {
  kind: VoiceCaptionSourceKind | VoiceZhSourceKind;
  provenance?: VoiceSourceProvenanceInfo | null;
  isZh?: boolean;
}) {
  const { t } = useTranslation('fgaa');
  const [popoverOpen, setPopoverOpen] = useState(false);

  const meta = (() => {
    switch (kind) {
      case 'upstream':
        return {
          label: t('voiceAsr.line.sources.upstream'),
          cls: 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
        };
      case 'small':
        return {
          label: t('voiceAsr.line.sources.small'),
          cls: 'border-sky-500/35 bg-sky-500/12 text-sky-700 dark:text-sky-300',
        };
      case 'kotoba':
        return {
          label: t('voiceAsr.line.sources.kotoba'),
          cls: 'border-violet-500/35 bg-violet-500/12 text-violet-700 dark:text-violet-300',
        };
      case 'manual':
        return {
          label: t('voiceAsr.line.sources.manual'),
          cls: 'border-amber-500/35 bg-amber-500/12 text-amber-700 dark:text-amber-300',
        };
      case 'local_manual':
        return {
          label: t('voiceAsr.line.sources.localManual', '本机手改'),
          cls: 'border-amber-500/35 bg-amber-500/12 text-amber-700 dark:text-amber-300',
        };
      case 'ai':
        return {
          label: t('voiceAsr.line.sources.aiTranslation'),
          cls: 'border-indigo-500/35 bg-indigo-500/12 text-indigo-700 dark:text-indigo-300',
        };
      case 'community_proofread':
        return {
          label: isZh
            ? t('voiceAsr.line.sources.communityZhProofread', '社区人工汉化')
            : t('voiceAsr.line.sources.communityProofread', '社区校对'),
          cls: 'border-teal-500/40 bg-teal-500/12 text-teal-700 dark:text-teal-300',
        };
      case 'community_asr':
        return {
          label: t('voiceAsr.line.sources.communityAsr', '社区转写'),
          cls: 'border-cyan-500/40 bg-cyan-500/12 text-cyan-700 dark:text-cyan-300',
        };
      case 'community_ai':
        return {
          label: t('voiceAsr.line.sources.communityAi', '社区 AI 汉化'),
          cls: 'border-blue-500/40 bg-blue-500/12 text-blue-700 dark:text-blue-300',
        };
    }
  })();

  const tooltip = buildProvenanceTooltip(provenance, (k, d) => t(k, d));
  const hasPopoverDetails = Boolean(
    provenance &&
      (provenance.sourceLabel ||
        provenance.author ||
        provenance.model ||
        provenance.updatedAt ||
        provenance.originUrl),
  );

  if (!hasPopoverDetails) {
    return (
      <span
        title={tooltip}
        className={`inline-flex shrink-0 items-center rounded-md border px-1.5 py-0.5 text-[10px] font-semibold leading-none ${meta.cls}`}
      >
        {meta.label}
      </span>
    );
  }

  return (
    <span className="relative inline-flex shrink-0 items-center">
      <button
        type="button"
        title={tooltip}
        onClick={() => setPopoverOpen((v) => !v)}
        className={`inline-flex shrink-0 items-center gap-0.5 rounded-md border px-1.5 py-0.5 text-[10px] font-semibold leading-none hover:opacity-85 transition ${meta.cls}`}
      >
        <span>{meta.label}</span>
      </button>
      {popoverOpen && (
        <div
          className="mxu-overlay-surface absolute left-0 top-full z-30 mt-1 w-60 rounded-xl border border-border bg-bg-secondary p-2.5 text-[11px] text-text-primary shadow-xl space-y-1"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold truncate">{provenance!.sourceLabel}</span>
            <button
              type="button"
              aria-label={t('wiki.voiceModal.closeSourcePopoverAria')}
              onClick={() => setPopoverOpen(false)}
              className="text-text-muted hover:text-text-primary"
            >
              <X size={11} />
            </button>
          </div>
          {provenance!.author && (
            <div className="text-[10px] text-text-secondary">
              {t('voiceAsr.line.provenanceAuthor', '作者')}：{provenance!.author}
            </div>
          )}
          {provenance!.model && (
            <div className="text-[10px] text-text-secondary">
              {t('voiceAsr.line.provenanceModel', '模型')}：{provenance!.model}
            </div>
          )}
          {provenance!.updatedAt && (
            <div className="text-[10px] text-text-muted font-mono">
              {t('voiceAsr.line.provenanceUpdatedAt', '更新')}：{provenance!.updatedAt.slice(0, 19).replace('T', ' ')}
            </div>
          )}
          {provenance!.originUrl && (
            <a
              href={provenance!.originUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-[10px] font-medium text-accent hover:underline"
            >
              <ExternalLink size={10} />
              <span className="truncate">{provenance!.originUrl}</span>
            </a>
          )}
        </div>
      )}
    </span>
  );
}

export function VoiceLineAsrControls({
  line,
  lineName,
  transcript,
  aiTranslatedZh,
  communityVoice,
  resolvedZhField,
  manualZhText,
  overlayEnabled = true,
  voiceJpPriority = 'community_proofread_first',
  status,
  isPlaying,
  playingSegmentLabel,
  isTranscribing,
  isTranslatingAi,
  onToggleAudio,
  onTranscribe,
  onSaveRevision,
  onRestoreOriginal,
  onTranslateAi,
  onSaveManualZh,
}: VoiceLineAsrControlsProps) {
  const { t, i18n } = useTranslation('fgaa');
  const isJapaneseUi = normalizeWikiAiTargetLang(i18n.language) === 'ja-JP';
  const [editing, setEditing] = useState(false);
  const [draftText, setDraftText] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);
  const [editingZh, setEditingZh] = useState(false);
  const [draftZhText, setDraftZhText] = useState('');
  const [savingZhEdit, setSavingZhEdit] = useState(false);
  const [showCompare, setShowCompare] = useState(false);

  const audioPlan = useMemo(() => resolveVoiceAudioPlan(line), [line]);
  const resolved = useMemo(
    () =>
      resolveVoiceLineDisplay({
        line,
        transcript,
        aiTranslatedZh: isJapaneseUi ? null : aiTranslatedZh,
        activeModelId: status.activeModelId,
        communityVoice,
        resolvedZhField: isJapaneseUi ? null : resolvedZhField,
        manualZhText: isJapaneseUi ? null : manualZhText,
        voiceJpPriority,
        overlayEnabled,
      }),
    [
      line,
      transcript,
      isJapaneseUi,
      aiTranslatedZh,
      status.activeModelId,
      communityVoice,
      resolvedZhField,
      manualZhText,
      voiceJpPriority,
      overlayEnabled,
    ],
  );

  const otherModelId: VoiceModelId | null = useMemo(() => {
    const installedIds = status.models.filter((m) => m.installed).map((m) => m.id);
    if (installedIds.length === 0) return null;
    if (resolved.jpModelId === 'small' && installedIds.includes('kotoba')) return 'kotoba';
    if (resolved.jpModelId === 'kotoba' && installedIds.includes('small')) return 'small';
    return null;
  }, [status.models, resolved.jpModelId]);

  const handleCopy = async () => {
    const parts: string[] = [];
    if (resolved.displayJp) parts.push(resolved.displayJp);
    if (resolved.displayZh && resolved.displayZh !== resolved.displayJp) {
      parts.push(resolved.displayZh);
    }
    if (parts.length === 0) return;
    try {
      await navigator.clipboard.writeText(parts.join('\n'));
      toast.success(t('voiceAsr.line.copied'));
    } catch {
      toast.error(t('voiceAsr.line.copyFailed', '复制失败'));
    }
  };

  const handleStartEdit = (initialText?: string) => {
    setDraftText(initialText ?? resolved.displayJp ?? '');
    setEditing(true);
  };

  const handleSaveEdit = async () => {
    const trimmed = draftText.trim();
    if (!trimmed) return;
    setSavingEdit(true);
    try {
      await onSaveRevision(line, trimmed, resolved.jpModelId);
      setEditing(false);
    } finally {
      setSavingEdit(false);
    }
  };

  const handleSaveZhEdit = async () => {
    if (!onSaveManualZh) return;
    const trimmed = draftZhText.trim();
    if (!trimmed) return;
    setSavingZhEdit(true);
    try {
      await onSaveManualZh(line, trimmed);
      setEditingZh(false);
    } finally {
      setSavingZhEdit(false);
    }
  };

  return (
    <div className="space-y-2 p-3.5" data-testid={`voice-line-${line.key}`}>
      {/* Line Header & Audio Playback Button */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          <span className="text-xs font-semibold text-text-primary">{lineName}</span>
          {line.condHint && (
            <span className="shrink-0 rounded-md border border-violet-500/35 bg-violet-500/12 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-violet-700 dark:text-violet-300">
              {line.condHint}
            </span>
          )}
          {resolved.jpSourceKind && (
            <SourceTag kind={resolved.jpSourceKind} provenance={resolved.jpProvenance} />
          )}
          {resolved.audioShaMismatch && (
            <span
              title={t(
                'voiceAsr.line.audioShaMismatchHint',
                '社区转写所基于的音频摘要与本机已缓存音频不一致，仅供参考，建议试听核对。',
              )}
              className="inline-flex shrink-0 items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/12 px-1.5 py-0.5 text-[10px] font-medium leading-none text-amber-800 dark:text-amber-200"
            >
              <AlertTriangle size={10} />
              {t('voiceAsr.line.audioShaMismatch', '音频版本可能有差异')}
            </span>
          )}
          {resolved.unreliable && (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-md border border-amber-500/45 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-amber-800 dark:text-amber-200">
              <AlertTriangle size={10} />
              {t('voiceAsr.line.unreliableTag')}
            </span>
          )}
        </div>

        {!audioPlan.isEmptyTrack ? (
          <button
            type="button"
            onClick={() => onToggleAudio(line)}
            className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition ${
              isPlaying
                ? 'border-accent accent-action'
                : 'border-border bg-bg-primary text-text-secondary hover:border-accent/60 hover:text-accent'
            }`}
          >
            {isPlaying ? <Pause size={11} /> : <Volume2 size={11} />}
            <span>
              {isPlaying
                ? playingSegmentLabel || t('voiceAsr.line.stopAudio', '停止')
                : audioPlan.segments.length > 1
                  ? t('voiceAsr.line.playMultiSegment', { count: audioPlan.segments.length })
                  : t('voiceAsr.line.playVoice', '语音')}
            </span>
          </button>
        ) : (
          <span
            className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border/60 bg-bg-tertiary/40 px-2 py-0.5 text-[10px] text-text-muted"
            title={t('voiceAsr.line.emptyAudioTrack')}
          >
            <VolumeX size={10} />
            <span>{t('voiceAsr.line.noAudio', '无音频')}</span>
          </span>
        )}
      </div>

      {/* Unreliable Warning Banner */}
      {resolved.unreliable && !resolved.hasUpstreamJp && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-800 dark:text-amber-200">
          <div className="min-w-0 flex-1">
            <strong>{t('voiceAsr.line.unreliableTag')}：</strong>
            {t('voiceAsr.line.unreliableHint')}
            {resolved.unreliableReasons.length > 0 && (
              <span className="ml-1 font-mono text-[10px] opacity-80">
                ({resolved.unreliableReasons.join(', ')})
              </span>
            )}
          </div>
          {!audioPlan.isEmptyTrack && (
            <button
              type="button"
              disabled={isTranscribing}
              onClick={() =>
                onTranscribe(line, {
                  useInitialPrompt: false,
                  forceRetranscribe: true,
                })
              }
              className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-amber-600/40 bg-bg-primary px-2 py-1 text-[11px] font-semibold text-amber-800 dark:text-amber-200 hover:bg-amber-500/15"
            >
              <RotateCcw size={11} />
              <span>{t('voiceAsr.line.retryWithoutPrompt')}</span>
            </button>
          )}
        </div>
      )}

      {/* Japanese Caption Display or Editor */}
      {editing ? (
        <div className="space-y-2 rounded-xl border border-accent/40 bg-bg-primary p-2.5">
          <textarea
            value={draftText}
            onChange={(e) => setDraftText(e.target.value)}
            rows={3}
            className="w-full rounded-lg border border-border bg-bg-secondary px-2.5 py-2 text-xs text-text-primary focus:border-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          />
          <div className="flex items-center justify-between gap-2">
            <span className="text-[10px] text-text-muted">
              {t('voiceAsr.line.upstreamPreservedHint')}
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={savingEdit}
                onClick={() => setEditing(false)}
                className="rounded-lg border border-border bg-bg-secondary px-2.5 py-1 text-[11px] text-text-secondary"
              >
                {t('voiceAsr.line.cancelEdit')}
              </button>
              <button
                type="button"
                disabled={savingEdit || !draftText.trim()}
                onClick={() => void handleSaveEdit()}
                className="inline-flex items-center gap-1 rounded-lg accent-action px-2.5 py-1 text-[11px] font-medium"
              >
                {savingEdit && <Loader2 size={11} className="animate-spin" />}
                <span>{t('voiceAsr.line.saveEdit')}</span>
              </button>
            </div>
          </div>
        </div>
      ) : resolved.displayJp ? (
        <div className="rounded-xl bg-bg-primary/80 px-3 py-2 space-y-1">
          <div className="flex items-center gap-1.5 text-[10px] font-semibold text-text-muted">
            <span>{t('voiceAsr.line.jaLabel')}</span>
            {resolved.jpSourceKind && (
              <SourceTag kind={resolved.jpSourceKind} provenance={resolved.jpProvenance} />
            )}
          </div>
          <p className="text-xs leading-relaxed text-text-primary whitespace-pre-line">
            {resolved.displayJp}
          </p>
        </div>
      ) : !resolved.displayZh ? (
        <p className="text-[11px] text-text-muted">{t('voiceAsr.line.missingJpPlaceholder')}</p>
      ) : null}

      {/* Chinese Caption Display or Inline Manual Editor (Upstream CN prioritized over manual/community/AI) */}
      {editingZh ? (
        <div className="space-y-2 rounded-xl border border-accent/40 bg-bg-primary p-2.5">
          <textarea
            value={draftZhText}
            onChange={(e) => setDraftZhText(e.target.value)}
            rows={2}
            className="w-full rounded-lg border border-border bg-bg-secondary px-2.5 py-2 text-xs text-text-primary focus:border-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          />
          <div className="flex items-center justify-end gap-1.5">
            {resolved.zhSourceKind === 'local_manual' && onSaveManualZh && (
              <button
                type="button"
                disabled={savingZhEdit}
                onClick={() => {
                  setSavingZhEdit(true);
                  void onSaveManualZh(line, null)
                    .then(() => setEditingZh(false))
                    .finally(() => setSavingZhEdit(false));
                }}
                className="mr-auto rounded-lg border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-[11px] text-amber-800 dark:text-amber-200"
              >
                {t('voiceAsr.line.clearManualZh', '撤销手改')}
              </button>
            )}
            <button
              type="button"
              disabled={savingZhEdit}
              onClick={() => setEditingZh(false)}
              className="rounded-lg border border-border bg-bg-secondary px-2.5 py-1 text-[11px] text-text-secondary"
            >
              {t('voiceAsr.line.cancelEdit')}
            </button>
            <button
              type="button"
              disabled={savingZhEdit || !draftZhText.trim()}
              onClick={() => void handleSaveZhEdit()}
              className="inline-flex items-center gap-1 rounded-lg accent-action px-2.5 py-1 text-[11px] font-medium"
            >
              {savingZhEdit && <Loader2 size={11} className="animate-spin" />}
              <span>{t('voiceAsr.line.saveEdit')}</span>
            </button>
          </div>
        </div>
      ) : (
        resolved.displayZh &&
        resolved.displayZh !== resolved.displayJp && (
          <div className="rounded-xl border border-border/60 bg-bg-primary/60 px-3 py-2 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-semibold text-text-muted">
              <span>{t('voiceAsr.line.zhLabel')}</span>
              {resolved.zhSourceKind && (
                <SourceTag kind={resolved.zhSourceKind} provenance={resolved.zhProvenance} isZh />
              )}
              {resolved.zhStale && (
                <span className="inline-flex items-center gap-0.5 rounded-md border border-amber-500/40 bg-amber-500/12 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:text-amber-200">
                  <AlertTriangle size={9} />
                  {t('voiceAsr.line.staleZhBadge', '原文已更新，译文可能滞后')}
                </span>
              )}
              {onSaveManualZh && !resolved.upstreamCn && (
                <button
                  type="button"
                  onClick={() => {
                    setDraftZhText(resolved.displayZh ?? '');
                    setEditingZh(true);
                  }}
                  className="ml-auto inline-flex items-center gap-0.5 text-[10px] font-medium text-text-muted hover:text-accent"
                >
                  <Edit3 size={10} />
                  <span>{t('voiceAsr.line.editZh', '编辑中文')}</span>
                </button>
              )}
            </div>
            <p className="text-xs leading-relaxed text-text-primary whitespace-pre-line">
              {resolved.displayZh}
            </p>
          </div>
        )
      )}

      {/* Side-by-Side Comparison Drawer: Small vs Kotoba vs Community Transcript (§6.1 #3) */}
      {showCompare &&
        (resolved.smallResult || resolved.kotobaResult || resolved.communityTranscript) && (
          <div
            className={`grid grid-cols-1 gap-2 rounded-xl border border-border bg-bg-tertiary/25 p-2.5 ${
              resolved.communityTranscript ? 'sm:grid-cols-3' : 'sm:grid-cols-2'
            }`}
            data-testid={`voice-compare-drawer-${line.key}`}
          >
            {(
              [
                {
                  id: 'small' as const,
                  label: t('voiceAsr.models.small.title', {
                    defaultValue: VOICE_MODEL_SPECS.small.titleZh,
                  }),
                  res: resolved.smallResult,
                },
                {
                  id: 'kotoba' as const,
                  label: t('voiceAsr.models.kotoba.title', {
                    defaultValue: VOICE_MODEL_SPECS.kotoba.titleZh,
                  }),
                  res: resolved.kotobaResult,
                },
              ] as const
            ).map((item) => (
              <div
                key={item.id}
                className="rounded-lg border border-border bg-bg-primary/90 p-2.5 space-y-1.5 text-xs"
              >
                <div className="flex items-center justify-between gap-1.5">
                  <span className="font-semibold text-text-primary text-[11px]">{item.label}</span>
                  {item.res ? (
                    <button
                      type="button"
                      onClick={() => void onRestoreOriginal(line, item.id)}
                      className={`inline-flex items-center gap-0.5 rounded-md border px-1.5 py-0.5 text-[10px] font-medium ${
                        transcript?.preferredModelId === item.id && !resolved.hasManualRevision
                          ? 'border-accent bg-accent/15 text-accent'
                          : 'border-border bg-bg-secondary text-text-secondary hover:border-accent/50'
                      }`}
                    >
                      <Check size={10} />
                      <span>{t('voiceAsr.line.useThisResult', '选用此结果')}</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={isTranscribing || audioPlan.isEmptyTrack}
                      onClick={() =>
                        onTranscribe(line, { modelId: item.id, forceRetranscribe: false })
                      }
                      className="rounded-md border border-border bg-bg-secondary px-1.5 py-0.5 text-[10px] text-text-secondary hover:border-accent/50"
                    >
                      {t('voiceAsr.line.transcribeWithModel', '用此模型转写')}
                    </button>
                  )}
                </div>
                {item.res ? (
                  <>
                    <p className="text-[11px] leading-relaxed text-text-primary whitespace-pre-line">
                      {item.res.text || t('voiceAsr.line.emptyText', '（空文本）')}
                    </p>
                    <div className="flex flex-wrap gap-2 text-[10px] text-text-muted font-mono">
                      <span>{item.res.transcribeTimeMs} ms</span>
                      {item.res.unreliable && (
                        <span className="text-amber-600 dark:text-amber-300">
                          {t('voiceAsr.line.unreliableTag')}
                        </span>
                      )}
                    </div>
                  </>
                ) : (
                  <p className="text-[11px] text-text-muted">
                    {t('voiceAsr.line.noModelResultYet', '尚无此模型转写结果')}
                  </p>
                )}
              </div>
            ))}

            {/* 3rd Column: Community Transcript + 1-click "基于社区转写微调" */}
            {resolved.communityTranscript && (
              <div className="rounded-lg border border-teal-500/40 bg-teal-500/5 p-2.5 space-y-1.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span className="font-semibold text-teal-700 dark:text-teal-300 text-[11px]">
                    {t('voiceAsr.line.communityColumnTitle', '社区转写')}
                  </span>
                  <button
                    type="button"
                    onClick={() => handleStartEdit(resolved.communityTranscript!.textJp)}
                    className="inline-flex items-center gap-0.5 rounded-md border border-teal-500/45 bg-bg-primary px-1.5 py-0.5 text-[10px] font-medium text-teal-700 dark:text-teal-300 hover:bg-teal-500/15"
                  >
                    <Edit3 size={10} />
                    <span>{t('voiceAsr.line.refineFromCommunity', '基于社区转写微调')}</span>
                  </button>
                </div>
                <p className="text-[11px] leading-relaxed text-text-primary whitespace-pre-line">
                  {resolved.communityTranscript.textJp}
                </p>
                <div className="flex flex-wrap gap-1.5 text-[10px] text-text-muted">
                  <span>{resolved.communityTranscript.sourceLabel}</span>
                  {resolved.communityTranscript.author && (
                    <span>· {resolved.communityTranscript.author}</span>
                  )}
                  {resolved.communityTranscript.updatedAt && (
                    <span className="font-mono">
                      · {resolved.communityTranscript.updatedAt.slice(0, 10)}
                    </span>
                  )}
                </div>
                {resolved.communityTranscript.notes && (
                  <p className="text-[10px] text-text-secondary">
                    {resolved.communityTranscript.notes}
                  </p>
                )}
              </div>
            )}
          </div>
        )}

      {/* Action Toolbar */}
      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
        {/* Missing upstream JP: Fill Japanese button */}
        {!resolved.hasUpstreamJp && !audioPlan.isEmptyTrack && !resolved.displayJp && (
          <button
            type="button"
            disabled={isTranscribing}
            onClick={() => onTranscribe(line)}
            className="inline-flex items-center gap-1 rounded-lg border border-accent/40 bg-accent/12 px-2.5 py-1 text-[11px] font-semibold text-accent hover:bg-accent/20 transition"
          >
            {isTranscribing ? (
              <Loader2 size={11} className="animate-spin" />
            ) : (
              <Sparkles size={11} />
            )}
            <span>
              {isTranscribing ? t('voiceAsr.line.transcribing') : t('voiceAsr.line.fillJapanese')}
            </span>
          </button>
        )}

        {/* Re-transcribe when missing upstream JP and already has ASR result */}
        {!resolved.hasUpstreamJp && !audioPlan.isEmptyTrack && resolved.displayJp && (
          <button
            type="button"
            disabled={isTranscribing}
            onClick={() => onTranscribe(line, { forceRetranscribe: true })}
            className="inline-flex items-center gap-1 rounded-lg border border-border bg-bg-primary px-2 py-1 text-[11px] text-text-secondary hover:border-accent/50 hover:text-accent transition"
          >
            {isTranscribing ? (
              <Loader2 size={11} className="animate-spin" />
            ) : (
              <RotateCcw size={11} />
            )}
            <span>{t('voiceAsr.line.retranscribe')}</span>
          </button>
        )}

        {/* Dual-model + Community compare button */}
        {!resolved.hasUpstreamJp &&
          (resolved.hasComparableSources ||
            resolved.hasDualModelResults ||
            (resolved.displayJp && otherModelId)) && (
            <button
              type="button"
              onClick={() => setShowCompare((v) => !v)}
              className="inline-flex items-center gap-1 rounded-lg border border-border bg-bg-primary px-2 py-1 text-[11px] text-text-secondary hover:border-accent/50 hover:text-accent transition"
            >
              <Columns2 size={11} />
              <span>
                {showCompare
                  ? t('voiceAsr.line.hideCompare')
                  : resolved.communityTranscript
                    ? t('voiceAsr.line.compareSources', '对比转写')
                    : t('voiceAsr.line.compareModels')}
              </span>
            </button>
          )}

        {/* Manual edit revision (NEVER overwrites upstream JP) */}
        {!resolved.hasUpstreamJp && resolved.displayJp && !editing && (
          <button
            type="button"
            onClick={() => handleStartEdit()}
            className="inline-flex items-center gap-1 rounded-lg border border-border bg-bg-primary px-2 py-1 text-[11px] text-text-secondary hover:border-accent/50 hover:text-accent transition"
          >
            <Edit3 size={11} />
            <span>{t('voiceAsr.line.edit')}</span>
          </button>
        )}

        {/* Restore original ASR text */}
        {resolved.canRestoreOriginal && (
          <button
            type="button"
            onClick={() => void onRestoreOriginal(line)}
            className="inline-flex items-center gap-1 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2 py-1 text-[11px] text-amber-800 dark:text-amber-200 hover:bg-amber-500/20 transition"
          >
            <RotateCcw size={11} />
            <span>{t('voiceAsr.line.restoreOriginal')}</span>
          </button>
        )}

        {/* Explicit per-line AI translation when translation is missing (hidden in ja-JP native mode) */}
        {!isJapaneseUi && resolved.displayJp && !resolved.upstreamCn && (
          <button
            type="button"
            disabled={isTranslatingAi}
            onClick={() => void onTranslateAi(line, resolved.displayJp!)}
            className="inline-flex items-center gap-1 rounded-lg border border-indigo-500/35 bg-indigo-500/10 px-2 py-1 text-[11px] text-indigo-700 dark:text-indigo-300 hover:bg-indigo-500/20 transition"
          >
            {isTranslatingAi ? (
              <Loader2 size={11} className="animate-spin" />
            ) : (
              <Languages size={11} />
            )}
            <span>
              {isTranslatingAi
                ? t('voiceAsr.line.translatingAi')
                : resolved.zhSourceKind === 'ai'
                  ? t('voiceAsr.line.retranslateAi', '重新 AI 翻译')
                  : t('voiceAsr.line.translateAi')}
            </span>
          </button>
        )}

        {/* Copy */}
        {(resolved.displayJp || resolved.displayZh) && (
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="inline-flex items-center gap-1 rounded-lg border border-border bg-bg-primary px-2 py-1 text-[11px] text-text-secondary hover:border-accent/50 hover:text-accent transition"
          >
            <Copy size={11} />
            <span>{t('voiceAsr.line.copy')}</span>
          </button>
        )}
      </div>
    </div>
  );
}

// ============================================================================
// 3. Batch Preview Modal (Default Missing JP Only + LongTaskCenter Launch)
// ============================================================================

export interface VoiceBatchModalProps {
  servantName: string;
  lore: WikiServantLore;
  existingTranscripts: Record<string, VoiceTranscriptRecord>;
  communityVoiceKeys?: ReadonlySet<string> | readonly string[] | null;
  status: VoiceAsrStatus;
  useInitialPrompt?: boolean;
  onToggleInitialPrompt?: (enabled: boolean) => void;
  resumableTask: LongTaskRecord | null;
  onStartBatch: (selectedLineKeys: string[]) => void;
  onResumeBatch: (taskId: string) => void;
  onOpenModelPanel: () => void;
  onClose: () => void;
}

export function VoiceBatchModal({
  servantName,
  lore,
  existingTranscripts,
  communityVoiceKeys,
  status,
  useInitialPrompt = true,
  onToggleInitialPrompt,
  resumableTask,
  onStartBatch,
  onResumeBatch,
  onOpenModelPanel,
  onClose,
}: VoiceBatchModalProps) {
  const { t } = useTranslation('fgaa');
  const [includeCommunityCovered, setIncludeCommunityCovered] = useState(false);

  const plan = useMemo(
    () =>
      planVoiceBatch({
        lore,
        existingTranscripts,
        activeModelId: status.activeModelId,
        communityVoiceKeys,
        includeCommunityCovered,
      }),
    [lore, existingTranscripts, status.activeModelId, communityVoiceKeys, includeCommunityCovered],
  );

  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(
    () => new Set(plan.defaultSelectedKeys),
  );

  useEffect(() => {
    setSelectedKeys(new Set(plan.defaultSelectedKeys));
  }, [plan.defaultSelectedKeys]);

  const activeSpec = status.activeModelId ? VOICE_MODEL_SPECS[status.activeModelId] : null;

  const toggleKey = (key: string) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  return (
    <ModalDialog
      open
      onClose={onClose}
      ariaLabel={t('wiki.voiceModal.batchDialogAria')}
      mobileVariant="sheet"
      panelClassName="max-w-xl"
    >
      <ModalHeader
        icon={<Layers size={16} aria-hidden="true" />}
        title={`${t('voiceAsr.batch.title')} · ${servantName}`}
        subtitle={t('voiceAsr.batch.previewSummary', {
          missingCount: plan.missingJpItems.length,
          runnableCount: plan.runnableMissingJpItems.length,
          noAudioCount: plan.missingAudioItems.length,
        })}
        onClose={onClose}
        closeLabel={t('wiki.voiceModal.closeBatchModalAria')}
      />

      <div className="min-h-0 flex-1 overflow-y-auto p-4 space-y-3">
        {/* Resumable paused task notice */}
        {resumableTask && (resumableTask.status === 'paused' || resumableTask.status === 'failed') && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-accent/40 bg-accent/10 px-3 py-2.5 text-xs">
            <span className="text-text-primary">
              {t('voiceAsr.batch.resumeAvailable', {
                done: resumableTask.completed ?? 0,
                total: resumableTask.total ?? 0,
              })}
            </span>
            <button
              type="button"
              onClick={() => {
                onResumeBatch(resumableTask.taskId);
                onClose();
              }}
              className="inline-flex items-center gap-1 rounded-lg accent-action px-3 py-1.5 text-xs font-semibold"
            >
              <Play size={12} />
              <span>{t('voiceAsr.batch.resume')}</span>
            </button>
          </div>
        )}

          {/* Active model check */}
          {!activeSpec ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-800 dark:text-amber-200">
              <span>{t('voiceAsr.batch.noActiveModelHint', '尚未选择本地转写模型，请先下载或启用模型。')}</span>
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenModelPanel();
                }}
                className="rounded-lg border border-amber-600/40 bg-bg-primary px-2.5 py-1 text-xs font-semibold"
              >
                {t('voiceAsr.batch.selectModel', '选择模型')}
              </button>
            </div>
          ) : (
            <div className="rounded-xl border border-border bg-bg-primary/70 px-3 py-2 text-[11px] text-text-secondary space-y-1">
              <div className="font-semibold text-text-primary">
                {t('voiceAsr.batch.activeModel', {
                  model: t(`voiceAsr.models.${activeSpec.id}.title`, { defaultValue: activeSpec.titleZh }),
                })}
              </div>
              <p>{t('voiceAsr.batch.modelSwitchNotice')}</p>
            </div>
          )}

          {/* Community-Covered Skip Opt-in Checkbox (§6.1 #2) */}
          {plan.communitySkippedItems.length > 0 && (
            <label className="flex cursor-pointer items-center gap-2 rounded-xl border border-teal-500/35 bg-teal-500/8 px-3 py-2 text-[11px] text-text-primary select-none">
              <CheckboxInput
                checked={includeCommunityCovered}
                onChange={(e) => setIncludeCommunityCovered(e.target.checked)}
              />
              <span>
                {t(
                  'voiceAsr.batch.includeCommunityCovered',
                  '包含已有社区转写的条目（用于本机复核对比）',
                )}
                {' '}({plan.communitySkippedItems.length})
              </span>
            </label>
          )}

          {/* Advanced Batch Options (proper-noun initial prompt tucked away, default enabled) */}
          {onToggleInitialPrompt && (
            <div data-testid="voice-batch-advanced-options">
              <SettingsCollapsibleCard
                title={t('voiceAsr.batch.advancedOptions')}
                subtitle={
                  useInitialPrompt
                    ? t('voiceAsr.batch.advancedOptionsSubtitleOn')
                    : t('voiceAsr.batch.advancedOptionsSubtitleOff')
                }
                defaultOpen={false}
              >
                <SettingsSwitchRow
                  title={t('voiceAsr.line.promptShort')}
                  subtitle={t('voiceAsr.advanced.promptOptionSubtitle')}
                  checked={useInitialPrompt}
                  onChange={onToggleInitialPrompt}
                />
              </SettingsCollapsibleCard>
            </div>
          )}

          {/* Quick Selection Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <div className="flex flex-wrap gap-1.5">
              <button
                type="button"
                onClick={() => setSelectedKeys(new Set(plan.defaultSelectedKeys))}
                className="rounded-lg border border-border bg-bg-primary px-2 py-1 text-text-secondary hover:border-accent/50"
              >
                {t('voiceAsr.batch.selectMissingOnly')}
              </button>
              <button
                type="button"
                onClick={() =>
                  setSelectedKeys(
                    new Set(plan.runnableMissingJpItems.map((item) => item.line.key)),
                  )
                }
                className="rounded-lg border border-border bg-bg-primary px-2 py-1 text-text-secondary hover:border-accent/50"
              >
                {t('voiceAsr.batch.selectAllMissingJp', {
                  defaultValue: '全选缺失日文 ({{count}})',
                  count: plan.runnableMissingJpItems.length,
                })}
              </button>
              <button
                type="button"
                onClick={() => setSelectedKeys(new Set())}
                className="rounded-lg border border-border bg-bg-primary px-2 py-1 text-text-secondary hover:border-accent/50"
              >
                {t('voiceAsr.batch.clearSelection')}
              </button>
            </div>
            <span className="font-semibold text-accent">
              {t('voiceAsr.batch.selectedCount', { count: selectedKeys.size })}
            </span>
          </div>

          {/* Missing JP Lines Preview List */}
          {plan.missingJpItems.length === 0 ? (
            <div className="rounded-xl border border-border bg-bg-primary p-4 text-center text-xs text-text-muted">
              {t('voiceAsr.batch.allHaveUpstreamJp', '当前从者所有语音均已有上游日文字幕，无需批量补全。')}
            </div>
          ) : (
            <div className="divide-y divide-border/70 rounded-xl border border-border bg-bg-primary overflow-hidden">
              {plan.missingJpItems.map((item) => {
                const disabled = !item.hasAudio;
                const checked = selectedKeys.has(item.line.key);
                return (
                  <label
                    key={item.line.key}
                    className={`flex items-center justify-between gap-2 px-3 py-2 text-xs ${
                      disabled ? 'opacity-55 cursor-not-allowed' : 'cursor-pointer hover:bg-bg-hover'
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <CheckboxInput
                        disabled={disabled}
                        checked={checked}
                        onChange={() => toggleKey(item.line.key)}
                      />
                      <span className="truncate text-text-primary">{item.line.name}</span>
                      <span className="shrink-0 text-[10px] text-text-muted">
                        [{item.groupLabel}]
                      </span>
                    </div>
                    <div className="shrink-0 text-[10px]">
                      {!item.hasAudio ? (
                        <span className="text-rose-600 dark:text-rose-400">
                          {t('voiceAsr.batch.statusMissingAudio', '缺失音频')}
                        </span>
                      ) : item.hasAnyCachedTranscript ? (
                        <span className="text-emerald-600 dark:text-emerald-400">
                          {t('voiceAsr.batch.statusCachedSkip', '已缓存（默认跳过）')}
                        </span>
                      ) : item.hasCommunityTranscript ? (
                        <span className="text-teal-600 dark:text-teal-400">
                          {t('voiceAsr.batch.statusCommunitySkip', '已有社区转写（默认跳过）')}
                        </span>
                      ) : (
                        <span className="text-text-muted">
                          {t('voiceAsr.batch.statusPending', '待补全')}
                        </span>
                      )}
                    </div>
                  </label>
                );
              })}
            </div>
          )}
        </div>

        <ModalFooter>
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl border border-border bg-bg-primary px-3.5 py-2 text-xs font-medium text-text-secondary hover:bg-bg-hover"
          >
            {t('voiceAsr.actions.cancel')}
          </button>
          <button
            type="button"
            disabled={!activeSpec || selectedKeys.size === 0}
            onClick={() => {
              onStartBatch([...selectedKeys]);
              onClose();
            }}
            className="inline-flex items-center gap-1.5 rounded-xl accent-action px-4 py-2 text-xs font-semibold hover:opacity-95 disabled:opacity-50"
          >
            <Layers size={13} />
            <span>{t('voiceAsr.batch.start')}</span>
          </button>
        </ModalFooter>
    </ModalDialog>
  );
}
