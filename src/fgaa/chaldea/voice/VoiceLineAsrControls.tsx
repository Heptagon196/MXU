import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import {
  AlertTriangle,
  Check,
  Columns2,
  Copy,
  Edit3,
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
import type { LongTaskRecord } from '../../ai/types';
import type { WikiServantLore, WikiVoiceLine } from '../chaldeaDataStore';
import {
  VOICE_MODEL_SPECS,
  type VoiceAsrStatus,
  type VoiceCaptionSourceKind,
  type VoiceModelId,
  type VoiceTranscriptRecord,
} from './types';
import { resolveVoiceAudioPlan, resolveVoiceLineDisplay } from './voiceBridge';
import { planVoiceBatch } from './voiceBatchRunner';

// ============================================================================
// 1. Top Bar for Servant Voice Tab
// ============================================================================

export interface VoiceAsrTopBarProps {
  status: VoiceAsrStatus;
  useInitialPrompt: boolean;
  onToggleInitialPrompt: (enabled: boolean) => void;
  onOpenModelPanel: () => void;
  onOpenBatchModal: () => void;
  batchTask: LongTaskRecord | null;
  onPauseBatch: (taskId: string) => void;
  onResumeBatch: (taskId: string) => void;
  onCancelBatch: (taskId: string) => void;
  missingJpCount: number;
}

export function VoiceAsrTopBar({
  status,
  useInitialPrompt,
  onToggleInitialPrompt,
  onOpenModelPanel,
  onOpenBatchModal,
  batchTask,
  onPauseBatch,
  onResumeBatch,
  onCancelBatch,
  missingJpCount,
}: VoiceAsrTopBarProps) {
  const { t } = useTranslation('fgaa');
  const activeSpec = status.activeModelId ? VOICE_MODEL_SPECS[status.activeModelId] : null;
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
            <span>{activeSpec ? activeSpec.titleZh : t('voiceAsr.modelNotEnabled')}</span>
          </button>
          <span className="text-[10px] text-text-muted hidden sm:inline">
            {t('voiceAsr.deviceSpecNotice')}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-text-secondary select-none">
            <input
              type="checkbox"
              checked={useInitialPrompt}
              onChange={(e) => onToggleInitialPrompt(e.target.checked)}
              className="rounded border-border"
            />
            <span>专有名词提示词</span>
          </label>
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
                className="inline-flex items-center gap-1 rounded-lg border border-accent/40 bg-accent text-white px-2 py-1 text-[11px] hover:opacity-90"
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
}

function SourceTag({ kind }: { kind: VoiceCaptionSourceKind | 'ai' }) {
  const { t } = useTranslation('fgaa');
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
      case 'ai':
        return {
          label: t('voiceAsr.line.sources.aiTranslation'),
          cls: 'border-indigo-500/35 bg-indigo-500/12 text-indigo-700 dark:text-indigo-300',
        };
    }
  })();

  return (
    <span
      className={`inline-flex shrink-0 items-center rounded-md border px-1.5 py-0.5 text-[10px] font-semibold leading-none ${meta.cls}`}
    >
      {meta.label}
    </span>
  );
}

export function VoiceLineAsrControls({
  line,
  lineName,
  transcript,
  aiTranslatedZh,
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
}: VoiceLineAsrControlsProps) {
  const { t } = useTranslation('fgaa');
  const [editing, setEditing] = useState(false);
  const [draftText, setDraftText] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);
  const [showCompare, setShowCompare] = useState(false);

  const audioPlan = useMemo(() => resolveVoiceAudioPlan(line), [line]);
  const resolved = useMemo(
    () =>
      resolveVoiceLineDisplay({
        line,
        transcript,
        aiTranslatedZh,
        activeModelId: status.activeModelId,
      }),
    [line, transcript, aiTranslatedZh, status.activeModelId],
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
      toast.error('复制失败');
    }
  };

  const handleStartEdit = () => {
    setDraftText(resolved.displayJp ?? '');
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
          {resolved.jpSourceKind && <SourceTag kind={resolved.jpSourceKind} />}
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
                ? 'border-accent bg-accent text-white'
                : 'border-border bg-bg-primary text-text-secondary hover:border-accent/60 hover:text-accent'
            }`}
          >
            {isPlaying ? <Pause size={11} /> : <Volume2 size={11} />}
            <span>
              {isPlaying
                ? playingSegmentLabel || '停止'
                : audioPlan.segments.length > 1
                  ? t('voiceAsr.line.playMultiSegment', { count: audioPlan.segments.length })
                  : '语音'}
            </span>
          </button>
        ) : (
          <span
            className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border/60 bg-bg-tertiary/40 px-2 py-0.5 text-[10px] text-text-muted"
            title={t('voiceAsr.line.emptyAudioTrack')}
          >
            <VolumeX size={10} />
            <span>无音频</span>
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
            className="w-full rounded-lg border border-border bg-bg-secondary px-2.5 py-2 text-xs text-text-primary focus:border-accent focus:outline-none"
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
                className="inline-flex items-center gap-1 rounded-lg bg-accent px-2.5 py-1 text-[11px] font-medium text-white"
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
            {resolved.jpSourceKind && <SourceTag kind={resolved.jpSourceKind} />}
          </div>
          <p className="text-xs leading-relaxed text-text-primary whitespace-pre-line">
            {resolved.displayJp}
          </p>
        </div>
      ) : !resolved.displayZh ? (
        <p className="text-[11px] text-text-muted">{t('voiceAsr.line.missingJpPlaceholder')}</p>
      ) : null}

      {/* Chinese Caption Display (Upstream CN prioritized over AI translation) */}
      {resolved.displayZh && resolved.displayZh !== resolved.displayJp && (
        <div className="rounded-xl border border-border/60 bg-bg-primary/60 px-3 py-2 space-y-1">
          <div className="flex items-center gap-1.5 text-[10px] font-semibold text-text-muted">
            <span>{t('voiceAsr.line.zhLabel')}</span>
            {resolved.zhSourceKind && <SourceTag kind={resolved.zhSourceKind} />}
          </div>
          <p className="text-xs leading-relaxed text-text-primary whitespace-pre-line">
            {resolved.displayZh}
          </p>
        </div>
      )}

      {/* Dual-Model Side-by-Side Comparison Panel */}
      {showCompare && (resolved.smallResult || resolved.kotobaResult) && (
        <div className="grid grid-cols-1 gap-2 rounded-xl border border-border bg-bg-tertiary/25 p-2.5 sm:grid-cols-2">
          {(
            [
              { id: 'small' as const, label: VOICE_MODEL_SPECS.small.titleZh, res: resolved.smallResult },
              { id: 'kotoba' as const, label: VOICE_MODEL_SPECS.kotoba.titleZh, res: resolved.kotobaResult },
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
                    <span>选用此结果</span>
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
                    用此模型转写
                  </button>
                )}
              </div>
              {item.res ? (
                <>
                  <p className="text-[11px] leading-relaxed text-text-primary whitespace-pre-line">
                    {item.res.text || '（空文本）'}
                  </p>
                  <div className="flex flex-wrap gap-2 text-[10px] text-text-muted font-mono">
                    <span>{item.res.transcribeTimeMs} ms</span>
                    {item.res.unreliable && (
                      <span className="text-amber-600 dark:text-amber-300">未可靠识别</span>
                    )}
                  </div>
                </>
              ) : (
                <p className="text-[11px] text-text-muted">尚无此模型转写结果</p>
              )}
            </div>
          ))}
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

        {/* Dual-model compare button */}
        {!resolved.hasUpstreamJp && (resolved.hasDualModelResults || (resolved.displayJp && otherModelId)) && (
          <button
            type="button"
            onClick={() => setShowCompare((v) => !v)}
            className="inline-flex items-center gap-1 rounded-lg border border-border bg-bg-primary px-2 py-1 text-[11px] text-text-secondary hover:border-accent/50 hover:text-accent transition"
          >
            <Columns2 size={11} />
            <span>
              {showCompare ? t('voiceAsr.line.hideCompare') : t('voiceAsr.line.compareModels')}
            </span>
          </button>
        )}

        {/* Manual edit revision (NEVER overwrites upstream JP) */}
        {!resolved.hasUpstreamJp && resolved.displayJp && !editing && (
          <button
            type="button"
            onClick={handleStartEdit}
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

        {/* Explicit per-line AI translation to Chinese when Chinese is missing */}
        {resolved.displayJp && !resolved.upstreamCn && (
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
                  ? '重新 AI 翻译'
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
  status: VoiceAsrStatus;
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
  status,
  resumableTask,
  onStartBatch,
  onResumeBatch,
  onOpenModelPanel,
  onClose,
}: VoiceBatchModalProps) {
  const { t } = useTranslation('fgaa');
  const plan = useMemo(
    () =>
      planVoiceBatch({
        lore,
        existingTranscripts,
        activeModelId: status.activeModelId,
      }),
    [lore, existingTranscripts, status.activeModelId],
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
    <div
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-[1650] flex items-center justify-center bg-black/65 p-4 backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[85vh] w-full max-w-xl flex-col rounded-2xl border border-border bg-bg-secondary shadow-2xl overflow-hidden"
      >
        <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div>
            <h3 className="text-sm font-bold text-text-primary">
              {t('voiceAsr.batch.title')} · {servantName}
            </h3>
            <p className="text-[11px] text-text-secondary">
              {t('voiceAsr.batch.previewSummary', {
                missingCount: plan.missingJpItems.length,
                runnableCount: plan.runnableMissingJpItems.length,
                noAudioCount: plan.missingAudioItems.length,
              })}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-text-muted hover:bg-bg-hover hover:text-text-primary"
          >
            <X size={16} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-3">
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
                className="inline-flex items-center gap-1 rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-white"
              >
                <Play size={12} />
                <span>{t('voiceAsr.batch.resume')}</span>
              </button>
            </div>
          )}

          {/* Active model check */}
          {!activeSpec ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-800 dark:text-amber-200">
              <span>尚未选择本地转写模型，请先下载或启用模型。</span>
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenModelPanel();
                }}
                className="rounded-lg border border-amber-600/40 bg-bg-primary px-2.5 py-1 text-xs font-semibold"
              >
                选择模型
              </button>
            </div>
          ) : (
            <div className="rounded-xl border border-border bg-bg-primary/70 px-3 py-2 text-[11px] text-text-secondary space-y-1">
              <div className="font-semibold text-text-primary">
                {t('voiceAsr.batch.activeModel', { model: activeSpec.titleZh })}
              </div>
              <p>{t('voiceAsr.batch.modelSwitchNotice')}</p>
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
                全选缺失日文 ({plan.runnableMissingJpItems.length})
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
              当前从者所有语音均已有上游日文字幕，无需批量补全。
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
                      <input
                        type="checkbox"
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
                        <span className="text-rose-600 dark:text-rose-400">缺失音频</span>
                      ) : item.hasAnyCachedTranscript ? (
                        <span className="text-emerald-600 dark:text-emerald-400">已缓存（默认跳过）</span>
                      ) : (
                        <span className="text-text-muted">待补全</span>
                      )}
                    </div>
                  </label>
                );
              })}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-border px-4 py-3">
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
            className="inline-flex items-center gap-1.5 rounded-xl bg-accent px-4 py-2 text-xs font-semibold text-white hover:opacity-95 disabled:opacity-50"
          >
            <Layers size={13} />
            <span>{t('voiceAsr.batch.start')}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
