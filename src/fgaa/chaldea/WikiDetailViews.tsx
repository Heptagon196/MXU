import {
  createContext,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import i18n from 'i18next';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import {
  AlertTriangle,
  ArrowLeft,
  BookOpen,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Download,
  Edit3,
  ExternalLink,
  Globe,
  Info,
  Languages,
  ListTree,
  Loader2,
  Package,
  RefreshCw,
  Share2,
  Sparkles,
  Swords,
  X,
} from 'lucide-react';
import { ModalDialog, ModalPortal, useModalFocusTrap } from '@/components/ui/Modal';
import { FgoAssetImage } from '../FgoAssetImage';
import {
  buildCeAdaptationPrompt,
  buildItemFarmingPrompt,
  buildServantGrowthPlanPrompt,
  buildServantTeamAdvicePrompt,
} from '../ai/aiContextPrompts';
import { sharedLongTaskCenter } from '../ai/longTaskCenterSingleton';
import type { LongTaskRecord } from '../ai/types';
import {
  useShellNavigationStore,
  type MobileSubHeaderMenu,
  type MobileSubHeaderMenuGroup,
  type MobileSubHeaderTocAction,
} from '../shellNavigationStore';
import {
  buildServantTocGroups,
  computeActiveTocAnchor,
  ServantTocDesktopPopover,
  ServantTocMobileSheet,
  ServantTocRail,
  type ServantDetailTab,
  type ServantTocItem,
} from './ServantDetailToc';
import {
  deleteAiTranslation,
  fetchAiTranslation,
  fetchCeDetail,
  fetchCommandCodeDetail,
  fetchItemDetail,
  fetchMysticCodeDetail,
  fetchServantDetail,
  fetchServantLore,
  normalizeWikiAiTargetLang,
  setAiTranslationEnabled,
  useChaldeaDataStore,
  type MaterialAmount,
  type SkillEffectRow,
  type SkillSelectOptionInfo,
  type SkillUnlockCondition,
  type TraitExprNode,
  type TriggerMeta,
  type UpgradeStageCost,
  type WikiAiTranslationRecord,
  type WikiBattlePoint,
  type WikiBattlePointPhase,
  type WikiCeDetail,
  type WikiCommandCodeDetail,
  type WikiExtraPassiveEntry,
  type WikiItemDetail,
  type WikiMysticCodeDetail,
  type WikiNpDetail,
  type WikiNpGainRates,
  type WikiServantDetail,
  type WikiServantLore,
  type WikiSkillDetail,
  type WikiTraitLink,
  type WikiTranslationKind,
  type WikiVoiceLine,
} from './chaldeaDataStore';
import {
  findConditionTraitLink,
  splitInlineTraitLink,
} from './wikiTraitExpr';
import {
  type VoiceAsrStatus,
  type VoiceModelId,
  type VoiceSelfTestCandidate,
  type VoiceTranscriptRecord,
} from './voice/types';
import {
  buildLocalInitialPrompt,
  createDefaultVoiceAsrStatus,
  getVoiceBridge,
  MultiSegmentAudioPlayer,
  resolveVoiceAudioPlan,
  translateSingleVoiceLineWithAi,
  VoiceAiNotConfiguredError,
} from './voice/voiceBridge';
import {
  bindServantVoiceBatchTask,
  findServantVoiceBatchTask,
  getSharedVoiceBatchRunner,
  planVoiceBatch,
} from './voice/voiceBatchRunner';
const LazyVoiceModelPanel = lazy(() =>
  import('./voice/VoiceModelPanel').then((m) => ({ default: m.VoiceModelPanel })),
);
import {
  VoiceAsrTopBar,
  VoiceBatchModal,
  VoiceLineAsrControls,
} from './voice/VoiceLineAsrControls';
import {
  AiNotConfiguredError,
  canSafelyPruneLocalAiTranslation,
  createAiFieldPicker,
  createLocalizationFieldPicker,
  hasUntranslatedJapaneseInCe,
  hasUntranslatedJapaneseInCommandCode,
  hasUntranslatedJapaneseInItem,
  hasUntranslatedJapaneseInMysticCode,
  hasUntranslatedJapaneseInServant,
  translateCeAllWithAi,
  translateCommandCodeAllWithAi,
  translateItemAllWithAi,
  translateMysticCodeAllWithAi,
  translateServantAllWithAi,
} from './wikiAiTranslate';
import type { AiFieldPicker, LocalizationFieldPickerBundle } from './wikiAiTranslateCore';
import type {
  LocalizationModule,
  LocalizationQuality,
} from './localization/types';
import { useWikiLocalizationStore } from './localization/useWikiLocalizationStore';
import {
  ServantLocalizationDownloadModal,
  ServantLocalizationShareModal,
} from './localization/ServantLocalizationModals';
import {
  alignmentLabel,
  attributeLabel,
  cardMeta,
  ceCategoryLabel,
  chunkBattlePointPhases,
  classNameDisplay,
  formatEventDate,
  formatQp,
  formatUnlockReleaseDates,
  genderLabel,
  itemCategoryLabel,
  matchesLocalizedEntityQuery,
  normalizeCompareName,
  npTypeLabel,
  obtainLabel,
  pickLocalizedEntityName,
  pickSecondaryEntityName,
  rarityFrameClass,
  rarityTextClass,
} from './wikiHelpers';

function twd(key: string, defaultValue: string, options?: Record<string, unknown>): string {
  if (!i18n.isInitialized) {
    if (!options) return defaultValue;
    return defaultValue.replace(/\{\{(\w+)\}\}/g, (_, k) => String(options[k] ?? ''));
  }
  return i18n.t(key, { ns: 'fgaa', defaultValue, ...options });
}

export type WikiDetailTarget =
  | { kind: 'servant'; id: number }
  | { kind: 'craftEssence'; id: number }
  | { kind: 'item'; id: number }
  | { kind: 'mysticCode'; id: number }
  | { kind: 'commandCode'; id: number }
  | {
      kind: 'traitFilter';
      expr?: TraitExprNode | null;
      title?: string;
      omittedFilters?: Array<{ key: string; label: string; value: string }>;
      returnToFilterModal?: boolean;
      initialEditorExpanded?: boolean;
    };

export type WikiTraitJumpHandler = (link: WikiTraitLink) => void;

export const WikiTraitJumpContext = createContext<WikiTraitJumpHandler | null>(null);

export function WikiTraitJumpProvider({
  onJump,
  children,
}: {
  onJump: WikiTraitJumpHandler;
  children: React.ReactNode;
}) {
  return (
    <WikiTraitJumpContext.Provider value={onJump}>
      {children}
    </WikiTraitJumpContext.Provider>
  );
}

interface ServantFieldLocalizationContextValue {
  resolve: LocalizationFieldPickerBundle['resolve'];
  onSaveManualField: (fieldKey: string, text: string | null) => Promise<void>;
}

const ServantFieldLocalizationContext =
  createContext<ServantFieldLocalizationContextValue | null>(null);

function LocalizableTextBlock({
  fieldKey,
  officialText,
  explicitUntranslated,
  shownText,
  className,
}: {
  fieldKey: string;
  officialText: string;
  explicitUntranslated?: boolean;
  shownText: string;
  className?: string;
}) {
  const locCtx = useContext(ServantFieldLocalizationContext);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);

  const meta = useMemo(
    () => (locCtx ? locCtx.resolve(fieldKey, officialText, explicitUntranslated) : null),
    [locCtx, fieldKey, officialText, explicitUntranslated],
  );

  const effectiveText = meta ? meta.text : shownText;
  const canInlineEdit = Boolean(locCtx && meta && !meta.isOfficial);

  if (editing && locCtx) {
    return (
      <div className="mt-2 space-y-2 rounded-xl border border-accent/40 bg-bg-primary p-2.5">
        <textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          rows={3}
          className="w-full rounded-lg border border-border bg-bg-secondary px-2.5 py-2 text-xs text-text-primary focus:border-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        />
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          {meta?.sourceKind === 'local_manual' && (
            <button
              type="button"
              disabled={saving}
              onClick={() => {
                setSaving(true);
                void locCtx
                  .onSaveManualField(fieldKey, null)
                  .then(() => setEditing(false))
                  .finally(() => setSaving(false));
              }}
              className="mr-auto rounded-lg border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-[11px] text-amber-800 dark:text-amber-200"
            >
              {twd('wiki.loc.revertManualEdit', '撤销本机手改')}
            </button>
          )}
          <button
            type="button"
            disabled={saving}
            onClick={() => setEditing(false)}
            className="rounded-lg border border-border bg-bg-secondary px-2.5 py-1 text-[11px] text-text-secondary"
          >
            {twd('wiki.actions.cancel', '取消')}
          </button>
          <button
            type="button"
            disabled={saving || !draft.trim()}
            onClick={() => {
              const trimmed = draft.trim();
              if (!trimmed) return;
              setSaving(true);
              void locCtx
                .onSaveManualField(fieldKey, trimmed)
                .then(() => setEditing(false))
                .finally(() => setSaving(false));
            }}
            className="inline-flex items-center gap-1 rounded-lg accent-action px-2.5 py-1 text-[11px] font-medium disabled:opacity-50"
          >
            {saving && <Loader2 size={11} className="animate-spin" />}
            <span>{twd('wiki.loc.saveManualEdit', '保存修订')}</span>
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className={className}>
      <p className="whitespace-pre-line">{effectiveText}</p>
      {(meta?.stale || meta?.sourceKind === 'local_manual' || canInlineEdit) && (
        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10px]">
          {meta?.stale && (
            <span className="inline-flex items-center gap-0.5 rounded-md border border-amber-500/40 bg-amber-500/12 px-1.5 py-0.5 font-medium text-amber-800 dark:text-amber-200">
              <AlertTriangle size={10} />
              <span>{twd('wiki.loc.staleBadge', '原文已更新，译文可能滞后')}</span>
            </span>
          )}
          {meta?.sourceKind === 'local_manual' && (
            <span className="inline-flex items-center rounded-md border border-amber-500/35 bg-amber-500/10 px-1.5 py-0.5 font-medium text-amber-700 dark:text-amber-300">
              {twd('wiki.loc.localManualBadge', '本机手改')}
            </span>
          )}
          {canInlineEdit && (
            <button
              type="button"
              onClick={() => {
                setDraft(effectiveText);
                setEditing(true);
              }}
              className="ml-auto inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-text-muted hover:bg-bg-hover hover:text-accent transition"
            >
              <Edit3 size={10} />
              <span>{twd('wiki.loc.editField', '编辑译文')}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function formatLocModuleShortLabel(mod: LocalizationModule): string {
  switch (mod) {
    case 'basicAndSkills':
      return twd('wiki.loc.modSkills', '技能');
    case 'bondLore':
      return twd('wiki.loc.modLore', '羁绊');
    case 'voiceTranscriptsJp':
      return twd('wiki.loc.modVoiceJp', '语音JP');
    case 'voiceTranslationsZh':
      return twd('wiki.loc.modVoiceZh', '语音CN');
  }
}

function formatLocQualityShortLabel(quality?: LocalizationQuality): string {
  switch (quality) {
    case 'human_proofread':
      return twd('wiki.loc.qualityHuman', '人工校对');
    case 'ai_with_proofread':
      return twd('wiki.loc.qualityAiProofread', 'AI+人工校对');
    case 'ai_generated':
      return twd('wiki.loc.qualityAi', 'AI 翻译');
    case 'asr_raw':
      return twd('wiki.loc.qualityAsr', '语音转写');
    default:
      return '';
  }
}

export interface DetailNavProps {
  onOpenDetail: (target: WikiDetailTarget) => void;
  onBack?: () => void;
  backLabel?: string;
  showDesktopBack?: boolean;
  isActive?: boolean;
  onHeaderActionChange?: (
    action: { label: string; onClick: () => void; disabled?: boolean } | undefined,
  ) => void;
  onHeaderMenuChange?: (menu: MobileSubHeaderMenu | undefined) => void;
  onHeaderTocActionChange?: (action: MobileSubHeaderTocAction | undefined) => void;
  onHeaderTitleChange?: (title: string | undefined) => void;
}

function getOffsetTopWithinScroll(scrollEl: HTMLElement, targetEl: HTMLElement): number {
  const scrollRect = scrollEl.getBoundingClientRect();
  const targetRect = targetEl.getBoundingClientRect();
  return targetRect.top - scrollRect.top + scrollEl.scrollTop;
}

function usePreservedScroll(isActive = true, onAfterRestore?: () => void) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const savedTopRef = useRef(0);
  const onAfterRestoreRef = useRef(onAfterRestore);
  onAfterRestoreRef.current = onAfterRestore;

  const syncScrollTop = useCallback((top: number) => {
    savedTopRef.current = top;
  }, []);

  const handleScroll = useCallback(
    (e: React.UIEvent<HTMLDivElement>) => {
      if (isActive) {
        savedTopRef.current = e.currentTarget.scrollTop;
      }
    },
    [isActive],
  );
  useLayoutEffect(() => {
    if (isActive && scrollRef.current) {
      scrollRef.current.scrollTop = savedTopRef.current;
      onAfterRestoreRef.current?.();
    }
  }, [isActive]);
  return { scrollRef, handleScroll, syncScrollTop };
}

function ImageLightbox({
  items,
  index,
  onIndexChange,
  title,
  onClose,
}: {
  items: Array<{ label: string; url: string }>;
  index: number;
  onIndexChange?: (nextIndex: number) => void;
  title: string;
  onClose: () => void;
}) {
  const safeIdx = Math.max(0, Math.min(index, Math.max(0, items.length - 1)));
  const current = items[safeIdx];
  const hasMulti = items.length > 1 && Boolean(onIndexChange);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const lightboxRef = useRef<HTMLDivElement>(null);
  const [dragOffsetX, setDragOffsetX] = useState(0);

  useModalFocusTrap({
    active: Boolean(current),
    containerRef: lightboxRef,
    onEscape: onClose,
  });

  const goPrev = useCallback(() => {
    if (!hasMulti || !onIndexChange) return;
    onIndexChange((safeIdx - 1 + items.length) % items.length);
  }, [hasMulti, onIndexChange, safeIdx, items.length]);

  const goNext = useCallback(() => {
    if (!hasMulti || !onIndexChange) return;
    onIndexChange((safeIdx + 1) % items.length);
  }, [hasMulti, onIndexChange, safeIdx, items.length]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        goPrev();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        goNext();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [goPrev, goNext]);

  if (!current) return null;

  return (
    <ModalPortal>
      <div
        ref={lightboxRef}
        role="dialog"
        aria-modal="true"
        aria-label={`${title} ${current.label}`}
        onClick={onClose}
        onTouchStart={(e) => {
          if (!hasMulti || e.touches.length !== 1) return;
          touchStartRef.current = { x: e.touches[0].clientX, y: e.touches[0].clientY };
          setDragOffsetX(0);
        }}
        onTouchMove={(e) => {
          if (!hasMulti || !touchStartRef.current || e.touches.length !== 1) return;
          const dx = e.touches[0].clientX - touchStartRef.current.x;
          const dy = e.touches[0].clientY - touchStartRef.current.y;
          if (Math.abs(dx) > Math.abs(dy)) {
            setDragOffsetX(Math.max(-140, Math.min(140, dx)));
          }
        }}
        onTouchEnd={(e) => {
          if (!hasMulti || !touchStartRef.current) return;
          const touch = e.changedTouches[0];
          const dx = touch.clientX - touchStartRef.current.x;
          const dy = touch.clientY - touchStartRef.current.y;
          touchStartRef.current = null;
          setDragOffsetX(0);
          if (Math.abs(dx) >= 42 && Math.abs(dx) > Math.abs(dy)) {
            if (dx < 0) goNext();
            else goPrev();
          }
        }}
        className="fixed inset-0 z-[1500] flex flex-col items-center justify-center bg-black/88 p-4 backdrop-blur-sm select-none"
      >
      <button
        type="button"
        aria-label={twd('wiki.lightbox.close', '关闭大图')}
        onClick={onClose}
        className="absolute right-4 top-4 z-20 rounded-full bg-white/15 p-2 text-white hover:bg-white/25 transition"
      >
        <X size={20} />
      </button>

      {hasMulti && (
        <>
          <button
            type="button"
            aria-label={twd('wiki.lightbox.prev', '上一张立绘')}
            onClick={(e) => {
              e.stopPropagation();
              goPrev();
            }}
            className="hidden sm:inline-flex absolute left-5 top-1/2 z-20 -translate-y-1/2 h-11 w-11 items-center justify-center rounded-full bg-white/15 text-white hover:bg-white/30 active:scale-95 transition"
          >
            <ChevronLeft size={26} />
          </button>
          <button
            type="button"
            aria-label={twd('wiki.lightbox.next', '下一张立绘')}
            onClick={(e) => {
              e.stopPropagation();
              goNext();
            }}
            className="hidden sm:inline-flex absolute right-5 top-1/2 z-20 -translate-y-1/2 h-11 w-11 items-center justify-center rounded-full bg-white/15 text-white hover:bg-white/30 active:scale-95 transition"
          >
            <ChevronRight size={26} />
          </button>
        </>
      )}

      <img
        src={current.url}
        alt={`${title} ${current.label}`}
        draggable={false}
        onClick={(e) => e.stopPropagation()}
        style={
          dragOffsetX !== 0
            ? { transform: `translateX(${dragOffsetX}px)`, transition: 'none' }
            : { transition: 'transform 160ms ease-out' }
        }
        className="max-h-[82vh] max-w-[92vw] sm:max-w-[82vw] rounded-xl object-contain shadow-2xl"
      />

      {hasMulti && (
        <div
          onClick={(e) => e.stopPropagation()}
          className="mt-3 flex max-w-[92vw] flex-wrap items-center justify-center gap-1.5 rounded-2xl bg-black/55 px-3 py-1.5 backdrop-blur-xs"
        >
          <span className="mr-1 font-mono text-xs text-white/75">
            {safeIdx + 1} / {items.length}
          </span>
          {items.map((it, i) => (
            <button
              key={`${it.label}-${i}`}
              type="button"
              onClick={() => onIndexChange?.(i)}
              className={`rounded-lg px-2.5 py-1 text-xs font-medium transition ${
                i === safeIdx
                  ? 'accent-action shadow-xs'
                  : 'bg-white/10 text-white/80 hover:bg-white/20'
              }`}
            >
              {it.label}
            </button>
          ))}
        </div>
      )}
      </div>
    </ModalPortal>
  );
}

export function TargetBadge({ target }: { target: string }) {
  if (!target) return null;
  const hasBackline = target.endsWith('（含后排）');
  const baseTarget = hasBackline ? target.slice(0, -'（含后排）'.length) : target;
  const suffix = hasBackline ? '（含后排）' : '';
  // Mooncell-inspired color-coded compact target icon + label
  const meta = (() => {
    switch (baseTarget) {
      case '自身':
        return {
          cls: 'border-sky-500/40 bg-sky-500/12 text-sky-700 dark:text-sky-300',
          short: `自身${suffix}`,
          kind: 'self' as const,
        };
      case '己方单体':
      case '己方HP最低单体':
      case '除自身外己方单体':
      case '最前己方':
      case '最末己方':
      case '自身前方己方':
      case '自身后方己方':
      case '己方随机':
      case '除自身外己方随机':
      case '己方替补单体':
        return {
          cls: 'border-blue-500/40 bg-blue-500/12 text-blue-700 dark:text-blue-300',
          short: `${baseTarget}${suffix}`,
          kind: 'single' as const,
        };
      case '助战从者':
        return {
          cls: 'border-cyan-500/40 bg-cyan-500/12 text-cyan-700 dark:text-cyan-300',
          short: `助战从者${suffix}`,
          kind: 'single' as const,
        };
      case '己方全体':
      case '己方特定全体':
        return {
          cls: 'border-blue-500/45 bg-blue-500/15 text-blue-700 dark:text-blue-300',
          short: `${baseTarget}${suffix}`,
          kind: 'all' as const,
        };
      case '己方其他全体':
        return {
          cls: 'border-indigo-500/40 bg-indigo-500/12 text-indigo-700 dark:text-indigo-300',
          short: `己方其他全体${suffix}`,
          kind: 'all' as const,
        };
      case '敌方单体':
      case '除目标外敌方单体':
        return {
          cls: 'border-red-500/40 bg-red-500/12 text-red-700 dark:text-red-300',
          short: `${baseTarget}${suffix}`,
          kind: 'enemySingle' as const,
        };
      case '敌方全体':
      case '敌方特定全体':
      case '敌方其他全体':
      case '敌方范围':
        return {
          cls: 'border-red-500/45 bg-red-500/15 text-red-700 dark:text-red-300',
          short: `${baseTarget}${suffix}`,
          kind: 'enemyAll' as const,
        };
      case '敌方随机':
        return {
          cls: 'border-orange-500/40 bg-orange-500/12 text-orange-700 dark:text-orange-300',
          short: `敌方随机${suffix}`,
          kind: 'enemySingle' as const,
        };
      case '敌我全体':
      case '除自身外敌我全体':
      case '敌我随机':
        return {
          cls: 'border-purple-500/40 bg-purple-500/12 text-purple-700 dark:text-purple-300',
          short: `${baseTarget}${suffix}`,
          kind: 'all' as const,
        };
      case '手牌随机1张':
        return {
          cls: 'border-amber-500/40 bg-amber-500/12 text-amber-700 dark:text-amber-300',
          short: `手牌随机1张${suffix}`,
          kind: 'single' as const,
        };
      case '场地':
        return {
          cls: 'border-emerald-500/40 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
          short: `场地${suffix}`,
          kind: 'field' as const,
        };
      case '条件分支':
        return {
          cls: 'border-fuchsia-500/40 bg-fuchsia-500/12 text-fuchsia-700 dark:text-fuchsia-300',
          short: `条件分支${suffix}`,
          kind: 'branch' as const,
        };
      default: {
        if (baseTarget.startsWith('自身后方') || baseTarget.startsWith('自身前方')) {
          return {
            cls: 'border-blue-500/40 bg-blue-500/12 text-blue-700 dark:text-blue-300',
            short: `${baseTarget}${suffix}`,
            kind: 'single' as const,
          };
        }
        const lower = target.toLowerCase();
        if (lower === 'self' || lower === '自身' || lower === '자신') {
          return {
            cls: 'border-sky-500/40 bg-sky-500/12 text-sky-700 dark:text-sky-300',
            short: target,
            kind: 'self' as const,
          };
        }
        if (lower.includes('field') || lower.includes('フィールド') || lower.includes('필드')) {
          return {
            cls: 'border-emerald-500/40 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
            short: target,
            kind: 'field' as const,
          };
        }
        if (lower.includes('all enemy') || lower.includes('all enemies') || lower.includes('敵全体') || lower.includes('적 전체')) {
          return {
            cls: 'border-red-500/45 bg-red-500/15 text-red-700 dark:text-red-300',
            short: target,
            kind: 'enemyAll' as const,
          };
        }
        if (lower.includes('enemy') || lower.includes('敵') || lower.includes('적')) {
          return {
            cls: 'border-red-500/40 bg-red-500/12 text-red-700 dark:text-red-300',
            short: target,
            kind: 'enemySingle' as const,
          };
        }
        if (lower.includes('all all') || lower.includes('party') || lower.includes('味方全体') || lower.includes('아군 전체')) {
          return {
            cls: 'border-blue-500/45 bg-blue-500/15 text-blue-700 dark:text-blue-300',
            short: target,
            kind: 'all' as const,
          };
        }
        if (lower.includes('ally') || lower.includes('allies') || lower.includes('味方') || lower.includes('아군')) {
          return {
            cls: 'border-blue-500/40 bg-blue-500/12 text-blue-700 dark:text-blue-300',
            short: target,
            kind: 'single' as const,
          };
        }
        return {
          cls: 'border-border bg-bg-tertiary text-text-secondary',
          short: target,
          kind: 'single' as const,
        };
      }
    }
  })();

  return (
    <span
      title={target}
      className={`inline-flex max-w-full shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-semibold leading-snug ${meta.cls}`}
    >
      <svg viewBox="0 0 16 16" className="h-3 w-3 shrink-0" fill="currentColor" aria-hidden="true">
        {meta.kind === 'self' && (
          <>
            <circle cx="8" cy="5.2" r="2.6" />
            <path d="M3.5 13.5c0-2.5 2-4.2 4.5-4.2s4.5 1.7 4.5 4.2H3.5z" />
            <circle cx="13" cy="3.5" r="1.5" opacity="0.7" />
          </>
        )}
        {meta.kind === 'single' && (
          <>
            <circle cx="8" cy="5.2" r="2.7" />
            <path d="M3.2 13.6c0-2.6 2.1-4.3 4.8-4.3s4.8 1.7 4.8 4.3H3.2z" />
          </>
        )}
        {meta.kind === 'all' && (
          <>
            <circle cx="8" cy="4.8" r="2.2" />
            <path d="M4.6 13.5c0-2.1 1.5-3.5 3.4-3.5s3.4 1.4 3.4 3.5H4.6z" />
            <circle cx="3.2" cy="6.2" r="1.6" opacity="0.75" />
            <path d="M1 13.5c0-1.5 1-2.5 2.4-2.5.4 0 .8.1 1.1.3-.4.6-.7 1.4-.7 2.2H1z" opacity="0.75" />
            <circle cx="12.8" cy="6.2" r="1.6" opacity="0.75" />
            <path d="M15 13.5h-2.8c0-.8-.3-1.6-.7-2.2.3-.2.7-.3 1.1-.3 1.4 0 2.4 1 2.4 2.5z" opacity="0.75" />
          </>
        )}
        {meta.kind === 'enemySingle' && (
          <>
            <circle cx="8" cy="8" r="5" fill="none" stroke="currentColor" strokeWidth="1.6" />
            <circle cx="8" cy="8" r="1.8" />
            <path d="M8 1v2.2M8 12.8V15M1 8h2.2M12.8 8H15" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </>
        )}
        {meta.kind === 'enemyAll' && (
          <>
            <circle cx="8" cy="4.8" r="2.1" />
            <circle cx="3.6" cy="11" r="2.1" />
            <circle cx="12.4" cy="11" r="2.1" />
            <path d="M8 7v1.5M5.3 9.7l1.3-.9M10.7 9.7l-1.3-.9" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
          </>
        )}
        {meta.kind === 'field' && (
          <>
            <polygon points="8,2 14.5,6.5 8,11 1.5,6.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
            <path d="M1.5 9.8L8 14l6.5-4.2" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
          </>
        )}
        {meta.kind === 'branch' && (
          <>
            <circle cx="4" cy="3.5" r="1.7" />
            <circle cx="12" cy="4.5" r="1.7" />
            <circle cx="12" cy="12" r="1.7" />
            <path d="M4 5.2v3.3c0 2 1.4 3.5 3.8 3.5H10.3M4 6.5c0-1.1 1.3-2 3.2-2H10.3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </>
        )}
      </svg>
      <span className="min-w-0 break-words">{meta.short}</span>
    </span>
  );
}

function renderCompactValue(raw: string) {
  const m = /^([^(]+?)\s*\(([^)]+)\)$/.exec(raw.trim());
  if (!m) return <span>{raw}</span>;
  return (
    <span className="inline-flex flex-col leading-tight">
      <span>{m[1]}</span>
      <span className="text-[9px] font-normal text-text-muted">{m[2]}</span>
    </span>
  );
}

const DURATION_PILL_CLS =
  'max-w-full whitespace-normal break-words rounded-md border border-teal-500/35 bg-teal-500/12 px-1.5 py-0.5 text-[10px] font-semibold leading-snug text-teal-700 dark:text-teal-300';

const RATE_PILL_CLS =
  'max-w-full whitespace-normal break-words rounded-md border border-amber-500/35 bg-amber-500/12 px-1.5 py-0.5 text-[10px] font-semibold leading-snug text-amber-700 dark:text-amber-300';

const USE_RATE_PILL_CLS =
  'max-w-full whitespace-normal break-words rounded-md border border-rose-500/35 bg-rose-500/12 px-1.5 py-0.5 text-[10px] font-semibold leading-snug text-rose-700 dark:text-rose-300';

const OC_PILL_CLS =
  'shrink-0 rounded-md border border-indigo-500/40 bg-indigo-500/15 px-1.5 py-0.5 font-mono text-[10px] font-bold leading-snug text-indigo-700 dark:text-indigo-300';

const SUPP_METRIC_PILL_CLS =
  'max-w-full whitespace-normal break-words rounded-md border border-border bg-bg-tertiary/70 px-1.5 py-0.5 font-mono text-[10px] font-semibold leading-snug text-text-secondary';

const PURE_DURATION_VALUE_RE = /^\d+(?:次·\d+回合|次|回合)$/;

const PRE_COND_PILL_CLS =
  'max-w-full whitespace-normal break-words rounded-md border border-violet-500/35 bg-violet-500/12 px-1.5 py-0.5 text-[10px] font-semibold leading-snug text-violet-700 dark:text-violet-300';

const PRE_COND_CLICKABLE_CLS =
  'max-w-full cursor-pointer whitespace-normal break-words rounded-md border border-violet-500/50 bg-violet-500/14 px-1.5 py-0.5 text-[10px] font-semibold leading-snug text-violet-700 underline decoration-dotted decoration-violet-600/80 underline-offset-2 transition hover:bg-violet-500/24 hover:ring-1 hover:ring-violet-500/40 active:scale-[0.98] dark:text-violet-300 dark:decoration-violet-300/80';

const ACTIVE_COND_PILL_CLS =
  'max-w-full whitespace-normal break-words rounded-md border border-dashed border-sky-500/50 bg-sky-500/10 px-1.5 py-0.5 text-[10px] font-semibold leading-snug text-sky-700 dark:text-sky-300';

const ACTIVE_COND_CLICKABLE_CLS =
  'max-w-full cursor-pointer whitespace-normal break-words rounded-md border border-dashed border-sky-500/60 bg-sky-500/12 px-1.5 py-0.5 text-[10px] font-semibold leading-snug text-sky-700 underline decoration-dotted decoration-sky-600/80 underline-offset-2 transition hover:bg-sky-500/22 hover:ring-1 hover:ring-sky-500/40 active:scale-[0.98] dark:text-sky-300 dark:decoration-sky-300/80';

function ConditionPill({
  row,
  token,
  kind,
  onTraitClick,
}: {
  row: SkillEffectRow;
  token: string;
  kind: 'pre' | 'active';
  onTraitClick?: WikiTraitJumpHandler | null;
}) {
  const link = findConditionTraitLink(row, token);
  if (link && onTraitClick) {
    return (
      <button
        type="button"
        data-trait-clickable="true"
        title={twd('wiki.detail.traitClickTooltip', '点击按「{{title}}」特性筛选从者与敌人', {
          title: link.title,
        })}
        onClick={(e) => {
          e.stopPropagation();
          onTraitClick(link);
        }}
        className={kind === 'pre' ? PRE_COND_CLICKABLE_CLS : ACTIVE_COND_CLICKABLE_CLS}
      >
        {token}
      </button>
    );
  }
  return (
    <span className={kind === 'pre' ? PRE_COND_PILL_CLS : ACTIVE_COND_PILL_CLS}>
      {token}
    </span>
  );
}

function InlineTraitText({
  row,
  slot,
  text,
  onTraitClick,
}: {
  row: SkillEffectRow;
  slot: 'label' | 'value';
  text: string;
  onTraitClick?: WikiTraitJumpHandler | null;
}) {
  const split = onTraitClick ? splitInlineTraitLink(row, slot, text) : null;
  if (!split) return <>{text}</>;
  return (
    <>
      {split.before}
      <button
        type="button"
        data-trait-clickable="true"
        title={twd('wiki.detail.traitClickTooltip', '点击按「{{title}}」特性筛选从者与敌人', {
          title: split.link.title,
        })}
        onClick={(e) => {
          e.stopPropagation();
          onTraitClick!(split.link);
        }}
        className="inline cursor-pointer rounded px-0.5 font-semibold text-accent underline decoration-dotted decoration-accent/80 underline-offset-2 transition hover:bg-accent/12 active:opacity-80"
      >
        {split.match}
      </button>
      {split.after}
    </>
  );
}

export function stateModifierPillClass(mod: string): string {
  const lower = mod.toLowerCase();
  if (
    mod.includes('不可解除') ||
    mod === '强制解除' ||
    mod === '强制赋予' ||
    mod.includes('解除不可') ||
    lower.includes('unremovable') ||
    lower.includes('force')
  ) {
    return 'max-w-full whitespace-normal break-words rounded-md border border-red-500/45 bg-red-500/12 px-1.5 py-0.5 text-[10px] font-bold leading-snug text-red-700 dark:text-red-300';
  }
  if (
    mod === '自身在场期间' ||
    mod === '自身在场时' ||
    mod === '入队即生效' ||
    mod.includes('场地') ||
    lower.includes('field') ||
    lower.includes('on field')
  ) {
    return 'max-w-full whitespace-normal break-words rounded-md border border-emerald-500/45 bg-emerald-500/12 px-1.5 py-0.5 text-[10px] font-semibold leading-snug text-emerald-700 dark:text-emerald-300';
  }
  if (mod.startsWith('最大叠层') || lower.startsWith('max stack')) {
    return 'max-w-full whitespace-normal break-words rounded-md border border-orange-500/45 bg-orange-500/12 px-1.5 py-0.5 text-[10px] font-semibold leading-snug text-orange-700 dark:text-orange-300';
  }
  return 'max-w-full whitespace-normal break-words rounded-md border border-border bg-bg-tertiary px-1.5 py-0.5 text-[10px] font-semibold leading-snug text-text-secondary';
}

function StateModifierBadges({ modifiers }: { modifiers?: string[] }) {
  if (!modifiers || modifiers.length === 0) return null;
  return (
    <>
      {modifiers.map((mod, idx) => (
        <span key={`smod-${mod}-${idx}`} className={stateModifierPillClass(mod)}>
          {mod}
        </span>
      ))}
    </>
  );
}

export function isCeSkillMlb(skill: WikiSkillDetail): boolean {
  if (skill.isMlb === true) return true;
  if (skill.isMlb === false) return false;
  if (skill.strengthStatus === 99) return true;
  if ((skill.unlockCondition?.condLimitCount ?? 0) >= 4) return true;
  return false;
}

export function groupCeSkills(skills: WikiSkillDetail[]): {
  regular: Array<{ skill: WikiSkillDetail; idx: number }>;
  mlb: Array<{ skill: WikiSkillDetail; idx: number }>;
} {
  const regular: Array<{ skill: WikiSkillDetail; idx: number }> = [];
  const mlb: Array<{ skill: WikiSkillDetail; idx: number }> = [];
  skills.forEach((skill, idx) => {
    if (isCeSkillMlb(skill)) {
      mlb.push({ skill, idx });
    } else {
      regular.push({ skill, idx });
    }
  });
  return { regular, mlb };
}

export function hasDistinctCardNpGain(npGain?: WikiNpGainRates | null): boolean {
  if (!npGain) return false;
  const rates = [npGain.arts, npGain.buster, npGain.quick, npGain.extra, npGain.np].filter(
    (v) => Number.isFinite(v) && v > 0,
  );
  if (rates.length <= 1) return false;
  return rates.some((v) => Math.abs(v - rates[0]) > 1e-4);
}

function useWikiEntityAiTranslation<T extends { untranslatedFields?: string[] }>(params: {
  kind: WikiTranslationKind;
  id: number;
  data: T | null;
  isActive: boolean;
  onHeaderActionChange?: DetailNavProps['onHeaderActionChange'];
  hasUntranslated: (detail: T) => boolean;
  translateAll: (opts: {
    detail: T;
    lang?: string;
    forceRetranslate?: boolean;
    onProgress?: (done: number, total: number, detail?: string) => void;
  }) => Promise<{ record: WikiAiTranslationRecord | null; translatedCount: number; failedCount: number }>;
  entityLabel: string;
}) {
  const {
    kind,
    id,
    data,
    isActive,
    onHeaderActionChange,
    hasUntranslated,
    translateAll,
    entityLabel,
  } = params;
  const { t, i18n: i18nInst } = useTranslation('fgaa');
  const targetLang = normalizeWikiAiTargetLang(i18nInst.language);
  const isJapaneseUi = targetLang === 'ja-JP';
  const [trRecord, setTrRecord] = useState<WikiAiTranslationRecord | null>(null);
  const [translating, setTranslating] = useState(false);
  const [trProgress, setTrProgress] = useState('');

  useEffect(() => {
    let active = true;
    setTrRecord(null);
    setTranslating(false);
    setTrProgress('');
    if (isJapaneseUi) {
      return () => {
        active = false;
      };
    }
    fetchAiTranslation(kind, id, targetLang)
      .then((rec) => {
        if (active) setTrRecord(rec);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [kind, id, targetLang, isJapaneseUi]);

  const needsAiTranslation = useMemo(
    () => Boolean(!isJapaneseUi && data && hasUntranslated(data)),
    [isJapaneseUi, data, hasUntranslated],
  );

  useEffect(() => {
    if (isJapaneseUi || !data || !trRecord) return;
    const hasManualEdits = Boolean(
      trRecord.manualFields &&
        Object.values(trRecord.manualFields).some((v) => typeof v === 'string' && v.trim().length > 0),
    );
    if (!hasManualEdits && !hasUntranslated(data)) {
      setTrRecord(null);
      void deleteAiTranslation(kind, id, targetLang);
    }
  }, [isJapaneseUi, data, trRecord, kind, id, targetLang, hasUntranslated]);

  const runTranslate = useCallback(
    async (forceRetranslate = false) => {
      if (isJapaneseUi || !data || translating) return;
      setTranslating(true);
      setTrProgress(t('wiki.aiTr.translating', '翻译中…'));
      try {
        const res = await translateAll({
          detail: data,
          lang: targetLang,
          forceRetranslate,
          onProgress: (done, total, detail) => {
            if (detail) {
              setTrProgress(
                total > 1
                  ? t('wiki.aiTr.progressWithDetail', {
                      defaultValue: '翻译 {{done}}/{{total}} · {{detail}}',
                      done,
                      total,
                      detail,
                    })
                  : detail,
              );
            } else {
              setTrProgress(
                total > 1
                  ? t('wiki.aiTr.progress', {
                      defaultValue: '翻译 {{done}}/{{total}}',
                      done,
                      total,
                    })
                  : t('wiki.aiTr.translating', '翻译中…'),
              );
            }
          },
        });
        setTrRecord(res.record);
        if (res.failedCount > 0) {
          toast.warning(
            t('wiki.aiTr.entityPartialDone', {
              defaultValue:
                '已完成 {{count}} 处{{entity}}日文 AI 翻译并缓存；另有 {{failed}} 处经 5 次尝试后格式仍不匹配，可稍后重试',
              count: res.translatedCount,
              entity: entityLabel,
              failed: res.failedCount,
            }),
          );
        } else if (res.translatedCount > 0) {
          toast.success(
            t('wiki.aiTr.entityDone', {
              defaultValue: '已完成 {{count}} 处{{entity}}日文 AI 翻译并缓存',
              count: res.translatedCount,
              entity: entityLabel,
            }),
          );
        } else {
          toast.info(
            t('wiki.aiTr.entityAlreadyTranslated', {
              defaultValue: '当前{{entity}}内容已翻译完成，无需额外翻译',
              entity: entityLabel,
            }),
          );
        }
      } catch (err) {
        if (err instanceof AiNotConfiguredError) {
          toast.warning(err.message);
        } else {
          toast.error(
            t('wiki.aiTr.failed', {
              defaultValue: 'AI 翻译失败：{{error}}',
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        }
      } finally {
        setTranslating(false);
        setTrProgress('');
      }
    },
    [isJapaneseUi, data, translating, translateAll, targetLang, entityLabel, t],
  );

  const handleHeaderTranslateClick = useCallback(() => {
    if (isJapaneseUi || translating) return;
    const hasCached = trRecord && Object.keys(trRecord.fields).length > 0;
    if (hasCached) {
      const nextEnabled = !trRecord.enabled;
      setTrRecord({ ...trRecord, enabled: nextEnabled });
      void setAiTranslationEnabled(kind, id, nextEnabled, targetLang);
      toast.info(
        nextEnabled
          ? t('wiki.aiTr.switchedToTranslated', '已切换为 AI 译文')
          : t('wiki.aiTr.switchedToOriginal', '已切换为原文'),
      );
      return;
    }
    void runTranslate(false);
  }, [isJapaneseUi, translating, trRecord, kind, id, targetLang, runTranslate, t]);

  const hasCachedTr = Boolean(
    needsAiTranslation && trRecord && Object.keys(trRecord.fields).length > 0,
  );
  const trActive = Boolean(hasCachedTr && trRecord?.enabled);
  const activeTrFields = trActive ? trRecord!.fields : null;
  const translateBtnLabel = translating
    ? trProgress || t('wiki.aiTr.translating', '翻译中…')
    : hasCachedTr
      ? trActive
        ? t('wiki.aiTr.toggleOn', '译文·开')
        : t('wiki.aiTr.toggleOff', '译文·关')
      : t('wiki.aiTr.button', 'AI 翻译');

  useEffect(() => {
    if (!isActive || !onHeaderActionChange) return;
    if (!data || !needsAiTranslation) {
      onHeaderActionChange(undefined);
      return;
    }
    onHeaderActionChange({
      label: translateBtnLabel,
      disabled: translating,
      onClick: handleHeaderTranslateClick,
    });
    return () => onHeaderActionChange(undefined);
  }, [
    isActive,
    onHeaderActionChange,
    data,
    needsAiTranslation,
    translateBtnLabel,
    translating,
    handleHeaderTranslateClick,
  ]);

  const pick = useMemo(
    () => createAiFieldPicker(activeTrFields, data?.untranslatedFields),
    [activeTrFields, data?.untranslatedFields],
  );

  return {
    trRecord,
    translating,
    needsAiTranslation,
    hasCachedTr,
    trActive,
    activeTrFields,
    translateBtnLabel,
    handleHeaderTranslateClick,
    runTranslate,
    pick,
  };
}

function AiTranslationCacheBanner({
  hasCachedTr,
  trActive,
  model,
  translating,
  onToggle,
  onRetranslate,
}: {
  hasCachedTr: boolean;
  trActive: boolean;
  model?: string | null;
  translating: boolean;
  onToggle: () => void;
  onRetranslate: () => void;
}) {
  if (!hasCachedTr) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-accent/30 bg-accent/8 px-3 py-2 text-[11px]">
      <div className="flex items-center gap-1.5 text-text-primary">
        <Languages size={13} className="shrink-0 text-accent" />
        <span>
          {trActive
            ? twd('wiki.aiTr.showingTranslated', '正在显示 AI 译文')
            : twd('wiki.aiTr.cachedShowingOriginal', 'AI 译文已缓存（当前显示原文）')}
          {model ? ` · ${model}` : ''}
        </span>
      </div>
      <div className="flex items-center gap-2">
        <button
          type="button"
          disabled={translating}
          onClick={onToggle}
          className="font-semibold text-accent hover:underline disabled:opacity-50"
        >
          {trActive ? twd('wiki.aiTr.viewOriginal', '看原文') : twd('wiki.aiTr.viewTranslated', '开译文')}
        </button>
        <button
          type="button"
          disabled={translating}
          onClick={onRetranslate}
          className="text-text-secondary hover:text-text-primary disabled:opacity-50"
        >
          {twd('wiki.aiTr.retranslate', '重新翻译')}
        </button>
      </div>
    </div>
  );
}

function OriginalNameSubtitle({
  name,
  originalName,
  light = false,
}: {
  name?: string | null;
  originalName?: string | null;
  light?: boolean;
}) {
  if (!originalName || normalizeCompareName(originalName) === normalizeCompareName(name)) {
    return null;
  }
  return (
    <p
      className={
        light
          ? 'mt-0.5 break-words text-[11px] text-white/75'
          : 'mt-0.5 break-words text-[11px] text-text-muted'
      }
    >
      {originalName}
    </p>
  );
}

function UnresolvedNotesBanner({ notes }: { notes?: string[] }) {
  if (!notes || notes.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-1 border-t border-amber-500/25 bg-amber-500/8 px-2.5 py-1 text-[10px] text-amber-700 dark:text-amber-300">
      <span className="font-semibold">{twd('wiki.detail.unresolvedPrefix', '未完全解析：')}</span>
      {notes.map((note, idx) => (
        <span
          key={`unres-${idx}`}
          className="break-all rounded bg-amber-500/15 px-1.5 py-0.5 font-mono"
        >
          {note}
        </span>
      ))}
    </div>
  );
}

function UnlockConditionBadges({
  unlockCondition,
  shownSummary,
  prefixLabel,
  inline = false,
  className = 'mt-1.5',
}: {
  unlockCondition?: SkillUnlockCondition;
  shownSummary?: string | null;
  prefixLabel?: string;
  inline?: boolean;
  className?: string;
}) {
  const resolvedPrefix = prefixLabel ?? twd('wiki.detail.unlockPrefix', '解锁要求：');
  const releaseDates = formatUnlockReleaseDates(unlockCondition);
  if (!shownSummary && releaseDates.length === 0) return null;
  const content = (
    <>
      {shownSummary && (
        <span className="max-w-full whitespace-normal break-words rounded-md border border-amber-500/35 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium leading-snug text-amber-700 dark:text-amber-300">
          {resolvedPrefix}
          {shownSummary}
        </span>
      )}
      {releaseDates.map((dt) => (
        <span
          key={dt}
          className="rounded-md border border-border bg-bg-primary px-1.5 py-0.5 font-mono text-[10px] text-text-secondary"
        >
          {twd('wiki.detail.releasedDate', '实装 {{date}}', { date: dt })}
        </span>
      ))}
    </>
  );
  if (inline) return content;
  return <div className={`${className} flex flex-wrap items-center gap-1 text-[10px]`}>{content}</div>;
}

export function SkillScriptNotesBadges({
  notes,
  className = 'mt-1.5',
}: {
  notes?: string[];
  className?: string;
}) {
  if (!notes || notes.length === 0) return null;
  return (
    <div className={`${className ? `${className} ` : ''}flex flex-wrap items-center gap-1 text-[10px]`}>
      {notes.map((note, ni) => (
        <span
          key={`snote-${ni}`}
          className="max-w-full whitespace-normal break-words rounded-md border border-sky-500/35 bg-sky-500/10 px-1.5 py-0.5 font-medium leading-snug text-sky-700 dark:text-sky-300"
        >
          {note}
        </span>
      ))}
    </div>
  );
}

function useSkillNameVariant(
  skill: WikiSkillDetail | null | undefined,
  keyPrefix: string,
  pick: AiFieldPicker,
) {
  const [nameVariantIdx, setNameVariantIdx] = useState<number>(-1);
  const skillId = skill?.id;
  useEffect(() => {
    setNameVariantIdx(-1);
  }, [skillId]);

  const nameVariants = skill?.nameVariants ?? [];
  const activeNameVariant =
    nameVariantIdx >= 0 && nameVariantIdx < nameVariants.length
      ? nameVariants[nameVariantIdx]
      : null;
  const baseShownName = skill?.name
    ? pick(`${keyPrefix}:${skill.id}:name`, skill.name, skill.nameUntranslated)
    : '';
  const shownName = activeNameVariant
    ? pick(
        `${keyPrefix}:${skill!.id}:variant:${nameVariantIdx}`,
        activeNameVariant.name,
        activeNameVariant.nameUntranslated,
      )
    : baseShownName;
  const shownOriginalName = activeNameVariant
    ? activeNameVariant.originalName
    : skill?.originalName;

  return {
    nameVariantIdx,
    setNameVariantIdx,
    baseShownName,
    shownName,
    shownOriginalName,
  };
}

export function SkillNameVariantsBar({
  skill,
  keyPrefix,
  baseShownName,
  selectedIdx,
  onSelectIdx,
  pick,
  className = 'mt-1.5',
}: {
  skill: WikiSkillDetail;
  keyPrefix: string;
  baseShownName: string;
  selectedIdx: number;
  onSelectIdx: (idx: number) => void;
  pick: AiFieldPicker;
  className?: string;
}) {
  const nameVariants = skill.nameVariants ?? [];
  if (nameVariants.length === 0) return null;
  const activeNameVariant =
    selectedIdx >= 0 && selectedIdx < nameVariants.length
      ? nameVariants[selectedIdx]
      : null;
  const activeVariantCondSummary =
    activeNameVariant && activeNameVariant.condSummary
      ? pick(`${keyPrefix}:${skill.id}:variant:${selectedIdx}:cond`, activeNameVariant.condSummary)
      : null;

  return (
    <div className={`${className ? `${className} ` : ''}flex flex-wrap items-center gap-1 text-[10px]`}>
      <span className="text-text-muted">{twd('wiki.detail.condNameLabel', '条件名称：')}</span>
      <button
        type="button"
        onClick={() => onSelectIdx(-1)}
        className={`rounded-md border px-1.5 py-0.5 font-medium transition ${
          selectedIdx === -1
            ? 'border-accent bg-accent/15 text-accent'
            : 'border-border bg-bg-primary text-text-secondary hover:text-text-primary'
        }`}
      >
        {baseShownName || twd('wiki.detail.defaultLabel', '默认')}
      </button>
      {nameVariants.map((nv, ni) => {
        const shownVarName = pick(
          `${keyPrefix}:${skill.id}:variant:${ni}`,
          nv.name,
          nv.nameUntranslated,
        );
        const shownQuestName = nv.condQuestName
          ? pick(
              `${keyPrefix}:${skill.id}:variant:${ni}:quest`,
              nv.condQuestName,
              nv.condQuestNameUntranslated,
            )
          : null;
        const shownCondTitle = nv.condSummary
          ? pick(`${keyPrefix}:${skill.id}:variant:${ni}:cond`, nv.condSummary)
          : undefined;
        const chipSuffix = shownQuestName
          ? `（${shownQuestName}）`
          : shownCondTitle
            ? `（${shownCondTitle}）`
            : '';
        return (
          <button
            key={`${nv.originalName}-${ni}`}
            type="button"
            onClick={() => onSelectIdx(ni)}
            title={shownCondTitle}
            className={`rounded-md border px-1.5 py-0.5 font-medium transition ${
              selectedIdx === ni
                ? 'border-accent bg-accent/15 text-accent'
                : 'border-border bg-bg-primary text-text-secondary hover:text-text-primary'
            }`}
          >
            {shownVarName}
            {chipSuffix}
          </button>
        );
      })}
      {activeVariantCondSummary && (
        <span className="text-text-muted">· {activeVariantCondSummary}</span>
      )}
    </div>
  );
}

export function BattlePointPhaseTable({
  battlePoints,
}: {
  battlePoints?: WikiBattlePoint[];
}) {
  const valid = (battlePoints ?? []).filter((bp) => bp.phases && bp.phases.length > 0);
  if (valid.length === 0) return null;

  const renderPhaseGrid = (phases: WikiBattlePointPhase[], perLine: number, keyTag: string) => {
    const chunks = chunkBattlePointPhases(phases, perLine);
    const hasPhaseNames = phases.some((p) => Boolean(p.name));
    return (
      <div className="overflow-x-auto">
        <div className="space-y-1.5">
          {chunks.map((chunk, rowIdx) => (
            <table
              key={`${keyTag}-${rowIdx}`}
              className="w-full table-fixed border-collapse text-center text-[11px]"
            >
              <thead>
                <tr className="bg-bg-primary/80 text-text-secondary">
                  {chunk.map((p, colIdx) => (
                    <th
                      key={`lv-${colIdx}`}
                      className="border border-border/80 px-1 py-1 font-mono text-[10px] font-bold"
                    >
                      {p ? `Lv${p.phase}` : ''}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                <tr className="bg-bg-secondary font-mono font-semibold text-accent">
                  {chunk.map((p, colIdx) => (
                    <td key={`val-${colIdx}`} className="border border-border/80 px-1 py-1">
                      {p ? p.displayValue : ''}
                    </td>
                  ))}
                </tr>
                {hasPhaseNames && (
                  <tr className="bg-bg-primary/40 text-[10px] text-text-primary">
                    {chunk.map((p, colIdx) => (
                      <td
                        key={`nm-${colIdx}`}
                        className="border border-border/80 px-1 py-1 break-words"
                      >
                        {p ? p.name || '—' : ''}
                      </td>
                    ))}
                  </tr>
                )}
              </tbody>
            </table>
          ))}
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-2">
      {valid.map((bp) => {
        const title = valid.length > 1 ? `${bp.name} #${bp.id}` : bp.name;
        const needsResponsiveSplit = bp.phases.length > 5;
        return (
          <div
            key={`bp-${bp.id}`}
            className="rounded-2xl border border-border bg-bg-secondary p-3 shadow-xs"
          >
            <div className="mb-2 flex flex-wrap items-baseline gap-1.5">
              <span className="rounded-md bg-accent/15 px-1.5 py-0.5 text-[10px] font-bold text-accent">
                {twd('wiki.detail.battlePointGauge', '专属计量槽')}
              </span>
              <h4 className="text-xs font-bold text-text-primary">{title}</h4>
              {bp.originalName && bp.originalName !== bp.name && (
                <span className="text-[10px] text-text-muted">{bp.originalName}</span>
              )}
            </div>
            {needsResponsiveSplit ? (
              <>
                <div className="hidden sm:block">
                  {renderPhaseGrid(bp.phases, 10, `bp-${bp.id}-d`)}
                </div>
                <div className="sm:hidden">
                  {renderPhaseGrid(bp.phases, 5, `bp-${bp.id}-m`)}
                </div>
              </>
            ) : (
              renderPhaseGrid(bp.phases, bp.phases.length, `bp-${bp.id}-s`)
            )}
          </div>
        );
      })}
    </div>
  );
}

export function splitConditionTokens(condition?: string): { pre: string[]; active: string[] } {
  if (!condition) return { pre: [], active: [] };
  const pre: string[] = [];
  const active: string[] = [];
  for (const raw of condition.split(' · ')) {
    const token = raw.trim();
    if (!token) continue;
    if (
      token.endsWith('时生效') ||
      token.startsWith('HP越低越高') ||
      token === '受击解除'
    ) {
      active.push(token);
    } else {
      pre.push(token);
    }
  }
  return { pre, active };
}

export interface VaryingMetricItem {
  key: string;
  label: string;
  isOc: boolean;
  values: string[];
  matrixValues?: string[][];
}

export function getVaryingMetrics(row: SkillEffectRow): VaryingMetricItem[] {
  const fromMetrics = (row.metrics ?? [])
    .filter((m) => (m.varies && m.values.length > 1) || (m.matrixValues && m.matrixValues.length > 0))
    .map((m) => ({
      key: m.key,
      label: m.label,
      isOc: m.isOc,
      values: m.values,
      matrixValues: m.matrixValues,
    }));
  if (fromMetrics.length > 0) return fromMetrics;
  if (row.values.length > 1) {
    return [{ key: 'Value', label: '数值', isOc: row.isOc, values: row.values }];
  }
  return [];
}

/**
 * Collect non-varying metrics (`varies === false`) that are not already folded into
 * `row.duration` / `row.rate` / `row.useRate` or displayed as the main fixed `row.values[0]`.
 */
export function filterRedundantPreConditions(pre: string[], rowLabel: string): string[] {
  if (!pre.length || !rowLabel) return pre;
  return pre.filter((token) => {
    const m = /^解除对象〔(.+)〕$/.exec(token);
    if (!m) return true;
    const subj = m[1];
    if (rowLabel.includes(subj)) return false;
    if (subj === '弱化效果' && rowLabel.includes('弱化')) return false;
    if (subj === '强化效果' && rowLabel.includes('强化') && !rowLabel.includes('弱化')) {
      return false;
    }
    return true;
  });
}

export function getFixedSupplementaryMetrics(
  row: SkillEffectRow,
  varying: VaryingMetricItem[],
): Array<{ key: string; label: string; value: string }> {
  const result: Array<{ key: string; label: string; value: string }> = [];
  const rawMainVal = row.values[0]?.trim() ?? '';
  const durationTrim = row.duration?.trim() ?? '';
  const rateTrim = row.rate?.trim() ?? '';
  const useRateTrim = row.useRate?.trim() ?? '';
  for (const m of row.metrics ?? []) {
    if ((m.varies && m.values.length > 1) || (m.matrixValues && m.matrixValues.length > 0)) {
      continue;
    }
    const val = m.values[0]?.trim() ?? '';
    if (!val || val === '—' || val === '生效' || val === '触发') continue;
    if ((m.key === 'Turn' || m.key === 'Count') && durationTrim) continue;
    if (durationTrim && val === durationTrim) continue;
    if (m.key === 'Rate' && rateTrim) continue;
    if (rateTrim && val === rateTrim) continue;
    if (m.key === 'UseRate' && useRateTrim) continue;
    if (useRateTrim && val === useRateTrim) continue;
    const isFollowerDistinct = m.key === 'FollowerValue' || m.label.includes('助战');
    if (varying.length === 0 && rawMainVal === val && !isFollowerDistinct) {
      continue;
    }
    result.push({ key: m.key, label: m.label, value: val });
  }
  return result;
}

export function shouldShowMetricLabels(metrics: Array<{ key: string }>): boolean {
  return metrics.length > 1 || (metrics.length === 1 && metrics[0].key !== 'Value');
}

export function buildLevelBands(
  maxLen: number,
  bandSize = 5,
): Array<{ start: number; end: number; cols: number }> {
  const bands: Array<{ start: number; end: number; cols: number }> = [];
  for (let start = 0; start < maxLen; start += bandSize) {
    bands.push({
      start,
      end: Math.min(start + bandSize, maxLen),
      cols: bandSize,
    });
  }
  return bands;
}

export function resolveTriggerSubEffectsMode(
  subEffects: SkillEffectRow[],
  parentMode: 'skill' | 'np',
): 'skill' | 'np' {
  let maxSubLen = 0;
  let hasOcOrMatrix = false;
  for (const eff of subEffects) {
    if (eff.isOc) hasOcOrMatrix = true;
    maxSubLen = Math.max(maxSubLen, eff.values.length);
    for (const m of getVaryingMetrics(eff)) {
      if (m.isOc || (m.matrixValues && m.matrixValues.length > 0)) {
        hasOcOrMatrix = true;
      }
      maxSubLen = Math.max(maxSubLen, m.values.length);
    }
  }
  if (maxSubLen >= 6) return 'skill';
  if (hasOcOrMatrix) return 'np';
  if (parentMode === 'np' && maxSubLen >= 2 && maxSubLen <= 5) return 'np';
  return 'skill';
}

export function formatTriggerSkillIds(
  trig?: TriggerMeta,
): { text: string; title?: string } | null {
  if (!trig) return null;
  if (trig.skillIds && trig.skillIds.length > 1) {
    const uniq: number[] = [];
    for (const id of trig.skillIds) {
      if (!uniq.includes(id)) uniq.push(id);
    }
    if (uniq.length === 1) {
      return { text: `#${uniq[0]}` };
    }
    const isContiguous = uniq.every((id, idx) => idx === 0 || id === uniq[idx - 1] + 1);
    if (isContiguous) {
      return { text: `#${uniq[0]}..${uniq[uniq.length - 1]}` };
    }
    const full = uniq.map((id) => `#${id}`).join(', ');
    if (uniq.length <= 3) {
      return { text: full, title: full };
    }
    return {
      text: twd('wiki.detail.triggerSkillIdSummary', '#{{first}} 等 {{count}} 个', {
        first: uniq[0],
        count: uniq.length,
      }),
      title: full,
    };
  }
  if (trig.skillId) {
    return { text: `#${trig.skillId}` };
  }
  return null;
}

export function formatTriggerLevels(
  levels: number[] | undefined,
  parentMode: 'skill' | 'np',
): string | null {
  if (!levels || levels.length === 0) return null;
  const allSame = levels.every((lv) => lv === levels[0]);
  if (allSame) {
    return twd('wiki.detail.subSkillLvFixed', '子技能 Lv.{{lv}}', { lv: levels[0] });
  }
  const sequential = levels.every((lv, idx) => lv === idx + 1);
  if (sequential) {
    if (parentMode === 'np' && levels.length === 5) {
      return twd('wiki.detail.npToSubLvSeq', '1~5宝 → 子Lv.1~5');
    }
    return null;
  }
  if (parentMode === 'np' && levels.length <= 5) {
    return twd('wiki.detail.npToSubLvList', '1~{{count}}宝 → 子Lv.{{levels}}', {
      count: levels.length,
      levels: levels.join('/'),
    });
  }
  return twd('wiki.detail.subSkillLvList', '子技能等级 Lv.{{levels}}', {
    levels: levels.join('/'),
  });
}

function summarizeTriggerHighlight(rows: SkillEffectRow[]): string {
  const parts: string[] = [];
  for (const r of rows) {
    if (r.trigger && r.subEffects && r.subEffects.length > 0) {
      const inner = summarizeTriggerHighlight(r.subEffects);
      parts.push(`${r.trigger.timing}: ${inner || r.label}`);
    } else if (r.trigger && r.trigger.state !== 'resolved') {
      parts.push(r.trigger.timing);
    } else {
      const vals = r.values;
      const vTxt =
        vals.length >= 2
          ? `${vals[0]}→${vals[vals.length - 1]}`
          : vals[0] && vals[0] !== '生效'
            ? vals[0]
            : '';
      parts.push([r.label, vTxt].filter(Boolean).join(' '));
    }
  }
  return parts.join(' · ');
}

export function MetricGridBody({
  metrics,
  mode,
}: {
  metrics: VaryingMetricItem[];
  mode: 'skill' | 'np';
}) {
  if (metrics.length === 0) return null;

  const matrixMetrics = metrics.filter((m) => Boolean(m.matrixValues && m.matrixValues.length > 0));
  const nonMatrixMetrics = metrics.filter((m) => !(m.matrixValues && m.matrixValues.length > 0));

  const renderMatrixBlock = (matrixMetric: VaryingMetricItem, mIdx: number) => {
    const mat = matrixMetric.matrixValues ?? [];
    const ocCols = mat[0]?.length ?? 5;
    const ocHeaders = ['100%', '200%', '300%', '400%', '500%'];
    const minWidthPx = 42 + ocCols * 48;
    const colTemplate = `clamp(38px, 11vw, 46px) repeat(${ocCols}, minmax(0, 1fr))`;

    return (
      <div
        key={`mat-${matrixMetric.key}-${mIdx}`}
        className={mIdx > 0 ? 'border-t border-border/70' : ''}
      >
        {matrixMetric.label && (
          <div className="flex items-center justify-between gap-2 border-b border-border/50 bg-bg-tertiary/35 px-2.5 py-1 text-[10px]">
            <span className="font-semibold text-text-secondary">{matrixMetric.label}</span>
            <span className="font-mono text-[9px] text-text-muted">Lv × OC</span>
          </div>
        )}
        <div className="w-full overflow-x-auto">
          <div style={{ minWidth: `${minWidthPx}px` }}>
            <div
              className="grid divide-x divide-border/60 bg-bg-tertiary/30 text-center"
              style={{ gridTemplateColumns: colTemplate }}
            >
              <div className="px-1 py-1 font-mono text-[9px] font-semibold text-text-muted">
                {twd('wiki.detail.npOcCorner', '宝\\OC')}
              </div>
              {Array.from({ length: ocCols }, (_, c) => (
                <div key={`mh-${c}`} className="px-1 py-1 font-mono text-[9px] text-text-muted">
                  {ocHeaders[c] ?? `OC${c + 1}`}
                </div>
              ))}
            </div>
            {mat.map((rowVals, rIdx) => (
              <div
                key={`mr-${rIdx}`}
                className="grid divide-x divide-border/60 border-t border-border/50 text-center"
                style={{ gridTemplateColumns: colTemplate }}
              >
                <div className="bg-bg-tertiary/20 px-1 py-1 font-mono text-[9px] font-semibold text-text-secondary">
                  {twd('wiki.detail.npLevelShort', '{{lv}}宝', { lv: rIdx + 1 })}
                </div>
                {rowVals.map((v, cIdx) => (
                  <div
                    key={`mc-${rIdx}-${cIdx}`}
                    className={`px-1 py-1 font-mono text-[10px] ${
                      rIdx === mat.length - 1 && cIdx === rowVals.length - 1
                        ? 'font-bold text-accent'
                        : 'font-medium text-text-primary'
                    }`}
                  >
                    {renderCompactValue(v)}
                  </div>
                ))}
              </div>
            ))}
          </div>
        </div>
      </div>
    );
  };

  const renderNonMatrixSection = (list: VaryingMetricItem[], hasTopBorder: boolean) => {
    if (list.length === 0) return null;
    const showMetricLabels = shouldShowMetricLabels(list);

    const renderDimensionGroup = (
      groupMetrics: VaryingMetricItem[],
      groupIsOc: boolean,
      groupKey: string,
      groupTopBorder: boolean,
    ) => {
      const gMaxLen = Math.max(...groupMetrics.map((m) => m.values.length));
      const isSinglePureOc =
        groupIsOc &&
        groupMetrics.length === 1 &&
        !showMetricLabels &&
        !shouldShowMetricLabels(groupMetrics);
      const gShowLabels =
        !isSinglePureOc &&
        (showMetricLabels ||
          shouldShowMetricLabels(groupMetrics) ||
          groupIsOc ||
          (mode === 'np' && groupMetrics.some((m) => m.key === 'Rate')));
      const isMultiBand = !groupIsOc && gMaxLen >= 6;

      if (isMultiBand) {
        const bands = buildLevelBands(gMaxLen, 5);
        const colTemplate = gShowLabels
          ? 'clamp(46px, 14vw, 62px) repeat(5, minmax(0, 1fr))'
          : 'repeat(5, minmax(0, 1fr))';
        const minWidthPx = (gShowLabels ? 52 : 0) + 5 * 44;

        return (
          <div key={groupKey} className={groupTopBorder ? 'border-t border-border/70 bg-bg-secondary/30' : ''}>
            <div className="w-full overflow-x-auto">
              <div style={{ minWidth: `${minWidthPx}px` }}>
                {bands.map((band, bIdx) => (
                  <div
                    key={`band-${groupKey}-${band.start}`}
                    className={bIdx > 0 ? 'border-t border-border/70 bg-bg-secondary/35' : ''}
                  >
                    <div
                      className="grid divide-x divide-border/60 text-center"
                      style={{ gridTemplateColumns: colTemplate }}
                    >
                      {gShowLabels && (
                        <div className="flex items-center justify-center bg-bg-tertiary/30 px-1 py-1 font-mono text-[9px] font-semibold text-text-muted">
                          {twd('wiki.detail.levelHeader', '等级')}
                        </div>
                      )}
                      {Array.from({ length: band.cols }, (_, i) => {
                        const idx = band.start + i;
                        if (idx >= band.end) {
                          return (
                            <div
                              key={`hdr-pad-${groupKey}-${band.start}-${i}`}
                              aria-hidden="true"
                              className="bg-bg-tertiary/10 px-1 py-1"
                            />
                          );
                        }
                        const lv = idx + 1;
                        const isMax = lv === gMaxLen;
                        return (
                          <div
                            key={`hdr-${groupKey}-${lv}`}
                            className={`px-1 py-1 font-mono text-[9px] ${
                              isMax ? 'font-bold text-accent' : 'text-text-muted'
                            }`}
                          >
                            Lv.{lv}
                          </div>
                        );
                      })}
                    </div>
                    {groupMetrics.map((m, mIdx) => (
                      <div
                        key={`row-${groupKey}-${m.key}-${mIdx}-${band.start}`}
                        className="grid divide-x divide-border/60 border-t border-border/50 text-center"
                        style={{ gridTemplateColumns: colTemplate }}
                      >
                        {gShowLabels && (
                          <div
                            className={`flex items-center justify-center px-1 py-1.5 text-[10px] font-semibold ${
                              m.key === 'UseRate'
                                ? 'bg-rose-500/8 text-rose-700 dark:text-rose-300'
                                : m.key === 'Rate'
                                  ? 'bg-amber-500/8 text-amber-700 dark:text-amber-300'
                                  : 'bg-bg-tertiary/20 text-text-secondary'
                            }`}
                          >
                            {m.label}
                          </div>
                        )}
                        {Array.from({ length: band.cols }, (_, i) => {
                          const idx = band.start + i;
                          if (idx >= band.end) {
                            return (
                              <div
                                key={`cell-pad-${groupKey}-${m.key}-${band.start}-${i}`}
                                aria-hidden="true"
                                className="bg-bg-tertiary/10 px-1 py-1.5"
                              />
                            );
                          }
                          const lv = idx + 1;
                          const isMax = lv === gMaxLen;
                          const val = m.values[idx] ?? '—';
                          return (
                            <div
                              key={`cell-${groupKey}-${m.key}-${lv}`}
                              className={`px-1 py-1.5 font-mono text-[11px] ${
                                isMax ? 'font-bold text-accent' : 'font-medium text-text-primary'
                              }`}
                            >
                              {renderCompactValue(val)}
                            </div>
                          );
                        })}
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            </div>
          </div>
        );
      }

      const headers = groupIsOc
        ? gShowLabels
          ? ['100%', '200%', '300%', '400%', '500%']
          : ['OC100%', 'OC200%', 'OC300%', 'OC400%', 'OC500%']
        : mode === 'np'
          ? [1, 2, 3, 4, 5].map((n) => twd('wiki.detail.npLevelShort', '{{lv}}宝', { lv: n }))
          : Array.from({ length: gMaxLen }, (_, i) => `Lv.${i + 1}`);
      const colTemplate = gShowLabels
        ? `clamp(46px, 14vw, 62px) repeat(${gMaxLen}, minmax(0, 1fr))`
        : `repeat(${gMaxLen}, minmax(0, 1fr))`;
      const minWidthPx = (gShowLabels ? 52 : 0) + gMaxLen * 44;

      return (
        <div key={groupKey} className={groupTopBorder ? 'border-t border-border/70 bg-bg-secondary/30' : ''}>
          <div className="w-full overflow-x-auto">
            <div style={{ minWidth: `${minWidthPx}px` }}>
              <div
                className="grid divide-x divide-border/60 text-center"
                style={{ gridTemplateColumns: colTemplate }}
              >
                {gShowLabels && (
                  <div className="flex items-center justify-center bg-bg-tertiary/30 px-1 py-1 font-mono text-[9px] font-semibold text-text-muted">
                    {groupIsOc
                      ? 'OC'
                      : mode === 'np'
                        ? twd('wiki.detail.npHeader', '宝具')
                        : twd('wiki.detail.levelHeader', '等级')}
                  </div>
                )}
                {Array.from({ length: gMaxLen }, (_, i) => {
                  const isLast = i === gMaxLen - 1;
                  return (
                    <div
                      key={`nhdr-${groupKey}-${i}`}
                      className={`px-1 py-1 font-mono text-[9px] ${
                        isLast ? 'font-bold text-accent' : 'text-text-muted'
                      }`}
                    >
                      {headers[i] ?? (groupIsOc ? `${(i + 1) * 100}%` : `#${i + 1}`)}
                    </div>
                  );
                })}
              </div>
              {groupMetrics.map((m, mIdx) => (
                <div
                  key={`nrow-${groupKey}-${m.key}-${mIdx}`}
                  className="grid divide-x divide-border/60 border-t border-border/50 text-center"
                  style={{ gridTemplateColumns: colTemplate }}
                >
                  {gShowLabels && (
                    <div
                      className={`flex items-center justify-center px-1 py-1.5 text-[10px] font-semibold ${
                        m.key === 'UseRate'
                          ? 'bg-rose-500/8 text-rose-700 dark:text-rose-300'
                          : m.key === 'Rate'
                            ? 'bg-amber-500/8 text-amber-700 dark:text-amber-300'
                            : 'bg-bg-tertiary/20 text-text-secondary'
                      }`}
                    >
                      {m.label}
                    </div>
                  )}
                  {Array.from({ length: gMaxLen }, (_, i) => {
                    const isLast = i === gMaxLen - 1;
                    const val = m.values[i] ?? '—';
                    return (
                      <div
                        key={`ncell-${groupKey}-${m.key}-${i}`}
                        className={`px-1 py-1.5 font-mono text-[11px] ${
                          isLast ? 'font-bold text-accent' : 'font-medium text-text-primary'
                        }`}
                      >
                        {renderCompactValue(val)}
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
          </div>
        </div>
      );
    };

    const ocMetrics = list.filter((m) => m.isOc);
    const lvMetrics = list.filter((m) => !m.isOc);
    if (ocMetrics.length > 0 && lvMetrics.length > 0) {
      return (
        <div className={hasTopBorder ? 'border-t border-border/70' : ''}>
          {renderDimensionGroup(ocMetrics, true, `${mode}-oc`, false)}
          {renderDimensionGroup(lvMetrics, false, `${mode}-lv`, true)}
        </div>
      );
    }
    return renderDimensionGroup(list, ocMetrics.length > 0, `${mode}-single`, hasTopBorder);
  };

  if (matrixMetrics.length > 0) {
    return (
      <div>
        {matrixMetrics.map((m, idx) => renderMatrixBlock(m, idx))}
        {renderNonMatrixSection(nonMatrixMetrics, true)}
      </div>
    );
  }

  return renderNonMatrixSection(nonMatrixMetrics, false);
}

export function TriggerEffectCard({
  row,
  mode,
  depth,
  skillId,
  skillKeyPrefix,
  pickField,
  onTraitClick,
}: {
  row: SkillEffectRow;
  mode: 'skill' | 'np';
  depth: number;
  skillId?: number;
  skillKeyPrefix?: string;
  pickField?: AiFieldPicker;
  onTraitClick?: WikiTraitJumpHandler | null;
}) {
  const [expanded, setExpanded] = useState(depth < 2);
  const cond = splitConditionTokens(row.condition);
  const varyingMetrics = getVaryingMetrics(row);
  const suppMetrics = getFixedSupplementaryMetrics(row, varyingMetrics);
  const hasOcMetric =
    row.isOc || varyingMetrics.some((m) => m.isOc || Boolean(m.matrixValues && m.matrixValues.length > 0));
  const hasLvMetric = varyingMetrics.some((m) => !m.isOc || Boolean(m.matrixValues && m.matrixValues.length > 0));
  const mixedDims = hasOcMetric && hasLvMetric;
  const fixedVal = varyingMetrics.length === 0 ? (row.values[0]?.trim() ?? '') : '';
  const isPureDurationFixedVal = Boolean(
    !row.duration &&
      fixedVal &&
      PURE_DURATION_VALUE_RE.test(fixedVal) &&
      !row.label.includes('冷却') &&
      !row.label.includes('充能'),
  );
  const inlineDuration = row.duration || (isPureDurationFixedVal ? fixedVal : null);
  const showFixedVal = Boolean(
    fixedVal &&
      !isPureDurationFixedVal &&
      fixedVal !== '生效' &&
      fixedVal !== '触发' &&
      fixedVal !== '—',
  );
  const trig = row.trigger;
  const subEffects = row.subEffects ?? [];
  const subMode = resolveTriggerSubEffectsMode(subEffects, mode);
  const timingLabel = trig?.timing || twd('wiki.detail.triggerEffectFallback', '触发效果');
  const timingRepeatsLabel =
    normalizeCompareName(timingLabel) === normalizeCompareName(row.label);
  const rawLevelMapLabel = formatTriggerLevels(trig?.levels, mode);
  const levelMapLabel =
    trig?.levels && trig.levels.every((lv) => lv === 1) ? null : rawLevelMapLabel;
  const resolvedSkillName =
    trig &&
    trig.state === 'resolved' &&
    trig.skillName &&
    normalizeCompareName(trig.skillName) !== normalizeCompareName(row.label)
      ? trig.skillName
      : null;
  const preConds = filterRedundantPreConditions(cond.pre, row.label);
  const summary = useMemo(
    () => (subEffects.length > 0 ? summarizeTriggerHighlight(subEffects) : ''),
    [subEffects],
  );
  const nonResolvedNotice =
    trig && trig.state !== 'resolved'
      ? trig.state === 'cycle'
        ? trig.skillName
          ? twd('wiki.detail.triggerCycleNamed', '检测到触发循环（{{name}}）', {
              name: trig.skillName,
            })
          : twd('wiki.detail.triggerCycle', '检测到触发循环')
        : trig.state === 'missing'
          ? twd('wiki.detail.triggerMissing', '缺少子技能数据')
          : trig.skillName
            ? twd('wiki.detail.triggerDepthLimitNamed', '已达触发展开深度上限（{{name}}）', {
                name: trig.skillName,
              })
            : twd('wiki.detail.triggerDepthLimit', '已达触发展开深度上限')
      : null;

  const badgeText = timingRepeatsLabel
    ? subEffects.length > 0
      ? expanded
        ? twd('wiki.actions.collapse', '收起')
        : twd('wiki.actions.expand', '展开')
      : ''
    : timingLabel;
  const badgeInner = (
    <>
      {badgeText && <span>{badgeText}</span>}
      {subEffects.length > 0 && (
        <ChevronDown
          size={11}
          className={`transition-transform ${expanded ? 'rotate-180' : ''}`}
        />
      )}
    </>
  );

  return (
    <div className="overflow-hidden rounded-xl border border-accent/30 bg-bg-primary/80 text-[11px]">
      <div className="flex flex-wrap items-center justify-between gap-1.5 border-b border-border/70 bg-accent/6 px-2.5 py-1.5 sm:px-3">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          <TargetBadge target={row.target} />
          {preConds.map((c, ci) => (
            <ConditionPill
              key={`pc-${ci}`}
              row={row}
              token={c}
              kind="pre"
              onTraitClick={onTraitClick}
            />
          ))}
          <span className="min-w-0 break-words font-semibold leading-snug text-text-primary">
            <InlineTraitText row={row} slot="label" text={row.label} onTraitClick={onTraitClick} />
          </span>
          {cond.active.map((c, ci) => (
            <ConditionPill
              key={`ac-${ci}`}
              row={row}
              token={c}
              kind="active"
              onTraitClick={onTraitClick}
            />
          ))}
          {mixedDims ? (
            <span className={OC_PILL_CLS}>{twd('wiki.detail.lvPlusOc', '等级+OC')}</span>
          ) : (
            hasOcMetric && <span className={OC_PILL_CLS}>OC</span>
          )}
          {inlineDuration && <span className={DURATION_PILL_CLS}>{inlineDuration}</span>}
          {row.rate && <span className={RATE_PILL_CLS}>{row.rate}</span>}
          {row.useRate && <span className={USE_RATE_PILL_CLS}>{row.useRate}</span>}
          <StateModifierBadges modifiers={row.stateModifiers} />
          {suppMetrics.map((sm, si) => (
            <span key={`sm-${sm.key}-${si}`} className={SUPP_METRIC_PILL_CLS}>
              {sm.label} {sm.value}
            </span>
          ))}
          {showFixedVal && (
            <span className="shrink-0 font-mono font-bold text-accent">
              <InlineTraitText row={row} slot="value" text={fixedVal} onTraitClick={onTraitClick} />
            </span>
          )}
        </div>
        {subEffects.length > 0 ? (
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-accent/35 bg-accent/12 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-accent hover:bg-accent/20"
          >
            {badgeInner}
          </button>
        ) : badgeText ? (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-md border border-accent/25 bg-accent/8 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-accent/85">
            {badgeInner}
          </span>
        ) : null}
      </div>

      {(resolvedSkillName || levelMapLabel) && (
        <div className="flex flex-wrap items-center gap-1.5 border-b border-border/50 bg-bg-secondary/40 px-2.5 py-1 text-[10px] text-text-secondary sm:px-3">
          {resolvedSkillName && (
            <span className="break-words font-medium text-text-primary">
              {twd('wiki.detail.triggeredSkill', '触发技能：{{name}}', { name: resolvedSkillName })}
            </span>
          )}
          {levelMapLabel && (
            <span className="rounded bg-accent/10 px-1.5 py-0.5 font-mono text-[10px] font-medium text-accent">
              {levelMapLabel}
            </span>
          )}
        </div>
      )}

      {varyingMetrics.length > 0 && <MetricGridBody metrics={varyingMetrics} mode={mode} />}

      <UnresolvedNotesBanner notes={row.unresolvedNotes} />

      {nonResolvedNotice && (
        <div className="border-t border-amber-500/30 bg-amber-500/8 px-2.5 py-1.5 text-[11px] font-medium text-amber-700 dark:text-amber-300 sm:px-3">
          {nonResolvedNotice}
        </div>
      )}

      {subEffects.length > 0 && !expanded && summary && (
        <button
          type="button"
          onClick={() => setExpanded(true)}
          className="flex w-full items-center justify-between gap-2 border-t border-border/50 bg-bg-secondary/40 px-2.5 py-1.5 text-left text-[11px] text-text-secondary hover:bg-bg-hover sm:px-3"
        >
          <span className="min-w-0 break-words">
            {twd('wiki.detail.triggerResult', '触发结果：{{summary}}', { summary })}
          </span>
          <span className="shrink-0 text-[10px] font-semibold text-accent">
            {twd('wiki.actions.expand', '展开')}
          </span>
        </button>
      )}

      {subEffects.length > 0 && expanded && (
        <div className="border-t border-border/50 px-1.5 pb-2 pt-1 sm:px-2.5 sm:pb-2.5">
          <div className="border-l-2 border-accent/35 pl-1.5 sm:pl-2.5">
            <EffectValueTable
              effects={subEffects}
              mode={subMode}
              depth={depth + 1}
              skillId={skillId}
              skillKeyPrefix={skillKeyPrefix}
              pickField={pickField}
              onTraitClick={onTraitClick ?? undefined}
            />
          </div>
        </div>
      )}
    </div>
  );
}

export function EffectValueTable({
  effects,
  mode,
  depth = 0,
  selectOptions,
  castConditions,
  skillId,
  skillKeyPrefix = 'skill',
  pickField,
  disableOptionGrouping = false,
  onTraitClick,
}: {
  effects: SkillEffectRow[];
  mode: 'skill' | 'np';
  depth?: number;
  selectOptions?: SkillSelectOptionInfo;
  castConditions?: string[];
  skillId?: number;
  skillKeyPrefix?: string;
  pickField?: AiFieldPicker;
  disableOptionGrouping?: boolean;
  onTraitClick?: WikiTraitJumpHandler;
}) {
  const ctxTraitClick = useContext(WikiTraitJumpContext);
  const resolvedTraitClick = onTraitClick ?? ctxTraitClick;
  const hasOrphanSelect =
    !disableOptionGrouping && Boolean(selectOptions && selectOptions.buttons.length > 0);
  const hasCastConditions = depth === 0 && Boolean(castConditions && castConditions.length > 0);
  if (!effects.length && !hasOrphanSelect && !hasCastConditions) return null;

  const pick = pickField ?? ((_k: string, text: string) => text);

  type OptionGroupCluster = {
    groupNum: number;
    label?: string;
    weight?: number;
    rows: SkillEffectRow[];
  };

  type EffectBlock =
    | { kind: 'fixed'; rows: SkillEffectRow[]; startIdx: number }
    | { kind: 'triggered'; row: SkillEffectRow; startIdx: number }
    | { kind: 'scaling'; row: SkillEffectRow; startIdx: number }
    | {
        kind: 'optionContainer';
        optionKind: 'select' | 'random';
        groups: OptionGroupCluster[];
        startIdx: number;
      };

  // Preserve original skill/NP effect order, merging option/random branches of the same kind
  // into a single container anchored at first appearance (even when interleaved with common rows)
  // so option counts and random totalWeight remain accurate, and grouping adjacent fixed rows.
  const blocks: EffectBlock[] = [];
  for (let i = 0; i < effects.length; i += 1) {
    const row = effects[i];
    if (
      !disableOptionGrouping &&
      (row.optionKind === 'select' || row.optionKind === 'random') &&
      row.optionGroup != null
    ) {
      const optKind = row.optionKind;
      const existing = blocks.find(
        (b): b is Extract<EffectBlock, { kind: 'optionContainer' }> =>
          b.kind === 'optionContainer' && b.optionKind === optKind,
      );
      if (existing) {
        let grp = existing.groups.find((g) => g.groupNum === row.optionGroup);
        if (!grp) {
          grp = {
            groupNum: row.optionGroup,
            label: row.optionLabel,
            weight: row.randomWeight,
            rows: [],
          };
          existing.groups.push(grp);
        }
        if (!grp.label && row.optionLabel) grp.label = row.optionLabel;
        if (!grp.weight && row.randomWeight) grp.weight = row.randomWeight;
        grp.rows.push(row);
      } else {
        blocks.push({
          kind: 'optionContainer',
          optionKind: optKind,
          groups: [
            {
              groupNum: row.optionGroup,
              label: row.optionLabel,
              weight: row.randomWeight,
              rows: [row],
            },
          ],
          startIdx: i,
        });
      }
      continue;
    }

    const hasTrigger = Boolean(row.trigger || (row.subEffects && row.subEffects.length > 0));
    const varying = getVaryingMetrics(row);
    if (hasTrigger) {
      blocks.push({ kind: 'triggered', row, startIdx: i });
    } else if (varying.length === 0) {
      const prev = blocks[blocks.length - 1];
      if (prev && prev.kind === 'fixed') {
        prev.rows.push(row);
      } else {
        blocks.push({ kind: 'fixed', rows: [row], startIdx: i });
      }
    } else {
      blocks.push({ kind: 'scaling', row, startIdx: i });
    }
  }

  const hasSelectContainer = blocks.some(
    (b) => b.kind === 'optionContainer' && b.optionKind === 'select',
  );
  const orphanSelectButtons =
    !disableOptionGrouping &&
    !hasSelectContainer &&
    selectOptions &&
    selectOptions.buttons.length > 0
      ? selectOptions
      : null;

  return (
    <div className="mt-2.5 space-y-2">
      {hasCastConditions && (
        <div className="divide-y divide-border/60 overflow-hidden rounded-xl border border-rose-500/30 bg-rose-500/5 text-[11px]">
          {castConditions!.map((cc, ci) => {
            const text =
              skillId != null
                ? pick(`${skillKeyPrefix}:${skillId}:cast:${ci}`, cc)
                : cc;
            const isActRestriction = text.startsWith('仅') && text.endsWith('生效');
            return (
              <div
                key={`cast-row-${ci}`}
                className="flex items-start justify-between gap-2 px-2.5 py-1.5 sm:px-3"
              >
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-1">
                  <span
                    className={
                      isActRestriction
                        ? 'inline-flex shrink-0 items-center rounded-md border border-indigo-500/40 bg-indigo-500/12 px-1.5 py-0.5 text-[10px] font-semibold leading-snug text-indigo-700 dark:text-indigo-300'
                        : 'inline-flex shrink-0 items-center rounded-md border border-rose-500/40 bg-rose-500/12 px-1.5 py-0.5 text-[10px] font-semibold leading-snug text-rose-700 dark:text-rose-300'
                    }
                  >
                    {isActRestriction
                      ? twd('wiki.detail.actRestriction', '生效限制')
                      : twd('wiki.detail.castCondition', '使用条件')}
                  </span>
                  <span className="min-w-0 break-words font-medium leading-snug text-text-primary">
                    {text}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}
      {orphanSelectButtons && (
        <div className="rounded-xl border border-fuchsia-500/30 bg-fuchsia-500/6 px-2.5 py-2 text-[11px]">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-semibold text-fuchsia-700 dark:text-fuchsia-300">
              {orphanSelectButtons.title && skillId != null
                ? pick(
                    `${skillKeyPrefix}:${skillId}:select:title`,
                    orphanSelectButtons.title,
                    orphanSelectButtons.titleUntranslated,
                  )
                : orphanSelectButtons.title || twd('wiki.detail.selectBranchesFallback', '可选分支')}
            </span>
            {orphanSelectButtons.buttons.map((btn) => {
              const btnName =
                skillId != null
                  ? pick(
                      `${skillKeyPrefix}:${skillId}:select:btn:${btn.index}`,
                      btn.name,
                      btn.nameUntranslated,
                    )
                  : btn.name;
              return (
                <span
                  key={`opt-btn-${btn.index}`}
                  className="rounded-md border border-fuchsia-500/35 bg-bg-primary px-1.5 py-0.5 text-[10px] font-medium text-text-primary"
                >
                  {btn.index}. {btnName}
                </span>
              );
            })}
          </div>
        </div>
      )}

      {blocks.map((block) => {
        if (block.kind === 'optionContainer') {
          const isSelect = block.optionKind === 'select';
          const totalWeight = !isSelect
            ? block.groups.reduce((sum, g) => sum + (g.weight ?? 0), 0)
            : 0;
          const selectTitle =
            isSelect && selectOptions?.title
              ? skillId != null
                ? pick(
                    `${skillKeyPrefix}:${skillId}:select:title`,
                    selectOptions.title,
                    selectOptions.titleUntranslated,
                  )
                : selectOptions.title
              : null;
          return (
            <div
              key={`opt-${block.optionKind}-${block.startIdx}`}
              className={`overflow-hidden rounded-xl border ${
                isSelect
                  ? 'border-fuchsia-500/35 bg-fuchsia-500/5'
                  : 'border-amber-500/35 bg-amber-500/5'
              }`}
            >
              <div
                className={`flex flex-wrap items-center justify-between gap-1.5 border-b px-2.5 py-1.5 text-[11px] font-bold sm:px-3 ${
                  isSelect
                    ? 'border-fuchsia-500/25 bg-fuchsia-500/10 text-fuchsia-700 dark:text-fuchsia-300'
                    : 'border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                }`}
              >
                <span>
                  {isSelect
                    ? selectTitle
                      ? twd('wiki.detail.selectEffectTitled', '可选效果：{{title}}', { title: selectTitle })
                      : twd('wiki.detail.selectEffectDefault', '选择以下效果之一发动')
                    : twd('wiki.detail.randomEffectHeader', '随机发动以下效果之一')}
                </span>
                <span className="font-mono text-[10px] font-medium opacity-80">
                  {twd('wiki.detail.optionCount', '共 {{count}} 项', { count: block.groups.length })}
                </span>
              </div>
              <div className="space-y-2 p-2 sm:p-2.5">
                {block.groups.map((grp) => {
                  const matchedBtn = isSelect
                    ? selectOptions?.buttons.find((b) => b.index === grp.groupNum)
                    : undefined;
                  const resolvedBtnName = matchedBtn
                    ? skillId != null
                      ? pick(
                          `${skillKeyPrefix}:${skillId}:select:btn:${matchedBtn.index}`,
                          matchedBtn.name,
                          matchedBtn.nameUntranslated,
                        )
                      : matchedBtn.name
                    : null;
                  const groupHeading =
                    resolvedBtnName ||
                    grp.label ||
                    (isSelect
                      ? twd('wiki.detail.optionNumber', '选项 {{num}}', { num: grp.groupNum })
                      : twd('wiki.detail.randomBranchNumber', '随机分支 {{num}}', { num: grp.groupNum }));
                  const weightLabel =
                    !isSelect && grp.weight != null && grp.weight > 0
                      ? totalWeight === 100
                        ? `${grp.weight}%`
                        : totalWeight > 0
                          ? twd('wiki.detail.weightPct', '{{pct}}%（权重 {{weight}}）', {
                              pct: Math.round((grp.weight / totalWeight) * 1000) / 10,
                              weight: grp.weight,
                            })
                          : twd('wiki.detail.weightOnly', '权重 {{weight}}', { weight: grp.weight })
                      : null;
                  return (
                    <div
                      key={`opt-grp-${block.startIdx}-${grp.groupNum}`}
                      className="rounded-lg border border-border/75 bg-bg-primary/85 p-2"
                    >
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                        <span
                          className={`rounded-md px-1.5 py-0.5 text-[10px] font-bold ${
                            isSelect
                              ? 'bg-fuchsia-500/15 text-fuchsia-700 dark:text-fuchsia-300'
                              : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                          }`}
                        >
                          {isSelect
                            ? twd('wiki.detail.optionNumber', '选项 {{num}}', { num: grp.groupNum })
                            : twd('wiki.detail.branchNumber', '分支 {{num}}', { num: grp.groupNum })}
                        </span>
                        <span className="break-words font-semibold text-text-primary">
                          {groupHeading}
                        </span>
                        {matchedBtn?.originalName && matchedBtn.originalName !== resolvedBtnName && (
                          <span className="text-[10px] text-text-muted">
                            ({matchedBtn.originalName})
                          </span>
                        )}
                        {weightLabel && (
                          <span className="ml-auto rounded-md border border-amber-500/35 bg-amber-500/12 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-700 dark:text-amber-300">
                            {weightLabel}
                          </span>
                        )}
                      </div>
                      <EffectValueTable
                        effects={grp.rows}
                        mode={mode}
                        depth={depth}
                        skillId={skillId}
                        skillKeyPrefix={skillKeyPrefix}
                        pickField={pickField}
                        disableOptionGrouping
                        onTraitClick={resolvedTraitClick ?? undefined}
                      />
                    </div>
                  );
                })}
              </div>
            </div>
          );
        }

        if (block.kind === 'triggered') {
          return (
            <TriggerEffectCard
              key={`trig-${block.row.label}-${block.startIdx}`}
              row={block.row}
              mode={mode}
              depth={depth}
              skillId={skillId}
              skillKeyPrefix={skillKeyPrefix}
              pickField={pickField}
              onTraitClick={resolvedTraitClick}
            />
          );
        }

        if (block.kind === 'fixed') {
          return (
            <div
              key={`fixed-blk-${block.startIdx}`}
              className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border/80 bg-bg-primary/70 text-[11px]"
            >
              {block.rows.map((row, idx) => {
                const rawVal = row.values[0] ?? '—';
                const cond = splitConditionTokens(row.condition);
                const preConds = filterRedundantPreConditions(cond.pre, row.label);
                const suppMetrics = getFixedSupplementaryMetrics(row, []);
                const displayVal =
                  rawVal === '1' && row.label === '换人效果' ? '生效' : rawVal;
                const hideRedundantDispelVal =
                  displayVal === '解除' && row.label.endsWith('解除');
                const isPureDurationVal =
                  !row.duration &&
                  PURE_DURATION_VALUE_RE.test(displayVal) &&
                  !row.label.includes('冷却') &&
                  !row.label.includes('充能');
                const inlineDuration = row.duration || (isPureDurationVal ? displayVal : null);
                const isStatusOnlyVal = !isPureDurationVal && displayVal === '生效';
                return (
                  <div key={`fixed-${row.label}-${block.startIdx}-${idx}`}>
                    <div className="flex items-start justify-between gap-2 px-2.5 py-1.5 sm:px-3">
                      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-1">
                        <TargetBadge target={row.target} />
                        {preConds.map((c, ci) => (
                          <ConditionPill
                            key={`pc-${ci}`}
                            row={row}
                            token={c}
                            kind="pre"
                            onTraitClick={resolvedTraitClick}
                          />
                        ))}
                        <span className="min-w-0 break-words font-medium leading-snug text-text-primary">
                          <InlineTraitText
                            row={row}
                            slot="label"
                            text={row.label}
                            onTraitClick={resolvedTraitClick}
                          />
                        </span>
                        {cond.active.map((c, ci) => (
                          <ConditionPill
                            key={`ac-${ci}`}
                            row={row}
                            token={c}
                            kind="active"
                            onTraitClick={resolvedTraitClick}
                          />
                        ))}
                        {inlineDuration && (
                          <span className={DURATION_PILL_CLS}>{inlineDuration}</span>
                        )}
                        {row.rate && <span className={RATE_PILL_CLS}>{row.rate}</span>}
                        {row.useRate && <span className={USE_RATE_PILL_CLS}>{row.useRate}</span>}
                        <StateModifierBadges modifiers={row.stateModifiers} />
                        {suppMetrics.map((sm, si) => (
                          <span key={`sm-${sm.key}-${si}`} className={SUPP_METRIC_PILL_CLS}>
                            {sm.label} {sm.value}
                          </span>
                        ))}
                      </div>
                      {!hideRedundantDispelVal &&
                        !isPureDurationVal &&
                        (isStatusOnlyVal ? (
                          <span className={DURATION_PILL_CLS}>{displayVal}</span>
                        ) : (
                          <span className="shrink-0 font-mono font-bold text-accent">
                            <InlineTraitText
                              row={row}
                              slot="value"
                              text={displayVal}
                              onTraitClick={resolvedTraitClick}
                            />
                          </span>
                        ))}
                    </div>
                    <UnresolvedNotesBanner notes={row.unresolvedNotes} />
                  </div>
                );
              })}
            </div>
          );
        }

        const { row, startIdx } = block;
        const cond = splitConditionTokens(row.condition);
        const preConds = filterRedundantPreConditions(cond.pre, row.label);
        const varying = getVaryingMetrics(row);
        const suppMetrics = getFixedSupplementaryMetrics(row, varying);
        const hasOcMetric = varying.some((m) => m.isOc || Boolean(m.matrixValues && m.matrixValues.length > 0));
        const hasLvMetric = varying.some((m) => !m.isOc || Boolean(m.matrixValues && m.matrixValues.length > 0));
        const mixedDims = hasOcMetric && hasLvMetric;
        return (
          <div
            key={`scale-${row.label}-${startIdx}`}
            className="overflow-hidden rounded-xl border border-border/80 bg-bg-primary/70 text-[11px]"
          >
            <div className="flex flex-wrap items-center gap-1.5 border-b border-border/70 bg-bg-tertiary/40 px-2.5 py-1.5 sm:px-3">
              <TargetBadge target={row.target} />
              {preConds.map((c, ci) => (
                <ConditionPill
                  key={`pc-${ci}`}
                  row={row}
                  token={c}
                  kind="pre"
                  onTraitClick={resolvedTraitClick}
                />
              ))}
              <span className="min-w-0 break-words font-semibold leading-snug text-text-primary">
                <InlineTraitText
                  row={row}
                  slot="label"
                  text={row.label}
                  onTraitClick={resolvedTraitClick}
                />
              </span>
              {cond.active.map((c, ci) => (
                <ConditionPill
                  key={`ac-${ci}`}
                  row={row}
                  token={c}
                  kind="active"
                  onTraitClick={resolvedTraitClick}
                />
              ))}
              {mixedDims ? (
                <span className={OC_PILL_CLS}>{twd('wiki.detail.lvPlusOc', '等级+OC')}</span>
              ) : (
                hasOcMetric && <span className={OC_PILL_CLS}>OC</span>
              )}
              {row.duration && <span className={DURATION_PILL_CLS}>{row.duration}</span>}
              {row.rate && <span className={RATE_PILL_CLS}>{row.rate}</span>}
              {row.useRate && <span className={USE_RATE_PILL_CLS}>{row.useRate}</span>}
              <StateModifierBadges modifiers={row.stateModifiers} />
              {suppMetrics.map((sm, si) => (
                <span key={`sm-${sm.key}-${si}`} className={SUPP_METRIC_PILL_CLS}>
                  {sm.label} {sm.value}
                </span>
              ))}
            </div>
            <MetricGridBody metrics={varying} mode={mode} />
            <UnresolvedNotesBanner notes={row.unresolvedNotes} />
          </div>
        );
      })}
    </div>
  );
}

function MaterialBadgeGrid({
  items,
  onOpenItem,
}: {
  items: MaterialAmount[];
  onOpenItem: (id: number) => void;
}) {
  if (!items.length) return <span className="text-xs text-text-muted">{twd('wiki.detail.none', '无')}</span>;
  return (
    <div className="flex flex-wrap gap-1.5">
      {items.map((it) => (
        <button
          key={it.itemId}
          type="button"
          onClick={() => onOpenItem(it.itemId)}
          title={it.name}
          className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-bg-primary px-2 py-1 text-xs hover:border-accent/60 hover:bg-bg-hover active:scale-[0.98] transition"
        >
          {it.icon && (
            <FgoAssetImage
              src={it.icon}
              alt={it.name}
              className="h-6 w-6 rounded object-contain shrink-0"
            />
          )}
          <span className="max-w-[92px] lg:max-w-[140px] truncate text-text-primary">{it.name}</span>
          <span className="font-mono font-semibold text-accent">×{it.amount}</span>
        </button>
      ))}
    </div>
  );
}

function UpgradeTable({
  title,
  stages,
  onOpenItem,
  anchorId,
}: {
  title: string;
  stages: UpgradeStageCost[];
  onOpenItem: (id: number) => void;
  anchorId?: string;
}) {
  if (!stages.length) return null;
  return (
    <section
      data-wiki-anchor={anchorId}
      className="rounded-2xl border border-border bg-bg-secondary overflow-hidden"
    >
      <div className="flex items-center justify-between border-b border-border bg-bg-tertiary/40 px-3.5 py-2.5">
        <h3 className="text-xs font-bold tracking-wide text-text-primary">{title}</h3>
        <span className="text-[11px] text-text-muted">
          {twd('wiki.detail.clickMaterialHint', '点击素材查看详情')}
        </span>
      </div>
      <div className="divide-y divide-border/70">
        {stages.map((st) => (
          <div key={st.stage} className="flex flex-col gap-2 px-3.5 py-2.5 sm:flex-row sm:items-center">
            <div className="flex items-center justify-between sm:w-28 sm:flex-col sm:items-start shrink-0">
              <span className="rounded-md bg-accent/12 px-2 py-0.5 text-xs font-semibold text-accent">
                {st.stage}
              </span>
              <span className="font-mono text-[11px] text-text-secondary sm:mt-1">
                {formatQp(st.qp)} QP
              </span>
            </div>
            <div className="min-w-0 flex-1">
              <MaterialBadgeGrid items={st.items} onOpenItem={onOpenItem} />
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

export function resolveSkillVersionLabel(
  versions: WikiSkillDetail[],
  index: number,
  trFields?: Record<string, string> | null,
  untranslatedFields?: string[],
): string {
  const v = versions[index];
  if (!v) return twd('wiki.detail.formNumber', '形态 {{num}}', { num: index + 1 });
  if (v.variantLabel) {
    return v.variantLabel;
  }
  const unlabeled = versions.filter((x) => !x.variantLabel);
  const unlabeledIsStrengthening =
    unlabeled.length > 1 &&
    unlabeled.some((x) => x.strengthStatus >= 2) &&
    new Set(unlabeled.map((x) => x.strengthStatus)).size > 1;
  if (unlabeledIsStrengthening) {
    const uIdx = unlabeled.indexOf(v);
    if (unlabeled.length === 2) {
      return uIdx === 0
        ? twd('wiki.detail.beforeUpgrade', '强化前')
        : twd('wiki.detail.afterUpgrade', '强化后');
    }
    return uIdx === 0
      ? twd('wiki.detail.initialVersion', '初始')
      : twd('wiki.detail.upgradeNumber', '强化 {{num}}', { num: uIdx });
  }
  if (
    unlabeled.length === 1 &&
    versions.some((x) => x.strengthStatus >= 2 && x.strengthStatus !== v.strengthStatus)
  ) {
    return v.strengthStatus < 2
      ? twd('wiki.detail.initialVersion', '初始')
      : twd('wiki.detail.afterUpgrade', '强化后');
  }
  if (versions.length >= 4) {
    const pick = createAiFieldPicker(trFields, untranslatedFields);
    const nm = pick(`skill:${v.id}:name`, v.name, v.nameUntranslated);
    return nm || twd('wiki.detail.formNumber', '形态 {{num}}', { num: index + 1 });
  }
  return twd('wiki.detail.formNumber', '形态 {{num}}', { num: index + 1 });
}

export function resolveDefaultSkillVersionIndex(versions: readonly WikiSkillDetail[]): number {
  if (versions.length <= 1) return 0;
  const regionDefaultIdx = versions.findIndex((v) => Boolean(v.isDefault));
  if (regionDefaultIdx >= 0) return regionDefaultIdx;

  // Distinguish real strengthening quests (`strengthStatus >= 2`) from multi-form / ascension switches
  // (e.g. U-Olga Marie, Melusine, Ptolemaios) and SkillRankUp dynamic stage chains
  // (e.g. Beni-enma Berserker 6-dish cycle, Summer Kiara rank-up stages, Mash Paladin Sword-Loaded S2).
  const unlabeledVersions = versions.filter((v) => !v.variantLabel);
  const isStrengtheningSeries =
    unlabeledVersions.length > 1 &&
    unlabeledVersions.some((v) => v.strengthStatus >= 2) &&
    new Set(unlabeledVersions.map((v) => v.strengthStatus)).size > 1;
  if (isStrengtheningSeries) {
    const releasedUnlabeled = unlabeledVersions.filter((v) => v.releasedInRegion !== false);
    const pool = releasedUnlabeled.length > 0 ? releasedUnlabeled : unlabeledVersions;
    return versions.lastIndexOf(pool[pool.length - 1]);
  }
  const firstReleasedIdx = versions.findIndex((v) => v.releasedInRegion !== false);
  return firstReleasedIdx >= 0 ? firstReleasedIdx : 0;
}

export function resolveDefaultNpVersionIndex(versions: readonly WikiNpDetail[]): number {
  if (versions.length <= 1) return 0;
  const regIdx = versions.findIndex((v) => Boolean(v.isDefault));
  if (regIdx >= 0) return regIdx;

  const hasModeSwitch = versions.some((v) => v.slot >= 90);
  const isStrengtheningSeries =
    !hasModeSwitch &&
    versions.some((v) => v.strengthStatus >= 2) &&
    new Set(versions.map((v) => v.strengthStatus)).size > 1;
  if (isStrengtheningSeries) {
    const releasedIdxs = versions
      .map((v, idx) => ({ v, idx }))
      .filter(({ v }) => v.releasedInRegion !== false);
    if (releasedIdxs.length > 0) {
      return releasedIdxs[releasedIdxs.length - 1].idx;
    }
    return versions.length - 1;
  }

  const normalIdxs = versions
    .map((v, idx) => ({ v, idx }))
    .filter(({ v }) => v.slot < 90);
  if (normalIdxs.length > 0 && normalIdxs.some(({ v }) => v.strengthStatus >= 2)) {
    const releasedNormal = normalIdxs.filter(({ v }) => v.releasedInRegion !== false);
    const pool = releasedNormal.length > 0 ? releasedNormal : normalIdxs;
    return pool[pool.length - 1].idx;
  }
  const firstReleasedNormal = normalIdxs.find(({ v }) => v.releasedInRegion !== false);
  if (firstReleasedNormal) return firstReleasedNormal.idx;
  const firstReleased = versions.findIndex((v) => v.releasedInRegion !== false);
  return firstReleased >= 0 ? firstReleased : 0;
}

export function isVersionUnreleasedInRegion<
  T extends {
    strengthStatus: number;
    isDefault?: boolean;
    releasedInRegion?: boolean;
    variantLabel?: string;
  },
>(versions: readonly T[], index: number, isStrengtheningSeries: boolean): boolean {
  const v = versions[index];
  if (!v) return false;
  if (typeof v.releasedInRegion === 'boolean') {
    return !v.releasedInRegion;
  }
  if (!isStrengtheningSeries || v.variantLabel) return false;
  const regionDefaultIdx = versions.findIndex((item) => Boolean(item.isDefault));
  if (regionDefaultIdx < 0) return false;
  const defaultVer = versions[regionDefaultIdx];
  return (
    index > regionDefaultIdx &&
    !defaultVer.variantLabel &&
    v.strengthStatus > defaultVer.strengthStatus
  );
}

export function buildVersionSelectionSignature(
  versions: ReadonlyArray<{
    id: number;
    isDefault?: boolean;
    releasedInRegion?: boolean;
  }>,
): string {
  return versions
    .map((v) => `${v.id}:${v.isDefault ? '1' : '0'}:${v.releasedInRegion === false ? '0' : '1'}`)
    .join('|');
}

export interface VersionSelectionState {
  sig: string;
  idx: number;
}

export function resolveSelectedVersionIndex(
  selectionState: VersionSelectionState,
  versionSignature: string,
  defaultIdx: number,
  versionCount: number,
): number {
  const rawIdx = selectionState.sig === versionSignature ? selectionState.idx : defaultIdx;
  return Math.min(Math.max(rawIdx, 0), Math.max(versionCount - 1, 0));
}

export function GroupedActiveSkillCard({
  slot,
  versions,
  trFields,
  untranslatedFields,
  anchorId,
  onSelectionChange,
}: {
  slot: number;
  versions: WikiSkillDetail[];
  trFields?: Record<string, string> | null;
  untranslatedFields?: string[];
  anchorId?: string;
  onSelectionChange?: (versionIdx: number, nameVariantIdx: number) => void;
}) {
  const unlabeledVersions = versions.filter((v) => !v.variantLabel);
  const isStrengtheningSeries =
    unlabeledVersions.length > 1 &&
    unlabeledVersions.some((v) => v.strengthStatus >= 2) &&
    new Set(unlabeledVersions.map((v) => v.strengthStatus)).size > 1;
  const defaultIdx = useMemo(() => resolveDefaultSkillVersionIndex(versions), [versions]);
  const versionSignature = useMemo(
    () => buildVersionSelectionSignature(versions),
    [versions],
  );
  const [selectionState, setSelectionState] = useState<VersionSelectionState>(() => ({
    sig: versionSignature,
    idx: defaultIdx,
  }));
  const clampedIdx = resolveSelectedVersionIndex(
    selectionState,
    versionSignature,
    defaultIdx,
    versions.length,
  );
  const pick = useMemo(
    () => createAiFieldPicker(trFields, untranslatedFields),
    [trFields, untranslatedFields],
  );
  const skill = versions[clampedIdx] ?? versions[0];
  const {
    nameVariantIdx,
    setNameVariantIdx,
    baseShownName,
    shownName,
    shownOriginalName,
  } = useSkillNameVariant(skill, 'skill', pick);
  useEffect(() => {
    setSelectionState((prev) =>
      prev.sig === versionSignature && prev.idx === defaultIdx
        ? prev
        : { sig: versionSignature, idx: defaultIdx },
    );
    setNameVariantIdx(-1);
  }, [versionSignature, defaultIdx, setNameVariantIdx]);
  if (!skill) return null;
  const hasUnreleasedVersion = versions.some((_, i) =>
    isVersionUnreleasedInRegion(versions, i, isStrengtheningSeries),
  );
  const isSelectedUnreleased = isVersionUnreleasedInRegion(
    versions,
    clampedIdx,
    isStrengtheningSeries,
  );
  const showCurrentRegionBadge =
    versions.length > 1 &&
    hasUnreleasedVersion &&
    !isSelectedUnreleased &&
    clampedIdx === defaultIdx;
  const cdStart = skill.coolDown[0];
  const cdEnd = skill.coolDown[skill.coolDown.length - 1];
  const shownDetail = pick(`skill:${skill.id}:detail`, skill.detail, skill.detailUntranslated);
  const shownUnlockSummary = skill.unlockCondition?.summary
    ? pick(
        `skill:${skill.id}:unlock`,
        skill.unlockCondition.summary,
        skill.unlockCondition.summaryUntranslated,
      )
    : null;

  const versionLabel = (_v: WikiSkillDetail, i: number): string =>
    resolveSkillVersionLabel(versions, i, trFields, untranslatedFields);

  return (
    <div
      data-wiki-anchor={anchorId}
      className="rounded-2xl border border-border bg-bg-secondary p-3.5 shadow-xs"
    >
      <div className="flex items-start gap-3">
        <FgoAssetImage
          src={skill.icon}
          alt={shownName}
          className="h-11 w-11 shrink-0 rounded-xl border border-border bg-bg-primary p-0.5 object-contain"
          fallback={
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-border bg-bg-primary text-xs font-bold text-text-muted">
              S{slot}
            </div>
          }
        />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="rounded-md bg-accent/15 px-1.5 py-0.5 text-[10px] font-bold text-accent">
              {twd('wiki.detail.skillSlot', '技能 {{slot}}', { slot })}
            </span>
            <h4 className="text-sm font-bold text-text-primary">{shownName}</h4>
            {isSelectedUnreleased && (
              <span
                data-testid="wiki-version-unreleased-badge"
                className="rounded-md border border-amber-500/35 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300"
              >
                {twd('wiki.detail.unreleasedInCurrentRegion', '当前区服未实装')}
              </span>
            )}
            {showCurrentRegionBadge && (
              <span
                data-testid="wiki-version-current-region-badge"
                className="rounded-md border border-border bg-bg-primary px-1.5 py-0.5 text-[10px] font-medium text-text-secondary"
              >
                {twd('wiki.detail.currentRegionDefault', '当前区服')}
              </span>
            )}
            {cdStart != null && (
              <span className="ml-auto rounded-full border border-border bg-bg-primary px-2 py-0.5 font-mono text-[11px] text-text-secondary">
                CD {cdStart === cdEnd ? cdStart : `${cdStart}→${cdEnd}`}
              </span>
            )}
          </div>
          <OriginalNameSubtitle name={shownName} originalName={shownOriginalName} />
          <UnlockConditionBadges
            unlockCondition={skill.unlockCondition}
            shownSummary={shownUnlockSummary}
          />
          <SkillScriptNotesBadges notes={skill.scriptNotes} />
          <SkillNameVariantsBar
            skill={skill}
            keyPrefix="skill"
            baseShownName={baseShownName}
            selectedIdx={nameVariantIdx}
            onSelectIdx={(ni) => {
              setNameVariantIdx(ni);
              onSelectionChange?.(clampedIdx, ni);
            }}
            pick={pick}
          />
          {versions.length > 1 && (
            <div className="mt-2 inline-flex max-w-full flex-wrap gap-1 rounded-lg border border-border bg-bg-primary p-0.5">
              {versions.map((v, i) => {
                const unreleased = isVersionUnreleasedInRegion(versions, i, isStrengtheningSeries);
                const label = versionLabel(v, i);
                return (
                  <button
                    key={v.id}
                    type="button"
                    aria-pressed={i === clampedIdx}
                    title={
                      unreleased
                        ? `${label} · ${twd('wiki.detail.unreleasedInCurrentRegion', '当前区服未实装')}`
                        : label
                    }
                    onClick={() => {
                      setSelectionState({ sig: versionSignature, idx: i });
                      setNameVariantIdx(-1);
                      onSelectionChange?.(i, -1);
                    }}
                    className={`max-w-[190px] lg:max-w-[260px] truncate rounded-md px-2 py-0.5 text-[11px] font-medium transition ${
                      i === clampedIdx
                        ? 'accent-action shadow-xs'
                        : unreleased
                          ? 'text-text-muted hover:text-text-primary'
                          : 'text-text-secondary hover:text-text-primary'
                    }`}
                  >
                    {label}
                    {unreleased ? ` · ${twd('wiki.detail.unreleasedShort', '未实装')}` : ''}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>
      {shownDetail && (
        <LocalizableTextBlock
          fieldKey={`skill:${skill.id}:detail`}
          officialText={skill.detail}
          explicitUntranslated={skill.detailUntranslated}
          shownText={shownDetail}
          className="mt-2.5 rounded-xl bg-bg-primary/80 px-3 py-2 text-xs leading-relaxed text-text-primary"
        />
      )}
      <EffectValueTable
        effects={skill.effects}
        mode="skill"
        selectOptions={skill.selectOptions}
        castConditions={skill.castConditions}
        skillId={skill.id}
        skillKeyPrefix="skill"
        pickField={pick}
      />
    </div>
  );
}

export function NoblePhantasmCard({
  versions,
  trFields,
  untranslatedFields,
  baseNpGainAtk,
  baseNpGainDef,
}: {
  versions: WikiNpDetail[];
  trFields?: Record<string, string> | null;
  untranslatedFields?: string[];
  baseNpGainAtk?: number;
  baseNpGainDef?: number;
}) {
  const hasModeSwitch = versions.some((v) => v.slot >= 90);
  const hasCardOrCategorySwitch =
    new Set(versions.map((v) => `${v.card}-${v.npCategory}`)).size > 1;
  const isStrengtheningSeries =
    !hasModeSwitch &&
    versions.some((v) => v.strengthStatus >= 2) &&
    new Set(versions.map((v) => v.strengthStatus)).size > 1;

  // Prefer region-default NP (from Chaldea td_priority), falling back to latest released strengthened normal NP
  const defaultIdx = useMemo(() => resolveDefaultNpVersionIndex(versions), [versions]);
  const versionSignature = useMemo(
    () => buildVersionSelectionSignature(versions),
    [versions],
  );
  const [selectionState, setSelectionState] = useState<VersionSelectionState>(() => ({
    sig: versionSignature,
    idx: defaultIdx,
  }));
  const clampedIdx = resolveSelectedVersionIndex(
    selectionState,
    versionSignature,
    defaultIdx,
    versions.length,
  );
  const [overwriteIdx, setOverwriteIdx] = useState<number>(-1);
  useEffect(() => {
    setSelectionState((prev) =>
      prev.sig === versionSignature && prev.idx === defaultIdx
        ? prev
        : { sig: versionSignature, idx: defaultIdx },
    );
    setOverwriteIdx(-1);
  }, [versionSignature, defaultIdx]);
  const pick = useMemo(
    () => createAiFieldPicker(trFields, untranslatedFields),
    [trFields, untranslatedFields],
  );
  const np = versions[clampedIdx] ?? versions[0];
  if (!np) return null;
  const hasUnreleasedVersion = versions.some((_, i) =>
    isVersionUnreleasedInRegion(versions, i, isStrengtheningSeries),
  );
  const isSelectedUnreleased = isVersionUnreleasedInRegion(
    versions,
    clampedIdx,
    isStrengtheningSeries,
  );
  const showCurrentRegionBadge =
    versions.length > 1 &&
    hasUnreleasedVersion &&
    !isSelectedUnreleased &&
    clampedIdx === defaultIdx;
  const cm = cardMeta(np.card);
  const isSupportNp = np.npCategory === 'support';
  const overwriteVariants = np.overwriteVariants ?? [];
  const effectiveOverwriteIdx = selectionState.sig === versionSignature ? overwriteIdx : -1;
  const activeOverwrite =
    effectiveOverwriteIdx >= 0 && effectiveOverwriteIdx < overwriteVariants.length
      ? overwriteVariants[effectiveOverwriteIdx]
      : null;

  const baseShownName = pick(
    `np:${np.id}:name`,
    np.name || np.originalName,
    np.nameUntranslated,
  );
  const shownName = activeOverwrite?.name
    ? pick(
        `np:${np.id}:overwrite:${effectiveOverwriteIdx}:name`,
        activeOverwrite.name,
        activeOverwrite.nameUntranslated,
      )
    : baseShownName;
  const shownOriginalName = activeOverwrite?.originalName || np.originalName;
  const baseShownRuby = np.ruby ? pick(`np:${np.id}:ruby`, np.ruby, np.rubyUntranslated) : '';
  const shownRuby = activeOverwrite?.ruby
    ? pick(
        `np:${np.id}:overwrite:${effectiveOverwriteIdx}:ruby`,
        activeOverwrite.ruby,
        activeOverwrite.rubyUntranslated,
      )
    : baseShownRuby;
  const shownRank = activeOverwrite?.rank || np.rank;
  const shownNpTypeLabel = activeOverwrite?.npTypeLabel || np.npTypeLabel;
  const shownDetail = pick(`np:${np.id}:detail`, np.detail, np.detailUntranslated);
  const shownUnlockSummary = np.unlockCondition?.summary
    ? pick(
        `np:${np.id}:unlock`,
        np.unlockCondition.summary,
        np.unlockCondition.summaryUntranslated,
      )
    : null;

  const npVersionLabel = (v: WikiNpDetail, i: number): string => {
    if (versions.length >= 4 && !hasModeSwitch) {
      const nm = pick(`np:${v.id}:name`, v.name || v.originalName, v.nameUntranslated);
      const shortNm = nm
        ? nm.replace(/^假想宝具\s*/, '')
        : twd('wiki.detail.formNumber', '形态 {{num}}', { num: i + 1 });
      return `${i + 1}. ${shortNm}`;
    }
    if (hasModeSwitch || (hasCardOrCategorySwitch && !isStrengtheningSeries)) {
      const m = cardMeta(v.card);
      const npCatText = npTypeLabel(v.npCategory);
      const base = npCatText && npCatText !== '—' ? `${m.code}·${npCatText}` : m.code;
      const sameGroup = versions.filter((x) => x.card === v.card && x.npCategory === v.npCategory);
      if (sameGroup.length > 1) {
        if (v.strengthStatus >= 2 && sameGroup.some((x) => x.strengthStatus < 2)) {
          return twd('wiki.detail.upgradedSuffix', '{{base}}(强化)', { base });
        }
        const firstBaseDmg = (npItem: WikiNpDetail): number => {
          const row = npItem.effects.find((e) => e.label === '宝具倍率');
          const n = parseFloat((row?.values[0] ?? '').replace('%', ''));
          return Number.isFinite(n) ? n : 0;
        };
        const myDmg = firstBaseDmg(v);
        const minDmg = Math.min(...sameGroup.map(firstBaseDmg));
        const maxDmg = Math.max(...sameGroup.map(firstBaseDmg));
        if (maxDmg > minDmg && myDmg === maxDmg) {
          return twd('wiki.detail.upgradedSuffix', '{{base}}(强化)', { base });
        }
        if (v.strengthStatus >= 2 && sameGroup.every((x) => x.strengthStatus >= 2)) {
          const pos = sameGroup.findIndex((x) => x.id === v.id);
          return `${base} ${pos + 1}`;
        }
        if (maxDmg === minDmg && sameGroup.every((x) => x.strengthStatus === v.strengthStatus)) {
          const pos = sameGroup.findIndex((x) => x.id === v.id);
          return `${base} ${pos + 1}`;
        }
      }
      return versions.length === 2 && !hasModeSwitch
        ? `${twd('wiki.detail.formNumber', '形态 {{num}}', { num: i + 1 })} (${base})`
        : base;
    }
    if (isStrengtheningSeries) {
      if (versions.length === 2) {
        return i === 0
          ? twd('wiki.detail.beforeUpgrade', '强化前')
          : twd('wiki.detail.afterUpgrade', '强化后');
      }
      return i === 0
        ? twd('wiki.detail.initialVersion', '初始')
        : twd('wiki.detail.upgradeNumber', '强化 {{num}}', { num: i });
    }
    return twd('wiki.detail.formNumber', '形态 {{num}}', { num: i + 1 });
  };

  const showNpGainLine = Boolean(
    np.npGain &&
      (hasDistinctCardNpGain(np.npGain) ||
        baseNpGainAtk == null ||
        baseNpGainDef == null ||
        Math.abs(np.npGain.np - baseNpGainAtk) > 1e-4 ||
        Math.abs(np.npGain.defence - baseNpGainDef) > 1e-4),
  );

  return (
    <div className="overflow-hidden rounded-2xl border border-border bg-bg-secondary shadow-xs">
      {/* Mooncell-style card-color banner */}
      <div className={`bg-gradient-to-r ${cm.headerBg} px-4 py-3 text-white`}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            {shownRuby && <div className="text-[10px] opacity-85">{shownRuby}</div>}
            <h3 className="text-base font-bold leading-snug">{shownName}</h3>
            <OriginalNameSubtitle name={shownName} originalName={shownOriginalName} light />
          </div>
          <div className="flex items-center gap-1.5 text-[11px] font-semibold">
            <span className="rounded-md bg-black/25 px-2 py-0.5">{cm.label}</span>
            {(() => {
              const npCatText = npTypeLabel(np.npCategory);
              if (!npCatText || npCatText === '—') return null;
              return <span className="rounded-md bg-black/25 px-2 py-0.5">{npCatText}</span>;
            })()}
            {shownRank && <span className="rounded-md bg-black/25 px-2 py-0.5">{shownRank}</span>}
          </div>
        </div>
        <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px] opacity-90">
          {shownNpTypeLabel && <span>{shownNpTypeLabel}</span>}
          {np.npHits > 0 && (
            <span>
              ·{' '}
              <span
                className={isSupportNp ? 'line-through opacity-70' : undefined}
                title={isSupportNp ? twd('wiki.detail.supportNpNoDamage', '辅助宝具不造成直接伤害') : undefined}
              >
                {np.npHits} Hits
              </span>
            </span>
          )}
          {versions.length > 1 && (
            <div className="ml-auto inline-flex max-w-full flex-wrap gap-1 rounded-lg bg-black/25 p-0.5">
              {versions.map((v, i) => {
                const unreleased = isVersionUnreleasedInRegion(versions, i, isStrengtheningSeries);
                const label = npVersionLabel(v, i);
                return (
                  <button
                    key={v.id}
                    type="button"
                    aria-pressed={i === clampedIdx}
                    title={
                      unreleased
                        ? `${label} · ${twd('wiki.detail.unreleasedInCurrentRegion', '当前区服未实装')}`
                        : label
                    }
                    onClick={() => {
                      setSelectionState({ sig: versionSignature, idx: i });
                      setOverwriteIdx(-1);
                    }}
                    className={`max-w-[195px] lg:max-w-[260px] truncate rounded-md px-2 py-0.5 text-[11px] font-medium transition ${
                      i === clampedIdx
                        ? 'bg-bg-secondary text-text-primary shadow-xs'
                        : unreleased
                          ? 'text-white/65 hover:text-white'
                          : 'text-white/85 hover:text-white'
                    }`}
                  >
                    {label}
                    {unreleased ? ` · ${twd('wiki.detail.unreleasedShort', '未实装')}` : ''}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>

      <div className="p-3.5">
        {(isSelectedUnreleased ||
          showCurrentRegionBadge ||
          shownUnlockSummary ||
          formatUnlockReleaseDates(np.unlockCondition).length > 0 ||
          (np.scriptNotes && np.scriptNotes.length > 0) ||
          (np.npDistribution && np.npDistribution.length > 0) ||
          showNpGainLine ||
          overwriteVariants.length > 0) && (
          <div className="mb-2.5 space-y-1.5">
            {(isSelectedUnreleased || showCurrentRegionBadge) && (
              <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                {isSelectedUnreleased && (
                  <span
                    data-testid="wiki-version-unreleased-badge"
                    className="rounded-md border border-amber-500/35 bg-amber-500/10 px-1.5 py-0.5 font-semibold text-amber-700 dark:text-amber-300"
                  >
                    {twd('wiki.detail.unreleasedInCurrentRegion', '当前区服未实装')}
                  </span>
                )}
                {showCurrentRegionBadge && (
                  <span
                    data-testid="wiki-version-current-region-badge"
                    className="rounded-md border border-border bg-bg-primary px-1.5 py-0.5 font-medium text-text-secondary"
                  >
                    {twd('wiki.detail.currentRegionDefault', '当前区服')}
                  </span>
                )}
              </div>
            )}
            <UnlockConditionBadges
              unlockCondition={np.unlockCondition}
              shownSummary={shownUnlockSummary}
              className=""
            />
            <SkillScriptNotesBadges notes={np.scriptNotes} className="" />
            {np.npDistribution && np.npDistribution.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-text-secondary">
                <span className="font-semibold text-text-muted">
                  {twd('wiki.detail.hitDistribution', 'Hit 伤害占比：')}
                </span>
                <span
                  className={`font-mono ${isSupportNp ? 'line-through opacity-70 text-text-muted' : 'text-text-primary'}`}
                  title={isSupportNp ? twd('wiki.detail.supportNpNoDamage', '辅助宝具不造成直接伤害') : undefined}
                >
                  {np.npDistribution.map((pct) => `${pct}%`).join(' / ')}
                </span>
              </div>
            )}
            {showNpGainLine && np.npGain && (
              <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-text-secondary">
                <span className="font-semibold text-text-muted">
                  {twd('wiki.detail.npGainRate', 'NP 获取率：')}
                </span>
                {hasDistinctCardNpGain(np.npGain) ? (
                  <span className="font-mono text-text-primary">
                    A {np.npGain.arts.toFixed(2)}% · B {np.npGain.buster.toFixed(2)}% · Q{' '}
                    {np.npGain.quick.toFixed(2)}% · EX {np.npGain.extra.toFixed(2)}% ·{' '}
                    {twd('wiki.detail.npShort', '宝具')} {np.npGain.np.toFixed(2)}% ·{' '}
                    {twd('wiki.detail.defShort', '受击')} {np.npGain.defence.toFixed(1)}%
                  </span>
                ) : (
                  <span className="font-mono text-text-primary">
                    {twd('wiki.detail.npShort', '宝具')} {np.npGain.np.toFixed(2)}% ·{' '}
                    {twd('wiki.detail.defShort', '受击')} {np.npGain.defence.toFixed(1)}%
                  </span>
                )}
              </div>
            )}
            {overwriteVariants.length > 0 && (
              <div className="flex flex-wrap items-center gap-1 text-[10px]">
                <span className="text-text-muted">
                  {twd('wiki.detail.ascCostumeOverwrite', '再临 / 灵衣覆写：')}
                </span>
                <button
                  type="button"
                  onClick={() => setOverwriteIdx(-1)}
                  className={`rounded-md border px-1.5 py-0.5 font-medium transition ${
                    effectiveOverwriteIdx === -1
                      ? 'border-accent bg-accent/15 text-accent'
                      : 'border-border bg-bg-primary text-text-secondary hover:text-text-primary'
                  }`}
                >
                  {twd('wiki.detail.defaultLabel', '默认')}
                </button>
                {overwriteVariants.map((ov, oi) => {
                  const ovLabel = pick(`np:${np.id}:overwrite:${oi}:label`, ov.label);
                  const ovName = ov.name
                    ? pick(`np:${np.id}:overwrite:${oi}:name`, ov.name, ov.nameUntranslated)
                    : null;
                  return (
                    <button
                      key={`np-ov-${ov.label}-${oi}`}
                      type="button"
                      onClick={() => setOverwriteIdx(oi)}
                      className={`rounded-md border px-1.5 py-0.5 font-medium transition ${
                        effectiveOverwriteIdx === oi
                          ? 'border-accent bg-accent/15 text-accent'
                          : 'border-border bg-bg-primary text-text-secondary hover:text-text-primary'
                      }`}
                    >
                      {ovLabel}
                      {ovName ? ` · ${ovName}` : ''}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}
        {shownDetail && (
          <LocalizableTextBlock
            fieldKey={`np:${np.id}:detail`}
            officialText={np.detail}
            explicitUntranslated={np.detailUntranslated}
            shownText={shownDetail}
            className="rounded-xl bg-bg-primary/80 px-3 py-2 text-xs leading-relaxed text-text-primary"
          />
        )}
        <EffectValueTable
          effects={np.effects}
          mode="np"
          castConditions={np.castConditions}
          skillId={np.id}
          skillKeyPrefix="np"
          pickField={pick}
        />
      </div>
    </div>
  );
}

export function ClassPassiveSkillCard({
  skill: sk,
  pick: pickProp,
  trFields,
  untranslatedFields,
}: {
  skill: WikiSkillDetail;
  pick?: AiFieldPicker;
  trFields?: Record<string, string> | null;
  untranslatedFields?: string[];
}) {
  const fallbackPick = useMemo(
    () => createAiFieldPicker(trFields, untranslatedFields),
    [trFields, untranslatedFields],
  );
  const pick = pickProp ?? fallbackPick;
  const {
    nameVariantIdx,
    setNameVariantIdx,
    baseShownName,
    shownName: shownPassiveName,
    shownOriginalName,
  } = useSkillNameVariant(sk, 'passive', pick);
  const shownPassiveDetail = pick(`passive:${sk.id}:detail`, sk.detail, sk.detailUntranslated);
  const shownPassiveUnlock = sk.unlockCondition?.summary
    ? pick(
        `passive:${sk.id}:unlock`,
        sk.unlockCondition.summary,
        sk.unlockCondition.summaryUntranslated,
      )
    : null;
  const isComplexPassive =
    sk.effects.length >= 2 ||
    Boolean(sk.castConditions && sk.castConditions.length > 0) ||
    Boolean(sk.selectOptions && sk.selectOptions.buttons.length > 0) ||
    sk.effects.some(
      (e) =>
        Boolean(e.trigger) ||
        Boolean(e.subEffects && e.subEffects.length > 0) ||
        getVaryingMetrics(e).length > 0 ||
        Boolean(e.useRate) ||
        Boolean(e.rate) ||
        Boolean(e.unresolvedNotes && e.unresolvedNotes.length > 0) ||
        Boolean(e.optionKind) ||
        (Boolean(e.target) && e.target !== '自身'),
    );

  return (
    <div
      className={`rounded-xl border border-border bg-bg-secondary p-3 ${
        isComplexPassive ? 'sm:col-span-2' : ''
      }`}
    >
      <div className="flex items-start gap-2.5">
        {sk.icon && (
          <FgoAssetImage
            src={sk.icon}
            alt={shownPassiveName}
            className="h-9 w-9 shrink-0 rounded-lg border border-border bg-bg-primary p-0.5 object-contain"
          />
        )}
        <div className="min-w-0 flex-1">
          <div className="text-xs font-bold text-text-primary">{shownPassiveName}</div>
          <OriginalNameSubtitle name={shownPassiveName} originalName={shownOriginalName} />
          <UnlockConditionBadges
            unlockCondition={sk.unlockCondition}
            shownSummary={shownPassiveUnlock}
            className="mt-1"
          />
          <SkillScriptNotesBadges notes={sk.scriptNotes} className="mt-1" />
          <SkillNameVariantsBar
            skill={sk}
            keyPrefix="passive"
            baseShownName={baseShownName}
            selectedIdx={nameVariantIdx}
            onSelectIdx={setNameVariantIdx}
            pick={pick}
            className="mt-1"
          />
          <LocalizableTextBlock
            fieldKey={`passive:${sk.id}:detail`}
            officialText={sk.detail}
            explicitUntranslated={sk.detailUntranslated}
            shownText={shownPassiveDetail || '—'}
            className="mt-0.5 text-[11px] leading-relaxed text-text-secondary"
          />
          {!isComplexPassive && sk.effects.length === 1 && (
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {sk.effects.map((row, eIdx) => {
                const val = row.values[0] ?? '';
                const showVal = val && val !== '生效' && val !== '触发';
                const cond = splitConditionTokens(row.condition);
                const suppMetrics = getFixedSupplementaryMetrics(row, []);
                return (
                  <span
                    key={`${sk.id}-pe-${eIdx}`}
                    className="inline-flex max-w-full flex-wrap items-center gap-1 rounded-lg border border-border/80 bg-bg-primary/90 px-2 py-1 text-[11px]"
                  >
                    <TargetBadge target={row.target} />
                    {cond.pre.map((c, ci) => (
                      <span key={`pc-${ci}`} className={PRE_COND_PILL_CLS}>
                        {c}
                      </span>
                    ))}
                    <span className="break-words text-text-secondary">{row.label}</span>
                    {cond.active.map((c, ci) => (
                      <span key={`ac-${ci}`} className={ACTIVE_COND_PILL_CLS}>
                        {c}
                      </span>
                    ))}
                    {row.duration && <span className={DURATION_PILL_CLS}>{row.duration}</span>}
                    <StateModifierBadges modifiers={row.stateModifiers} />
                    {suppMetrics.map((sm, si) => (
                      <span key={`sm-${sm.key}-${si}`} className={SUPP_METRIC_PILL_CLS}>
                        {sm.label} {sm.value}
                      </span>
                    ))}
                    {showVal && <span className="font-mono font-bold text-accent">{val}</span>}
                  </span>
                );
              })}
            </div>
          )}
        </div>
      </div>
      {isComplexPassive && (
        <EffectValueTable
          effects={sk.effects}
          mode="skill"
          selectOptions={sk.selectOptions}
          castConditions={sk.castConditions}
          skillId={sk.id}
          skillKeyPrefix="passive"
          pickField={pick}
        />
      )}
    </div>
  );
}

export function OverwritePassiveSkillCard({
  skill: osk,
  pick: pickProp,
  trFields,
  untranslatedFields,
}: {
  skill: WikiSkillDetail;
  pick?: AiFieldPicker;
  trFields?: Record<string, string> | null;
  untranslatedFields?: string[];
}) {
  const fallbackPick = useMemo(
    () => createAiFieldPicker(trFields, untranslatedFields),
    [trFields, untranslatedFields],
  );
  const pick = pickProp ?? fallbackPick;
  const {
    nameVariantIdx,
    setNameVariantIdx,
    baseShownName,
    shownName: shownOskName,
    shownOriginalName,
  } = useSkillNameVariant(osk, 'passive', pick);
  const shownOskDetail = pick(`passive:${osk.id}:detail`, osk.detail, osk.detailUntranslated);
  const shownOskUnlock = osk.unlockCondition?.summary
    ? pick(
        `passive:${osk.id}:unlock`,
        osk.unlockCondition.summary,
        osk.unlockCondition.summaryUntranslated,
      )
    : null;

  return (
    <div className="rounded-lg border border-border/60 bg-bg-secondary p-2.5">
      <div className="flex items-start gap-2.5">
        {osk.icon && (
          <FgoAssetImage
            src={osk.icon}
            alt={shownOskName}
            className="h-8 w-8 shrink-0 rounded-lg border border-border bg-bg-primary p-0.5 object-contain"
          />
        )}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-semibold text-text-primary">{shownOskName}</span>
            <UnlockConditionBadges
              unlockCondition={osk.unlockCondition}
              shownSummary={shownOskUnlock}
              inline
            />
          </div>
          <OriginalNameSubtitle name={shownOskName} originalName={shownOriginalName} />
          <SkillScriptNotesBadges notes={osk.scriptNotes} className="mt-1" />
          <SkillNameVariantsBar
            skill={osk}
            keyPrefix="passive"
            baseShownName={baseShownName}
            selectedIdx={nameVariantIdx}
            onSelectIdx={setNameVariantIdx}
            pick={pick}
            className="mt-1"
          />
          {shownOskDetail && (
            <p className="mt-0.5 text-[11px] leading-relaxed text-text-secondary whitespace-pre-line">
              {shownOskDetail}
            </p>
          )}
        </div>
      </div>
      <EffectValueTable
        effects={osk.effects}
        mode="skill"
        selectOptions={osk.selectOptions}
        castConditions={osk.castConditions}
        skillId={osk.id}
        skillKeyPrefix="passive"
        pickField={pick}
      />
    </div>
  );
}

export function ExtraPassiveSkillCard({
  entry,
  variant,
  pick: pickProp,
  trFields,
  untranslatedFields,
}: {
  entry: WikiExtraPassiveEntry;
  variant: 'fixed' | 'main' | 'event';
  pick?: AiFieldPicker;
  trFields?: Record<string, string> | null;
  untranslatedFields?: string[];
}) {
  const fallbackPick = useMemo(
    () => createAiFieldPicker(trFields, untranslatedFields),
    [trFields, untranslatedFields],
  );
  const pick = pickProp ?? fallbackPick;
  const sk = entry.skill;
  const {
    nameVariantIdx,
    setNameVariantIdx,
    baseShownName,
    shownName: shownEpName,
    shownOriginalName,
  } = useSkillNameVariant(sk, 'extra', pick);
  const shownEpDetail = pick(`extra:${sk.id}:detail`, sk.detail, sk.detailUntranslated);
  const shownEpUnlock = sk.unlockCondition?.summary
    ? pick(
        `extra:${sk.id}:unlock`,
        sk.unlockCondition.summary,
        sk.unlockCondition.summaryUntranslated,
      )
    : null;
  const shownEventName = entry.eventName
    ? pick(`extraEvent:${entry.eventId ?? sk.id}:name`, entry.eventName)
    : null;
  const period =
    variant === 'event' && entry.startedAt && entry.endedAt && entry.endedAt < 1890000000
      ? `${formatEventDate(entry.startedAt)} ~ ${formatEventDate(entry.endedAt)}`
      : null;

  const containerCls =
    variant === 'fixed'
      ? 'rounded-xl border border-emerald-500/30 bg-bg-secondary p-3 sm:col-span-2'
      : 'rounded-xl border border-border/80 bg-bg-primary/70 p-2.5';
  const iconBgCls = variant === 'fixed' ? 'bg-bg-primary' : 'bg-bg-secondary';

  return (
    <div className={containerCls}>
      <div className="flex items-start gap-2.5">
        {sk.icon && (
          <FgoAssetImage
            src={sk.icon}
            alt={shownEpName}
            className={`h-9 w-9 shrink-0 rounded-lg border border-border ${iconBgCls} p-0.5 object-contain`}
          />
        )}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-bold text-text-primary">{shownEpName}</span>
            {variant === 'fixed' && (
              <span className="rounded-md border border-emerald-500/35 bg-emerald-500/12 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                {twd('wiki.detail.permanentExtraPassive', '常驻额外被动')}
              </span>
            )}
            {variant === 'main' && shownEventName && (
              <span className="rounded bg-indigo-500/12 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-700 dark:text-indigo-300">
                {shownEventName}
              </span>
            )}
            {variant === 'event' &&
              (shownEventName ? (
                <span className="rounded bg-blue-500/12 px-1.5 py-0.5 text-[10px] font-semibold text-blue-700 dark:text-blue-300">
                  {shownEventName}
                </span>
              ) : entry.eventId ? (
                <span className="rounded bg-bg-tertiary px-1.5 py-0.5 text-[10px] text-text-muted">
                  {twd('wiki.detail.limitedEvent', '限定活动')}
                </span>
              ) : null)}
            <UnlockConditionBadges
              unlockCondition={sk.unlockCondition}
              shownSummary={shownEpUnlock}
              prefixLabel=""
              inline
            />
            {variant === 'main' && entry.isExpired && (
              <span className="rounded bg-bg-tertiary px-1.5 py-0.5 text-[10px] font-medium text-text-muted">
                {twd('wiki.detail.expiredHistorical', '已过期（历史）')}
              </span>
            )}
            {period && <span className="font-mono text-[10px] text-text-muted">{period}</span>}
            {variant === 'event' && (
              <span
                className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                  entry.isExpired
                    ? 'bg-bg-tertiary text-text-muted'
                    : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                }`}
              >
                {entry.isExpired
                  ? twd('wiki.detail.expiredHistorical', '已过期（历史）')
                  : twd('wiki.detail.limitedTimeActive', '限时生效')}
              </span>
            )}
          </div>
          <OriginalNameSubtitle name={shownEpName} originalName={shownOriginalName} />
          <SkillScriptNotesBadges notes={sk.scriptNotes} className="mt-1" />
          <SkillNameVariantsBar
            skill={sk}
            keyPrefix="extra"
            baseShownName={baseShownName}
            selectedIdx={nameVariantIdx}
            onSelectIdx={setNameVariantIdx}
            pick={pick}
            className="mt-1"
          />
          {shownEpDetail && (
            <p
              className={`${variant === 'fixed' ? 'mt-0.5' : 'mt-1'} text-[11px] leading-relaxed text-text-secondary whitespace-pre-line`}
            >
              {shownEpDetail}
            </p>
          )}
        </div>
      </div>
      <EffectValueTable
        effects={sk.effects}
        mode="skill"
        selectOptions={sk.selectOptions}
        castConditions={sk.castConditions}
        skillId={sk.id}
        skillKeyPrefix="extra"
        pickField={pick}
      />
    </div>
  );
}

export function AppendSkillCard({
  skill: sk,
  index,
  pick: pickProp,
  trFields,
  untranslatedFields,
  hideSharedUnlock = false,
}: {
  skill: WikiSkillDetail;
  index: number;
  pick?: AiFieldPicker;
  trFields?: Record<string, string> | null;
  untranslatedFields?: string[];
  hideSharedUnlock?: boolean;
}) {
  const fallbackPick = useMemo(
    () => createAiFieldPicker(trFields, untranslatedFields),
    [trFields, untranslatedFields],
  );
  const pick = pickProp ?? fallbackPick;
  const {
    nameVariantIdx,
    setNameVariantIdx,
    baseShownName,
    shownName: shownAppendName,
    shownOriginalName,
  } = useSkillNameVariant(sk, 'append', pick);
  const shownAppendDetail = pick(`append:${sk.id}:detail`, sk.detail, sk.detailUntranslated);
  const shownAppendUnlock = sk.unlockCondition?.summary
    ? pick(
        `append:${sk.id}:unlock`,
        sk.unlockCondition.summary,
        sk.unlockCondition.summaryUntranslated,
      )
    : null;

  return (
    <div className="rounded-xl border border-border bg-bg-secondary p-3">
      <div className="flex items-start gap-2.5">
        {sk.icon && (
          <FgoAssetImage
            src={sk.icon}
            alt={shownAppendName}
            className="h-8 w-8 shrink-0 rounded-lg border border-border bg-bg-primary p-0.5 object-contain"
          />
        )}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="rounded bg-bg-tertiary px-1.5 py-0.5 text-[10px] font-semibold text-text-secondary">
              {twd('wiki.detail.appendSlot', '附加 {{num}}', { num: index + 1 })}
            </span>
            <span className="text-xs font-bold text-text-primary">{shownAppendName}</span>
            {!hideSharedUnlock && (
              <UnlockConditionBadges
                unlockCondition={sk.unlockCondition}
                shownSummary={shownAppendUnlock}
                inline
              />
            )}
          </div>
          <OriginalNameSubtitle name={shownAppendName} originalName={shownOriginalName} />
          <SkillScriptNotesBadges notes={sk.scriptNotes} className="mt-1" />
          <SkillNameVariantsBar
            skill={sk}
            keyPrefix="append"
            baseShownName={baseShownName}
            selectedIdx={nameVariantIdx}
            onSelectIdx={setNameVariantIdx}
            pick={pick}
            className="mt-1"
          />
        </div>
      </div>
      {shownAppendDetail && (
        <LocalizableTextBlock
          fieldKey={`append:${sk.id}:detail`}
          officialText={sk.detail}
          explicitUntranslated={sk.detailUntranslated}
          shownText={shownAppendDetail}
          className="mt-1.5 text-[11px] leading-relaxed text-text-secondary"
        />
      )}
      <EffectValueTable
        effects={sk.effects}
        mode="skill"
        selectOptions={sk.selectOptions}
        castConditions={sk.castConditions}
        skillId={sk.id}
        skillKeyPrefix="append"
        pickField={pick}
      />
    </div>
  );
}

export function CommandCodeSkillCard({
  skill: sk,
  pick: pickProp,
  trFields,
  untranslatedFields,
  ccName,
  ccNameJp,
}: {
  skill: WikiSkillDetail;
  pick?: AiFieldPicker;
  trFields?: Record<string, string> | null;
  untranslatedFields?: string[];
  ccName?: string;
  ccNameJp?: string;
}) {
  const fallbackPick = useMemo(
    () => createAiFieldPicker(trFields, untranslatedFields),
    [trFields, untranslatedFields],
  );
  const pick = pickProp ?? fallbackPick;
  const {
    nameVariantIdx,
    setNameVariantIdx,
    baseShownName,
    shownName: shownSkName,
    shownOriginalName,
  } = useSkillNameVariant(sk, 'skill', pick);
  const shownSkDetail = pick(`skill:${sk.id}:detail`, sk.detail, sk.detailUntranslated);
  const shownSkUnlock = sk.unlockCondition?.summary
    ? pick(
        `skill:${sk.id}:unlock`,
        sk.unlockCondition.summary,
        sk.unlockCondition.summaryUntranslated,
      )
    : null;
  const repeatsCcName =
    Boolean(ccName) &&
    normalizeCompareName(shownSkName) === normalizeCompareName(ccName) &&
    (!shownOriginalName ||
      !ccNameJp ||
      normalizeCompareName(shownOriginalName) === normalizeCompareName(ccNameJp));

  const hasExtraHeaderMeta = Boolean(
    (shownSkName && !repeatsCcName) ||
      shownSkUnlock ||
      formatUnlockReleaseDates(sk.unlockCondition).length > 0 ||
      (sk.scriptNotes && sk.scriptNotes.length > 0) ||
      (sk.nameVariants && sk.nameVariants.length > 0),
  );

  return (
    <div className="rounded-2xl border border-border bg-bg-secondary p-3.5 shadow-xs">
      <div className="flex items-start gap-2.5">
        <FgoAssetImage
          src={sk.icon}
          alt={shownSkName || twd('wiki.detail.ccEffectTitle', '刻印效果')}
          className="h-9 w-9 shrink-0 rounded-lg border border-border bg-bg-primary p-0.5 object-contain"
          fallback={
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border bg-bg-primary text-accent">
              <Sparkles size={15} />
            </div>
          }
        />
        <div className="min-w-0 flex-1">
          {hasExtraHeaderMeta ? (
            <>
              <div className="flex flex-wrap items-center gap-1.5">
                {!ccName && (
                  <span className="rounded-md bg-accent/15 px-2 py-0.5 text-[11px] font-bold text-accent">
                    {twd('wiki.detail.ccEffectTitle', '刻印效果')}
                  </span>
                )}
                {shownSkName && !repeatsCcName && (
                  <span className="text-xs font-bold text-text-primary">{shownSkName}</span>
                )}
                <UnlockConditionBadges
                  unlockCondition={sk.unlockCondition}
                  shownSummary={shownSkUnlock}
                  prefixLabel=""
                  inline
                />
              </div>
              {!repeatsCcName && (
                <OriginalNameSubtitle name={shownSkName} originalName={shownOriginalName} />
              )}
              <SkillScriptNotesBadges notes={sk.scriptNotes} className="mt-1" />
              <SkillNameVariantsBar
                skill={sk}
                keyPrefix="skill"
                baseShownName={baseShownName}
                selectedIdx={nameVariantIdx}
                onSelectIdx={setNameVariantIdx}
                pick={pick}
                className="mt-1"
              />
            </>
          ) : shownSkDetail ? (
            <p className="text-xs leading-relaxed text-text-primary whitespace-pre-line">
              {shownSkDetail}
            </p>
          ) : (
            <span className="rounded-md bg-accent/15 px-2 py-0.5 text-[11px] font-bold text-accent">
              {twd('wiki.detail.ccEffectTitle', '刻印效果')}
            </span>
          )}
        </div>
      </div>
      {hasExtraHeaderMeta && shownSkDetail && (
        <p className="mt-2.5 rounded-xl bg-bg-primary/80 px-3 py-2 text-xs leading-relaxed text-text-primary whitespace-pre-line">
          {shownSkDetail}
        </p>
      )}
      <EffectValueTable
        effects={sk.effects}
        mode="skill"
        selectOptions={sk.selectOptions}
        castConditions={sk.castConditions}
        skillId={sk.id}
        skillKeyPrefix="skill"
        pickField={pick}
      />
    </div>
  );
}

export function resolveServantDisplayName(
  data: Pick<WikiServantDetail, 'name' | 'untranslatedFields'>,
  activeCombatForm: { id: string; displayName?: string } | null,
  activeTrFields?: Record<string, string> | null,
): string {
  const pick = createAiFieldPicker(activeTrFields, data.untranslatedFields);
  if (activeCombatForm?.displayName) {
    const formKey = `form:${activeCombatForm.id}:displayName`;
    if (activeTrFields?.[formKey]) {
      return pick(formKey, activeCombatForm.displayName);
    }
    if (activeCombatForm.displayName === data.name && activeTrFields?.['svt:name']) {
      return pick('svt:name', data.name);
    }
    return pick(formKey, activeCombatForm.displayName);
  }
  return pick('svt:name', data.name);
}

// ============================================================================
// Servant Detail View (Mooncell Readability + Chaldea Cross-Links)
// ============================================================================

export function ServantDetailView({
  id,
  onOpenDetail,
  onBack,
  backLabel,
  showDesktopBack,
  isActive = true,
  onHeaderActionChange,
  onHeaderMenuChange,
  onHeaderTocActionChange,
  onHeaderTitleChange,
}: { id: number } & DetailNavProps) {
  const scheduleScrollSpyRef = useRef<() => void>(() => {});
  const { scrollRef, handleScroll: baseHandleScroll, syncScrollTop } = usePreservedScroll(
    isActive,
    () => scheduleScrollSpyRef.current(),
  );
  const detailRootRef = useRef<HTMLDivElement | null>(null);
  const tabsAnchorRef = useRef<HTMLDivElement | null>(null);
  const stickyTabsRef = useRef<HTMLDivElement | null>(null);
  const stickyFormRef = useRef<HTMLDivElement | null>(null);
  const stickyTabsHeightRef = useRef<number>(52);
  const stickyFormHeightRef = useRef<number>(0);
  const tabScrollMapRef = useRef<Partial<Record<ServantDetailTab, number>>>({});
  const pendingTabScrollRef = useRef<number | null>(null);
  const pendingTocJumpRef = useRef<string | null>(null);
  const scrollSpyRafRef = useRef<number | null>(null);
  const scrollSpySuppressUntilRef = useRef<number>(0);
  const askAiMenuRef = useRef<HTMLDivElement | null>(null);
  const askAiTriggerRef = useRef<HTMLButtonElement | null>(null);
  const locMenuRef = useRef<HTMLDivElement | null>(null);
  const locTriggerRef = useRef<HTMLButtonElement | null>(null);
  const tocDesktopTriggerRef = useRef<HTMLButtonElement | null>(null);

  const [data, setData] = useState<WikiServantDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [section, setSection] = useState<ServantDetailTab>('combat');
  const [selectedFormId, setSelectedFormId] = useState<string | null>(null);
  const [portraitIdx, setPortraitIdx] = useState(0);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const [askAiMenuOpen, setAskAiMenuOpen] = useState(false);
  const [tocPopoverOpen, setTocPopoverOpen] = useState(false);
  const [tocMobileSheetOpen, setTocMobileSheetOpen] = useState(false);
  const [tocOpenSignal, setTocOpenSignal] = useState(0);
  const [tocJumpNonce, setTocJumpNonce] = useState(0);
  const [activeAnchorId, setActiveAnchorId] = useState<string>('overview');
  const [detailContainerWidth, setDetailContainerWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? Math.max(0, window.innerWidth - 208) : 1080,
  );
  const [skillSelectionMap, setSkillSelectionMap] = useState<
    Record<string, { versionIdx: number; nameVariantIdx: number }>
  >({});

  // Bond Profiles & MyRoom Voices (lazy fetched from Atlas API + disk cached)
  const [lore, setLore] = useState<WikiServantLore | null>(null);
  const [loreLoading, setLoreLoading] = useState(false);
  const [loreError, setLoreError] = useState('');
  const loreReqKeyRef = useRef<string | null>(null);
  const [voiceGroupIdx, setVoiceGroupIdx] = useState(0);
  const [loreExpanded, setLoreExpanded] = useState(false);
  const [voicesExpanded, setVoicesExpanded] = useState(false);
  const [playingVoiceKey, setPlayingVoiceKey] = useState<string | null>(null);
  const [playingSegmentLabel, setPlayingSegmentLabel] = useState<string | null>(null);
  const voicePlayerRef = useRef<MultiSegmentAudioPlayer | null>(null);

  // Voice ASR state (models, per-line transcripts, prompt toggle, modals, LongTaskCenter batch)
  const { t, i18n: uiI18n } = useTranslation('fgaa');
  const displayLang = uiI18n.language;
  const wikiRegion = useChaldeaDataStore((s) => s.wikiRegion);
  const wikiServantsIndex = useChaldeaDataStore((s) => s.wikiIndex?.servants ?? null);
  const [voiceAsrStatus, setVoiceAsrStatus] = useState<VoiceAsrStatus>(() =>
    createDefaultVoiceAsrStatus(),
  );
  const [voiceTranscripts, setVoiceTranscripts] = useState<Record<string, VoiceTranscriptRecord>>(
    {},
  );
  const [useInitialPrompt, setUseInitialPrompt] = useState(true);
  const [voiceModelPanelOpen, setVoiceModelPanelOpen] = useState(false);
  const [voiceBatchModalOpen, setVoiceBatchModalOpen] = useState(false);
  const [transcribingKeys, setTranscribingKeys] = useState<Record<string, boolean>>({});
  const [translatingVoiceKeys, setTranslatingVoiceKeys] = useState<Record<string, boolean>>({});
  const [voiceBatchTask, setVoiceBatchTask] = useState<LongTaskRecord | null>(() =>
    findServantVoiceBatchTask(sharedLongTaskCenter, id),
  );

  // Per-servant AI Translation cache & persisted enabled toggle
  const [trRecord, setTrRecord] = useState<WikiAiTranslationRecord | null>(null);
  const [translating, setTranslating] = useState(false);
  const [trProgress, setTrProgress] = useState<string>('');

  // Community Localization overlay & modals (§2.2, §6.1, §8 #3)
  const resolvedLoc = useWikiLocalizationStore((s) => s.resolvedBySvtId[id] ?? null);
  const resolveServantLoc = useWikiLocalizationStore((s) => s.resolveServant);
  const setServantOverride = useWikiLocalizationStore((s) => s.setServantOverride);
  const saveManualLocField = useWikiLocalizationStore((s) => s.saveManualField);
  const voiceJpPriority = useWikiLocalizationStore(
    (s) => s.config.displayPreference.defaultVoiceJpPriority,
  );
  const [locMenuOpen, setLocMenuOpen] = useState(false);
  const [locDownloadModalOpen, setLocDownloadModalOpen] = useState(false);
  const [locShareModalOpen, setLocShareModalOpen] = useState(false);
  const [locProvenanceDetailsOpen, setLocProvenanceDetailsOpen] = useState(false);

  const stopAudio = useCallback(() => {
    voicePlayerRef.current?.stop();
    setPlayingVoiceKey(null);
    setPlayingSegmentLabel(null);
  }, []);

  useEffect(() => () => stopAudio(), [stopAudio]);

  useEffect(() => {
    return bindServantVoiceBatchTask({
      taskCenter: sharedLongTaskCenter,
      svtId: id,
      onChange: setVoiceBatchTask,
    });
  }, [id]);

  useEffect(() => {
    let active = true;
    stopAudio();
    setLoading(true);
    setError('');
    setPortraitIdx(0);
    setSection('combat');
    setSelectedFormId(null);
    setLore(null);
    setLoreLoading(false);
    setLoreError('');
    loreReqKeyRef.current = null;
    setVoiceGroupIdx(0);
    setLoreExpanded(false);
    setVoicesExpanded(false);
    setVoiceTranscripts({});
    setTranscribingKeys({});
    setTranslatingVoiceKeys({});
    setVoiceModelPanelOpen(false);
    setVoiceBatchModalOpen(false);
    setTrRecord(null);
    setTranslating(false);
    setTrProgress('');
    setAskAiMenuOpen(false);
    setTocPopoverOpen(false);
    setTocMobileSheetOpen(false);
    setActiveAnchorId('overview');
    setSkillSelectionMap({});
    setOverwritePassivesOpen(false);
    setMainExtraPassivesOpen(false);
    setEventExtraPassivesOpen(false);
    tabScrollMapRef.current = {};
    pendingTabScrollRef.current = null;
    pendingTocJumpRef.current = null;
    setLocMenuOpen(false);
    setLocDownloadModalOpen(false);
    setLocShareModalOpen(false);
    setLocProvenanceDetailsOpen(false);
    void resolveServantLoc(id).catch(() => {});
    fetchServantDetail(id, { region: wikiRegion, lang: displayLang })
      .then((res) => {
        if (active) {
          setData(res);
          const defForm =
            res.combatForms?.find((f) => f.defaultSelected) ?? res.combatForms?.[0] ?? null;
          setSelectedFormId(defForm ? defForm.id : null);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (active) {
          setError(err instanceof Error ? err.message : String(err));
          setLoading(false);
        }
      });
    const nextTargetLang = normalizeWikiAiTargetLang(displayLang);
    if (nextTargetLang !== 'ja-JP') {
      fetchAiTranslation('servant', id, nextTargetLang)
        .then((rec) => {
          if (active) setTrRecord(rec);
        })
        .catch(() => {});
    }
    return () => {
      active = false;
    };
  }, [id, wikiRegion, displayLang, stopAudio, resolveServantLoc]);

  // Lazy load bond profiles & MyRoom dialogue when entering "资料与语音" tab,
  // OR when an existing AI translation cache includes lore/voice keys so we can verify whether official CN arrived.
  const cachedHasLoreKeys = useMemo(
    () =>
      Boolean(
        trRecord &&
          Object.keys(trRecord.fields).some(
            (k) => k.startsWith('lore:') || k.startsWith('voice:'),
          ),
      ),
    [trRecord],
  );

  useEffect(() => {
    if ((!loreExpanded && !voicesExpanded && !cachedHasLoreKeys) || lore) return;
    const reqKey = `${id}:${wikiRegion}:${displayLang}`;
    if (loreReqKeyRef.current === reqKey) return;
    loreReqKeyRef.current = reqKey;
    let active = true;
    setLoreLoading(true);
    setLoreError('');
    fetchServantLore(id, false, { region: wikiRegion, lang: displayLang })
      .then((res) => {
        if (active) {
          setLore(res);
          setVoiceGroupIdx(0);
        }
      })
      .catch((err) => {
        if (active) {
          loreReqKeyRef.current = null;
          setLoreError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (active) setLoreLoading(false);
      });
    return () => {
      active = false;
      if (loreReqKeyRef.current === reqKey) {
        loreReqKeyRef.current = null;
      }
    };
  }, [loreExpanded, voicesExpanded, cachedHasLoreKeys, id, wikiRegion, displayLang, lore]);

  const locOverlayEnabled = resolvedLoc?.override?.enabled !== false;
  const locPreferLocalAi = Boolean(resolvedLoc?.override?.preferLocalAi);

  // Merge reliable Japanese voice transcripts (local manual > local ASR > community)
  // so 1-click batch AI translation automatically queues upstream-subtitle-less voice lines (§6.2).
  const resolvedVoiceJpByKey = useMemo(() => {
    const map: Record<string, string> = {};
    if (locOverlayEnabled && resolvedLoc?.voiceTranscripts) {
      for (const [key, entry] of Object.entries(resolvedLoc.voiceTranscripts)) {
        const txt = entry.textJp?.trim();
        if (txt) map[key] = txt;
      }
    }
    for (const [key, rec] of Object.entries(voiceTranscripts)) {
      const manualTxt = rec.manualRevision?.text?.trim();
      if (manualTxt) {
        map[key] = manualTxt;
        continue;
      }
      const pref = rec.preferredModelId;
      const picked =
        (pref && rec.resultsByModel[pref]) ||
        rec.resultsByModel.kotoba ||
        rec.resultsByModel.small ||
        Object.values(rec.resultsByModel)[0];
      if (picked && !picked.unreliable && picked.text?.trim()) {
        if (!map[key] || voiceJpPriority === 'local_asr_first') {
          map[key] = picked.text.trim();
        }
      }
    }
    return map;
  }, [locOverlayEnabled, resolvedLoc?.voiceTranscripts, voiceTranscripts, voiceJpPriority]);

  const communityVoiceKeys = useMemo(() => {
    const keys = new Set<string>();
    if (!resolvedLoc?.voiceTranscripts) return keys;
    for (const [key, entry] of Object.entries(resolvedLoc.voiceTranscripts)) {
      if (
        entry.textJp?.trim() &&
        (entry.provenance?.sourceKind === 'single_pack' ||
          entry.provenance?.sourceKind === 'subscription')
      ) {
        keys.add(key);
      }
    }
    return keys;
  }, [resolvedLoc?.voiceTranscripts]);

  const targetLang = normalizeWikiAiTargetLang(displayLang);
  const isJapaneseUi = targetLang === 'ja-JP';

  const needsAiTranslation = useMemo(
    () =>
      Boolean(
        !isJapaneseUi &&
          data &&
          hasUntranslatedJapaneseInServant(data, lore, {
            resolvedVoiceJpByKey,
          }),
      ),
    [isJapaneseUi, data, lore, resolvedVoiceJpByKey],
  );

  // Safe official-CN pruning (§2.2 C, §9.2 #3): ONLY prune local AI cache when EVERY cached field
  // now has official CN AND no ASR/community voice subtitle translations or manualFields exist.
  useEffect(() => {
    if (isJapaneseUi || !data || !trRecord) return;
    if (cachedHasLoreKeys && !lore) return;
    if (canSafelyPruneLocalAiTranslation(data, lore, trRecord)) {
      setTrRecord(null);
      void deleteAiTranslation('servant', id, targetLang);
    }
  }, [isJapaneseUi, data, lore, trRecord, cachedHasLoreKeys, id, targetLang]);

  const runTranslate = useCallback(
    async (forceRetranslate = false) => {
      if (isJapaneseUi || !data || translating) return;
      setTranslating(true);
      setTrProgress(t('wiki.aiTr.translating', '翻译中…'));
      try {
        // §2.2 A #3: Explicit "Re-run AI Translate" sets `preferLocalAi: true` so auto-synced
        // community repos do not silently override the player's freshly paid AI translation.
        if (forceRetranslate) {
          void setServantOverride(id, {
            ...(resolvedLoc?.override ?? {}),
            enabled: true,
            preferLocalAi: true,
          }).catch(() => {});
        }
        const res = await translateServantAllWithAi({
          detail: data,
          lore,
          resolvedVoiceJpByKey,
          region: wikiRegion,
          lang: targetLang,
          forceRetranslate,
          onProgress: (done, total, detail) => {
            if (detail) {
              setTrProgress(
                total > 1
                  ? t('wiki.aiTr.progressWithDetail', {
                      defaultValue: '翻译 {{done}}/{{total}} · {{detail}}',
                      done,
                      total,
                      detail,
                    })
                  : detail,
              );
            } else {
              setTrProgress(
                total > 1
                  ? t('wiki.aiTr.progress', {
                      defaultValue: '翻译 {{done}}/{{total}}',
                      done,
                      total,
                    })
                  : t('wiki.aiTr.translating', '翻译中…'),
              );
            }
          },
        });
        if (res.lore && !lore) setLore(res.lore);
        setTrRecord(res.record);
        void resolveServantLoc(id, true).catch(() => {});
        if (res.failedCount > 0) {
          toast.warning(
            t('wiki.aiTr.servantPartialDone', {
              defaultValue:
                '已完成 {{count}} 处日文 AI 翻译并缓存；另有 {{failed}} 处经 5 次尝试后格式仍不匹配，可稍后重试',
              count: res.translatedCount,
              failed: res.failedCount,
            }),
          );
        } else if (res.translatedCount > 0) {
          toast.success(
            t('wiki.aiTr.servantDone', {
              defaultValue: '已完成 {{count}} 处日文 AI 翻译并缓存',
              count: res.translatedCount,
            }),
          );
        } else {
          toast.info(t('wiki.aiTr.servantAlreadyTranslated', '当前从者资料与技能均已翻译完成，无需额外翻译'));
        }
      } catch (err) {
        if (err instanceof VoiceAiNotConfiguredError || err instanceof AiNotConfiguredError) {
          toast.warning(err.message);
        } else {
          toast.error(
            t('wiki.aiTr.failed', {
              defaultValue: 'AI 翻译失败：{{error}}',
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        }
      } finally {
        setTranslating(false);
        setTrProgress('');
      }
    },
    [
      isJapaneseUi,
      data,
      lore,
      wikiRegion,
      targetLang,
      translating,
      id,
      resolvedLoc?.override,
      resolvedVoiceJpByKey,
      setServantOverride,
      resolveServantLoc,
      t,
    ],
  );

  const handleHeaderTranslateClick = useCallback(() => {
    if (isJapaneseUi || translating) return;
    const hasCachedFields = trRecord && Object.keys(trRecord.fields).length > 0;
    if (hasCachedFields) {
      const nextEnabled = !trRecord.enabled;
      setTrRecord({ ...trRecord, enabled: nextEnabled });
      void setAiTranslationEnabled('servant', id, nextEnabled, targetLang);
      toast.info(
        nextEnabled
          ? t('wiki.aiTr.switchedToTranslated', '已切换为 AI 译文')
          : t('wiki.aiTr.switchedToOriginal', '已切换为原文'),
      );
      return;
    }
    void runTranslate(false);
  }, [isJapaneseUi, translating, trRecord, id, targetLang, runTranslate, t]);

  const hasCachedTr = Boolean(
    needsAiTranslation && trRecord && Object.keys(trRecord.fields).length > 0,
  );
  const trActive = Boolean(hasCachedTr && trRecord?.enabled);

  const effectiveManualFields = useMemo(() => {
    const merged: Record<string, string> = {};
    if (trRecord?.manualFields) {
      for (const [k, v] of Object.entries(trRecord.manualFields)) {
        if (v?.trim()) merged[k] = v.trim();
      }
    }
    if (resolvedLoc?.manualFields) {
      for (const [k, v] of Object.entries(resolvedLoc.manualFields)) {
        if (v?.trim()) merged[k] = v.trim();
      }
    }
    return merged;
  }, [trRecord?.manualFields, resolvedLoc?.manualFields]);

  const effectiveResolvedFields = useMemo(() => {
    if (!locOverlayEnabled) return null;
    if (!resolvedLoc?.textFields) return null;
    if (!locPreferLocalAi || !trRecord?.fields) return resolvedLoc.textFields;
    const adjusted = { ...resolvedLoc.textFields };
    for (const [k, v] of Object.entries(trRecord.fields)) {
      if (v?.trim() && adjusted[k]?.provenance?.sourceKind !== 'local_manual') {
        adjusted[k] = {
          text: v.trim(),
          provenance: {
            sourceKind: 'local_ai',
            sourceLabel: t('wiki.loc.localAiSourceLabel'),
            model: trRecord.model,
            updatedAt: trRecord.updatedAt,
          },
          stale: false,
        };
      }
    }
    return adjusted;
  }, [locOverlayEnabled, resolvedLoc?.textFields, locPreferLocalAi, trRecord, t]);

  const effectiveAiFields = useMemo(() => {
    if (!locOverlayEnabled) return null;
    if (trActive || locPreferLocalAi) return trRecord?.fields ?? null;
    return null;
  }, [locOverlayEnabled, trActive, locPreferLocalAi, trRecord]);

  const activeTrFields = useMemo(() => {
    if (!locOverlayEnabled) return null;
    const merged: Record<string, string> = {};
    if (effectiveAiFields) {
      Object.assign(merged, effectiveAiFields);
    }
    if (effectiveResolvedFields) {
      for (const [k, entry] of Object.entries(effectiveResolvedFields)) {
        if (entry?.text?.trim()) {
          merged[k] = entry.text.trim();
        }
      }
    }
    for (const [k, v] of Object.entries(effectiveManualFields)) {
      if (v.trim()) merged[k] = v.trim();
    }
    return Object.keys(merged).length > 0 ? merged : null;
  }, [locOverlayEnabled, effectiveAiFields, effectiveResolvedFields, effectiveManualFields]);

  const activeCommunitySources = useMemo(
    () =>
      (resolvedLoc?.activeSources ?? []).filter(
        (s) => s.kind === 'single_pack' || s.kind === 'subscription',
      ),
    [resolvedLoc?.activeSources],
  );

  const handleSaveManualField = useCallback(
    async (fieldKey: string, text: string | null) => {
      try {
        await saveManualLocField('servant', id, fieldKey, text);
        const refreshedTr = isJapaneseUi
          ? null
          : await fetchAiTranslation('servant', id, targetLang).catch(() => null);
        if (refreshedTr) setTrRecord(refreshedTr);
        toast.success(
          text === null
            ? t('wiki.loc.manualEditReverted', '已撤销本机手动修订')
            : t('wiki.loc.manualEditSaved', '已保存本机手动修订'),
        );
      } catch (err) {
        toast.error(
          t('wiki.loc.manualEditFailed', {
            defaultValue: '保存修订失败：{{error}}',
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }
    },
    [id, isJapaneseUi, targetLang, saveManualLocField, t],
  );

  const handleApplyServantOverride = useCallback(
    async (
      patch: Partial<{ enabled: boolean; preferLocalAi: boolean; pinnedPackId: string | null }>,
      toastMsg: string,
    ) => {
      try {
        await setServantOverride(id, {
          ...(resolvedLoc?.override ?? {}),
          ...patch,
        });
        toast.info(toastMsg);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    },
    [id, resolvedLoc?.override, setServantOverride],
  );

  const translateBtnLabel = translating
    ? trProgress || t('wiki.aiTr.translating', '翻译中…')
    : hasCachedTr
      ? trActive
        ? t('wiki.aiTr.toggleOn', '译文·开')
        : t('wiki.aiTr.toggleOff', '译文·关')
      : t('wiki.aiTr.button', 'AI 翻译');

  useEffect(() => {
    if (onHeaderMenuChange) return;
    if (!isActive || !onHeaderActionChange) return;
    if (!data || !needsAiTranslation) {
      onHeaderActionChange(undefined);
      return;
    }
    onHeaderActionChange({
      label: translateBtnLabel,
      disabled: translating,
      onClick: handleHeaderTranslateClick,
    });
    return () => onHeaderActionChange(undefined);
  }, [
    isActive,
    onHeaderMenuChange,
    onHeaderActionChange,
    data,
    needsAiTranslation,
    translateBtnLabel,
    translating,
    handleHeaderTranslateClick,
  ]);

  useEffect(() => {
    if (!voicesExpanded) return;
    let alive = true;
    void getVoiceBridge()
      .getStatus()
      .then((st) => {
        if (!alive) return;
        setVoiceAsrStatus(st);
        setUseInitialPrompt(st.defaultUseInitialPrompt);
      })
      .catch(() => {});
    void getVoiceBridge()
      .listTranscripts(id)
      .then((res) => {
        if (alive) setVoiceTranscripts(res.records ?? {});
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [voicesExpanded, id]);

  const resolveRelatedServantName = useCallback(
    (svtId: number): string | null => {
      const found = wikiServantsIndex?.find((s) => s.id === svtId);
      return found ? found.nameJp || found.nameCn || null : null;
    },
    [wikiServantsIndex],
  );

  const toggleVoiceAudio = useCallback(
    (line: WikiVoiceLine) => {
      if (playingVoiceKey === line.key) {
        stopAudio();
        return;
      }
      const plan = resolveVoiceAudioPlan(line);
      if (plan.isEmptyTrack) {
        toast.info(t('voiceAsr.line.emptyAudioTrack'));
        return;
      }
      if (!voicePlayerRef.current) {
        voicePlayerRef.current = new MultiSegmentAudioPlayer();
      }
      setPlayingVoiceKey(line.key);
      setPlayingSegmentLabel(
        plan.segments.length > 1
          ? `1/${plan.segments.length}`
          : t('voiceAsr.line.stopAudio', '停止'),
      );
      void voicePlayerRef.current
        .play(line.key, plan, {
          onSegmentStart: (idx, total) => {
            setPlayingSegmentLabel(
              total > 1 ? `${idx + 1}/${total}` : t('voiceAsr.line.stopAudio', '停止'),
            );
          },
          onSegmentError: (idx, total) => {
            toast.error(t('voiceAsr.line.segmentPlayFailed', { index: idx + 1, total }));
          },
          onFinish: () => {
            setPlayingVoiceKey((prev) => (prev === line.key ? null : prev));
            setPlayingSegmentLabel(null);
          },
        })
        .catch(() => {
          setPlayingVoiceKey(null);
          setPlayingSegmentLabel(null);
        });
    },
    [playingVoiceKey, stopAudio, t],
  );

  const handleToggleInitialPrompt = useCallback((enabled: boolean) => {
    setUseInitialPrompt(enabled);
    void getVoiceBridge()
      .updateSettings({ defaultUseInitialPrompt: enabled })
      .then((next) => setVoiceAsrStatus(next))
      .catch(() => {});
  }, []);

  const handleTranscribeVoiceLine = useCallback(
    async (
      line: WikiVoiceLine,
      options?: {
        modelId?: VoiceModelId;
        useInitialPrompt?: boolean;
        forceRetranscribe?: boolean;
      },
    ) => {
      if (!data) return;
      const targetModelId = options?.modelId ?? voiceAsrStatus.activeModelId;
      if (!targetModelId) {
        setVoiceModelPanelOpen(true);
        return;
      }
      const audioPlan = resolveVoiceAudioPlan(line);
      if (audioPlan.isEmptyTrack) {
        toast.warning(t('voiceAsr.toast.noAudioForAsr', '该条目暂无可用音频，无法转写'));
        return;
      }
      const effectivePromptFlag = options?.useInitialPrompt ?? useInitialPrompt;
      const relatedNames = (line.relatedSvtIds ?? [])
        .map((rid) => resolveRelatedServantName(rid))
        .filter((v): v is string => Boolean(v));
      const promptInfo = buildLocalInitialPrompt({
        servant: data,
        groupType: line.groupType,
        relatedNames,
        enabled: effectivePromptFlag,
      });

      setTranscribingKeys((prev) => ({ ...prev, [line.key]: true }));
      try {
        const res = await getVoiceBridge().transcribeLine({
          svtId: data.id,
          voiceKey: line.key,
          voiceIds: line.voiceIds,
          groupType: line.groupType,
          audioAssets: audioPlan.segments.map((s) => s.url),
          delay: audioPlan.segments.map((s) => s.delaySecs),
          modelId: targetModelId,
          useInitialPrompt: effectivePromptFlag,
          initialPromptOverride: promptInfo.prompt,
          relatedSvtIds: line.relatedSvtIds,
          forceRetranscribe: Boolean(options?.forceRetranscribe),
        });
        setVoiceTranscripts((prev) => ({ ...prev, [line.key]: res.entry }));
        if (res.unreliable) {
          toast.warning(
            t('voiceAsr.toast.unreliableMarked', '识别结果已标记为「未可靠识别」，可尝试无提示词重试或手动修订'),
          );
        }
      } catch (err) {
        toast.error(
          t('voiceAsr.toast.transcribeFailed', {
            defaultValue: '语音转写失败：{{error}}',
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      } finally {
        setTranscribingKeys((prev) => ({ ...prev, [line.key]: false }));
      }
    },
    [data, voiceAsrStatus.activeModelId, useInitialPrompt, resolveRelatedServantName, t],
  );

  const handleSaveVoiceRevision = useCallback(
    async (line: WikiVoiceLine, revisedText: string, baseModelId?: VoiceModelId | null) => {
      if (!data) return;
      try {
        const updated = await getVoiceBridge().saveRevision({
          svtId: data.id,
          voiceKey: line.key,
          revisedText,
          baseModelId: baseModelId ?? null,
        });
        setVoiceTranscripts((prev) => ({ ...prev, [line.key]: updated }));
        toast.success(t('voiceAsr.toast.revisionSaved', '已保存手动修订'));
      } catch (err) {
        toast.error(
          t('voiceAsr.toast.revisionSaveFailed', {
            defaultValue: '保存修订失败：{{error}}',
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }
    },
    [data, t],
  );

  const handleRestoreVoiceOriginal = useCallback(
    async (line: WikiVoiceLine, preferredModelId?: VoiceModelId | null) => {
      if (!data) return;
      try {
        const updated = await getVoiceBridge().restoreOriginal({
          svtId: data.id,
          voiceKey: line.key,
          preferredModelId: preferredModelId ?? undefined,
        });
        setVoiceTranscripts((prev) => ({ ...prev, [line.key]: updated }));
        toast.success(
          preferredModelId
            ? t('voiceAsr.toast.preferredModelSwitched', '已切换首选模型结果')
            : t('voiceAsr.toast.originalRestored', '已恢复转写原文'),
        );
      } catch (err) {
        toast.error(
          t('voiceAsr.toast.restoreFailed', {
            defaultValue: '恢复原文失败：{{error}}',
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }
    },
    [data, t],
  );

  const handleTranslateVoiceLineAi = useCallback(
    async (line: WikiVoiceLine, japaneseText: string) => {
      if (isJapaneseUi || !data) return;
      setTranslatingVoiceKeys((prev) => ({ ...prev, [line.key]: true }));
      try {
        const res = await translateSingleVoiceLineWithAi({
          servant: data,
          voiceKey: line.key,
          voiceName: line.name,
          japaneseText,
          targetLanguage: targetLang,
        });
        if (res.record) {
          setTrRecord(res.record);
        }
        void resolveServantLoc(id, true).catch(() => {});
        if (!res.skipped) {
          toast.success(t('voiceAsr.toast.voiceAiTranslated', '已完成该条语音的 AI 翻译'));
        }
      } catch (err) {
        if (err instanceof VoiceAiNotConfiguredError || err instanceof AiNotConfiguredError) {
          toast.warning(err.message);
        } else {
          toast.error(
            t('wiki.aiTr.failed', {
              defaultValue: 'AI 翻译失败：{{error}}',
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        }
      } finally {
        setTranslatingVoiceKeys((prev) => ({ ...prev, [line.key]: false }));
      }
    },
    [isJapaneseUi, data, id, targetLang, resolveServantLoc, t],
  );

  const handleStartVoiceBatch = useCallback(
    (selectedLineKeys: string[], existingTaskId?: string) => {
      if (!data || !lore) return;
      const modelId = voiceAsrStatus.activeModelId;
      if (!modelId) {
        setVoiceModelPanelOpen(true);
        return;
      }
      void getSharedVoiceBatchRunner(sharedLongTaskCenter)
        .runBatch({
          servant: data,
          lore,
          modelId,
          selectedLineKeys,
          useInitialPrompt,
          existingTranscripts: voiceTranscripts,
          relatedNameResolver: resolveRelatedServantName,
          existingTaskId,
          onLineComplete: (lineKey, res) => {
            setVoiceTranscripts((prev) => ({ ...prev, [lineKey]: res.entry }));
          },
          onLineError: (_lineKey, errMsg) => {
            if (errMsg.toLowerCase().includes('memory')) {
              toast.warning(
                t('voiceAsr.toast.lowMemoryPaused', '设备内存紧张，已自动暂停批量补全并保留检查点'),
              );
            }
          },
        })
        .then((outcome) => {
          if (outcome.status === 'completed') {
            toast.success(
              t('voiceAsr.toast.batchCompleted', {
                defaultValue: '批量补全完成（已处理 {{count}} 条）',
                count: outcome.completedKeys.length,
              }),
            );
          }
        })
        .catch((err) => {
          toast.error(
            t('voiceAsr.toast.batchFailed', {
              defaultValue: '批量补全失败：{{error}}',
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        });
    },
    [
      data,
      lore,
      voiceAsrStatus.activeModelId,
      useInitialPrompt,
      voiceTranscripts,
      resolveRelatedServantName,
      t,
    ],
  );

  const handleResumeVoiceBatch = useCallback(
    (taskId: string) => {
      const task = sharedLongTaskCenter.getTask(taskId);
      const snap = task?.inputSnapshot as { lineKeys?: string[] } | undefined;
      handleStartVoiceBatch(snap?.lineKeys ?? [], taskId);
    },
    [handleStartVoiceBatch],
  );

  const voiceBatchPlan = useMemo(
    () =>
      lore
        ? planVoiceBatch({
            lore,
            existingTranscripts: voiceTranscripts,
            activeModelId: voiceAsrStatus.activeModelId,
            communityVoiceKeys,
          })
        : null,
    [lore, voiceTranscripts, voiceAsrStatus.activeModelId, communityVoiceKeys],
  );

  const voiceSelfTestCandidates = useMemo<VoiceSelfTestCandidate[]>(() => {
    if (!lore) return [];
    const list: VoiceSelfTestCandidate[] = [];
    for (const g of lore.voiceGroups) {
      for (const l of g.lines) {
        const plan = resolveVoiceAudioPlan(l);
        if (plan.isEmptyTrack) continue;
        list.push({
          svtId: lore.id,
          voiceKey: l.key,
          label: `${g.label} · ${l.name}`,
          groupType: l.groupType || g.groupType,
          audioAssets: plan.segments.map((s) => s.url),
          delay: plan.segments.map((s) => s.delaySecs),
          relatedSvtIds: l.relatedSvtIds,
        });
        if (list.length >= 25) return list;
      }
    }
    return list;
  }, [lore]);

  const allPortraits = useMemo(() => {
    if (!data) return [];
    const seenUrls = new Set<string>();
    const raw: Array<{ label: string; url: string }> = [];
    for (const p of [...(data.portraits ?? []), ...(data.costumes ?? [])]) {
      if (!p.url || seenUrls.has(p.url)) continue;
      seenUrls.add(p.url);
      raw.push(p);
    }
    const labelTotals = new Map<string, number>();
    for (const p of raw) {
      labelTotals.set(p.label, (labelTotals.get(p.label) ?? 0) + 1);
    }
    const labelSeen = new Map<string, number>();
    return raw.map((p) => {
      if ((labelTotals.get(p.label) ?? 0) <= 1) return p;
      const n = (labelSeen.get(p.label) ?? 0) + 1;
      labelSeen.set(p.label, n);
      return { ...p, label: n === 1 ? p.label : `${p.label} ${n}` };
    });
  }, [data]);

  const activeCombatForm = useMemo(() => {
    if (!data?.combatForms || data.combatForms.length <= 1) return null;
    return (
      data.combatForms.find((f) => f.id === selectedFormId) ??
      data.combatForms.find((f) => f.defaultSelected) ??
      data.combatForms[0]
    );
  }, [data, selectedFormId]);

  const locPicker = useMemo(
    () =>
      createLocalizationFieldPicker({
        resolvedFields: effectiveResolvedFields,
        manualFields: effectiveManualFields,
        aiFields: effectiveAiFields,
        untranslatedFields: data?.untranslatedFields,
        overlayEnabled: locOverlayEnabled,
      }),
    [
      effectiveResolvedFields,
      effectiveManualFields,
      effectiveAiFields,
      data?.untranslatedFields,
      locOverlayEnabled,
    ],
  );
  const pick = locPicker.pick;
  const fieldLocCtxValue = useMemo<ServantFieldLocalizationContextValue>(
    () => ({
      resolve: locPicker.resolve,
      onSaveManualField: handleSaveManualField,
    }),
    [locPicker.resolve, handleSaveManualField],
  );

  const shownSvtName = useMemo(
    () => (data ? resolveServantDisplayName(data, activeCombatForm, activeTrFields) : ''),
    [data, activeCombatForm, activeTrFields],
  );

  // Sync resolved display name (including dynamic form displayName / translation) to Mobile TopBar & parent stack.
  // Keep parent stack slot title intact while a child detail is pushed on top (`isActive` flips false); clear only on unmount or id change.
  const onHeaderTitleChangeRef = useRef(onHeaderTitleChange);
  onHeaderTitleChangeRef.current = onHeaderTitleChange;
  useEffect(() => {
    if (!isActive || !onHeaderTitleChange || !data) return;
    onHeaderTitleChange(shownSvtName || undefined);
  }, [isActive, onHeaderTitleChange, data, shownSvtName]);
  useEffect(() => {
    return () => onHeaderTitleChangeRef.current?.(undefined);
  }, [id]);

  const displayedNps = useMemo(() => {
    if (!data) return [];
    const nps = data.noblePhantasms ?? [];
    if (!activeCombatForm) return nps;
    const allow = new Set(activeCombatForm.npIds);
    const filtered = nps.filter((n) => allow.has(n.id));
    return filtered.length > 0 ? filtered : nps;
  }, [data, activeCombatForm]);

  const groupedSkills = useMemo(() => {
    if (!data) return [];
    const allow = activeCombatForm ? new Set(activeCombatForm.skillIds) : null;
    const map = new Map<number, WikiSkillDetail[]>();
    for (const sk of data.activeSkills ?? []) {
      if (allow && !allow.has(sk.id)) continue;
      const list = map.get(sk.slot) ?? [];
      list.push(sk);
      map.set(sk.slot, list);
    }
    return [...map.entries()].sort((a, b) => a[0] - b[0]);
  }, [data, activeCombatForm]);

  const { displayedClassPassives, isPassiveOverwritten } = useMemo(() => {
    if (!data) return { displayedClassPassives: [] as WikiSkillDetail[], isPassiveOverwritten: false };
    const basePassives = data.classPassives ?? [];
    const formPids = activeCombatForm?.classPassiveIds;
    if (!formPids || formPids.length === 0) {
      return { displayedClassPassives: basePassives, isPassiveOverwritten: false };
    }
    const pool = new Map<number, WikiSkillDetail>();
    for (const sk of basePassives) pool.set(sk.id, sk);
    for (const grp of data.overwriteClassPassives ?? []) {
      for (const sk of grp.skills) pool.set(sk.id, sk);
    }
    const resolved = formPids
      .map((pid) => pool.get(pid))
      .filter((sk): sk is WikiSkillDetail => Boolean(sk));
    if (resolved.length === 0) {
      return { displayedClassPassives: basePassives, isPassiveOverwritten: false };
    }
    const baseIds = basePassives.map((p) => p.id);
    const sameAsBase =
      resolved.length === baseIds.length && resolved.every((p, idx) => p.id === baseIds[idx]);
    return { displayedClassPassives: resolved, isPassiveOverwritten: !sameAsBase };
  }, [data, activeCombatForm]);

  const [overwritePassivesOpen, setOverwritePassivesOpen] = useState(false);
  const [mainExtraPassivesOpen, setMainExtraPassivesOpen] = useState(false);
  const [eventExtraPassivesOpen, setEventExtraPassivesOpen] = useState(false);

  const unrepresentedOverwritePassives = useMemo(() => {
    const groups = data?.overwriteClassPassives ?? [];
    if (groups.length === 0) return [];
    const forms = data?.combatForms ?? [];
    if (forms.length <= 1) return groups;
    const formPassiveKeys = new Set(
      forms.map((f) => [...(f.classPassiveIds ?? [])].sort((a, b) => a - b).join(',')),
    );
    return groups.filter(
      (g) => !formPassiveKeys.has([...(g.passiveIds ?? [])].sort((a, b) => a - b).join(',')),
    );
  }, [data?.overwriteClassPassives, data?.combatForms]);

  const dedupedAliases = useMemo(() => {
    if (!data) return [];
    const heroNames = new Set(
      [shownSvtName, data.name, data.nameJp, data.nameEn]
        .map((n) => normalizeCompareName(n))
        .filter(Boolean),
    );
    const seenAlias = new Set<string>();
    return (data.aliases ?? []).filter((al) => {
      const key = normalizeCompareName(al);
      if (!key || heroNames.has(key) || seenAlias.has(key)) return false;
      seenAlias.add(key);
      return true;
    });
  }, [data, shownSvtName]);

  const hasBattlePoints = Boolean(
    data?.battlePoints?.some((bp) => bp.phases && bp.phases.length > 0),
  );
  const hasNpOrBattlePoints = displayedNps.length > 0 || hasBattlePoints;
  const hasClassPassivesOrFixed =
    displayedClassPassives.length > 0 ||
    Boolean(data?.extraPassivesFixed && data.extraPassivesFixed.length > 0);
  const hasUnrepresentedOverwritePassives = unrepresentedOverwritePassives.length > 0;
  const hasAppendSkills = Boolean(data && (data.appendSkills ?? []).length > 0);
  const hasMainExtraPassives = Boolean(
    data?.extraPassivesMain && data.extraPassivesMain.length > 0,
  );
  const hasEventExtraPassives = Boolean(
    data?.extraPassivesEvent && data.extraPassivesEvent.length > 0,
  );
  const hasTotalMaterials = Boolean(
    data && ((data.totalAscensionSkillMaterials ?? []).length > 0 || (data.totalQp ?? 0) > 0),
  );
  const hasAscensionMaterials = Boolean(data && (data.ascensionMaterials ?? []).length > 0);
  const hasSkillMaterials = Boolean(data && (data.skillMaterials ?? []).length > 0);
  const hasAppendMaterials = Boolean(data && (data.appendMaterials ?? []).length > 0);
  const hasBondCe = Boolean(data?.bondCeId);
  const hasTraits = Boolean(data && (data.traits ?? []).length > 0);
  const hasAliases = dedupedAliases.length > 0;

  const activeFormKey = activeCombatForm?.id ?? 'default';

  const tocSkills = useMemo(
    () =>
      groupedSkills.map(([slot, versions]) => {
        const sig = buildVersionSelectionSignature(versions);
        const selKey = `${activeFormKey}:${slot}:${sig}`;
        const sel = skillSelectionMap[selKey];
        const defaultIdx = resolveDefaultSkillVersionIndex(versions);
        const clampedIdx = sel
          ? Math.min(Math.max(sel.versionIdx, 0), Math.max(versions.length - 1, 0))
          : defaultIdx;
        const sk = versions[clampedIdx] ?? versions[0];
        if (!sk) return { slot, name: '' };
        const variants = sk.nameVariants ?? [];
        const variantIdx = sel?.nameVariantIdx ?? -1;
        const activeVariant =
          variantIdx >= 0 && variantIdx < variants.length ? variants[variantIdx] : null;
        const name = activeVariant
          ? pick(
              `skill:${sk.id}:variant:${variantIdx}`,
              activeVariant.name,
              activeVariant.nameUntranslated,
            )
          : pick(`skill:${sk.id}:name`, sk.name, sk.nameUntranslated);
        return { slot, name };
      }),
    [groupedSkills, activeFormKey, skillSelectionMap, pick],
  );

  const tocGroups = useMemo(
    () =>
      data
        ? buildServantTocGroups({
            hasNpOrBattlePoints,
            skills: tocSkills,
            hasClassPassivesOrFixed,
            hasUnrepresentedOverwritePassives,
            hasAppendSkills,
            hasMainExtraPassives,
            hasEventExtraPassives,
            hasTotalMaterials,
            hasAscensionMaterials,
            hasSkillMaterials,
            hasAppendMaterials,
            hasBondCe,
            hasTraits,
            hasAliases,
            t,
          })
        : [],
    [
      data,
      hasNpOrBattlePoints,
      tocSkills,
      hasClassPassivesOrFixed,
      hasUnrepresentedOverwritePassives,
      hasAppendSkills,
      hasMainExtraPassives,
      hasEventExtraPassives,
      hasTotalMaterials,
      hasAscensionMaterials,
      hasSkillMaterials,
      hasAppendMaterials,
      hasBondCe,
      hasTraits,
      hasAliases,
      t,
    ],
  );

  const handleOpenAiGrowthPlan = useCallback(() => {
    if (!data) return;
    const primaryNp = displayedNps[displayedNps.length - 1] ?? (data.noblePhantasms ?? [])[0];
    const prompt = buildServantGrowthPlanPrompt({
      servantId: data.id,
      name: shownSvtName,
      collectionNo: data.collectionNo,
      rarity: data.rarity,
      className: classNameDisplay(data.className),
      region: wikiRegion,
      npCard: primaryNp?.card ?? null,
      npType: primaryNp?.npCategory ?? null,
      totalQp: data.totalQp ?? 0,
      topMaterials: (data.totalAscensionSkillMaterials ?? []).slice(0, 6).map((m) => ({
        itemId: m.itemId,
        name: m.name,
        amount: m.amount,
      })),
      formLabel: activeCombatForm?.label ?? null,
    });
    useShellNavigationStore.getState().openAiWithPrompt(prompt, { autoSend: true });
  }, [data, displayedNps, shownSvtName, wikiRegion, activeCombatForm?.label]);

  const handleOpenAiTeamAdvice = useCallback(() => {
    if (!data) return;
    const primaryNp = displayedNps[displayedNps.length - 1] ?? (data.noblePhantasms ?? [])[0];
    const prompt = buildServantTeamAdvicePrompt({
      servantId: data.id,
      name: shownSvtName,
      collectionNo: data.collectionNo,
      rarity: data.rarity,
      className: classNameDisplay(data.className),
      region: wikiRegion,
      npCard: primaryNp?.card ?? null,
      npType: primaryNp?.npCategory ?? null,
      atkMax: data.atkMax,
      hpMax: data.hpMax,
      formLabel: activeCombatForm?.label ?? null,
    });
    useShellNavigationStore.getState().openAiWithPrompt(prompt, { autoSend: true });
  }, [data, displayedNps, shownSvtName, wikiRegion, activeCombatForm?.label]);

  const isCommunityLocActive =
    activeCommunitySources.length > 0 && locOverlayEnabled && !locPreferLocalAi;

  // Android TopBar TOC trigger registration
  useEffect(() => {
    if (showDesktopBack || !isActive || !onHeaderTocActionChange) return;
    if (!data || tocGroups.length === 0) {
      onHeaderTocActionChange(undefined);
      return;
    }
    onHeaderTocActionChange({
      ariaLabel: t('wiki.toc.openAria', '打开本页目录'),
      active: tocMobileSheetOpen,
      testId: 'wiki-detail-toc-mobile-btn',
      onClick: () => {
        setTocOpenSignal((n) => n + 1);
        setTocMobileSheetOpen(true);
      },
    });
    return () => onHeaderTocActionChange(undefined);
  }, [showDesktopBack, isActive, onHeaderTocActionChange, data, tocGroups.length, tocMobileSheetOpen, t]);

  // Android TopBar grouped auxiliary action menu (Ask AI, AI Translate, Community Loc)
  useEffect(() => {
    if (showDesktopBack || !isActive || !onHeaderMenuChange) return;
    if (!data) {
      onHeaderMenuChange(undefined);
      return;
    }
    const groups: MobileSubHeaderMenuGroup[] = [
      {
        id: 'ai',
        label: t('wiki.detailMenu.groupAi', '询问 AI'),
        items: [
          {
            id: 'ai-growth',
            label: t('wiki.aiEntry.servantGrowthPlan', '加入 AI 养成规划'),
            icon: 'sparkles',
            testId: 'wiki-servant-ai-growth-btn',
            onSelect: handleOpenAiGrowthPlan,
          },
          {
            id: 'ai-team',
            label: t('wiki.aiEntry.servantTeamAdvice', '问 AI 配队与补强'),
            icon: 'swords',
            testId: 'wiki-servant-ai-team-btn',
            onSelect: handleOpenAiTeamAdvice,
          },
        ],
      },
    ];
    if (needsAiTranslation) {
      const trItems: MobileSubHeaderMenuGroup['items'] = [
        {
          id: 'ai-tr-toggle',
          label: translateBtnLabel,
          icon: 'languages',
          active: trActive,
          disabled: translating,
          onSelect: handleHeaderTranslateClick,
        },
      ];
      if (hasCachedTr) {
        trItems.push({
          id: 'ai-tr-retranslate',
          label: t('wiki.aiTr.retranslateTooltip', '重新 AI 翻译'),
          icon: 'refresh',
          disabled: translating,
          onSelect: () => {
            void runTranslate(true);
          },
        });
      }
      groups.push({
        id: 'ai-translate',
        label: t('wiki.detailMenu.groupAiTranslate', 'AI 翻译'),
        items: trItems,
      });
    }
    groups.push({
      id: 'community-loc',
      label: t('wiki.detailMenu.groupCommunityLoc', '社区汉化'),
      items: [
        {
          id: 'loc-download',
          label: t('wiki.loc.downloadForServant', '下载本从者汉化'),
          icon: 'download',
          active: isCommunityLocActive,
          badge: isCommunityLocActive
            ? t('wiki.detailMenu.communityActiveBadge', '已启用')
            : undefined,
          onSelect: () => setLocDownloadModalOpen(true),
        },
        {
          id: 'loc-share',
          label: t('wiki.loc.shareForServant', '分享本从者汉化'),
          icon: 'share',
          onSelect: () => setLocShareModalOpen(true),
        },
      ],
    });
    onHeaderMenuChange({
      ariaLabel: t('wiki.detailMenu.askAiAria', '打开询问 AI 菜单'),
      icon: 'ai',
      testId: 'wiki-servant-mobile-actions-btn',
      busy: translating,
      active: trActive || isCommunityLocActive,
      groups,
    });
    return () => onHeaderMenuChange(undefined);
  }, [
    showDesktopBack,
    isActive,
    onHeaderMenuChange,
    data,
    needsAiTranslation,
    translateBtnLabel,
    trActive,
    translating,
    hasCachedTr,
    isCommunityLocActive,
    handleOpenAiGrowthPlan,
    handleOpenAiTeamAdvice,
    handleHeaderTranslateClick,
    runTranslate,
    t,
  ]);

  const hasData = Boolean(data);
  const hasCombatForms = Boolean(data?.combatForms && data.combatForms.length > 1);
  const showPersistentTocRail = Boolean(showDesktopBack) && detailContainerWidth >= 1020;

  // Observe desktop detail container width to toggle persistent right TOC rail (>= 1020px) vs popover
  useEffect(() => {
    if (!showDesktopBack || !hasData) return;
    const el = detailRootRef.current;
    if (!el) return;
    const measure = () => {
      const w = Math.round(el.getBoundingClientRect().width);
      if (w > 0) setDetailContainerWidth(w);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect?.width;
      if (typeof w === 'number' && w > 0) {
        setDetailContainerWidth(Math.round(w));
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [showDesktopBack, hasData]);

  useEffect(() => {
    if (showPersistentTocRail || !isActive) {
      setTocPopoverOpen(false);
    }
    if (!isActive) {
      setAskAiMenuOpen(false);
      setLocMenuOpen(false);
    }
  }, [showPersistentTocRail, isActive]);

  // Close desktop Ask AI dropdown on Escape or outside click
  useEffect(() => {
    if (!askAiMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target || askAiMenuRef.current?.contains(target)) return;
      setAskAiMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      setAskAiMenuOpen(false);
      requestAnimationFrame(() => askAiTriggerRef.current?.focus({ preventScroll: true }));
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [askAiMenuOpen]);

  // Close desktop Community Localization dropdown on Escape or outside click
  useEffect(() => {
    if (!locMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target || locMenuRef.current?.contains(target)) return;
      setLocMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      setLocMenuOpen(false);
      requestAnimationFrame(() => locTriggerRef.current?.focus({ preventScroll: true }));
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [locMenuOpen]);

  // Observe sticky Section Tabs height -> CSS var --wiki-detail-tabs-h on scroll container
  useEffect(() => {
    if (!hasData) return;
    const tabsEl = stickyTabsRef.current;
    const scrollEl = scrollRef.current;
    if (!tabsEl || !scrollEl) return;
    const syncTabsHeight = () => {
      const h = Math.ceil(tabsEl.getBoundingClientRect().height);
      if (h > 0) {
        stickyTabsHeightRef.current = h;
        scrollEl.style.setProperty('--wiki-detail-tabs-h', `${h}px`);
      }
    };
    syncTabsHeight();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(syncTabsHeight);
    ro.observe(tabsEl);
    return () => ro.disconnect();
  }, [hasData, scrollRef, displayLang, showDesktopBack]);

  // Observe sticky Multi-Form Switcher height (only active in combat tab when multi-form)
  useEffect(() => {
    if (!hasData || section !== 'combat' || !hasCombatForms) {
      stickyFormHeightRef.current = 0;
      return;
    }
    const formEl = stickyFormRef.current;
    if (!formEl) {
      stickyFormHeightRef.current = 0;
      return;
    }
    const syncFormHeight = () => {
      const h = Math.ceil(formEl.getBoundingClientRect().height);
      stickyFormHeightRef.current = h > 0 ? h : 0;
    };
    syncFormHeight();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(syncFormHeight);
    ro.observe(formEl);
    return () => {
      ro.disconnect();
      stickyFormHeightRef.current = 0;
    };
  }, [hasData, section, hasCombatForms, activeFormKey, displayLang]);

  const updateScrollSpy = useCallback(() => {
    const scrollEl = scrollRef.current;
    if (!scrollEl || !isActive) return;
    if (pendingTocJumpRef.current) return;
    if (typeof performance !== 'undefined' && performance.now() < scrollSpySuppressUntilRef.current) {
      return;
    }
    const anchorEls = Array.from(scrollEl.querySelectorAll<HTMLElement>('[data-wiki-anchor]'));
    const anchors = anchorEls
      .map((el) => ({
        id: el.dataset.wikiAnchor ?? '',
        top: getOffsetTopWithinScroll(scrollEl, el),
      }))
      .filter((a) => a.id.length > 0);

    const tabsAnchorTop = tabsAnchorRef.current
      ? Math.max(0, getOffsetTopWithinScroll(scrollEl, tabsAnchorRef.current))
      : 0;
    const tabsH =
      stickyTabsRef.current?.getBoundingClientRect().height || stickyTabsHeightRef.current || 52;
    const formH =
      section === 'combat' && stickyFormRef.current
        ? stickyFormRef.current.getBoundingClientRect().height || stickyFormHeightRef.current
        : 0;
    const stickyOffset = Math.ceil(tabsH + formH + 10);

    const nextAnchor = computeActiveTocAnchor({
      scrollTop: scrollEl.scrollTop,
      clientHeight: scrollEl.clientHeight,
      scrollHeight: scrollEl.scrollHeight,
      tabsAnchorTop,
      stickyOffset,
      anchors,
    });
    setActiveAnchorId((prev) => (prev === nextAnchor ? prev : nextAnchor));
  }, [isActive, scrollRef, section]);

  const scheduleScrollSpy = useCallback(() => {
    if (scrollSpyRafRef.current !== null) return;
    scrollSpyRafRef.current = requestAnimationFrame(() => {
      scrollSpyRafRef.current = null;
      updateScrollSpy();
    });
  }, [updateScrollSpy]);

  scheduleScrollSpyRef.current = scheduleScrollSpy;

  useEffect(() => {
    return () => {
      if (scrollSpyRafRef.current !== null) {
        cancelAnimationFrame(scrollSpyRafRef.current);
        scrollSpyRafRef.current = null;
      }
    };
  }, []);

  const handleScroll = useCallback(
    (e: React.UIEvent<HTMLDivElement>) => {
      baseHandleScroll(e);
      if (isActive) {
        tabScrollMapRef.current[section] = e.currentTarget.scrollTop;
        scheduleScrollSpy();
      }
    },
    [baseHandleScroll, isActive, section, scheduleScrollSpy],
  );

  // Re-evaluate scrollspy after tab / form / expandable layout changes
  useEffect(() => {
    if (!hasData || !isActive) return;
    scheduleScrollSpy();
  }, [
    hasData,
    isActive,
    section,
    activeFormKey,
    overwritePassivesOpen,
    mainExtraPassivesOpen,
    eventExtraPassivesOpen,
    loreExpanded,
    voicesExpanded,
    scheduleScrollSpy,
  ]);

  const handleTabSwitch = useCallback(
    (nextTab: ServantDetailTab) => {
      if (nextTab === section) return;
      const scrollEl = scrollRef.current;
      if (scrollEl) {
        tabScrollMapRef.current[section] = scrollEl.scrollTop;
        const anchorTop = tabsAnchorRef.current
          ? Math.max(0, Math.round(getOffsetTopWithinScroll(scrollEl, tabsAnchorRef.current)))
          : 0;
        const saved = tabScrollMapRef.current[nextTab];
        if (saved !== undefined) {
          pendingTabScrollRef.current = saved;
        } else if (scrollEl.scrollTop > anchorTop) {
          pendingTabScrollRef.current = anchorTop;
        } else {
          pendingTabScrollRef.current = null;
        }
      } else {
        pendingTabScrollRef.current = null;
      }
      pendingTocJumpRef.current = null;
      scrollSpySuppressUntilRef.current = 0;
      setSection(nextTab);
    },
    [section, scrollRef],
  );

  // Restore saved or section-top scroll position on normal tab switch
  useLayoutEffect(() => {
    if (pendingTocJumpRef.current) {
      pendingTabScrollRef.current = null;
      return;
    }
    const targetTop = pendingTabScrollRef.current;
    if (targetTop === null) return;
    pendingTabScrollRef.current = null;
    const scrollEl = scrollRef.current;
    if (!scrollEl) return;
    const maxScroll = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
    const clamped = Math.max(0, Math.min(maxScroll, targetTop));
    scrollEl.scrollTop = clamped;
    syncScrollTop(clamped);
    scheduleScrollSpy();
  }, [section, scrollRef, syncScrollTop, scheduleScrollSpy]);

  const handleTocSelect = useCallback(
    (item: ServantTocItem) => {
      setTocPopoverOpen(false);
      setTocMobileSheetOpen(false);
      const scrollEl = scrollRef.current;
      const prefersReducedMotion =
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;

      if (item.tab === null || item.id === 'overview') {
        pendingTocJumpRef.current = null;
        pendingTabScrollRef.current = null;
        setActiveAnchorId('overview');
        if (scrollEl) {
          if (typeof performance !== 'undefined') {
            scrollSpySuppressUntilRef.current =
              performance.now() + (prefersReducedMotion ? 60 : 380);
          }
          if (typeof scrollEl.scrollTo === 'function') {
            scrollEl.scrollTo({
              top: 0,
              behavior: prefersReducedMotion ? 'auto' : 'smooth',
            });
          } else {
            scrollEl.scrollTop = 0;
          }
          syncScrollTop(0);
          tabScrollMapRef.current[section] = 0;
        }
        return;
      }

      if (scrollEl) {
        tabScrollMapRef.current[section] = scrollEl.scrollTop;
      }
      pendingTabScrollRef.current = null;
      pendingTocJumpRef.current = item.id;
      setActiveAnchorId(item.id);

      if (item.expandable === 'overwritePassives') setOverwritePassivesOpen(true);
      else if (item.expandable === 'extraPassivesMain') setMainExtraPassivesOpen(true);
      else if (item.expandable === 'extraPassivesEvent') setEventExtraPassivesOpen(true);
      else if (item.expandable === 'lore') setLoreExpanded(true);
      else if (item.expandable === 'voices') setVoicesExpanded(true);

      if (item.tab !== section) {
        setSection(item.tab);
      }
      setTocJumpNonce((n) => n + 1);
    },
    [section, scrollRef, syncScrollTop],
  );

  // Execute pending TOC anchor jump after tab switch and any expandable section mounts
  useLayoutEffect(() => {
    const targetId = pendingTocJumpRef.current;
    if (!targetId) return;
    const scrollEl = scrollRef.current;
    if (!scrollEl) return;

    let cancelled = false;
    let rafId = 0;
    const performJump = (attempt: number) => {
      if (cancelled) return;
      const anchorEls = scrollEl.querySelectorAll<HTMLElement>('[data-wiki-anchor]');
      let targetEl: HTMLElement | null = null;
      for (const el of anchorEls) {
        if (el.dataset.wikiAnchor === targetId) {
          targetEl = el;
          break;
        }
      }
      if (!targetEl) {
        if (attempt < 4) {
          rafId = requestAnimationFrame(() => performJump(attempt + 1));
        } else {
          pendingTocJumpRef.current = null;
        }
        return;
      }
      pendingTocJumpRef.current = null;
      const tabsH =
        stickyTabsRef.current?.getBoundingClientRect().height || stickyTabsHeightRef.current || 52;
      const formH =
        section === 'combat' && stickyFormRef.current
          ? stickyFormRef.current.getBoundingClientRect().height || stickyFormHeightRef.current
          : 0;
      const stickyOffset = Math.ceil(tabsH + formH + 10);
      const rawTop = getOffsetTopWithinScroll(scrollEl, targetEl);
      const maxScroll = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
      const destination = Math.max(0, Math.min(maxScroll, Math.round(rawTop - stickyOffset)));
      const prefersReducedMotion =
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (typeof performance !== 'undefined') {
        scrollSpySuppressUntilRef.current =
          performance.now() + (prefersReducedMotion ? 60 : 380);
      }
      setActiveAnchorId(targetId);
      if (typeof scrollEl.scrollTo === 'function') {
        scrollEl.scrollTo({
          top: destination,
          behavior: prefersReducedMotion ? 'auto' : 'smooth',
        });
      } else {
        scrollEl.scrollTop = destination;
      }
      syncScrollTop(destination);
      tabScrollMapRef.current[section] = destination;
    };

    rafId = requestAnimationFrame(() => performJump(0));
    return () => {
      cancelled = true;
      cancelAnimationFrame(rafId);
    };
  }, [
    tocJumpNonce,
    section,
    overwritePassivesOpen,
    mainExtraPassivesOpen,
    eventExtraPassivesOpen,
    loreExpanded,
    voicesExpanded,
    scrollRef,
    syncScrollTop,
  ]);

  if (loading) {
    return (
      <div role="status" className="flex h-full items-center justify-center gap-2 p-8 text-sm text-text-secondary">
        <Loader2 size={18} className="animate-spin text-accent" />
        <span>{t('wiki.detail.loadingServant', '正在读取从者详情…')}</span>
      </div>
    );
  }
  if (error || !data) {
    return (
      <div role="alert" className="p-6 text-center text-sm text-error">
        {t('wiki.detail.servantLoadFailed', {
          defaultValue: '从者详情加载失败：{{error}}',
          error: error || t('wiki.detail.dataNotFound', '未找到数据'),
        })}
      </div>
    );
  }

  const activePortrait = allPortraits[portraitIdx] ?? allPortraits[0];
  const resolvedBackLabel = backLabel || t('wiki.actions.backToList', '返回列表');

  return (
    <div ref={detailRootRef} className="flex h-full flex-col overflow-hidden bg-bg-primary">
      {showDesktopBack && onBack && (
        <div className="relative z-30 flex shrink-0 items-center gap-2 border-b border-border bg-bg-secondary/95 px-4 py-2 backdrop-blur-xs">
          <button
            type="button"
            onClick={onBack}
            title={resolvedBackLabel}
            className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-border bg-bg-primary px-2.5 py-1 text-xs font-medium text-text-primary hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <ArrowLeft size={14} className="shrink-0" />
            <span className="max-w-[220px] truncate">{resolvedBackLabel}</span>
          </button>
          <span className="min-w-0 truncate text-sm font-semibold text-text-primary">{shownSvtName}</span>
          <span className="ml-auto shrink-0 font-mono text-xs text-text-muted">No.{data.collectionNo}</span>
          <div ref={askAiMenuRef} className="relative shrink-0">
            <button
              ref={askAiTriggerRef}
              type="button"
              data-testid="wiki-servant-ask-ai-menu-btn"
              aria-haspopup="menu"
              aria-expanded={askAiMenuOpen}
              aria-label={t('wiki.detailMenu.askAiAria', '打开询问 AI 菜单')}
              onClick={() => {
                setAskAiMenuOpen((prev) => {
                  const next = !prev;
                  if (next) {
                    setLocMenuOpen(false);
                    setTocPopoverOpen(false);
                  }
                  return next;
                });
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-accent/35 bg-accent/10 px-2.5 py-1 text-xs font-medium text-accent transition hover:bg-accent/18 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <Sparkles size={13} className="shrink-0" aria-hidden="true" />
              <span>{t('wiki.detailMenu.askAi', '询问 AI')}</span>
              <ChevronDown size={12} className="shrink-0" aria-hidden="true" />
            </button>
            {askAiMenuOpen && (
              <div
                role="menu"
                aria-label={t('wiki.detailMenu.askAi', '询问 AI')}
                className="mxu-overlay-surface absolute right-0 top-full z-30 mt-1.5 w-52 overflow-hidden rounded-xl border border-border bg-bg-secondary py-1 text-xs shadow-xl"
              >
                <button
                  type="button"
                  role="menuitem"
                  data-testid="wiki-servant-ai-growth-btn"
                  onClick={() => {
                    setAskAiMenuOpen(false);
                    handleOpenAiGrowthPlan();
                  }}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left text-text-primary hover:bg-bg-hover focus-visible:bg-bg-hover focus-visible:outline-none"
                >
                  <Sparkles size={13} className="shrink-0 text-accent" aria-hidden="true" />
                  <span>{t('wiki.aiEntry.servantGrowthPlan', '加入 AI 养成规划')}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-testid="wiki-servant-ai-team-btn"
                  onClick={() => {
                    setAskAiMenuOpen(false);
                    handleOpenAiTeamAdvice();
                  }}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left text-text-primary hover:bg-bg-hover focus-visible:bg-bg-hover focus-visible:outline-none"
                >
                  <Swords size={13} className="shrink-0 text-accent" aria-hidden="true" />
                  <span>{t('wiki.aiEntry.servantTeamAdvice', '问 AI 配队与补强')}</span>
                </button>
              </div>
            )}
          </div>
          {needsAiTranslation && (
            <button
              type="button"
              disabled={translating}
              onClick={handleHeaderTranslateClick}
              className={`inline-flex shrink-0 items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-medium transition disabled:opacity-50 ${
                trActive
                  ? 'border-accent bg-accent/15 text-accent'
                  : 'border-border bg-bg-primary text-text-primary hover:bg-bg-hover'
              }`}
            >
              <Languages size={13} />
              <span>{translateBtnLabel}</span>
            </button>
          )}
          {needsAiTranslation && hasCachedTr && (
            <button
              type="button"
              disabled={translating}
              aria-label={t('wiki.aiTr.retranslateWithMissingTooltip', '重新 AI 翻译（含补译未翻条）')}
              title={t('wiki.aiTr.retranslateWithMissingTooltip', '重新 AI 翻译（含补译未翻条）')}
              onClick={() => void runTranslate(true)}
              className="inline-flex shrink-0 items-center justify-center rounded-lg border border-border bg-bg-primary p-1.5 text-text-secondary hover:bg-bg-hover disabled:opacity-50"
            >
              <RefreshCw size={13} className={translating ? 'animate-spin' : ''} />
            </button>
          )}
          <div ref={locMenuRef} className="relative shrink-0">
            <button
              ref={locTriggerRef}
              type="button"
              aria-haspopup="menu"
              aria-expanded={locMenuOpen}
              onClick={() => {
                setLocMenuOpen((v) => {
                  const next = !v;
                  if (next) {
                    setAskAiMenuOpen(false);
                    setTocPopoverOpen(false);
                  }
                  return next;
                });
              }}
              data-testid="servant-community-loc-btn"
              className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                isCommunityLocActive
                  ? 'border-teal-500/45 bg-teal-500/12 text-teal-700 dark:text-teal-300'
                  : 'border-border bg-bg-primary text-text-primary hover:bg-bg-hover'
              }`}
            >
              <Globe size={13} />
              <span>{t('wiki.loc.menuButton', '社区汉化')}</span>
              <ChevronDown size={12} />
            </button>
            {locMenuOpen && (
              <div
                role="menu"
                aria-label={t('wiki.loc.menuButton', '社区汉化')}
                className="mxu-overlay-surface absolute right-0 top-full z-30 mt-1.5 w-48 overflow-hidden rounded-xl border border-border bg-bg-secondary py-1 text-xs shadow-xl"
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setLocMenuOpen(false);
                    setLocDownloadModalOpen(true);
                  }}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left text-text-primary hover:bg-bg-hover focus-visible:bg-bg-hover focus-visible:outline-none"
                >
                  <Download size={13} className="shrink-0 text-accent" />
                  <span>{t('wiki.loc.downloadForServant', '下载本从者汉化')}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setLocMenuOpen(false);
                    setLocShareModalOpen(true);
                  }}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left text-text-primary hover:bg-bg-hover focus-visible:bg-bg-hover focus-visible:outline-none"
                >
                  <Share2 size={13} className="shrink-0 text-teal-600 dark:text-teal-400" />
                  <span>{t('wiki.loc.shareForServant', '分享本从者汉化')}</span>
                </button>
              </div>
            )}
          </div>
          {!showPersistentTocRail && tocGroups.length > 0 && (
            <div className="relative shrink-0">
              <button
                ref={tocDesktopTriggerRef}
                type="button"
                data-testid="wiki-detail-toc-desktop-btn"
                aria-haspopup="dialog"
                aria-expanded={tocPopoverOpen}
                aria-label={t('wiki.toc.openAria', '打开本页目录')}
                onClick={() => {
                  setTocPopoverOpen((prev) => {
                    const next = !prev;
                    if (next) {
                      setAskAiMenuOpen(false);
                      setLocMenuOpen(false);
                      setTocOpenSignal((n) => n + 1);
                    }
                    return next;
                  });
                }}
                className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                  tocPopoverOpen
                    ? 'border-accent bg-accent/15 text-accent'
                    : 'border-border bg-bg-primary text-text-primary hover:bg-bg-hover'
                }`}
              >
                <ListTree size={13} className="shrink-0" aria-hidden="true" />
                <span>{t('wiki.toc.button', '目录')}</span>
              </button>
              <ServantTocDesktopPopover
                open={tocPopoverOpen}
                groups={tocGroups}
                activeTab={section}
                activeAnchorId={activeAnchorId}
                openSignal={tocOpenSignal}
                triggerRef={tocDesktopTriggerRef}
                onSelect={handleTocSelect}
                onClose={() => setTocPopoverOpen(false)}
              />
            </div>
          )}
        </div>
      )}

      <ServantFieldLocalizationContext.Provider value={fieldLocCtxValue}>
      <div className="flex min-h-0 flex-1 overflow-hidden">
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="min-h-0 min-w-0 flex-1 overflow-y-auto pb-8"
      >
      <div className="mx-auto max-w-5xl space-y-4 p-3.5 sm:p-5">

        {/* Collapsible Community Localization Provenance Bar (§8 #3) */}
        {(activeCommunitySources.length > 0 || !locOverlayEnabled || locPreferLocalAi) && (() => {
          const primarySource = activeCommunitySources[0] ?? null;
          const coveredModules = [
            ...new Set(activeCommunitySources.flatMap((s) => s.modules)),
          ];
          const moduleText = coveredModules.map(formatLocModuleShortLabel).join('/');
          const qualityText = primarySource ? formatLocQualityShortLabel(primarySource.quality) : '';
          return (
            <div
              className="rounded-xl border border-teal-500/35 bg-teal-500/8 px-3 py-2 text-[11px] space-y-2"
              data-testid="servant-loc-provenance-bar"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5 text-text-primary">
                  <Globe size={13} className="text-teal-600 dark:text-teal-400 shrink-0" />
                  <span className="truncate font-medium">
                    {!locOverlayEnabled
                      ? t('wiki.loc.pausedShowingOriginal', '社区汉化已暂停（当前显示原文）')
                      : locPreferLocalAi
                        ? t('wiki.loc.preferLocalAiActive', '本机 AI 优先（已保护本次 AI 翻译）')
                        : primarySource
                          ? `${t('wiki.loc.activePrefix', '社区汉化：')}${primarySource.label}${
                              qualityText ? `（${qualityText}）` : ''
                            }${moduleText ? ` · ${moduleText}` : ''}`
                          : t('wiki.loc.activeGeneric', '社区汉化已启用')}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  {locOverlayEnabled ? (
                    <button
                      type="button"
                      onClick={() =>
                        void handleApplyServantOverride(
                          { enabled: false },
                          t('wiki.loc.switchedToOriginal', '已切换为原文'),
                        )
                      }
                      className="font-medium text-text-secondary hover:text-text-primary"
                    >
                      {t('wiki.loc.switchOriginal', '切换原文')}
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() =>
                        void handleApplyServantOverride(
                          { enabled: true, preferLocalAi: false },
                          t('wiki.loc.switchedToCommunity', '已启用社区汉化'),
                        )
                      }
                      className="font-semibold text-teal-700 dark:text-teal-300 hover:underline"
                    >
                      {t('wiki.loc.useCommunity', '使用社区汉化')}
                    </button>
                  )}
                  {locOverlayEnabled && !locPreferLocalAi && (
                    <button
                      type="button"
                      onClick={() =>
                        void handleApplyServantOverride(
                          { enabled: true, preferLocalAi: true },
                          t('wiki.loc.switchedToLocalAi', '已切回本机 AI 优先'),
                        )
                      }
                      className="font-medium text-text-secondary hover:text-accent"
                    >
                      {t('wiki.loc.switchLocalAi', '切回本机 AI')}
                    </button>
                  )}
                  {locOverlayEnabled && locPreferLocalAi && activeCommunitySources.length > 0 && (
                    <button
                      type="button"
                      onClick={() =>
                        void handleApplyServantOverride(
                          { enabled: true, preferLocalAi: false },
                          t('wiki.loc.switchedToCommunity', '已切回社区汉化'),
                        )
                      }
                      className="font-semibold text-teal-700 dark:text-teal-300 hover:underline"
                    >
                      {t('wiki.loc.useCommunity', '使用社区汉化')}
                    </button>
                  )}
                  {activeCommunitySources.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setLocProvenanceDetailsOpen((v) => !v)}
                      className="inline-flex items-center gap-0.5 text-text-secondary hover:text-text-primary"
                    >
                      <Info size={11} />
                      <span>{t('wiki.loc.sourceDetails', '来源详情')}</span>
                    </button>
                  )}
                </div>
              </div>
              {locProvenanceDetailsOpen && (resolvedLoc?.activeSources?.length ?? 0) > 0 && (
                <div className="space-y-1.5 border-t border-teal-500/20 pt-2">
                  {resolvedLoc!.activeSources.map((src) => (
                    <div
                      key={`${src.kind}-${src.id}`}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-bg-primary/80 px-2.5 py-1.5 text-[11px]"
                    >
                      <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                        <span className="font-semibold text-text-primary">{src.label}</span>
                        {src.quality && (
                          <span className="rounded bg-bg-tertiary px-1.5 py-0.5 text-[10px] text-text-secondary">
                            {formatLocQualityShortLabel(src.quality)}
                          </span>
                        )}
                        {src.modules.length > 0 && (
                          <span className="text-[10px] text-text-muted">
                            {src.modules.map(formatLocModuleShortLabel).join(' / ')}
                          </span>
                        )}
                      </div>
                      {src.originUrl && (
                        <a
                          href={src.originUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 text-[10px] font-medium text-accent hover:underline"
                        >
                          <ExternalLink size={10} />
                          <span>{t('wiki.loc.openSourceLink', '溯源')}</span>
                        </a>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })()}
        {/* Compact AI Translation Cache Banner (shown when this servant has cached translations) */}
        {hasCachedTr && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-accent/30 bg-accent/8 px-3 py-2 text-[11px]">
            <div className="flex items-center gap-1.5 text-text-primary">
              <Languages size={13} className="text-accent shrink-0" />
              <span>
                {trActive
                  ? t('wiki.aiTr.showingTranslated', '正在显示 AI 译文')
                  : t('wiki.aiTr.cachedShowingOriginal', 'AI 译文已缓存（当前显示原文）')}
                {trRecord?.model ? ` · ${trRecord.model}` : ''}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={translating}
                onClick={handleHeaderTranslateClick}
                className="font-semibold text-accent hover:underline disabled:opacity-50"
              >
                {trActive ? t('wiki.aiTr.viewOriginal', '看原文') : t('wiki.aiTr.viewTranslated', '开译文')}
              </button>
              <button
                type="button"
                disabled={translating}
                onClick={() => void runTranslate(true)}
                className="text-text-secondary hover:text-text-primary disabled:opacity-50"
              >
                {t('wiki.aiTr.retranslate', '重新翻译')}
              </button>
            </div>
          </div>
        )}
        {/* Mooncell-style Hero Identity + Portrait + Key Specs Card */}
        <section className="overflow-hidden rounded-2xl border border-border bg-bg-secondary shadow-xs">
          <div className="flex flex-col gap-4 p-4 sm:flex-row">
            {/* Portrait Column */}
            <div className="flex flex-col items-center sm:w-56 lg:w-64 shrink-0">
              {activePortrait ? (
                <button
                  type="button"
                  onClick={() => setLightboxUrl(activePortrait.url)}
                  className="group relative w-44 overflow-hidden rounded-xl border border-border bg-bg-primary shadow-sm sm:w-full"
                >
                  <FgoAssetImage
                    src={activePortrait.url}
                    alt={`${data.name} ${activePortrait.label}`}
                    className="aspect-[512/724] w-full object-cover transition duration-200 group-hover:scale-[1.02]"
                  />
                  <span className="absolute bottom-1.5 right-1.5 rounded-md bg-black/60 px-1.5 py-0.5 text-[10px] text-white">
                    {t('wiki.detail.clickToZoom', '点击查看大图')}
                  </span>
                </button>
              ) : data.icon ? (
                <FgoAssetImage
                  src={data.icon}
                  alt={data.name}
                  className="h-28 w-28 rounded-2xl border border-border object-cover"
                />
              ) : null}

              {allPortraits.length > 1 && (
                <div
                  className={
                    allPortraits.length > 5
                      ? 'fgaa-no-scrollbar mt-2 flex w-full flex-nowrap gap-1 overflow-x-auto pb-0.5 sm:flex-wrap sm:justify-center sm:overflow-visible'
                      : 'mt-2 flex max-w-full flex-wrap justify-center gap-1'
                  }
                >
                  {allPortraits.map((p, idx) => (
                    <button
                      key={`${p.label}-${idx}`}
                      type="button"
                      onClick={() => setPortraitIdx(idx)}
                      className={`shrink-0 rounded-md px-2 py-0.5 text-[11px] font-medium transition ${
                        idx === portraitIdx
                          ? 'accent-action'
                          : 'border border-border bg-bg-primary text-text-secondary hover:bg-bg-hover'
                      }`}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Identity & Mooncell Attribute Table */}
            <div className="min-w-0 flex-1 space-y-3">
              <div className="flex items-start gap-3">
                {data.icon && (
                  <FgoAssetImage
                    src={data.icon}
                    alt={data.name}
                    className={`h-14 w-14 shrink-0 rounded-xl border-2 object-cover ${rarityFrameClass(data.rarity)}`}
                  />
                )}
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {data.classIcon && (
                      <FgoAssetImage src={data.classIcon} alt={classNameDisplay(data.className)} className="h-5 w-5 object-contain" />
                    )}
                    <span className="text-xs font-semibold text-text-secondary">
                      {classNameDisplay(data.className)}
                    </span>
                    <span className={`text-xs font-bold ${rarityTextClass(data.rarity)}`}>
                      {'★'.repeat(Math.max(0, data.rarity))}
                    </span>
                    {(() => {
                      if (!data.obtain?.trim()) return null;
                      const obtainText = obtainLabel(data.obtain);
                      if (!obtainText || obtainText === '—') return null;
                      return (
                        <span className="rounded-full bg-accent/12 px-2 py-0.5 text-[10px] font-medium text-accent">
                          {obtainText}
                        </span>
                      );
                    })()}
                  </div>
                  <h2 className="mt-0.5 text-lg font-bold leading-tight text-text-primary">
                    {shownSvtName}
                  </h2>
                  <p className="mt-0.5 truncate text-xs text-text-secondary">
                    {data.nameJp}
                    {data.nameEn && data.nameEn !== data.nameJp ? ` · ${data.nameEn}` : ''}
                  </p>
                  <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-[11px] text-text-muted">
                    <span>No.{String(data.collectionNo).padStart(3, '0')}</span>
                    <span>ID {data.id}</span>
                    <span>COST {data.cost}</span>
                    <span>Lv.{data.lvMax}</span>
                  </div>
                </div>
              </div>

              {/* Command Cards + Hit Counts (5 equal cards, EX aligned neatly on top-right) */}
              <div className="rounded-xl border border-border/80 bg-bg-primary/70 p-2.5 space-y-2">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="font-semibold text-text-secondary">
                    {t('wiki.servant.commandCards', '指令卡配置')}
                  </span>
                  {data.cardHits?.Extra ? (
                    <span className="font-mono text-text-muted">EX {data.cardHits.Extra} Hits</span>
                  ) : null}
                </div>
                <div className="grid grid-cols-5 gap-1.5">
                  {(data.cards ?? []).map((c, idx) => {
                    const cm = cardMeta(c);
                    const hits = data.cardHits?.[cm.label];
                    return (
                      <span
                        key={idx}
                        className={`inline-flex items-center justify-center gap-0.5 rounded-lg border py-1 text-xs font-bold ${cm.bg} ${cm.border} ${cm.text}`}
                      >
                        {cm.code}
                        {hits ? <span className="text-[10px] font-normal opacity-80">{hits}H</span> : null}
                      </span>
                    );
                  })}
                </div>
              </div>

              {/* Mooncell 2-Column Info Grid */}
              <div className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-border/80 bg-border/80 text-xs">
                <div className="bg-bg-primary/90 px-3 py-2">
                  <div className="text-[10px] text-text-muted">
                    {t('wiki.servant.atkMaxBase', '满级 ATK / 基础')}
                  </div>
                  <div className="font-mono font-bold text-text-primary">
                    {data.atkMax.toLocaleString()}
                    <span className="ml-1 text-[10px] font-normal text-text-muted">
                      ({data.atkBase.toLocaleString()})
                    </span>
                  </div>
                </div>
                <div className="bg-bg-primary/90 px-3 py-2">
                  <div className="text-[10px] text-text-muted">
                    {t('wiki.servant.hpMaxBase', '满级 HP / 基础')}
                  </div>
                  <div className="font-mono font-bold text-text-primary">
                    {data.hpMax.toLocaleString()}
                    <span className="ml-1 text-[10px] font-normal text-text-muted">
                      ({data.hpBase.toLocaleString()})
                    </span>
                  </div>
                </div>
                <div className="bg-bg-primary/90 px-3 py-2">
                  <div className="text-[10px] text-text-muted">
                    {t('wiki.servant.attrAlignGender', '属性 · 阵营 · 性别')}
                  </div>
                  <div className="font-medium text-text-primary">
                    {attributeLabel(data.attribute)} · {alignmentLabel(data.policy, data.personality)} ·{' '}
                    {genderLabel(data.gender)}
                  </div>
                </div>
                <div className="bg-bg-primary/90 px-3 py-2">
                  <div className="text-[10px] text-text-muted">
                    {t('wiki.servant.starDeathStats', '集星 / 产星 / 即死')}
                  </div>
                  <div className="font-mono text-text-primary">
                    {data.starAbsorb} / {(data.starGen / 10).toFixed(1)}% / {(data.instantDeathChance / 10).toFixed(1)}%
                  </div>
                </div>
                <div className="bg-bg-primary/90 px-3 py-2">
                  <div className="text-[10px] text-text-muted">
                    {t('wiki.servant.npGainAtkDef', 'NP 获取率 (攻 / 受)')}
                  </div>
                  {data.npGain && hasDistinctCardNpGain(data.npGain) ? (
                    <div className="font-mono text-[11px] leading-snug text-text-primary">
                      <div>
                        A {data.npGain.arts.toFixed(2)}% · B {data.npGain.buster.toFixed(2)}% · Q{' '}
                        {data.npGain.quick.toFixed(2)}%
                      </div>
                      <div className="text-[10px] text-text-secondary">
                        EX {data.npGain.extra.toFixed(2)}% · {t('wiki.detail.npShort', '宝具')}{' '}
                        {data.npGain.np.toFixed(2)}% · {t('wiki.detail.defShort', '受击')}{' '}
                        {data.npGain.defence.toFixed(1)}%
                      </div>
                    </div>
                  ) : (
                    <div className="font-mono text-text-primary">
                      {data.npGainAtk.toFixed(2)}% / {data.npGainDef.toFixed(1)}%
                    </div>
                  )}
                </div>
                <div className="bg-bg-primary/90 px-3 py-2">
                  <div className="text-[10px] text-text-muted">
                    {t('wiki.servant.cvIllustrator', '声优 / 画师')}
                  </div>
                  <div className="break-words leading-snug text-text-primary">
                    {data.cv || '—'} / {data.illustrator || '—'}
                  </div>
                </div>
              </div>

              {/* 6-Parameter Bar (Mooncell Signature) */}
              {Object.keys(data.params ?? {}).length > 0 && (
                <div className="grid grid-cols-6 gap-1">
                  {(
                    [
                      ['筋力', 'STR', t('wiki.servant.param.str', '筋力')],
                      ['耐久', 'END', t('wiki.servant.param.end', '耐久')],
                      ['敏捷', 'AGI', t('wiki.servant.param.agi', '敏捷')],
                      ['魔力', 'MP', t('wiki.servant.param.mp', '魔力')],
                      ['幸运', 'LUK', t('wiki.servant.param.luk', '幸运')],
                      ['宝具', 'NP', t('wiki.servant.param.np', '宝具')],
                    ] as const
                  ).map(([cnKey, enKey, label]) => (
                    <div
                      key={cnKey}
                      className="rounded-lg border border-border/80 bg-bg-primary/70 py-1.5 text-center"
                    >
                      <div className="text-[10px] text-text-muted">{label}</div>
                      <div className="font-mono text-xs font-bold text-text-primary">
                        {data.params[cnKey] || data.params[enKey] || '—'}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </section>

        {/* 0-height Anchor Sentinel right above Sticky Section Tabs */}
        <div ref={tabsAnchorRef} className="h-0" aria-hidden="true" />

        {/* Sticky Section Tabs Bar */}
        <div
          ref={stickyTabsRef}
          className="sticky top-0 z-20 !mt-0 -mx-3.5 border-b border-border/80 bg-bg-primary/95 px-3.5 py-2 backdrop-blur-xs sm:-mx-5 sm:px-5"
        >
          <div
            role="tablist"
            className="flex gap-1.5 rounded-xl border border-border bg-bg-secondary p-1"
          >
            {[
              { id: 'combat' as const, label: t('wiki.servant.tabCombat', '宝具与技能'), icon: Swords },
              { id: 'materials' as const, label: t('wiki.servant.tabMaterials', '再临与素材'), icon: Package },
              { id: 'profile' as const, label: t('wiki.servant.tabProfile', '资料与语音'), icon: BookOpen },
            ].map(({ id: tabId, label, icon: Icon }) => (
              <button
                key={tabId}
                type="button"
                role="tab"
                aria-selected={section === tabId}
                onClick={() => handleTabSwitch(tabId)}
                className={`flex min-h-[36px] flex-1 items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                  section === tabId
                    ? 'accent-action shadow-xs'
                    : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary'
                }`}
              >
                <Icon size={14} className="shrink-0" aria-hidden="true" />
                <span className="truncate">{label}</span>
              </button>
            ))}
          </div>
        </div>

        {/* Section 1: Combat (Sticky Form Switcher below Tabs + NP + Active Skills + Passives + Append) */}
        {section === 'combat' && (
          <div className="space-y-4">
            {/* Mooncell-style Universal Sticky Combat Form / True-Name Switcher */}
            {data.combatForms && data.combatForms.length > 1 && (
              <div
                ref={stickyFormRef}
                style={{ top: 'var(--wiki-detail-tabs-h, 52px)' }}
                className="sticky z-10 -mx-3.5 border-b border-border/80 bg-bg-primary/95 px-3.5 py-2 backdrop-blur-xs sm:-mx-5 sm:px-5"
              >
                <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-accent/25 bg-accent/6 p-1.5">
                  <span className="px-1.5 text-[11px] font-bold text-accent">
                    {t('wiki.servant.formSwitch', '形态切换')}
                  </span>
                  {data.combatForms.map((form) => {
                    const selected = activeCombatForm?.id === form.id;
                    return (
                      <button
                        key={form.id}
                        type="button"
                        onClick={() => setSelectedFormId(form.id)}
                        className={`rounded-lg border px-2.5 py-1 text-xs font-semibold transition ${
                          selected
                            ? 'border-accent accent-action shadow-xs'
                            : 'border-border bg-bg-primary text-text-primary hover:bg-bg-hover'
                        }`}
                      >
                        {pick(`form:${form.id}:label`, form.label)}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {displayedNps.length > 0 && (
              <div data-wiki-anchor="combat:np" className="space-y-2">
                <h3 className="px-1 text-xs font-bold uppercase tracking-wider text-text-secondary">
                  {t('wiki.servant.noblePhantasm', '宝具')}
                </h3>
                <NoblePhantasmCard
                  key={`${data.id}-${wikiRegion}-${activeCombatForm?.id ?? 'default'}`}
                  versions={displayedNps}
                  trFields={activeTrFields}
                  untranslatedFields={data.untranslatedFields}
                  baseNpGainAtk={data.npGainAtk}
                  baseNpGainDef={data.npGainDef}
                />
                <BattlePointPhaseTable battlePoints={data.battlePoints} />
              </div>
            )}
            {displayedNps.length === 0 && hasBattlePoints && (
              <div data-wiki-anchor="combat:np">
                <BattlePointPhaseTable battlePoints={data.battlePoints} />
              </div>
            )}

            {groupedSkills.length > 0 && (
              <div className="space-y-2.5">
                <h3 className="px-1 text-xs font-bold uppercase tracking-wider text-text-secondary">
                  {t('wiki.servant.activeSkills', '保有技能')}
                </h3>
                {groupedSkills.map(([slot, versions]) => {
                  const sig = buildVersionSelectionSignature(versions);
                  const selKey = `${activeFormKey}:${slot}:${sig}`;
                  return (
                    <GroupedActiveSkillCard
                      key={`${data.id}-${wikiRegion}-${activeCombatForm?.id ?? 'default'}-${slot}`}
                      slot={slot}
                      versions={versions}
                      trFields={activeTrFields}
                      untranslatedFields={data.untranslatedFields}
                      anchorId={`combat:skill:${slot}`}
                      onSelectionChange={(versionIdx, nameVariantIdx) => {
                        setSkillSelectionMap((prev) => ({
                          ...prev,
                          [selKey]: { versionIdx, nameVariantIdx },
                        }));
                      }}
                    />
                  );
                })}
              </div>
            )}

            {hasClassPassivesOrFixed && (
              <div data-wiki-anchor="combat:passives" className="space-y-2">
                <div className="flex flex-wrap items-center gap-2 px-1">
                  <h3 className="text-xs font-bold uppercase tracking-wider text-text-secondary">
                    {t('wiki.servant.classPassives', '职阶技能（被动）')}
                  </h3>
                  {isPassiveOverwritten && (
                    <span className="rounded-md border border-accent/35 bg-accent/12 px-1.5 py-0.5 text-[10px] font-semibold text-accent">
                      {t('wiki.servant.passiveOverwrittenBadge', '当前形态灵衣覆盖生效')}
                    </span>
                  )}
                </div>
                <div className="grid gap-2 sm:grid-cols-2">
                  {displayedClassPassives.map((sk) => (
                    <ClassPassiveSkillCard key={sk.id} skill={sk} pick={pick} />
                  ))}
                  {(data.extraPassivesFixed ?? []).map((entry) => (
                    <ExtraPassiveSkillCard
                      key={`ep-fixed-${entry.skill.id}`}
                      entry={entry}
                      variant="fixed"
                      pick={pick}
                    />
                  ))}
                </div>
              </div>
            )}

            {hasUnrepresentedOverwritePassives && (
              <div
                data-wiki-anchor="combat:overwrite-passives"
                className="overflow-hidden rounded-xl border border-border bg-bg-secondary"
              >
                <button
                  type="button"
                  aria-expanded={overwritePassivesOpen}
                  onClick={() => setOverwritePassivesOpen((v) => !v)}
                  className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs font-semibold text-text-secondary hover:bg-bg-hover"
                >
                  <span>
                    {t('wiki.servant.overwritePassivesHeader', {
                      defaultValue: '形态 / 灵衣覆盖被动（{{count}} 组，互斥替换）',
                      count: unrepresentedOverwritePassives.length,
                    })}
                  </span>
                  <ChevronDown
                    size={14}
                    className={`shrink-0 transition-transform ${overwritePassivesOpen ? 'rotate-180' : ''}`}
                  />
                </button>
                {overwritePassivesOpen && (
                  <div className="space-y-2.5 border-t border-border/70 p-3">
                    {unrepresentedOverwritePassives.map((grp) => {
                      const shownGrpLabel = pick(
                        `overwriteGroup:${grp.key}:label`,
                        grp.label,
                        grp.labelUntranslated,
                      );
                      const labelHasAsc = /灵基|再临|ascension/i.test(shownGrpLabel);
                      const labelHasCostume = /灵衣|costume/i.test(shownGrpLabel);
                      return (
                        <div key={grp.key} className="space-y-1.5 rounded-lg border border-border/70 bg-bg-primary/70 p-2.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-[11px] font-bold text-accent">{shownGrpLabel}</span>
                            {!labelHasAsc && grp.ascensions && grp.ascensions.length > 0 && (
                              <span className="rounded bg-bg-tertiary px-1.5 py-0.5 font-mono text-[10px] text-text-secondary">
                                {t('wiki.servant.ascensionStages', {
                                  defaultValue: '再临 {{stages}}',
                                  stages: grp.ascensions.join('/'),
                                })}
                              </span>
                            )}
                            {!labelHasCostume && grp.costumeIds && grp.costumeIds.length > 0 && (
                              <span className="rounded bg-violet-500/12 px-1.5 py-0.5 text-[10px] font-medium text-violet-700 dark:text-violet-300">
                                {t('wiki.servant.costumeOnly', '灵衣限定')}
                              </span>
                            )}
                          </div>
                          <div className="space-y-1.5">
                            {grp.skills.map((osk) => (
                              <OverwritePassiveSkillCard
                                key={`${grp.key}-${osk.id}`}
                                skill={osk}
                                pick={pick}
                              />
                            ))}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {(data.appendSkills ?? []).length > 0 && (() => {
              const appendList = data.appendSkills ?? [];
              const appendSummaries = appendList.map((sk) =>
                sk.unlockCondition?.summary
                  ? pick(
                      `append:${sk.id}:unlock`,
                      sk.unlockCondition.summary,
                      sk.unlockCondition.summaryUntranslated,
                    )
                  : '',
              );
              const sharedAppendUnlock =
                appendList.length >= 2 &&
                Boolean(appendSummaries[0]) &&
                appendSummaries.every((s) => s === appendSummaries[0]) &&
                appendList.every(
                  (sk) => formatUnlockReleaseDates(sk.unlockCondition).length === 0,
                )
                  ? appendSummaries[0]
                  : null;
              return (
                <div data-wiki-anchor="combat:append" className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2 px-1">
                    <h3 className="text-xs font-bold uppercase tracking-wider text-text-secondary">
                      {t('wiki.servant.appendSkills', '附加技能')}
                    </h3>
                    {sharedAppendUnlock && (
                      <span className="rounded-md border border-amber-500/35 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                        {t('wiki.servant.unlockShort', {
                          defaultValue: '解锁：{{summary}}',
                          summary: sharedAppendUnlock,
                        })}
                      </span>
                    )}
                  </div>
                  <div className="space-y-2">
                    {appendList.map((sk, idx) => (
                      <AppendSkillCard
                        key={sk.id}
                        skill={sk}
                        index={idx}
                        pick={pick}
                        hideSharedUnlock={Boolean(sharedAppendUnlock)}
                      />
                    ))}
                  </div>
                </div>
              );
            })()}

            {data.extraPassivesMain && data.extraPassivesMain.length > 0 && (
              <div
                data-wiki-anchor="combat:extra-passives-main"
                className="overflow-hidden rounded-xl border border-border bg-bg-secondary"
              >
                <button
                  type="button"
                  aria-expanded={mainExtraPassivesOpen}
                  onClick={() => setMainExtraPassivesOpen((v) => !v)}
                  className="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left text-xs font-bold text-text-secondary hover:bg-bg-hover"
                >
                  <span>
                    {t('wiki.servant.mainExtraPassives', {
                      defaultValue: '主线 / 特殊被动（{{count}} 项）',
                      count: data.extraPassivesMain.length,
                    })}
                  </span>
                  <ChevronDown
                    size={14}
                    className={`shrink-0 transition-transform ${mainExtraPassivesOpen ? 'rotate-180' : ''}`}
                  />
                </button>
                {mainExtraPassivesOpen && (
                  <div className="space-y-2 border-t border-border/70 p-3">
                    {data.extraPassivesMain.map((entry, idx) => (
                      <ExtraPassiveSkillCard
                        key={`ep-main-${entry.skill.id}-${idx}`}
                        entry={entry}
                        variant="main"
                        pick={pick}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}

            {data.extraPassivesEvent && data.extraPassivesEvent.length > 0 && (
              <div
                data-wiki-anchor="combat:extra-passives-event"
                className="overflow-hidden rounded-xl border border-border bg-bg-secondary"
              >
                <button
                  type="button"
                  aria-expanded={eventExtraPassivesOpen}
                  onClick={() => setEventExtraPassivesOpen((v) => !v)}
                  className="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left text-xs font-bold text-text-secondary hover:bg-bg-hover"
                >
                  <span>
                    {t('wiki.servant.eventExtraPassives', {
                      defaultValue: '活动 / 历史加成被动（{{count}} 项）',
                      count: data.extraPassivesEvent.length,
                    })}
                  </span>
                  <ChevronDown
                    size={14}
                    className={`shrink-0 transition-transform ${eventExtraPassivesOpen ? 'rotate-180' : ''}`}
                  />
                </button>
                {eventExtraPassivesOpen && (
                  <div className="space-y-2 border-t border-border/70 p-3">
                    {data.extraPassivesEvent.map((entry, idx) => (
                      <ExtraPassiveSkillCard
                        key={`ep-ev-${entry.skill.id}-${entry.eventId ?? 0}-${idx}`}
                        entry={entry}
                        variant="event"
                        pick={pick}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Section 2: Ascension & Skill Materials */}
        {section === 'materials' && (
          <div className="space-y-4">
            {hasTotalMaterials && (
              <section
                data-wiki-anchor="materials:total"
                className="rounded-2xl border border-border bg-bg-secondary p-3.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5">
                  <h3 className="text-xs font-bold text-text-primary">
                    {t('wiki.servant.totalMaterialsTitle', '满破 + 310（三技能满级）所需素材总计')}
                  </h3>
                  <span className="rounded-full bg-amber-500/15 px-2.5 py-0.5 font-mono text-xs font-bold text-amber-600 dark:text-amber-400">
                    {t('wiki.servant.totalQp', {
                      defaultValue: '总计 {{qp}} QP',
                      qp: formatQp(data.totalQp),
                    })}
                  </span>
                </div>
                <MaterialBadgeGrid
                  items={data.totalAscensionSkillMaterials ?? []}
                  onOpenItem={(itemId) => onOpenDetail({ kind: 'item', id: itemId })}
                />
              </section>
            )}

            <UpgradeTable
              anchorId="materials:ascension"
              title={t('wiki.servant.ascensionTableTitle', '灵基再临（突破 1 → 4）')}
              stages={data.ascensionMaterials ?? []}
              onOpenItem={(itemId) => onOpenDetail({ kind: 'item', id: itemId })}
            />
            <UpgradeTable
              anchorId="materials:skill"
              title={t('wiki.servant.skillTableTitle', '保有技能强化（单技能 Lv.1 → 10）')}
              stages={data.skillMaterials ?? []}
              onOpenItem={(itemId) => onOpenDetail({ kind: 'item', id: itemId })}
            />
            <UpgradeTable
              anchorId="materials:append"
              title={t('wiki.servant.appendTableTitle', '附加技能强化（单技能 Lv.1 → 10）')}
              stages={data.appendMaterials ?? []}
              onOpenItem={(itemId) => onOpenDetail({ kind: 'item', id: itemId })}
            />
            {!hasTotalMaterials && !hasAscensionMaterials && !hasSkillMaterials && !hasAppendMaterials && (
              <section className="rounded-2xl border border-border bg-bg-secondary p-4 text-center text-xs text-text-muted">
                {t('wiki.detail.none', '无')}
              </section>
            )}
          </div>
        )}

        {/* Section 3: Bond CE, Traits, Aliases, Mooncell Link, then Collapsible Bond Profiles & MyRoom Voices at Bottom */}
        {section === 'profile' && (
          <div className="space-y-4">
            {data.bondCeId && (
              <section
                data-wiki-anchor="profile:bond-ce"
                className="rounded-2xl border border-border bg-bg-secondary p-3.5"
              >
                <h3 className="mb-2 text-xs font-bold text-text-secondary">
                  {t('wiki.servant.bondCeTitle', '专属羁绊礼装')}
                </h3>
                <button
                  type="button"
                  onClick={() => onOpenDetail({ kind: 'craftEssence', id: data.bondCeId! })}
                  className="flex w-full items-center gap-3 rounded-xl border border-border bg-bg-primary p-2.5 text-left hover:border-accent/60 hover:bg-bg-hover transition"
                >
                  {data.bondCeIcon && (
                    <FgoAssetImage
                      src={data.bondCeIcon}
                      alt={data.bondCeName || ''}
                      className="h-12 w-12 shrink-0 rounded-lg border border-amber-400/60 object-cover"
                    />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-semibold text-text-primary">
                      {data.bondCeName
                        ? pick('svt:bondCeName', data.bondCeName)
                        : t('wiki.servant.ceFallbackId', { defaultValue: '礼装 #{{id}}', id: data.bondCeId })}
                    </div>
                    <div className="text-[11px] text-text-muted">
                      {t('wiki.servant.clickViewBondCe', '点击查看羁绊礼装详情与满破效果')}
                    </div>
                  </div>
                  <ChevronRight size={16} className="shrink-0 text-text-muted" />
                </button>
              </section>
            )}

            {(data.traits ?? []).length > 0 && (
              <section
                data-wiki-anchor="profile:traits"
                className="rounded-2xl border border-border bg-bg-secondary p-3.5"
              >
                <h3 className="mb-2.5 text-xs font-bold text-text-secondary">
                  {t('wiki.servant.traitsHeader', '特性标签（点击带下划线特性可反查从者与敌人）')}
                </h3>
                <div className="flex flex-wrap gap-1.5">
                  {(data.traits ?? []).map((tr, i) => {
                    const shownTrait = pick(`trait:${i}`, tr);
                    const traitItem = data.traitItems?.[i];
                    const traitId = traitItem && traitItem.id > 0 ? traitItem.id : 0;
                    if (traitId > 0) {
                      return (
                        <button
                          key={`${tr}-${i}`}
                          type="button"
                          data-trait-clickable="true"
                          title={t('wiki.servant.traitReverseLookupTooltip', {
                            defaultValue: '点击查看持有「{{trait}}」特性的从者与敌人',
                            trait: shownTrait,
                          })}
                          onClick={() =>
                            onOpenDetail({
                              kind: 'traitFilter',
                              title: shownTrait,
                              expr: {
                                kind: 'term',
                                traitId,
                                name: shownTrait,
                                negated: false,
                              },
                              initialEditorExpanded: false,
                            })
                          }
                          className="max-w-full cursor-pointer whitespace-normal break-words rounded-full border border-accent/40 bg-accent/8 px-2.5 py-0.5 text-xs font-medium leading-snug text-accent underline decoration-dotted decoration-accent/75 underline-offset-2 transition hover:border-accent hover:bg-accent/16 active:scale-[0.97]"
                        >
                          {shownTrait}
                        </button>
                      );
                    }
                    return (
                      <span
                        key={`${tr}-${i}`}
                        className="max-w-full whitespace-normal break-words rounded-full border border-border bg-bg-primary px-2.5 py-0.5 text-xs leading-snug text-text-primary"
                      >
                        {shownTrait}
                      </span>
                    );
                  })}
                </div>
              </section>
            )}

            {hasAliases && (
              <section
                data-wiki-anchor="profile:aliases"
                className="rounded-2xl border border-border bg-bg-secondary p-3.5"
              >
                <h3 className="mb-2 text-xs font-bold text-text-secondary">
                  {t('wiki.servant.aliasesTitle', '常用称呼 / 译名')}
                </h3>
                <div className="flex flex-wrap gap-1.5">
                  {dedupedAliases.map((al, i) => (
                    <span
                      key={`${al}-${i}`}
                      className="rounded-lg bg-bg-tertiary/70 px-2 py-0.5 text-xs text-text-secondary"
                    >
                      {al}
                    </span>
                  ))}
                </div>
              </section>
            )}

            {data.mcLink && (
              <section className="flex items-center justify-between rounded-2xl border border-border bg-bg-secondary px-3.5 py-3 text-xs">
                <span className="text-text-secondary">
                  {t('wiki.servant.mooncellEntryLabel', 'Mooncell 词条：')}
                  <strong className="text-text-primary">{data.mcLink}</strong>
                </span>
                <button
                  type="button"
                  onClick={() =>
                    useShellNavigationStore
                      .getState()
                      .openInAppWebViewer(
                        `https://fgo.wiki/w/${encodeURIComponent(data.mcLink!)}`,
                        `Mooncell · ${data.mcLink}`,
                      )
                  }
                  className="inline-flex min-h-[36px] items-center gap-1 rounded-lg px-2 py-1 font-medium text-accent transition-colors hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  <span>{t('wiki.servant.openExternalWiki', '打开外部词条')}</span>
                  <ExternalLink size={12} aria-hidden="true" />
                </button>
              </section>
            )}

            {/* Collapsible Bond Profiles (资料 1~6, collapsed by default) */}
            <section
              data-wiki-anchor="profile:lore"
              className="rounded-2xl border border-border bg-bg-secondary overflow-hidden"
            >
              <button
                type="button"
                aria-expanded={loreExpanded}
                onClick={() => setLoreExpanded((v) => !v)}
                className="flex w-full items-center justify-between gap-2 bg-bg-tertiary/40 px-3.5 py-3 text-left transition hover:bg-bg-hover"
              >
                <div className="flex items-center gap-2">
                  <h3 className="text-xs font-bold text-text-primary">
                    {t('wiki.servant.bondLoreTitle', '羁绊故事与角色资料')}
                  </h3>
                  {lore?.sourceRegion && (
                    <span className="rounded-full bg-bg-primary px-2 py-0.5 font-mono text-[10px] text-text-muted">
                      {t('wiki.servant.loreSourceRegion', {
                        defaultValue: '{{region}} 源',
                        region: lore.sourceRegion,
                      })}
                    </span>
                  )}
                  {lore && lore.comments.length > 0 && (
                    <span className="text-[11px] text-text-muted">
                      {t('wiki.servant.loreEntryCount', {
                        defaultValue: '{{count}} 篇',
                        count: lore.comments.length,
                      })}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1.5 text-text-muted">
                  {loreLoading && <Loader2 size={13} className="animate-spin text-accent" />}
                  <span className="text-[11px]">
                    {loreExpanded ? t('wiki.actions.collapse', '收起') : t('wiki.actions.expand', '展开')}
                  </span>
                  <ChevronDown
                    size={15}
                    className={`transition-transform duration-200 ${loreExpanded ? 'rotate-180' : ''}`}
                  />
                </div>
              </button>
              {loreExpanded && (
                <div className="border-t border-border">
                  {loreLoading && !lore ? (
                    <div className="flex items-center justify-center gap-2 p-5 text-xs text-text-secondary">
                      <Loader2 size={14} className="animate-spin text-accent" />
                      <span>{t('wiki.servant.loadingLore', '正在加载牵绊文本与个人空间对话…')}</span>
                    </div>
                  ) : loreError && !lore ? (
                    <div className="flex items-center justify-between p-4 text-xs text-error">
                      <span>{loreError}</span>
                      <button
                        type="button"
                        onClick={() => {
                          setLoreError('');
                          setLoreLoading(true);
                          fetchServantLore(id, true, { region: wikiRegion, lang: displayLang })
                            .then((r) => setLore(r))
                            .catch((e) => setLoreError(String(e)))
                            .finally(() => setLoreLoading(false));
                        }}
                        className="rounded-lg border border-border bg-bg-primary px-2.5 py-1 text-text-primary"
                      >
                        {t('wiki.actions.retry', '重试')}
                      </button>
                    </div>
                  ) : lore && lore.comments.length > 0 ? (
                    <div className="divide-y divide-border/70">
                      {lore.comments.map((c) => {
                        const cond = pick(`lore:${c.id}:cond`, c.condMessage);
                        const body = pick(`lore:${c.id}:comment`, c.comment);
                        return (
                          <div key={c.id} className="space-y-1.5 p-3.5">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="rounded-md bg-accent/15 px-2 py-0.5 text-[11px] font-bold text-accent">
                                {c.title}
                              </span>
                              {cond && (
                                <span className="text-[11px] text-text-muted">{cond}</span>
                              )}
                            </div>
                            <LocalizableTextBlock
                              fieldKey={`lore:${c.id}:comment`}
                              officialText={c.comment}
                              shownText={body}
                              className="text-xs leading-relaxed text-text-primary"
                            />
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="p-4 text-xs text-text-muted">
                      {t('wiki.servant.noLoreData', '暂无牵绊文本资料')}
                    </div>
                  )}
                </div>
              )}
            </section>

            {/* Collapsible MyRoom & Servant Voices (collapsed by default) */}
            <section
              data-wiki-anchor="profile:voices"
              className="rounded-2xl border border-border bg-bg-secondary overflow-hidden"
            >
              <button
                type="button"
                aria-expanded={voicesExpanded}
                onClick={() => setVoicesExpanded((v) => !v)}
                className="flex w-full items-center justify-between gap-2 bg-bg-tertiary/40 px-3.5 py-3 text-left transition hover:bg-bg-hover"
              >
                <div className="flex items-center gap-2">
                  <h3 className="text-xs font-bold text-text-primary">
                    {t('wiki.servant.myRoomVoicesTitle', '个人空间对话与语音')}
                  </h3>
                  {lore && lore.voiceGroups.length > 0 && (
                    <span className="text-[11px] text-text-muted">
                      {t('wiki.servant.voiceLineCount', {
                        defaultValue: '{{count}} 条',
                        count: lore.voiceGroups.reduce((sum, g) => sum + g.lines.length, 0),
                      })}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1.5 text-text-muted">
                  {loreLoading && <Loader2 size={13} className="animate-spin text-accent" />}
                  <span className="text-[11px]">
                    {voicesExpanded ? t('wiki.actions.collapse', '收起') : t('wiki.actions.expand', '展开')}
                  </span>
                  <ChevronDown
                    size={15}
                    className={`transition-transform duration-200 ${voicesExpanded ? 'rotate-180' : ''}`}
                  />
                </div>
              </button>
              {voicesExpanded && (
                <div className="border-t border-border">
                  {loreLoading && !lore ? (
                    <div className="flex items-center justify-center gap-2 p-5 text-xs text-text-secondary">
                      <Loader2 size={14} className="animate-spin text-accent" />
                      <span>{t('wiki.servant.loadingVoices', '正在加载个人空间对话与语音…')}</span>
                    </div>
                  ) : loreError && !lore ? (
                    <div className="flex items-center justify-between p-4 text-xs text-error">
                      <span>{loreError}</span>
                      <button
                        type="button"
                        onClick={() => {
                          setLoreError('');
                          setLoreLoading(true);
                          fetchServantLore(id, true, { region: wikiRegion, lang: displayLang })
                            .then((r) => setLore(r))
                            .catch((e) => setLoreError(String(e)))
                            .finally(() => setLoreLoading(false));
                        }}
                        className="rounded-lg border border-border bg-bg-primary px-2.5 py-1 text-text-primary"
                      >
                        {t('wiki.actions.retry', '重试')}
                      </button>
                    </div>
                  ) : lore && lore.voiceGroups.length > 0 ? (
                    <>
                      <VoiceAsrTopBar
                        status={voiceAsrStatus}
                        useInitialPrompt={useInitialPrompt}
                        onToggleInitialPrompt={handleToggleInitialPrompt}
                        onOpenModelPanel={() => setVoiceModelPanelOpen(true)}
                        onOpenBatchModal={() => setVoiceBatchModalOpen(true)}
                        onOpenCommunityDownload={() => setLocDownloadModalOpen(true)}
                        communityCoveredCount={communityVoiceKeys.size}
                        batchTask={voiceBatchTask}
                        onPauseBatch={(taskId) => {
                          getSharedVoiceBatchRunner(sharedLongTaskCenter).pauseTask(taskId);
                        }}
                        onResumeBatch={handleResumeVoiceBatch}
                        onCancelBatch={(taskId) => {
                          getSharedVoiceBatchRunner(sharedLongTaskCenter).cancelTask(taskId);
                        }}
                        missingJpCount={voiceBatchPlan?.missingJpItems.length ?? 0}
                      />
                      <div className="border-b border-border bg-bg-tertiary/20 px-3.5 py-2">
                        <div className="fgaa-no-scrollbar flex gap-1.5 overflow-x-auto">
                          {lore.voiceGroups.map((g, idx) => (
                            <button
                              key={g.groupType}
                              type="button"
                              onClick={() => setVoiceGroupIdx(idx)}
                              className={`shrink-0 rounded-full px-2.5 py-1 text-[11px] font-semibold transition ${
                                idx === voiceGroupIdx
                                  ? 'accent-action'
                                  : 'border border-border bg-bg-primary text-text-secondary hover:bg-bg-hover'
                              }`}
                            >
                              {g.label} ({g.lines.length})
                            </button>
                          ))}
                        </div>
                      </div>
                      <div className="divide-y divide-border/70">
                        {(lore.voiceGroups[voiceGroupIdx] ?? lore.voiceGroups[0])?.lines.map((line) => {
                          const lineName = pick(`voice:${line.key}:name`, line.name);
                          const voiceZhKey = `voice:${line.key}:subtitle`;
                          const aiVoiceZh = trRecord?.fields?.[voiceZhKey] ?? null;
                          const communityVoice = resolvedLoc?.voiceTranscripts?.[line.key] ?? null;
                          const resolvedZhField = effectiveResolvedFields?.[voiceZhKey] ?? null;
                          const manualZhText = effectiveManualFields[voiceZhKey] ?? null;
                          const isPlaying = playingVoiceKey === line.key;
                          return (
                            <VoiceLineAsrControls
                              key={line.key}
                              line={line}
                              lineName={lineName}
                              transcript={voiceTranscripts[line.key] ?? null}
                              aiTranslatedZh={aiVoiceZh}
                              communityVoice={communityVoice}
                              resolvedZhField={resolvedZhField}
                              manualZhText={manualZhText}
                              overlayEnabled={locOverlayEnabled}
                              voiceJpPriority={voiceJpPriority}
                              status={voiceAsrStatus}
                              isPlaying={isPlaying}
                              playingSegmentLabel={isPlaying ? playingSegmentLabel : null}
                              isTranscribing={Boolean(transcribingKeys[line.key])}
                              isTranslatingAi={Boolean(translatingVoiceKeys[line.key])}
                              onToggleAudio={toggleVoiceAudio}
                              onTranscribe={(targetLine, opts) => {
                                void handleTranscribeVoiceLine(targetLine, opts);
                              }}
                              onSaveRevision={handleSaveVoiceRevision}
                              onRestoreOriginal={handleRestoreVoiceOriginal}
                              onTranslateAi={handleTranslateVoiceLineAi}
                              onSaveManualZh={(targetLine, text) =>
                                handleSaveManualField(`voice:${targetLine.key}:subtitle`, text)
                              }
                            />
                          );
                        })}
                      </div>
                    </>
                  ) : (
                    <div className="p-4 text-xs text-text-muted">
                      {t('wiki.servant.noVoiceData', '暂无个人空间语音资料')}
                    </div>
                  )}
                </div>
              )}
            </section>
          </div>
        )}
      </div>
      </div>
      {showPersistentTocRail && tocGroups.length > 0 && (
        <ServantTocRail
          groups={tocGroups}
          activeTab={section}
          activeAnchorId={activeAnchorId}
          onSelect={handleTocSelect}
        />
      )}
      </div>
      </ServantFieldLocalizationContext.Provider>

      {lightboxUrl && allPortraits.length > 0 && (
        <ImageLightbox
          items={allPortraits}
          index={portraitIdx}
          onIndexChange={(nextIdx) => {
            setPortraitIdx(nextIdx);
            const nextUrl = allPortraits[nextIdx]?.url;
            if (nextUrl) setLightboxUrl(nextUrl);
          }}
          title={shownSvtName}
          onClose={() => setLightboxUrl(null)}
        />
      )}

      {voiceModelPanelOpen && (
        <ModalDialog
          open={voiceModelPanelOpen}
          onClose={() => setVoiceModelPanelOpen(false)}
          ariaLabel={t('wiki.voiceModal.modelManagerDialogAria')}
          mobileVariant="sheet"
          panelClassName="max-w-4xl bg-bg-primary"
        >
          <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-5">
            <Suspense
              fallback={
                <div className="flex items-center justify-center py-10 text-text-secondary">
                  <Loader2 className="h-5 w-5 animate-spin text-accent" aria-hidden="true" />
                </div>
              }
            >
              <LazyVoiceModelPanel
                initialStatus={voiceAsrStatus}
                selfTestCandidates={voiceSelfTestCandidates}
                onStatusChange={(next) => {
                  setVoiceAsrStatus(next);
                  setUseInitialPrompt(next.defaultUseInitialPrompt);
                }}
                onClose={() => setVoiceModelPanelOpen(false)}
              />
            </Suspense>
          </div>
        </ModalDialog>
      )}

      {voiceBatchModalOpen && lore && data && (
        <VoiceBatchModal
          servantName={shownSvtName}
          lore={lore}
          existingTranscripts={voiceTranscripts}
          communityVoiceKeys={communityVoiceKeys}
          status={voiceAsrStatus}
          useInitialPrompt={useInitialPrompt}
          onToggleInitialPrompt={handleToggleInitialPrompt}
          resumableTask={voiceBatchTask}
          onStartBatch={(keys) => handleStartVoiceBatch(keys)}
          onResumeBatch={handleResumeVoiceBatch}
          onOpenModelPanel={() => setVoiceModelPanelOpen(true)}
          onClose={() => setVoiceBatchModalOpen(false)}
        />
      )}

      {data && (
        <ServantLocalizationDownloadModal
          open={locDownloadModalOpen}
          onClose={() => setLocDownloadModalOpen(false)}
          svtId={data.id}
          collectionNo={data.collectionNo}
          nameJp={data.nameJp}
          nameCn={shownSvtName}
          onApplied={() => {
            void resolveServantLoc(data.id, true).catch(() => {});
          }}
        />
      )}

      {data && (
        <ServantLocalizationShareModal
          open={locShareModalOpen}
          onClose={() => setLocShareModalOpen(false)}
          svtId={data.id}
          collectionNo={data.collectionNo}
          nameJp={data.nameJp}
          nameCn={shownSvtName}
        />
      )}

      {!showDesktopBack && tocGroups.length > 0 && (
        <ServantTocMobileSheet
          open={tocMobileSheetOpen}
          groups={tocGroups}
          activeTab={section}
          activeAnchorId={activeAnchorId}
          openSignal={tocOpenSignal}
          onSelect={handleTocSelect}
          onClose={() => setTocMobileSheetOpen(false)}
        />
      )}
    </div>
  );
}

// ============================================================================
// Craft Essence Detail View
// ============================================================================

function CeSkillCard({
  skill: sk,
  isMlbCard,
  badgeText,
  pick,
  ceName,
  ceNameJp,
}: {
  skill: WikiSkillDetail;
  isMlbCard: boolean;
  badgeText: string;
  pick: AiFieldPicker;
  ceName?: string;
  ceNameJp?: string;
}) {
  const {
    nameVariantIdx,
    setNameVariantIdx,
    baseShownName,
    shownName,
    shownOriginalName,
  } = useSkillNameVariant(sk, 'ce:skill', pick);
  const shownDetail = pick(`ce:skill:${sk.id}:detail`, sk.detail, sk.detailUntranslated);
  const rawShownUnlock = sk.unlockCondition?.summary
    ? pick(
        `ce:skill:${sk.id}:unlock`,
        sk.unlockCondition.summary,
        sk.unlockCondition.summaryUntranslated,
      )
    : null;
  const shownUnlock =
    isMlbCard &&
    rawShownUnlock &&
    (rawShownUnlock === '最大解放（满破）' || rawShownUnlock === '最大解放')
      ? null
      : rawShownUnlock;
  const repeatsCeName =
    Boolean(ceName) &&
    normalizeCompareName(shownName) === normalizeCompareName(ceName) &&
    (!shownOriginalName ||
      !ceNameJp ||
      normalizeCompareName(shownOriginalName) === normalizeCompareName(ceNameJp));
  return (
    <div
      className={`rounded-2xl border p-3.5 ${
        isMlbCard ? 'border-amber-500/45 bg-amber-500/5' : 'border-border bg-bg-secondary'
      }`}
    >
      <div className="flex items-start gap-2.5">
        {sk.icon && (
          <FgoAssetImage
            src={sk.icon}
            alt={shownName || badgeText}
            className="h-8 w-8 shrink-0 rounded-lg border border-border bg-bg-primary p-0.5 object-contain"
          />
        )}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span
              className={`rounded-md px-2 py-0.5 text-[11px] font-bold ${
                isMlbCard
                  ? 'bg-amber-500/20 text-amber-600 dark:text-amber-300'
                  : 'bg-accent/15 text-accent'
              }`}
            >
              {badgeText}
            </span>
            {shownName && !repeatsCeName && (
              <span className="text-xs font-bold text-text-primary">{shownName}</span>
            )}
            <UnlockConditionBadges
              unlockCondition={sk.unlockCondition}
              shownSummary={shownUnlock}
              prefixLabel=""
              inline
            />
          </div>
          {!repeatsCeName && (
            <OriginalNameSubtitle name={shownName} originalName={shownOriginalName} />
          )}
          <SkillScriptNotesBadges notes={sk.scriptNotes} className="mt-1" />
          <SkillNameVariantsBar
            skill={sk}
            keyPrefix="ce:skill"
            baseShownName={baseShownName}
            selectedIdx={nameVariantIdx}
            onSelectIdx={setNameVariantIdx}
            pick={pick}
            className="mt-1"
          />
        </div>
      </div>
      <p className="mt-2 text-xs leading-relaxed text-text-primary whitespace-pre-line">
        {shownDetail || '—'}
      </p>
      <EffectValueTable
        effects={sk.effects}
        mode="skill"
        selectOptions={sk.selectOptions}
        castConditions={sk.castConditions}
        skillId={sk.id}
        skillKeyPrefix="ce:skill"
        pickField={pick}
      />
    </div>
  );
}

export function CeSkillSections({
  skills,
  trFields,
  untranslatedFields,
  ceName,
  ceNameJp,
}: {
  skills: WikiSkillDetail[];
  trFields?: Record<string, string> | null;
  untranslatedFields?: string[];
  ceName?: string;
  ceNameJp?: string;
}) {
  const pick = useMemo(
    () => createAiFieldPicker(trFields, untranslatedFields),
    [trFields, untranslatedFields],
  );
  if (!skills.length) return null;
  const { regular, mlb } = groupCeSkills(skills);

  return (
    <section className="space-y-3">
      <h3 className="px-1 text-xs font-bold uppercase tracking-wider text-text-secondary">
        {twd('wiki.ce.effectsTitle', '礼装效果')}
      </h3>
      {regular.length > 0 && (
        <div className="space-y-2">
          {regular.length > 1 && (
            <div className="px-1 text-[11px] font-semibold text-text-secondary">
              {twd('wiki.ce.regularEffectsHeader', '常规效果（含活动加成 · {{count}} 项）', {
                count: regular.length,
              })}
            </div>
          )}
          {regular.map(({ skill, idx }, pos) => (
            <CeSkillCard
              key={`${skill.id}-${skill.slot}-${idx}`}
              skill={skill}
              isMlbCard={false}
              badgeText={
                regular.length > 1
                  ? twd('wiki.ce.regularEffectIndexed', '常规效果 {{num}}', { num: pos + 1 })
                  : twd('wiki.ce.regularEffect', '常规效果')
              }
              pick={pick}
              ceName={ceName}
              ceNameJp={ceNameJp}
            />
          ))}
        </div>
      )}
      {mlb.length > 0 && (
        <div className="space-y-2">
          {mlb.length > 1 && (
            <div className="px-1 text-[11px] font-semibold text-amber-600 dark:text-amber-300">
              {twd('wiki.ce.mlbEffectsHeader', '最大解放（满破 · {{count}} 项）', {
                count: mlb.length,
              })}
            </div>
          )}
          {mlb.map(({ skill, idx }, pos) => (
            <CeSkillCard
              key={`${skill.id}-${skill.slot}-${idx}`}
              skill={skill}
              isMlbCard
              badgeText={
                mlb.length > 1
                  ? twd('wiki.ce.mlbEffectIndexed', '满破效果 {{num}}', { num: pos + 1 })
                  : twd('wiki.ce.mlbEffect', '最大解放（满破）')
              }
              pick={pick}
              ceName={ceName}
              ceNameJp={ceNameJp}
            />
          ))}
        </div>
      )}
    </section>
  );
}

export function CeDetailView({
  id,
  onOpenDetail,
  onBack,
  backLabel,
  showDesktopBack,
  isActive = true,
  onHeaderActionChange,
  onHeaderTitleChange,
}: { id: number } & DetailNavProps) {
  const { t, i18n: uiI18n } = useTranslation('fgaa');
  const displayLang = uiI18n.language;
  const wikiRegion = useChaldeaDataStore((s) => s.wikiRegion);
  const { scrollRef, handleScroll } = usePreservedScroll(isActive);
  const [data, setData] = useState<WikiCeDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    fetchCeDetail(id, { region: wikiRegion, lang: displayLang })
      .then((res) => {
        if (active) {
          setData(res);
          setLoading(false);
        }
      })
      .catch(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [id, wikiRegion, displayLang]);

  const {
    trRecord,
    translating,
    needsAiTranslation,
    hasCachedTr,
    trActive,
    activeTrFields,
    translateBtnLabel,
    handleHeaderTranslateClick,
    runTranslate,
    pick,
  } = useWikiEntityAiTranslation({
    kind: 'craftEssence',
    id,
    data,
    isActive,
    onHeaderActionChange,
    hasUntranslated: hasUntranslatedJapaneseInCe,
    translateAll: translateCeAllWithAi,
    entityLabel: t('wiki.nav.craftEssencesShort', '礼装'),
  });

  const shownCeName = data ? pick('ce:name', data.name) : '';
  const onCeHeaderTitleChangeRef = useRef(onHeaderTitleChange);
  onCeHeaderTitleChangeRef.current = onHeaderTitleChange;

  useEffect(() => {
    if (!isActive || !onHeaderTitleChange || !data) return;
    onHeaderTitleChange(shownCeName || undefined);
  }, [isActive, onHeaderTitleChange, data, shownCeName]);

  useEffect(() => {
    return () => onCeHeaderTitleChangeRef.current?.(undefined);
  }, [id]);

  if (loading) {
    return (
      <div role="status" className="flex h-full items-center justify-center gap-2 p-8 text-sm text-text-secondary">
        <Loader2 size={18} className="animate-spin text-accent" />
        <span>{t('wiki.ce.loading', '正在读取概念礼装详情…')}</span>
      </div>
    );
  }
  if (!data) {
    return (
      <div role="alert" className="p-6 text-center text-sm text-error">
        {t('wiki.ce.notFound', '未找到该概念礼装')}
      </div>
    );
  }

  const resolvedBackLabel = backLabel || t('wiki.actions.backToList', '返回列表');
  const shownCeProfile = pick('ce:profile', data.profile);
  const shownBondSvtName = data.bondSvtName
    ? pick('ce:bondSvtName', data.bondSvtName)
    : t('wiki.ce.servantFallbackId', { defaultValue: '从者 #{{id}}', id: data.bondSvtId });

  return (
    <div className="flex h-full flex-col overflow-hidden bg-bg-primary">
      {showDesktopBack && onBack && (
        <div className="flex shrink-0 items-center gap-2 border-b border-border bg-bg-secondary/95 px-4 py-2">
          <button
            type="button"
            onClick={onBack}
            title={resolvedBackLabel}
            className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-border bg-bg-primary px-2.5 py-1 text-xs font-medium text-text-primary hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <ArrowLeft size={14} className="shrink-0" />
            <span className="max-w-[220px] truncate">{resolvedBackLabel}</span>
          </button>
          <span className="min-w-0 truncate text-sm font-semibold">{shownCeName}</span>
          {needsAiTranslation && (
            <button
              type="button"
              disabled={translating}
              onClick={handleHeaderTranslateClick}
              className={`ml-auto inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-medium transition disabled:opacity-50 ${
                trActive
                  ? 'border-accent bg-accent/15 text-accent'
                  : 'border-border bg-bg-primary text-text-primary hover:bg-bg-hover'
              }`}
            >
              <Languages size={13} />
              <span>{translateBtnLabel}</span>
            </button>
          )}
          {needsAiTranslation && hasCachedTr && (
            <button
              type="button"
              disabled={translating}
              aria-label={t('wiki.aiTr.retranslateTooltip', '重新 AI 翻译')}
              title={t('wiki.aiTr.retranslateTooltip', '重新 AI 翻译')}
              onClick={() => void runTranslate(true)}
              className="inline-flex items-center justify-center rounded-lg border border-border bg-bg-primary p-1.5 text-text-secondary hover:bg-bg-hover disabled:opacity-50"
            >
              <RefreshCw size={13} className={translating ? 'animate-spin' : ''} />
            </button>
          )}
        </div>
      )}

      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="min-h-0 flex-1 overflow-y-auto pb-8"
      >
      <div className="mx-auto max-w-5xl space-y-4 p-3.5 sm:p-5">
        <AiTranslationCacheBanner
          hasCachedTr={hasCachedTr}
          trActive={trActive}
          model={trRecord?.model}
          translating={translating}
          onToggle={handleHeaderTranslateClick}
          onRetranslate={() => void runTranslate(true)}
        />
        <section className="flex flex-col gap-4 rounded-2xl border border-border bg-bg-secondary p-4 shadow-xs sm:flex-row">
          {data.portrait && (
            <button
              type="button"
              onClick={() => setLightboxUrl(data.portrait)}
              className="group relative mx-auto w-44 shrink-0 overflow-hidden rounded-xl border border-border bg-bg-primary shadow-sm sm:mx-0 sm:w-48"
            >
              <FgoAssetImage
                src={data.portrait}
                alt={shownCeName}
                className="aspect-[512/875] w-full object-cover transition duration-200 group-hover:scale-[1.02]"
              />
              <span className="absolute bottom-1.5 right-1.5 rounded-md bg-black/60 px-1.5 py-0.5 text-[10px] text-white">
                {t('wiki.detail.clickToZoom', '点击查看大图')}
              </span>
            </button>
          )}
          <div className="min-w-0 flex-1 space-y-3">
            <div>
              <div className="flex flex-wrap items-center gap-1.5">
                <span className={`text-xs font-bold ${rarityTextClass(data.rarity)}`}>
                  {'★'.repeat(Math.max(0, data.rarity))}
                </span>
                <span className="rounded-full bg-accent/12 px-2 py-0.5 text-[10px] font-medium text-accent">
                  {ceCategoryLabel(data.category)}
                </span>
                {(() => {
                  if (!data.obtain?.trim()) return null;
                  const obtainText = obtainLabel(data.obtain);
                  if (!obtainText || obtainText === '—' || obtainText === ceCategoryLabel(data.category)) {
                    return null;
                  }
                  return (
                    <span className="rounded-full bg-bg-tertiary px-2 py-0.5 text-[10px] text-text-secondary">
                      {obtainText}
                    </span>
                  );
                })()}
              </div>
              <h2 className="mt-1 text-lg font-bold text-text-primary">{shownCeName}</h2>
              <OriginalNameSubtitle
                name={shownCeName}
                originalName={pickSecondaryEntityName(data, shownCeName, displayLang) ?? data.nameJp}
              />
              <p className="mt-0.5 font-mono text-[11px] text-text-muted">
                No.{data.collectionNo} · ID {data.id} · COST {data.cost}
              </p>
            </div>

            <div className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-border/80 bg-border/80 text-xs">
              <div className="bg-bg-primary/90 px-3 py-2">
                <div className="text-[10px] text-text-muted">
                  {data.atkBase === data.atkMax ? 'ATK' : t('wiki.ce.atkRange', 'ATK (初始 → 满级)')}
                </div>
                <div className="font-mono font-bold text-text-primary">
                  {data.atkBase === data.atkMax
                    ? data.atkMax.toLocaleString()
                    : `${data.atkBase.toLocaleString()} → ${data.atkMax.toLocaleString()}`}
                </div>
              </div>
              <div className="bg-bg-primary/90 px-3 py-2">
                <div className="text-[10px] text-text-muted">
                  {data.hpBase === data.hpMax ? 'HP' : t('wiki.ce.hpRange', 'HP (初始 → 满级)')}
                </div>
                <div className="font-mono font-bold text-text-primary">
                  {data.hpBase === data.hpMax
                    ? data.hpMax.toLocaleString()
                    : `${data.hpBase.toLocaleString()} → ${data.hpMax.toLocaleString()}`}
                </div>
              </div>
              <div className="col-span-2 bg-bg-primary/90 px-3 py-2">
                <div className="text-[10px] text-text-muted">{t('wiki.detail.illustrator', '画师')}</div>
                <div className="break-words text-text-primary">{data.illustrator || '—'}</div>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 pt-0.5">
              <button
                type="button"
                data-testid="wiki-ce-ai-adapt-btn"
                onClick={() => {
                  const effectSummary = data.skills
                    .map((sk) => {
                      const prefix = sk.isMlb ? '[MLB] ' : '';
                      const detail = pick(`ce:skill:${sk.id}:detail`, sk.detail);
                      return detail ? `${prefix}${detail}` : '';
                    })
                    .filter(Boolean)
                    .join(' / ');
                  const prompt = buildCeAdaptationPrompt({
                    ceId: data.id,
                    name: shownCeName,
                    collectionNo: data.collectionNo,
                    rarity: data.rarity,
                    cost: data.cost,
                    atkMax: data.atkMax,
                    hpMax: data.hpMax,
                    region: wikiRegion,
                    category: ceCategoryLabel(data.category),
                    effectSummary,
                    bondServant: data.bondSvtId
                      ? { id: data.bondSvtId, name: shownBondSvtName }
                      : null,
                  });
                  useShellNavigationStore.getState().openAiWithPrompt(prompt, { autoSend: true });
                }}
                className="inline-flex min-h-[40px] sm:min-h-[34px] items-center justify-center gap-1.5 rounded-xl accent-action px-3.5 py-1.5 text-xs font-semibold shadow-xs transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <Sparkles size={14} className="shrink-0" />
                <span>{t('wiki.aiEntry.ceAdaptation')}</span>
              </button>
            </div>
          </div>
        </section>

        {/* Normal vs MLB Skills (P0-7) */}
        <CeSkillSections
          skills={data.skills}
          trFields={activeTrFields}
          untranslatedFields={data.untranslatedFields}
          ceName={shownCeName}
          ceNameJp={data.nameJp}
        />

        {data.bondSvtId && (
          <section className="rounded-2xl border border-border bg-bg-secondary p-3.5">
            <h3 className="mb-2 text-xs font-bold text-text-secondary">
              {t('wiki.ce.bondServantTitle', '专属羁绊从者')}
            </h3>
            <button
              type="button"
              onClick={() => onOpenDetail({ kind: 'servant', id: data.bondSvtId! })}
              className="flex w-full items-center gap-3 rounded-xl border border-border bg-bg-primary p-2.5 text-left hover:border-accent/60 hover:bg-bg-hover"
            >
              {data.bondSvtIcon && (
                <FgoAssetImage src={data.bondSvtIcon} alt="" className="h-11 w-11 rounded-xl object-cover" />
              )}
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-semibold text-text-primary">
                  {shownBondSvtName}
                </div>
                <div className="text-[11px] text-text-muted">
                  {t('wiki.ce.clickViewServant', '点击查看该从者详情')}
                </div>
              </div>
              <ChevronRight size={16} className="text-text-muted" />
            </button>
          </section>
        )}

        {shownCeProfile && (
          <section className="rounded-2xl border border-border bg-bg-secondary p-4">
            <h3 className="mb-2 text-xs font-bold text-text-secondary">
              {t('wiki.ce.profileTitle', '礼装介绍')}
            </h3>
            <p className="text-xs leading-relaxed text-text-primary whitespace-pre-line">{shownCeProfile}</p>
          </section>
        )}
      </div>
      </div>

      {lightboxUrl && (
        <ImageLightbox
          items={[{ label: shownCeName, url: lightboxUrl }]}
          index={0}
          title={shownCeName}
          onClose={() => setLightboxUrl(null)}
        />
      )}
    </div>
  );
}

// ============================================================================
// Item Detail View (with Servants Requiring This Material!)
// ============================================================================

export function ItemDetailView({
  id,
  onOpenDetail,
  onBack,
  backLabel,
  showDesktopBack,
  isActive = true,
  onHeaderActionChange,
  onHeaderTitleChange,
}: { id: number } & DetailNavProps) {
  const { t, i18n: uiI18n } = useTranslation('fgaa');
  const displayLang = uiI18n.language;
  const wikiRegion = useChaldeaDataStore((s) => s.wikiRegion);
  const wikiServantsIndex = useChaldeaDataStore((s) => s.wikiIndex?.servants ?? null);
  const { scrollRef, handleScroll } = usePreservedScroll(isActive);
  const [data, setData] = useState<WikiItemDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [filterText, setFilterText] = useState('');

  useEffect(() => {
    let active = true;
    setLoading(true);
    setFilterText('');
    fetchItemDetail(id, { region: wikiRegion, lang: displayLang })
      .then((res) => {
        if (active) {
          setData(res);
          setLoading(false);
        }
      })
      .catch(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [id, wikiRegion, displayLang]);

  const {
    trRecord,
    translating,
    needsAiTranslation,
    hasCachedTr,
    trActive,
    translateBtnLabel,
    handleHeaderTranslateClick,
    runTranslate,
    pick,
  } = useWikiEntityAiTranslation({
    kind: 'item',
    id,
    data,
    isActive,
    onHeaderActionChange,
    hasUntranslated: hasUntranslatedJapaneseInItem,
    translateAll: translateItemAllWithAi,
    entityLabel: t('wiki.nav.itemsShort', '道具'),
  });

  const servantById = useMemo(() => {
    const m = new Map<number, { nameCn: string; nameTw?: string; nameJp: string; nameEn: string; nameKr?: string }>();
    for (const s of wikiServantsIndex ?? []) {
      m.set(s.id, s);
    }
    return m;
  }, [wikiServantsIndex]);

  const filteredUsedBy = useMemo(() => {
    if (!data) return [];
    const q = filterText.trim().toLowerCase();
    if (!q) return data.usedBy;
    return data.usedBy.filter((u) => {
      const idxSvt = servantById.get(u.svtId);
      return (
        u.nameCn.toLowerCase().includes(q) ||
        (idxSvt ? matchesLocalizedEntityQuery(idxSvt, q) : false) ||
        String(u.collectionNo).includes(q)
      );
    });
  }, [data, filterText, servantById]);

  const shownItemName = data ? pick('item:name', data.name) : '';
  const onItemHeaderTitleChangeRef = useRef(onHeaderTitleChange);
  onItemHeaderTitleChangeRef.current = onHeaderTitleChange;

  useEffect(() => {
    if (!isActive || !onHeaderTitleChange || !data) return;
    onHeaderTitleChange(shownItemName || undefined);
  }, [isActive, onHeaderTitleChange, data, shownItemName]);

  useEffect(() => {
    return () => onItemHeaderTitleChangeRef.current?.(undefined);
  }, [id]);

  if (loading) {
    return (
      <div role="status" className="flex h-full items-center justify-center gap-2 p-8 text-sm text-text-secondary">
        <Loader2 size={18} className="animate-spin text-accent" />
        <span>{t('wiki.item.loading', '正在读取素材详情…')}</span>
      </div>
    );
  }
  if (!data) {
    return (
      <div role="alert" className="p-6 text-center text-sm text-error">
        {t('wiki.item.notFound', '未找到该素材')}
      </div>
    );
  }

  const resolvedBackLabel = backLabel || t('wiki.actions.backToList', '返回列表');
  const grandTotal = data.usedBy.reduce((acc, u) => acc + u.total, 0);
  const shownItemDetail = pick('item:detail', data.detail);

  return (
    <div className="flex h-full flex-col overflow-hidden bg-bg-primary">
      {showDesktopBack && onBack && (
        <div className="flex shrink-0 items-center gap-2 border-b border-border bg-bg-secondary/95 px-4 py-2">
          <button
            type="button"
            onClick={onBack}
            title={resolvedBackLabel}
            className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-border bg-bg-primary px-2.5 py-1 text-xs font-medium text-text-primary hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <ArrowLeft size={14} className="shrink-0" />
            <span className="max-w-[220px] truncate">{resolvedBackLabel}</span>
          </button>
          <span className="min-w-0 truncate text-sm font-semibold">{shownItemName}</span>
          {needsAiTranslation && (
            <button
              type="button"
              disabled={translating}
              onClick={handleHeaderTranslateClick}
              className={`ml-auto inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-medium transition disabled:opacity-50 ${
                trActive
                  ? 'border-accent bg-accent/15 text-accent'
                  : 'border-border bg-bg-primary text-text-primary hover:bg-bg-hover'
              }`}
            >
              <Languages size={13} />
              <span>{translateBtnLabel}</span>
            </button>
          )}
          {needsAiTranslation && hasCachedTr && (
            <button
              type="button"
              disabled={translating}
              aria-label={t('wiki.aiTr.retranslateTooltip', '重新 AI 翻译')}
              title={t('wiki.aiTr.retranslateTooltip', '重新 AI 翻译')}
              onClick={() => void runTranslate(true)}
              className="inline-flex items-center justify-center rounded-lg border border-border bg-bg-primary p-1.5 text-text-secondary hover:bg-bg-hover disabled:opacity-50"
            >
              <RefreshCw size={13} className={translating ? 'animate-spin' : ''} />
            </button>
          )}
        </div>
      )}

      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="min-h-0 flex-1 overflow-y-auto pb-8"
      >
      <div className="mx-auto max-w-5xl space-y-4 p-3.5 sm:p-5">
        <AiTranslationCacheBanner
          hasCachedTr={hasCachedTr}
          trActive={trActive}
          model={trRecord?.model}
          translating={translating}
          onToggle={handleHeaderTranslateClick}
          onRetranslate={() => void runTranslate(true)}
        />
        <section className="space-y-3 rounded-2xl border border-border bg-bg-secondary p-4 shadow-xs">
          <div className="flex items-start gap-3.5">
            {data.icon && (
              <FgoAssetImage
                src={data.icon}
                alt={shownItemName}
                className={`h-16 w-16 shrink-0 rounded-2xl border-2 p-1 object-contain ${rarityFrameClass(data.rarity + 1)}`}
              />
            )}
            <div className="min-w-0 flex-1">
              <span className="rounded-full bg-accent/12 px-2 py-0.5 text-[10px] font-medium text-accent">
                {itemCategoryLabel(data.category)}
              </span>
              <h2 className="mt-1 text-lg font-bold leading-tight text-text-primary">{shownItemName}</h2>
              <OriginalNameSubtitle
                name={shownItemName}
                originalName={pickSecondaryEntityName(data, shownItemName, displayLang) ?? data.nameJp}
              />
              <p className="mt-0.5 font-mono text-[11px] text-text-muted">ID {data.id}</p>
            </div>
          </div>
          {shownItemDetail && (
            <p className="rounded-xl bg-bg-primary/80 px-3 py-2.5 text-xs leading-relaxed text-text-primary whitespace-pre-line">
              {shownItemDetail}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            <button
              type="button"
              data-testid="wiki-item-ai-farm-btn"
              onClick={() => {
                const topServants = data.usedBy.slice(0, 4).map((u) => {
                  const idxSvt = servantById.get(u.svtId);
                  return {
                    svtId: u.svtId,
                    name: idxSvt ? pickLocalizedEntityName(idxSvt, displayLang) : u.nameCn,
                    total: u.total,
                  };
                });
                const prompt = buildItemFarmingPrompt({
                  itemId: data.id,
                  name: shownItemName,
                  region: wikiRegion,
                  category: itemCategoryLabel(data.category),
                  demandServantCount: data.usedBy.length,
                  totalDemand: grandTotal,
                  topServants,
                });
                useShellNavigationStore.getState().openAiWithPrompt(prompt, { autoSend: true });
              }}
              className="inline-flex min-h-[40px] sm:min-h-[34px] items-center justify-center gap-1.5 rounded-xl accent-action px-3.5 py-1.5 text-xs font-semibold shadow-xs transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <Sparkles size={14} className="shrink-0" />
              <span>{t('wiki.aiEntry.itemFarmPlan')}</span>
            </button>
          </div>
        </section>

        {data.usedBy.length > 0 && (
          <section className="rounded-2xl border border-border bg-bg-secondary overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
              <div>
                <h3 className="text-xs font-bold text-text-primary">
                  {t('wiki.item.usedByTitle', {
                    defaultValue: '需求从者列表（共 {{servants}} 骑 · 总计 {{total}} 个）',
                    servants: data.usedBy.length,
                    total: grandTotal.toLocaleString(),
                  })}
                </h3>
                <p className="text-[11px] text-text-muted">
                  {t('wiki.item.usedBySubtitle', '按单从者满破 + 310 + 附加总需求降序')}
                </p>
              </div>
              <div className="relative w-36">
                <input
                  type="text"
                  inputMode="search"
                  value={filterText}
                  onChange={(e) => setFilterText(e.target.value)}
                  placeholder={t('wiki.item.filterServantPlaceholder', '筛选从者名…')}
                  className="w-full rounded-lg border border-border bg-bg-primary py-1 pl-2.5 pr-6 text-xs text-text-primary focus:border-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                />
                {filterText && (
                  <button
                    type="button"
                    aria-label={t('wiki.actions.clearFilter', '清空筛选')}
                    onClick={() => setFilterText('')}
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 text-text-muted hover:text-text-primary"
                  >
                    <X size={12} />
                  </button>
                )}
              </div>
            </div>
            <div className="divide-y divide-border/60">
              {filteredUsedBy.slice(0, 120).map((u) => {
                const idxSvt = servantById.get(u.svtId);
                const svtDisplayName = idxSvt
                  ? pickLocalizedEntityName(idxSvt, displayLang)
                  : u.nameCn;
                return (
                <button
                  key={u.svtId}
                  type="button"
                  onClick={() => onOpenDetail({ kind: 'servant', id: u.svtId })}
                  className="flex w-full items-center gap-3 px-4 py-2.5 text-left hover:bg-bg-hover transition"
                >
                  {u.icon && (
                    <FgoAssetImage
                      src={u.icon}
                      alt={svtDisplayName}
                      className={`h-10 w-10 shrink-0 rounded-xl border object-cover ${rarityFrameClass(u.rarity)}`}
                    />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-xs font-semibold text-text-primary">{svtDisplayName}</div>
                    <div className="mt-0.5 flex flex-wrap gap-2 font-mono text-[10px] text-text-muted">
                      {u.ascension > 0 && (
                        <span>
                          {t('wiki.item.costAscension', { defaultValue: '再临 {{count}}', count: u.ascension })}
                        </span>
                      )}
                      {u.skill > 0 && (
                        <span>
                          {t('wiki.item.costSkill', { defaultValue: '技能 {{count}}', count: u.skill })}
                        </span>
                      )}
                      {u.append > 0 && (
                        <span>
                          {t('wiki.item.costAppend', { defaultValue: '附加 {{count}}', count: u.append })}
                        </span>
                      )}
                    </div>
                  </div>
                  <span className="shrink-0 rounded-lg bg-accent/12 px-2.5 py-1 font-mono text-xs font-bold text-accent">
                    ×{u.total}
                  </span>
                </button>
                );
              })}
            </div>
          </section>
        )}
      </div>
      </div>
    </div>
  );
}

// ============================================================================
// Mystic Code Detail View
// ============================================================================

export function MysticCodeDetailView({
  id,
  onBack,
  backLabel,
  showDesktopBack,
  isActive = true,
  onHeaderActionChange,
  onHeaderTitleChange,
}: { id: number } & DetailNavProps) {
  const { t, i18n: uiI18n } = useTranslation('fgaa');
  const displayLang = uiI18n.language;
  const wikiRegion = useChaldeaDataStore((s) => s.wikiRegion);
  const { scrollRef, handleScroll } = usePreservedScroll(isActive);
  const [data, setData] = useState<WikiMysticCodeDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [gender, setGender] = useState<'female' | 'male'>('female');
  const [lightboxOpen, setLightboxOpen] = useState(false);

  useEffect(() => {
    let active = true;
    setLoading(true);
    fetchMysticCodeDetail(id, { region: wikiRegion, lang: displayLang })
      .then((res) => {
        if (active) {
          setData(res);
          setLoading(false);
        }
      })
      .catch(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [id, wikiRegion, displayLang]);

  const {
    trRecord,
    translating,
    needsAiTranslation,
    hasCachedTr,
    trActive,
    activeTrFields,
    translateBtnLabel,
    handleHeaderTranslateClick,
    runTranslate,
    pick,
  } = useWikiEntityAiTranslation({
    kind: 'mysticCode',
    id,
    data,
    isActive,
    onHeaderActionChange,
    hasUntranslated: hasUntranslatedJapaneseInMysticCode,
    translateAll: translateMysticCodeAllWithAi,
    entityLabel: t('wiki.nav.mysticCodes', '魔术礼装'),
  });

  const shownMcName = data ? pick('mc:name', data.name) : '';
  const onMcHeaderTitleChangeRef = useRef(onHeaderTitleChange);
  onMcHeaderTitleChangeRef.current = onHeaderTitleChange;

  useEffect(() => {
    if (!isActive || !onHeaderTitleChange || !data) return;
    onHeaderTitleChange(shownMcName || undefined);
  }, [isActive, onHeaderTitleChange, data, shownMcName]);

  useEffect(() => {
    return () => onMcHeaderTitleChangeRef.current?.(undefined);
  }, [id]);

  if (loading) {
    return (
      <div role="status" className="flex h-full items-center justify-center gap-2 p-8 text-sm text-text-secondary">
        <Loader2 size={18} className="animate-spin text-accent" />
        <span>{t('wiki.mc.loading', '正在读取魔术礼装详情…')}</span>
      </div>
    );
  }
  if (!data) {
    return (
      <div role="alert" className="p-6 text-center text-sm text-error">
        {t('wiki.mc.notFound', '未找到该魔术礼装')}
      </div>
    );
  }

  const resolvedBackLabel = backLabel || t('wiki.actions.backToList', '返回列表');
  const figure = gender === 'female' ? data.figureFemale || data.figureMale : data.figureMale || data.figureFemale;
  const mcFigures: Array<{ id: 'female' | 'male'; label: string; url: string }> = [
    ...(data.figureFemale
      ? [{ id: 'female' as const, label: t('wiki.mc.femaleMaster', '女御主'), url: data.figureFemale }]
      : []),
    ...(data.figureMale
      ? [{ id: 'male' as const, label: t('wiki.mc.maleMaster', '男御主'), url: data.figureMale }]
      : []),
  ];
  const mcLightboxIdx = Math.max(
    0,
    mcFigures.findIndex((f) => f.url === figure),
  );
  const shownMcDetail = pick('mc:detail', data.detail);

  return (
    <div className="flex h-full flex-col overflow-hidden bg-bg-primary">
      {showDesktopBack && onBack && (
        <div className="flex shrink-0 items-center gap-2 border-b border-border bg-bg-secondary/95 px-4 py-2">
          <button
            type="button"
            onClick={onBack}
            title={resolvedBackLabel}
            className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-border bg-bg-primary px-2.5 py-1 text-xs font-medium text-text-primary hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <ArrowLeft size={14} className="shrink-0" />
            <span className="max-w-[220px] truncate">{resolvedBackLabel}</span>
          </button>
          <span className="min-w-0 truncate text-sm font-semibold">{shownMcName}</span>
          {needsAiTranslation && (
            <button
              type="button"
              disabled={translating}
              onClick={handleHeaderTranslateClick}
              className={`ml-auto inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-medium transition disabled:opacity-50 ${
                trActive
                  ? 'border-accent bg-accent/15 text-accent'
                  : 'border-border bg-bg-primary text-text-primary hover:bg-bg-hover'
              }`}
            >
              <Languages size={13} />
              <span>{translateBtnLabel}</span>
            </button>
          )}
          {needsAiTranslation && hasCachedTr && (
            <button
              type="button"
              disabled={translating}
              aria-label={t('wiki.aiTr.retranslateTooltip', '重新 AI 翻译')}
              title={t('wiki.aiTr.retranslateTooltip', '重新 AI 翻译')}
              onClick={() => void runTranslate(true)}
              className="inline-flex items-center justify-center rounded-lg border border-border bg-bg-primary p-1.5 text-text-secondary hover:bg-bg-hover disabled:opacity-50"
            >
              <RefreshCw size={13} className={translating ? 'animate-spin' : ''} />
            </button>
          )}
        </div>
      )}

      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="min-h-0 flex-1 overflow-y-auto pb-8"
      >
      <div className="mx-auto max-w-5xl space-y-4 p-3.5 sm:p-5">
        <AiTranslationCacheBanner
          hasCachedTr={hasCachedTr}
          trActive={trActive}
          model={trRecord?.model}
          translating={translating}
          onToggle={handleHeaderTranslateClick}
          onRetranslate={() => void runTranslate(true)}
        />
        <section className="flex flex-col gap-4 rounded-2xl border border-border bg-bg-secondary p-4 shadow-xs sm:flex-row">
          {figure && (
            <div className="flex flex-col items-center sm:w-44 shrink-0">
              <button
                type="button"
                onClick={() => setLightboxOpen(true)}
                className="group relative h-52 w-40 overflow-hidden rounded-xl border border-border bg-bg-primary p-2 shadow-sm sm:w-full"
              >
                <FgoAssetImage
                  src={figure}
                  alt={shownMcName}
                  className="h-full w-full object-contain transition duration-200 group-hover:scale-[1.02]"
                />
                <span className="absolute bottom-1.5 right-1.5 rounded-md bg-black/60 px-1.5 py-0.5 text-[10px] text-white">
                  {t('wiki.detail.clickToZoom', '点击查看大图')}
                </span>
              </button>
              {data.figureFemale && data.figureMale && (
                <div className="mt-2 inline-flex rounded-lg border border-border bg-bg-primary p-0.5 text-xs">
                  <button
                    type="button"
                    onClick={() => setGender('female')}
                    className={`rounded-md px-2.5 py-0.5 font-medium transition ${gender === 'female' ? 'accent-action' : 'text-text-secondary hover:text-text-primary'}`}
                  >
                    {t('wiki.mc.femaleMaster', '女御主')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setGender('male')}
                    className={`rounded-md px-2.5 py-0.5 font-medium transition ${gender === 'male' ? 'accent-action' : 'text-text-secondary hover:text-text-primary'}`}
                  >
                    {t('wiki.mc.maleMaster', '男御主')}
                  </button>
                </div>
              )}
            </div>
          )}
          <div className="min-w-0 flex-1 space-y-3">
            <div>
              <span className="rounded-full bg-accent/12 px-2 py-0.5 text-[10px] font-medium text-accent">
                {t('wiki.nav.mysticCodes', '魔术礼装')}
              </span>
              <h2 className="mt-1 text-lg font-bold leading-tight text-text-primary">{shownMcName}</h2>
              <OriginalNameSubtitle
                name={shownMcName}
                originalName={pickSecondaryEntityName(data, shownMcName, displayLang) ?? data.nameJp}
              />
              <p className="mt-0.5 font-mono text-[11px] text-text-muted">ID {data.id}</p>
            </div>
            {shownMcDetail && (
              <p className="rounded-xl bg-bg-primary/80 px-3 py-2 text-xs leading-relaxed text-text-primary whitespace-pre-line">
                {shownMcDetail}
              </p>
            )}
            <div className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-border/80 bg-border/80 text-xs">
              <div className="bg-bg-primary/90 px-3 py-2">
                <div className="text-[10px] text-text-muted">{t('wiki.mc.maxLevel', '最高等级')}</div>
                <div className="font-mono font-bold text-text-primary">Lv.{data.maxLv}</div>
              </div>
              <div className="bg-bg-primary/90 px-3 py-2">
                <div className="text-[10px] text-text-muted">{t('wiki.mc.totalExp', '满级总经验')}</div>
                <div className="font-mono font-bold text-text-primary">
                  {data.totalExp > 0 ? data.totalExp.toLocaleString() : '—'}
                </div>
              </div>
            </div>
          </div>
        </section>

        <div className="space-y-2.5">
          <h3 className="px-1 text-xs font-bold uppercase tracking-wider text-text-secondary">
            {t('wiki.mc.masterSkills', '御主技能')}
          </h3>
          {data.skills.map((sk) => (
            <GroupedActiveSkillCard
              key={sk.id}
              slot={sk.slot}
              versions={[sk]}
              trFields={activeTrFields}
              untranslatedFields={data.untranslatedFields}
            />
          ))}
        </div>
      </div>
      </div>

      {lightboxOpen && mcFigures.length > 0 && (
        <ImageLightbox
          items={mcFigures}
          index={mcLightboxIdx}
          onIndexChange={(nextIdx) => {
            const target = mcFigures[nextIdx];
            if (target) setGender(target.id);
          }}
          title={shownMcName}
          onClose={() => setLightboxOpen(false)}
        />
      )}
    </div>
  );
}

// ============================================================================
// Command Code Detail View
// ============================================================================

export function CommandCodeDetailView({
  id,
  onBack,
  backLabel,
  showDesktopBack,
  isActive = true,
  onHeaderActionChange,
  onHeaderTitleChange,
}: { id: number } & DetailNavProps) {
  const { t, i18n: uiI18n } = useTranslation('fgaa');
  const displayLang = uiI18n.language;
  const wikiRegion = useChaldeaDataStore((s) => s.wikiRegion);
  const { scrollRef, handleScroll } = usePreservedScroll(isActive);
  const [data, setData] = useState<WikiCommandCodeDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [portraitFailed, setPortraitFailed] = useState(false);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setPortraitFailed(false);
    setLightboxUrl(null);
    fetchCommandCodeDetail(id, { region: wikiRegion, lang: displayLang })
      .then((res) => {
        if (active) {
          setData(res);
          setLoading(false);
        }
      })
      .catch(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [id, wikiRegion, displayLang]);

  const {
    trRecord,
    translating,
    needsAiTranslation,
    hasCachedTr,
    trActive,
    translateBtnLabel,
    handleHeaderTranslateClick,
    runTranslate,
    pick,
  } = useWikiEntityAiTranslation({
    kind: 'commandCode',
    id,
    data,
    isActive,
    onHeaderActionChange,
    hasUntranslated: hasUntranslatedJapaneseInCommandCode,
    translateAll: translateCommandCodeAllWithAi,
    entityLabel: t('wiki.nav.commandCodes', '指令纹章'),
  });

  const shownCcName = data ? pick('cc:name', data.name) : '';
  const onCcHeaderTitleChangeRef = useRef(onHeaderTitleChange);
  onCcHeaderTitleChangeRef.current = onHeaderTitleChange;

  useEffect(() => {
    if (!isActive || !onHeaderTitleChange || !data) return;
    onHeaderTitleChange(shownCcName || undefined);
  }, [isActive, onHeaderTitleChange, data, shownCcName]);

  useEffect(() => {
    return () => onCcHeaderTitleChangeRef.current?.(undefined);
  }, [id]);

  if (loading) {
    return (
      <div role="status" className="flex h-full items-center justify-center gap-2 p-8 text-sm text-text-secondary">
        <Loader2 size={18} className="animate-spin text-accent" />
        <span>{t('wiki.cc.loading', '正在读取指令纹章详情…')}</span>
      </div>
    );
  }
  if (!data) {
    return (
      <div role="alert" className="p-6 text-center text-sm text-error">
        {t('wiki.cc.notFound', '未找到该指令纹章')}
      </div>
    );
  }

  const resolvedBackLabel = backLabel || t('wiki.actions.backToList', '返回列表');
  const shownCcComment = pick('cc:comment', data.comment);
  const ccImageUrl = !portraitFailed && data.portrait ? data.portrait : data.icon || null;

  return (
    <div className="flex h-full flex-col overflow-hidden bg-bg-primary">
      {showDesktopBack && onBack && (
        <div className="flex shrink-0 items-center gap-2 border-b border-border bg-bg-secondary/95 px-4 py-2">
          <button
            type="button"
            onClick={onBack}
            title={resolvedBackLabel}
            className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-border bg-bg-primary px-2.5 py-1 text-xs font-medium text-text-primary hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <ArrowLeft size={14} className="shrink-0" />
            <span className="max-w-[220px] truncate">{resolvedBackLabel}</span>
          </button>
          <span className="min-w-0 truncate text-sm font-semibold">{shownCcName}</span>
          {needsAiTranslation && (
            <button
              type="button"
              disabled={translating}
              onClick={handleHeaderTranslateClick}
              className={`ml-auto inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-medium transition disabled:opacity-50 ${
                trActive
                  ? 'border-accent bg-accent/15 text-accent'
                  : 'border-border bg-bg-primary text-text-primary hover:bg-bg-hover'
              }`}
            >
              <Languages size={13} />
              <span>{translateBtnLabel}</span>
            </button>
          )}
          {needsAiTranslation && hasCachedTr && (
            <button
              type="button"
              disabled={translating}
              aria-label={t('wiki.aiTr.retranslateTooltip', '重新 AI 翻译')}
              title={t('wiki.aiTr.retranslateTooltip', '重新 AI 翻译')}
              onClick={() => void runTranslate(true)}
              className="inline-flex items-center justify-center rounded-lg border border-border bg-bg-primary p-1.5 text-text-secondary hover:bg-bg-hover disabled:opacity-50"
            >
              <RefreshCw size={13} className={translating ? 'animate-spin' : ''} />
            </button>
          )}
        </div>
      )}
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="min-h-0 flex-1 overflow-y-auto pb-8"
      >
      <div className="mx-auto max-w-5xl space-y-4 p-3.5 sm:p-5">
        <AiTranslationCacheBanner
          hasCachedTr={hasCachedTr}
          trActive={trActive}
          model={trRecord?.model}
          translating={translating}
          onToggle={handleHeaderTranslateClick}
          onRetranslate={() => void runTranslate(true)}
        />
        <section className="flex flex-col gap-4 rounded-2xl border border-border bg-bg-secondary p-4 shadow-xs sm:flex-row">
          {ccImageUrl && (
            <button
              type="button"
              onClick={() => setLightboxUrl(ccImageUrl)}
              className="group relative mx-auto flex aspect-[512/724] w-40 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-border bg-bg-primary p-2 shadow-sm sm:mx-0 sm:w-44"
            >
              <img
                src={ccImageUrl}
                alt={shownCcName}
                onError={() => {
                  if (!portraitFailed && data.portrait && data.icon) {
                    setPortraitFailed(true);
                  }
                }}
                className="h-full w-full object-contain transition duration-200 group-hover:scale-[1.02]"
              />
              <span className="absolute bottom-1.5 right-1.5 rounded-md bg-black/60 px-1.5 py-0.5 text-[10px] text-white">
                {t('wiki.detail.clickToZoom', '点击查看大图')}
              </span>
            </button>
          )}
          <div className="min-w-0 flex-1 space-y-3">
            <div>
              <div className="flex flex-wrap items-center gap-1.5">
                <span className={`text-xs font-bold ${rarityTextClass(data.rarity)}`}>
                  {'★'.repeat(Math.max(0, data.rarity))}
                </span>
                <span className="rounded-full bg-accent/12 px-2 py-0.5 text-[10px] font-medium text-accent">
                  {t('wiki.nav.commandCodes', '指令纹章')}
                </span>
              </div>
              <h2 className="mt-1 text-lg font-bold leading-tight text-text-primary">{shownCcName}</h2>
              <OriginalNameSubtitle
                name={shownCcName}
                originalName={pickSecondaryEntityName(data, shownCcName, displayLang) ?? data.nameJp}
              />
              <p className="mt-0.5 font-mono text-[11px] text-text-muted">
                No.{data.collectionNo} · ID {data.id}
              </p>
            </div>
            <div className="grid grid-cols-1 gap-px overflow-hidden rounded-xl border border-border/80 bg-border/80 text-xs">
              <div className="bg-bg-primary/90 px-3 py-2">
                <div className="text-[10px] text-text-muted">{t('wiki.detail.illustrator', '画师')}</div>
                <div className="break-words text-text-primary">{data.illustrator || '—'}</div>
              </div>
            </div>
          </div>
        </section>

        {data.skills.length > 0 && (
          <section className="space-y-2.5">
            <h3 className="px-1 text-xs font-bold uppercase tracking-wider text-text-secondary">
              {t('wiki.detail.ccEffectTitle', '刻印效果')}
            </h3>
            {data.skills.map((sk, idx) => (
              <CommandCodeSkillCard
                key={`${sk.id}-${sk.slot}-${idx}`}
                skill={sk}
                pick={pick}
                ccName={shownCcName}
                ccNameJp={data.nameJp}
              />
            ))}
          </section>
        )}

        {shownCcComment && (
          <section className="rounded-2xl border border-border bg-bg-secondary p-4">
            <h3 className="mb-2 text-xs font-bold text-text-secondary">
              {t('wiki.cc.commentTitle', '纹章介绍')}
            </h3>
            <p className="text-xs leading-relaxed text-text-primary whitespace-pre-line">
              {shownCcComment}
            </p>
          </section>
        )}
      </div>
      </div>

      {lightboxUrl && (
        <ImageLightbox
          items={[{ label: shownCcName, url: lightboxUrl }]}
          index={0}
          title={shownCcName}
          onClose={() => setLightboxUrl(null)}
        />
      )}
    </div>
  );
}
