import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
} from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import {
  AssistantRuntimeProvider,
  useExternalStoreRuntime,
  type ThreadMessageLike,
} from '@assistant-ui/react';
import {
  Archive,
  ArrowDown,
  ArrowLeft,
  Bell,
  Blocks,
  CalendarClock,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  Edit3,
  History,
  KeyRound,
  ListTodo,
  Loader2,
  MessageSquare,
  MoreHorizontal,
  Paperclip,
  Pause,
  Pencil,
  Pin,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Settings,
  Smartphone,
  Sparkles,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { CheckboxInput, formInputClass } from '@/components/FormControls';
import {
  settingsInputClass,
  useMobileTopBarHeader,
} from '@/components/settings/SettingsPrimitives';
import { ModalBody, ModalDialog, ModalFooter, ModalHeader } from '@/components/ui/Modal';
import { SelectInput } from '@/components/ui/SelectInput';
import { useAppStore } from '@/stores/appStore';
import { useAndroidServerStore } from '@/stores/androidServerStore';
import { maaService } from '@/services/maaService';
import { isTauri } from '@/utils/paths';
import { SchedulePolicyEditor } from '@/components/SchedulePanel';
import { useShellNavigationStore } from '../shellNavigationStore';
import { useChaldeaDataStore } from '../chaldea/chaldeaDataStore';
import {
  getCachedAiHostConfig,
  getSharedAiRuntime,
  invalidateLiveAiPlannerDatasetCache,
  loadAiHostConfig,
  loadLiveAiPlannerDataset,
  saveAiHostConfig,
  setAiProviderSecret,
  sharedAccountScanReviewStore,
  sharedArtifactStore,
  sharedChatSessionStore,
  sharedInteractionManager,
  sharedLongTaskCenter,
  sharedPlanStore,
  sharedSandboxManager,
  subscribeAiHostConfig,
  triggerLiveAccountScan,
} from './aiHostBridge';
import {
  AccountScanReviewCard,
  getAccountScanScopeLabelKey,
} from './AccountScanReviewCard';
import { AiProviderPresetModal } from './AiProviderPresetModal';
import { deriveAccountScanScopesFromInteraction } from './accountScanBridge';
import {
  createProviderFromPreset,
  type AiProviderPreset,
} from './modelCatalog';
import { PostRunRecalcBanner } from './PostRunRecalcBanner';
import { SandboxWorkspacePanel } from './SandboxWorkspacePanel';
import type { ChatAttachmentItem, ChatBranchNode, ChatSessionRecord } from './chatSessionStore';
import { HostInteractionCard } from './HostInteractionCard';
import { createTauriProxyTransport } from './hostProxyStream';
import type { UserInteractionAnswer } from './interactionTools';
import {
  generateLocalChatRecommendations,
  type EventScheduleItem,
  type LongTermPlanRecord,
} from './longTermPlanner';
import {
  ALL_GAME_REGIONS,
  formatLocalDateTimeWithSeconds,
  resolveActiveProfileScope,
  type GameRegion,
} from './profileScopeResolver';
import { SafeMarkdown } from './SafeMarkdown';
import { SkillProgressCard } from './SkillProgressCard';
import { ExternalSkillsPanel } from '../ugc/ExternalSkillsPanel';
import { RemoteTargetSwitcher } from '../agentConsole/RemoteTargetSwitcher';
import type { AiHostConfig, LongTaskRecord, PendingUserInteraction, SkillProgressCardModel } from './types';
import type { AgentEvent, AgentMessage } from '@earendil-works/pi-agent-core';

const ALWAYS_EXPOSED_CHAT_TOOLS = [
  'catalog.resolve',
  'catalog.effects',
  'wiki.traits',
  'wiki.filter',
  'account.coverage',
  'schedule.list',
  'schedule.upsert',
  'schedule.toggle',
  'schedule.delete',
  'plans.list',
  'plans.read',
  'user.ask',
  'permission.request',
] as const;

export const PRIMARY_ASSISTANT_TABS = ['chat', 'plans', 'tasks'] as const;
export const HIDDEN_CONTEXT_ATTACHMENT_MIME = 'application/x-fgaa-hidden-context';

/**
 * Computes the live badge count shown on the Background Tasks tab whenever
 * there are running/attention-needed background jobs or pending account scan drafts.
 */
export function computeBackgroundTaskBadgeCount(params: {
  needsAttentionCount: number;
  inProgressCount: number;
  pendingScanDraftCount: number;
}): number {
  return (
    Math.max(0, params.needsAttentionCount) +
    Math.max(0, params.inProgressCount) +
    Math.max(0, params.pendingScanDraftCount)
  );
}

function groupSessionsByRecency(
  sessions: ChatSessionRecord[],
  labels: {
    pinned: string;
    today: string;
    yesterday: string;
    last7Days: string;
    earlier: string;
  },
): Array<{
  label: string;
  items: ChatSessionRecord[];
}> {
  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startYesterday = startToday - 86_400_000;
  const start7Days = startToday - 7 * 86_400_000;

  const pinned: ChatSessionRecord[] = [];
  const today: ChatSessionRecord[] = [];
  const yesterday: ChatSessionRecord[] = [];
  const week: ChatSessionRecord[] = [];
  const earlier: ChatSessionRecord[] = [];

  for (const s of sessions) {
    if (s.pinned) {
      pinned.push(s);
      continue;
    }
    const ts = Date.parse(s.updatedAt) || 0;
    if (ts >= startToday) today.push(s);
    else if (ts >= startYesterday) yesterday.push(s);
    else if (ts >= start7Days) week.push(s);
    else earlier.push(s);
  }

  return [
    { label: labels.pinned, items: pinned },
    { label: labels.today, items: today },
    { label: labels.yesterday, items: yesterday },
    { label: labels.last7Days, items: week },
    { label: labels.earlier, items: earlier },
  ].filter((g) => g.items.length > 0);
}

function toThreadMessageLike(node: ChatBranchNode): ThreadMessageLike {
  return {
    id: node.id,
    role: node.role,
    createdAt: new Date(node.createdAt),
    content: [{ type: 'text', text: node.content || (node.status === 'streaming' ? '…' : '') }],
    ...(node.role === 'assistant'
      ? {
          status:
            node.status === 'streaming'
              ? { type: 'running' as const }
              : node.status === 'failed'
                ? { type: 'incomplete' as const, reason: 'error' as const, error: node.errorMessage }
                : node.status === 'interrupted'
                  ? { type: 'incomplete' as const, reason: 'cancelled' as const }
                  : { type: 'complete' as const, reason: 'stop' as const },
        }
      : {}),
  };
}

export function AiAssistantPage() {
  const { t } = useTranslation('fgaa');
  const android = typeof window !== 'undefined' && '__FGAA_ANDROID__' in window;

  const subTab = useShellNavigationStore((s) => s.assistantSubTab);
  const setSubTab = useShellNavigationStore((s) => s.setAssistantSubTab);
  const shellPage = useShellNavigationStore((s) => s.page);
  const activeSessionId = useShellNavigationStore((s) => s.activeChatSessionId);
  const setActiveSessionId = useShellNavigationStore((s) => s.setActiveChatSessionId);
  const startNewChat = useShellNavigationStore((s) => s.startNewChat);
  const openChatSession = useShellNavigationStore((s) => s.openChatSession);
  const setShellPage = useShellNavigationStore((s) => s.setPage);
  const pendingAiPrompt = useShellNavigationStore((s) => s.pendingAiPrompt);
  const clearPendingAiPrompt = useShellNavigationStore((s) => s.clearPendingAiPrompt);
  const chaldeaData = useShellNavigationStore((s) => s.chaldeaData);
  const chaldeaWikiIndex = useChaldeaDataStore((s) => s.wikiIndex);
  const ensureChaldeaSection = useChaldeaDataStore((s) => s.ensureSection);
  const setSettingsTargetSection = useAppStore((s) => s.setSettingsTargetSection);

  useEffect(() => {
    if (subTab !== 'tasks') return;
    const loaded = useChaldeaDataStore.getState().loadedSections;
    if (!loaded.core) void ensureChaldeaSection('core').catch(() => {});
    if (!loaded.items) void ensureChaldeaSection('items').catch(() => {});
    if (!loaded.craftEssences) void ensureChaldeaSection('craftEssences').catch(() => {});
  }, [subTab, ensureChaldeaSection]);

  // Android single top bar compliance when viewing secondary AI pages (Extensions / All History)
  const isSecondaryView = subTab === 'skills' || subTab === 'history';
  const secondaryViewTitle =
    subTab === 'skills' ? t('ai.chat.extensionsMenuItem') : t('ai.history.title');
  useMobileTopBarHeader(
    'fgaa-ai-secondary-view',
    android && shellPage === 'assistant' && isSecondaryView,
    secondaryViewTitle,
    () => setSubTab('chat'),
    undefined,
    1,
  );

  const instances = useAppStore((s) => s.instances);
  const activeInstanceId = useAppStore((s) => s.activeInstanceId);
  const androidRegion = useAndroidServerStore((s) => s.region);
  const setAndroidRegion = useAndroidServerStore((s) => s.setRegion);

  const [regionOverride, setRegionOverride] = useState<GameRegion | null>(null);
  useEffect(() => {
    if (!android) {
      setRegionOverride(null);
    }
  }, [android, activeInstanceId]);

  const effectiveOverrideRegion: GameRegion | null = android ? androidRegion : regionOverride;
  const { scope: activeScope, detectedRegion } = useMemo(
    () =>
      resolveActiveProfileScope({
        instances,
        activeInstanceId,
        overrideRegion: effectiveOverrideRegion,
      }),
    [instances, activeInstanceId, effectiveOverrideRegion],
  );

  const [config, setConfig] = useState<AiHostConfig>(() => getCachedAiHostConfig());
  const [tasks, setTasks] = useState<LongTaskRecord[]>(() => sharedLongTaskCenter.listAll());
  const [plans, setPlans] = useState<LongTermPlanRecord[]>(() => sharedPlanStore.list(activeScope));
  const [liveEvents, setLiveEvents] = useState<EventScheduleItem[]>([]);
  const [livePlannerCheckedAt, setLivePlannerCheckedAt] = useState<string | undefined>(undefined);
  const [pendingInteractions, setPendingInteractions] = useState<PendingUserInteraction[]>(() =>
    sharedInteractionManager.listPending(),
  );
  const [sessionVersion, setSessionVersion] = useState(0);
  const [scanReviewVersion, setScanReviewVersion] = useState(0);

  // Composer & UI states
  const [input, setInput] = useState('');
  const [queuedPrompt, setQueuedPrompt] = useState<string | null>(null);
  const [queuedHiddenContext, setQueuedHiddenContext] = useState<string | null>(null);
  const [attachments, setAttachments] = useState<ChatAttachmentItem[]>([]);
  const [isComposing, setIsComposing] = useState(false);
  const [recOffset, setRecOffset] = useState(0);
  const [hideRecs, setHideRecs] = useState(false);
  const [runningRunId, setRunningRunId] = useState<string | null>(null);
  const [liveProgressCard, setLiveProgressCard] = useState<SkillProgressCardModel | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [editingMsgId, setEditingMsgId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [sandboxCard, setSandboxCard] = useState<SkillProgressCardModel | null>(null);
  const [sandboxOpen, setSandboxOpen] = useState(false);
  const [sandboxCount, setSandboxCount] = useState(
    () => sharedSandboxManager.listWorkspaces(activeScope).length,
  );
  const [externalSkillCount, setExternalSkillCount] = useState(0);

  // Top-right extensions / more menu, mobile recent-sessions sheet & 1-step AI onboarding modals
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const [mobileHistoryOpen, setMobileHistoryOpen] = useState(false);
  const [mobileHistoryQuery, setMobileHistoryQuery] = useState('');
  const [presetModalOpen, setPresetModalOpen] = useState(false);
  const [quickConnectDraft, setQuickConnectDraft] = useState<{
    preset: AiProviderPreset | null;
    name: string;
    baseUrl: string;
    model: string;
    apiKey: string;
    requiresApiKey: boolean;
  } | null>(null);
  const [quickConnectBusy, setQuickConnectBusy] = useState(false);
  const [quickConnectError, setQuickConnectError] = useState<string | null>(null);

  // Scroll stickiness state
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const [isAtBottom, setIsAtBottom] = useState(true);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  // History view state
  const [historyQuery, setHistoryQuery] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [selectedHistoryIds, setSelectedHistoryIds] = useState<string[]>([]);
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [deleteDialog, setDeleteDialog] = useState<{
    sessionIds: string[];
    runningJobs: LongTaskRecord[];
  } | null>(null);
  const [confirmDeleteSessionIds, setConfirmDeleteSessionIds] = useState<string[] | null>(null);
  const [confirmClearTask, setConfirmClearTask] = useState<LongTaskRecord | null>(null);
  const [enablingAi, setEnablingAi] = useState(false);

  // Schedule instance selector for Long-Term Plans page
  const [scheduleInstanceId, setScheduleInstanceId] = useState<string>(
    () => activeInstanceId ?? instances[0]?.id ?? '',
  );
  useEffect(() => {
    if (!scheduleInstanceId || !instances.some((i) => i.id === scheduleInstanceId)) {
      setScheduleInstanceId(activeInstanceId ?? instances[0]?.id ?? '');
    }
  }, [activeInstanceId, instances, scheduleInstanceId]);

  // Subscriptions
  useEffect(() => {
    const applySafeConfig = (next: AiHostConfig | null | undefined) => {
      if (next && Array.isArray(next.providers)) {
        setConfig(next);
      }
    };
    void loadAiHostConfig().then(applySafeConfig).catch(() => {});
    const unsubCfg = subscribeAiHostConfig(applySafeConfig);
    const unsubTasks = sharedLongTaskCenter.subscribe((all) => setTasks(all));
    const unsubSessions = sharedChatSessionStore.subscribe(() => setSessionVersion((v) => v + 1));
    const unsubInt = sharedInteractionManager.subscribe(setPendingInteractions);
    const unsubScanReview = sharedAccountScanReviewStore.subscribe(() =>
      setScanReviewVersion((v) => v + 1),
    );
    let cancelled = false;
    let unsubCatalog: (() => void) | null = null;
    const attachCatalog = () => {
      if (cancelled) return;
      const catalog = getSharedAiRuntime().orchestrator.catalog;
      setExternalSkillCount(catalog.listExternalPackages().length);
      unsubCatalog = catalog.subscribe(() => {
        setExternalSkillCount(catalog.listExternalPackages().length);
      });
    };
    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    let idleId: number | null = null;
    const catalogTimer = window.setTimeout(() => {
      if (typeof win.requestIdleCallback === 'function') {
        idleId = win.requestIdleCallback(
          () => {
            idleId = null;
            attachCatalog();
          },
          { timeout: 1000 },
        );
      } else {
        attachCatalog();
      }
    }, 150);
    const unsubSandbox = sharedSandboxManager.subscribe(() => {
      const nextCount = sharedSandboxManager.listWorkspaces(activeScope).length;
      setSandboxCount((prev) => {
        if (prev === 0 && nextCount > 0) setSandboxOpen(true);
        return nextCount;
      });
    });
    return () => {
      cancelled = true;
      window.clearTimeout(catalogTimer);
      if (idleId !== null) win.cancelIdleCallback?.(idleId);
      unsubCfg();
      unsubTasks();
      unsubSessions();
      unsubInt();
      unsubScanReview();
      unsubCatalog?.();
      unsubSandbox();
    };
  }, [activeScope]);

  // Close top-right More / Extensions menu on outside click or Escape
  useEffect(() => {
    if (!moreMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (moreMenuRef.current && !moreMenuRef.current.contains(event.target as Node)) {
        setMoreMenuOpen(false);
      }
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setMoreMenuOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [moreMenuOpen]);

  useEffect(() => {
    setPlans(sharedPlanStore.list(activeScope));
    void Promise.all([
      sharedChatSessionStore.hydrateFromPersistence(activeScope),
      sharedPlanStore.hydrateFromPersistence(activeScope).then(() => {
        setPlans(sharedPlanStore.list(activeScope));
      }),
    ]).catch(() => {});
  }, [activeScope]);

  // Sync draft when switching activeSessionId
  useEffect(() => {
    if (!activeSessionId) {
      setInput('');
      setAttachments([]);
      return;
    }
    const sess = sharedChatSessionStore.getSession(activeSessionId);
    setInput(sess?.draftText ?? '');
    setAttachments(sess?.draftAttachments ?? []);
  }, [activeSessionId]);

  const handleInputChange = (val: string) => {
    setInput(val);
    if (activeSessionId) {
      sharedChatSessionStore.updateDraft(activeSessionId, val, attachments);
    }
    if (composerRef.current) {
      composerRef.current.style.height = 'auto';
      composerRef.current.style.height = `${Math.min(180, composerRef.current.scrollHeight)}px`;
    }
  };

  const activeThread = useMemo(() => {
    void sessionVersion;
    return activeSessionId ? sharedChatSessionStore.getActiveThread(activeSessionId) : [];
  }, [activeSessionId, sessionVersion]);

  const scopedSessions = useMemo(() => {
    void sessionVersion;
    return sharedChatSessionStore.listSessions(activeScope, {
      includeArchived: showArchived,
      query: historyQuery,
    });
  }, [activeScope, historyQuery, showArchived, sessionVersion]);

  const recentSessions = useMemo(() => {
    void sessionVersion;
    return sharedChatSessionStore.listSessions(activeScope).slice(0, 10);
  }, [activeScope, sessionVersion]);

  const mobileDrawerSessions = useMemo(() => {
    void sessionVersion;
    return sharedChatSessionStore.listSessions(activeScope, {
      query: mobileHistoryQuery,
    });
  }, [activeScope, mobileHistoryQuery, sessionVersion]);

  const groupedTasks = useMemo(
    () => sharedLongTaskCenter.groupForCenter(activeScope),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tasks, activeScope],
  );
  const pendingScanDraftCount = useMemo(() => {
    void scanReviewVersion;
    return sharedAccountScanReviewStore
      .listDrafts(activeScope)
      .filter((d) => d.status === 'pending_review').length;
  }, [activeScope, scanReviewVersion]);
  const activeBackgroundTaskCount = computeBackgroundTaskBadgeCount({
    needsAttentionCount: groupedTasks.needsAttention.length,
    inProgressCount: groupedTasks.inProgress.length,
    pendingScanDraftCount,
  });

  const totalSchedulePolicies = useMemo(
    () => instances.reduce((sum, inst) => sum + (inst.schedulePolicies?.length ?? 0), 0),
    [instances],
  );

  useEffect(() => {
    let cancelled = false;
    if (chaldeaData.phase === 'ready') {
      invalidateLiveAiPlannerDatasetCache();
    }
    void loadLiveAiPlannerDataset(activeScope.region).then((loaded) => {
      if (cancelled) return;
      if (loaded) {
        setLiveEvents(loaded.dataset.events);
        setLivePlannerCheckedAt(loaded.checkedAt);
      } else {
        setLiveEvents([]);
        setLivePlannerCheckedAt(undefined);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [activeScope.region, chaldeaData.phase, chaldeaData.readyOnce]);

  const recommendations = useMemo(
    () =>
      generateLocalChatRecommendations({
        scope: activeScope,
        nowIso: new Date().toISOString(),
        events: liveEvents,
        plans,
        dataUpdatedAt: livePlannerCheckedAt,
        offset: recOffset,
        maxCount: 4,
      }),
    [activeScope, liveEvents, livePlannerCheckedAt, plans, recOffset],
  );

  // Active provider resolution
  const activeProvider = useMemo(() => {
    const providers = Array.isArray(config?.providers) ? config.providers : [];
    if (providers.length === 0) return null;
    return (
      providers.find((p) => p.id === config?.plannerModel?.providerId) ??
      providers[0]
    );
  }, [config]);
  const isAiReady = Boolean(config?.enabled) && activeProvider !== null;
  const modelSupportsVision = Boolean(activeProvider?.supportsVision);

  // Auto-follow scroll when user is already at bottom (keep empty welcome view anchored at top)
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    if (activeThread.length === 0 && !liveProgressCard) {
      el.scrollTop = 0;
      return;
    }
    if (!isAtBottom) return;
    el.scrollTop = el.scrollHeight;
  }, [activeThread, liveProgressCard, isAtBottom]);

  const handleScroll = () => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    setIsAtBottom(dist < 48);
  };

  const scrollToBottom = () => {
    const el = scrollContainerRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    setIsAtBottom(true);
  };

  const openAiSettings = () => {
    setSettingsTargetSection('fgaa-ai');
    setShellPage('settings');
  };

  const openRemoteConsoleSettings = () => {
    setSettingsTargetSection('fgaa-agent-console');
    setShellPage('settings');
  };

  const handleSelectOnboardingPreset = (preset: AiProviderPreset | null) => {
    setPresetModalOpen(false);
    setQuickConnectError(null);
    const created = createProviderFromPreset(
      preset,
      config.providers.length,
      t('ai.settings.defaultProviderName', { index: config.providers.length + 1 }),
    );
    setQuickConnectDraft({
      preset,
      name: created.name,
      baseUrl: created.baseUrl,
      model: created.model,
      apiKey: '',
      requiresApiKey: preset ? preset.requiresApiKey : true,
    });
  };

  const handleSaveQuickConnect = async (openFullSettingsAfter: boolean) => {
    if (!quickConnectDraft || quickConnectBusy) return;
    const baseUrl = quickConnectDraft.baseUrl.trim();
    const model = quickConnectDraft.model.trim();
    const apiKey = quickConnectDraft.apiKey.trim();

    if (!baseUrl) {
      setQuickConnectError(t('ai.chat.quickConnectNeedBaseUrl'));
      return;
    }
    if (!model) {
      setQuickConnectError(t('ai.chat.quickConnectNeedModel'));
      return;
    }
    if (!openFullSettingsAfter && quickConnectDraft.requiresApiKey && !apiKey) {
      setQuickConnectError(t('ai.chat.quickConnectKeyRequired'));
      return;
    }

    setQuickConnectBusy(true);
    setQuickConnectError(null);
    try {
      const created = createProviderFromPreset(
        quickConnectDraft.preset,
        config.providers.length,
        quickConnectDraft.name.trim() ||
          t('ai.settings.defaultProviderName', { index: config.providers.length + 1 }),
      );
      const nextProvider = {
        ...created,
        name: quickConnectDraft.name.trim() || created.name,
        baseUrl,
        model,
        models: created.models?.includes(model)
          ? created.models
          : [model, ...(created.models ?? [])],
      };
      const nextConfig: AiHostConfig = {
        ...config,
        enabled: true,
        providers: [...config.providers, nextProvider],
        plannerModel: config.plannerModel ?? { providerId: nextProvider.id, model: nextProvider.model },
      };
      let saved = await saveAiHostConfig(nextConfig);
      if (apiKey) {
        try {
          const updated = await setAiProviderSecret(nextProvider.id, apiKey);
          saved = { ...saved, providers: updated.providers };
        } catch (secretErr) {
          // Keep saved provider config even if host vault is unavailable in browser preview
          toast.error(secretErr instanceof Error ? secretErr.message : String(secretErr));
        }
      }
      if (saved && Array.isArray(saved.providers)) {
        setConfig(saved);
      }
      const connectedName = nextProvider.name;
      setQuickConnectDraft(null);
      toast.success(t('ai.chat.quickConnectSuccess', { name: connectedName }));
      if (openFullSettingsAfter) {
        openAiSettings();
      } else if (queuedPrompt) {
        const promptToSend = queuedPrompt;
        const hiddenCtxToSend = queuedHiddenContext ?? undefined;
        setQueuedPrompt(null);
        setQueuedHiddenContext(null);
        void handleSendTextRef.current?.(promptToSend, {
          bypassReadyCheck: true,
          hiddenContext: hiddenCtxToSend,
        });
      }
    } catch (err) {
      setQuickConnectError(err instanceof Error ? err.message : String(err));
    } finally {
      setQuickConnectBusy(false);
    }
  };

  const handleQuickEnableAi = async () => {
    if (enablingAi) return;
    setEnablingAi(true);
    try {
      const next: AiHostConfig = { ...config, enabled: true };
      const saved = await saveAiHostConfig(next);
      if (saved && Array.isArray(saved.providers)) {
        setConfig(saved);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setEnablingAi(false);
    }
  };

  const handleStop = () => {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    setRunningRunId(null);
  };

  // Attachment handlers
  const addFilesAsAttachments = async (files: FileList | File[]) => {
    const list = Array.from(files);
    const nextItems: ChatAttachmentItem[] = [];
    for (const file of list) {
      const id = `att_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      const isImage = file.type.startsWith('image/');
      try {
        if (file.size > 10 * 1024 * 1024) {
          throw new Error(t('ai.chat.fileTooLarge'));
        }
        if (isImage) {
          const dataUrl = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result ?? ''));
            reader.onerror = () => reject(new Error(t('ai.chat.imageReadFailed')));
            reader.readAsDataURL(file);
          });
          nextItems.push({
            id,
            name: file.name || t('ai.chat.pastedScreenshot'),
            mimeType: file.type || 'image/png',
            sizeBytes: file.size,
            previewUrl: dataUrl,
            willSendToModel: modelSupportsVision,
            uploadStatus: 'ready',
          });
        } else {
          const textContent = (await file.text()).slice(0, 12_000);
          nextItems.push({
            id,
            name: file.name,
            mimeType: file.type || 'text/plain',
            sizeBytes: file.size,
            textContent,
            willSendToModel: true,
            uploadStatus: 'ready',
          });
        }
      } catch (err) {
        nextItems.push({
          id,
          name: file.name || t('ai.chat.attachmentFallbackName'),
          mimeType: file.type || 'application/octet-stream',
          sizeBytes: file.size,
          willSendToModel: false,
          uploadStatus: 'failed',
          errorMessage: err instanceof Error ? err.message : t('ai.chat.readFailed'),
        });
      }
    }
    const merged = [...attachments, ...nextItems];
    setAttachments(merged);
    if (activeSessionId) {
      sharedChatSessionStore.updateDraft(activeSessionId, input, merged);
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files: File[] = [];
    for (const item of Array.from(e.clipboardData.items)) {
      if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      void addFilesAsAttachments(files);
    }
  };

  // Build Pi history messages from active branch before the target assistant node
  const buildPriorAgentMessages = (
    thread: ReturnType<typeof sharedChatSessionStore.getActiveThread>,
    stopBeforeNodeId?: string,
  ): AgentMessage[] => {
    const out: AgentMessage[] = [];
    for (const { node } of thread) {
      if (stopBeforeNodeId && node.id === stopBeforeNodeId) break;
      if (node.role === 'user') {
        out.push({
          role: 'user',
          content: node.content,
          timestamp: Date.parse(node.createdAt) || Date.now(),
        });
      } else if (node.role === 'assistant' && (node.content.trim() || node.reasoningContent?.trim())) {
        const contentBlocks: Array<
          { type: 'thinking'; thinking: string } | { type: 'text'; text: string }
        > = [];
        if (node.reasoningContent?.trim()) {
          contentBlocks.push({ type: 'thinking', thinking: node.reasoningContent });
        }
        if (node.content.trim()) {
          contentBlocks.push({ type: 'text', text: node.content });
        }
        out.push({
          role: 'assistant',
          content: contentBlocks,
          api: 'openai-completions',
          provider: activeProvider?.id ?? 'default',
          model: activeProvider?.model ?? 'default',
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: 'stop',
          timestamp: Date.parse(node.createdAt) || Date.now(),
        });
      }
    }
    return out;
  };

  /**
   * Core turn runner: invokes Pi orchestrator with real SSE streaming, per-turn HH:mm:ss timestamp,
   * unified registry-derived granted tools, and strict `(sessionId, runId)` delta routing.
   */
  const executeAssistantTurn = useCallback(
    async (params: {
      sessionId: string;
      userNode: ChatBranchNode;
      assistantNodeId: string;
      runId: string;
      priorMessages: AgentMessage[];
      completedWriteOpIds?: string[];
    }) => {
      const loadedConfig = await loadAiHostConfig().catch(() => config);
      const latestConfig: AiHostConfig =
        loadedConfig && Array.isArray(loadedConfig.providers)
          ? loadedConfig
          : { ...config, providers: Array.isArray(config?.providers) ? config.providers : [] };
      setConfig(latestConfig);
      const provider =
        latestConfig.providers.find((p) => p.id === latestConfig.plannerModel?.providerId) ??
        latestConfig.providers[0];

      if (!latestConfig.enabled || !provider) {
        sharedChatSessionStore.updateMessage(params.sessionId, params.assistantNodeId, {
          status: 'failed',
          content: t('ai.chat.noProviderHint'),
          errorMessage: 'AI_NOT_CONFIGURED',
        });
        return;
      }

      if (!isTauri()) {
        sharedChatSessionStore.updateMessage(params.sessionId, params.assistantNodeId, {
          status: 'failed',
          content: t('ai.chat.hostRequiredError'),
          errorMessage: 'HOST_REQUIRED',
        });
        return;
      }

      const controller = new AbortController();
      abortControllerRef.current = controller;
      setRunningRunId(params.runId);
      setLiveProgressCard(null);

      try {
        const rt = getSharedAiRuntime();
        const grantedTools = rt.orchestrator.registry.deriveDefaultGrantedTools('chat');
        const sessionObj = sharedChatSessionStore.getSession(params.sessionId);

        // Append text attachments & hidden system/tool context sent to model without mutating visible chat bubble
        const sentTextAtts = (params.userNode.attachments ?? [])
          .filter(
            (a) =>
              a.willSendToModel &&
              a.textContent &&
              a.mimeType !== HIDDEN_CONTEXT_ATTACHMENT_MIME,
          )
          .map((a) => `\n[附件：${a.name}]\n${a.textContent}`)
          .join('');
        const hiddenContextSuffix = (params.userNode.attachments ?? [])
          .filter(
            (a) =>
              a.willSendToModel &&
              a.textContent &&
              a.mimeType === HIDDEN_CONTEXT_ATTACHMENT_MIME,
          )
          .map((a) => `\n\n${a.textContent}`)
          .join('');
        const fullPrompt = `${params.userNode.content}${sentTextAtts}${hiddenContextSuffix}`;

        const dataAvail = [
          `Chaldea=${livePlannerCheckedAt || chaldeaData.readyOnce || chaldeaData.phase === 'ready' ? '已就绪' : '未同步'}`,
          `联网=${typeof navigator !== 'undefined' && navigator.onLine === false ? '离线' : '在线(百度→Bing)'}`,
          `已注册工具=${grantedTools.length}`,
        ].join(' · ');

        const res = await rt.orchestrator.run({
          prompt: fullPrompt,
          scope: activeScope,
          sessionScope: 'chat',
          config: latestConfig,
          grantedTools,
          alwaysExposedTools: ALWAYS_EXPOSED_CHAT_TOOLS,
          allowNetworkPublicRead: typeof navigator !== 'undefined' ? navigator.onLine !== false : true,
          allowImages: Boolean(
            provider.supportsVision &&
              (params.userNode.attachments ?? []).some((a) => a.willSendToModel && a.previewUrl),
          ),
          initialMessages: params.priorMessages,
          initialCompactionCheckpoint: sessionObj?.compactionCheckpoint ?? null,
          completedActions: params.completedWriteOpIds,
          sourceSessionId: params.sessionId,
          dataAvailabilitySummary: dataAvail,
          signal: controller.signal,
          transportForProvider: () => createTauriProxyTransport(invoke),
          onRunProgress: (card) => {
            setLiveProgressCard(card);
            sharedChatSessionStore.updateMessage(params.sessionId, params.assistantNodeId, {
              progressCard: card,
            });
          },
          onEvent: (evt: AgentEvent) => {
            if (evt.type === 'message_update' && evt.assistantMessageEvent?.type === 'text_delta') {
              sharedChatSessionStore.routeStreamDelta(
                params.runId,
                evt.assistantMessageEvent.delta,
              );
            } else if (
              evt.type === 'message_update' &&
              evt.assistantMessageEvent?.type === 'thinking_delta'
            ) {
              sharedChatSessionStore.routeReasoningDelta(
                params.runId,
                evt.assistantMessageEvent.delta,
              );
            }
          },
        });

        if (res.compactionCheckpoint !== undefined) {
          sharedChatSessionStore.setCompactionCheckpoint(
            params.sessionId,
            res.compactionCheckpoint,
          );
        }

        const modelSummary = res.usedModels.map((m) => m.model).join(' → ') || provider.model;
        const statusMap: Record<typeof res.status, ChatBranchNode['status']> = {
          completed: 'completed',
          incomplete: 'completed',
          cancelled: 'interrupted',
          failed: 'failed',
          paused_context_overflow: 'failed',
          awaiting_user_input: 'awaiting_user_input',
        };

        const displayText =
          res.finalText.trim() ||
          (res.status === 'cancelled'
            ? t('ai.chat.stoppedNotice')
            : res.errorMessage
              ? t('ai.chat.incompleteError', { error: res.errorMessage })
              : t('ai.chat.toolsOnlyNotice'));

        const writeOps = res.executedTools
          .filter(
            (et) =>
              et.status === 'ok' &&
              (et.name.startsWith('schedule.') ||
                et.name === 'plans.draft' ||
                et.name === 'battle.draft'),
          )
          .map((et) => `${params.runId}:${et.name}`);

        sharedChatSessionStore.updateMessage(params.sessionId, params.assistantNodeId, {
          content: displayText,
          ...(res.reasoningContent ? { reasoningContent: res.reasoningContent } : {}),
          status: statusMap[res.status],
          jobId: res.jobId,
          progressCard: res.progressCard,
          interactionSnapshot: res.pendingInteraction,
          modelLabel: modelSummary,
          errorMessage: res.errorMessage,
          completedWriteOpIds: [
            ...(params.completedWriteOpIds ?? []),
            ...writeOps,
          ],
        });
        setPlans(sharedPlanStore.list(activeScope));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const existingNode = sharedChatSessionStore
          .getActiveThread(params.sessionId)
          .find((item) => item.node.id === params.assistantNodeId)?.node;
        const failedCard: SkillProgressCardModel | undefined = existingNode?.progressCard
          ? {
              ...existingNode.progressCard,
              status: 'failed',
              errorMessage: msg,
              updatedAt: new Date().toISOString(),
              stages: existingNode.progressCard.stages.map((stage) =>
                stage.status === 'running' || stage.status === 'pausing'
                  ? { ...stage, status: 'failed' as const, updatedAt: new Date().toISOString() }
                  : stage,
              ),
            }
          : undefined;
        sharedChatSessionStore.updateMessage(params.sessionId, params.assistantNodeId, {
          content: t('ai.chat.requestError', { error: msg }),
          status: 'failed',
          errorMessage: msg,
          ...(failedCard ? { progressCard: failedCard } : {}),
        });
      } finally {
        abortControllerRef.current = null;
        setRunningRunId(null);
        setLiveProgressCard(null);
      }
    },
    [activeScope, chaldeaData.phase, chaldeaData.readyOnce, config, livePlannerCheckedAt, t],
  );

  const handleSendText = useCallback(
    async (
      rawText: string,
      options?: { bypassReadyCheck?: boolean; hiddenContext?: string },
    ) => {
      const prompt = rawText.trim();
      const hiddenCtx = options?.hiddenContext?.trim() || undefined;
      if (!prompt || runningRunId) return;

      // Graceful composer guidance when no AI model is configured or AI is disabled:
      // never create a failed error bubble in chat.
      if (!options?.bypassReadyCheck && !isAiReady) {
        if (!activeProvider) {
          setQueuedPrompt(prompt);
          setQueuedHiddenContext(hiddenCtx ?? null);
          toast.info(t('ai.chat.composerNeedModelToast'));
          setPresetModalOpen(true);
        } else {
          toast.info(t('ai.chat.disabledWithProviderHint'));
        }
        return;
      }

      setQueuedPrompt(null);
      setQueuedHiddenContext(null);

      // First message creates & persists the session (blank chats never pollute history)
      let sid = activeSessionId;
      if (!sid) {
        const created = sharedChatSessionStore.createSession({
          scope: activeScope,
          firstPromptTitle: prompt,
        });
        sid = created.sessionId;
        setActiveSessionId(sid);
      }

      const prevThread = sharedChatSessionStore.getActiveThread(sid);
      const lastNodeId = prevThread.length > 0 ? prevThread[prevThread.length - 1].node.id : null;
      const priorMessages = buildPriorAgentMessages(prevThread);
      const turnTs = formatLocalDateTimeWithSeconds(new Date()).dateTimeStr;
      const sentAttachments: ChatAttachmentItem[] = [...attachments];
      if (hiddenCtx) {
        sentAttachments.push({
          id: `ctx_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
          name: 'system-context',
          mimeType: HIDDEN_CONTEXT_ATTACHMENT_MIME,
          sizeBytes: hiddenCtx.length,
          textContent: hiddenCtx,
          willSendToModel: true,
          uploadStatus: 'ready',
        });
      }

      setInput('');
      setAttachments([]);
      if (composerRef.current) composerRef.current.style.height = 'auto';
      sharedChatSessionStore.updateDraft(sid, '', []);

      const userNode = sharedChatSessionStore.appendMessage(sid, {
        parentId: lastNodeId,
        role: 'user',
        content: prompt,
        turnTimestamp: turnTs,
        attachments: sentAttachments.length > 0 ? sentAttachments : undefined,
      });

      const runId = `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      const assistantNode = sharedChatSessionStore.appendMessage(sid, {
        parentId: userNode.id,
        role: 'assistant',
        content: '',
        runId,
        status: 'streaming',
      });

      setIsAtBottom(true);
      await executeAssistantTurn({
        sessionId: sid,
        userNode,
        assistantNodeId: assistantNode.id,
        runId,
        priorMessages,
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      activeProvider,
      activeScope,
      activeSessionId,
      attachments,
      executeAssistantTurn,
      isAiReady,
      runningRunId,
      setActiveSessionId,
      t,
    ],
  );

  const handleEditAndBranch = async (originalUserNodeId: string) => {
    if (!activeSessionId || !editDraft.trim() || runningRunId) return;
    const { newUserNode, completedWriteOpIds } = sharedChatSessionStore.branchFromUserMessage(
      activeSessionId,
      originalUserNodeId,
      editDraft.trim(),
    );
    setEditingMsgId(null);
    setEditDraft('');

    const updatedThread = sharedChatSessionStore.getActiveThread(activeSessionId);
    const priorMessages = buildPriorAgentMessages(updatedThread, newUserNode.id);
    const runId = `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const assistantNode = sharedChatSessionStore.appendMessage(activeSessionId, {
      parentId: newUserNode.id,
      role: 'assistant',
      content: '',
      runId,
      status: 'streaming',
      completedWriteOpIds,
    });

    await executeAssistantTurn({
      sessionId: activeSessionId,
      userNode: newUserNode,
      assistantNodeId: assistantNode.id,
      runId,
      priorMessages,
      completedWriteOpIds,
    });
  };

  const handleRegenerate = async (assistantNodeId: string) => {
    if (!activeSessionId || runningRunId) return;
    const runId = `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const { userNode, assistantNode, completedWriteOpIds } =
      sharedChatSessionStore.prepareRegenerateBranch(activeSessionId, assistantNodeId, runId);
    const thread = sharedChatSessionStore.getActiveThread(activeSessionId);
    const priorMessages = buildPriorAgentMessages(thread, userNode.id);

    await executeAssistantTurn({
      sessionId: activeSessionId,
      userNode,
      assistantNodeId: assistantNode.id,
      runId,
      priorMessages,
      completedWriteOpIds,
    });
  };

  const handleSendTextRef = useRef<
    | ((
        text: string,
        options?: { bypassReadyCheck?: boolean; hiddenContext?: string },
      ) => Promise<void>)
    | null
  >(null);
  handleSendTextRef.current = handleSendText;

  useEffect(() => {
    if (!pendingAiPrompt) return;
    const { text, autoSend } = pendingAiPrompt;
    clearPendingAiPrompt();
    if (!text.trim()) return;
    if (autoSend && !runningRunId) {
      if (isAiReady) {
        void handleSendTextRef.current?.(text);
      } else {
        setQueuedPrompt(text.trim());
        handleInputChange(text);
      }
    } else {
      handleInputChange(text);
      composerRef.current?.focus();
    }
  }, [pendingAiPrompt, clearPendingAiPrompt, runningRunId, isAiReady, handleInputChange]);

  const handleResolveInteraction = async (
    node: ChatBranchNode,
    answer: UserInteractionAnswer,
  ) => {
    if (!activeSessionId) return;
    const resolved = sharedInteractionManager.resolveInteraction({
      answer,
      scope: activeScope,
      deviceId: activeInstanceId ?? 'local_host',
    });
    sharedChatSessionStore.updateMessage(activeSessionId, node.id, {
      interactionSnapshot: resolved.interaction,
      status: 'completed',
    });
    if (answer.action === 'confirm') {
      let scanOutcomeLine = '';
      const wantsLiveScan =
        resolved.interaction.registeredAction === 'scan_account' &&
        (answer.selectedOptionIds.includes('connected_game') ||
          answer.selectedOptionIds.includes('background_instance'));

      if (wantsLiveScan) {
        const launchGame = answer.selectedOptionIds.includes('background_instance');
        const scopes = deriveAccountScanScopesFromInteraction(resolved.interaction, answer);
        const scanRes = await triggerLiveAccountScan({
          scopes,
          region: activeScope.region,
          launchGame,
          autoNavigate: true,
          instanceId: activeInstanceId ?? undefined,
        });
        const scopesLabel = scopes
          .map((s) => t(getAccountScanScopeLabelKey(s), { defaultValue: s }))
          .join('、');
        if (scanRes.ok) {
          const targetInstanceId = scanRes.instanceId ?? activeInstanceId ?? undefined;
          const scanTask = sharedLongTaskCenter.createTask({
            jobType: 'account_scan',
            title: t('ai.accountScan.longTaskTitle', { scopes: scopesLabel }),
            scope: activeScope,
            sessionScope: 'chat',
            modelLabel: t('ai.accountScan.longTaskExecutor'),
            dataScopeSummary: t('ai.accountScan.longTaskDataScope', {
              scopes: scopesLabel,
              region: activeScope.region,
            }),
            sourceSessionId: activeSessionId,
            requiresGame: true,
            targetDeviceLabel: scanRes.instanceName ?? resolved.interaction.targetDeviceLabel,
            pendingGameAction: launchGame
              ? 'FGAA_StartGame + FGAA_AccountScan'
              : 'FGAA_AccountScan',
            inputSnapshot: {
              scopes,
              launchGame,
              instanceId: targetInstanceId,
              scanTaskIds: scanRes.taskParams.map((p) => p.taskId),
              maaTaskIds: scanRes.taskIds ?? [],
            },
            total: scopes.length,
            unit: t('ai.accountScan.longTaskUnit'),
            onCancel: targetInstanceId
              ? () => {
                  void maaService.stopTask(targetInstanceId).catch(() => {});
                }
              : undefined,
          });
          sharedLongTaskCenter.emitProgress({
            taskId: scanTask.taskId,
            stepId: 'dispatch',
            attempt: 1,
            seq: 1,
            timestamp: new Date().toISOString(),
            skillId: 'account_scan',
            stageLabel: launchGame
              ? t('ai.accountScan.longTaskLaunchingGame')
              : t('ai.accountScan.longTaskScanning'),
            status: 'running',
            completed: 0,
            total: scopes.length,
            unit: t('ai.accountScan.longTaskUnit'),
            summary: t('ai.accountScan.longTaskDispatchedSummary', {
              scopes: scopesLabel,
              count: scanRes.tasks.length,
            }),
          });
          toast.success(t('ai.accountScan.triggeredNotice'));
          scanOutcomeLine = t('ai.interaction.scanDispatchedStatus', {
            scopes: scopesLabel,
            taskId: scanTask.taskId,
          });
        } else {
          const reason = scanRes.reason ?? t('ai.accountScan.triggerFailed');
          toast.error(`${t('ai.accountScan.triggerFailed')}: ${reason}`);
          scanOutcomeLine = t('ai.interaction.scanDispatchFailedStatus', {
            scopes: scopesLabel,
            reason,
          });
        }
      }

      const choiceText = [
        t('ai.interaction.confirmedHeader', { title: resolved.interaction.title }),
        t('ai.interaction.confirmedChoices', { choices: answer.selectedOptionIds.join(', ') }),
        answer.dataDestination
          ? t('ai.interaction.confirmedDestination', { destination: answer.dataDestination })
          : '',
        scanOutcomeLine,
        answer.freeText ? t('ai.interaction.confirmedNote', { note: answer.freeText }) : '',
        resolved.interaction.resumeContext?.originalPrompt
          ? t('ai.interaction.confirmedResumePrompt', {
              prompt: resolved.interaction.resumeContext.originalPrompt,
            })
          : '',
      ]
        .filter(Boolean)
        .join('\n');
      await handleSendText(choiceText);
    }
  };

  const handleCopyMessage = async (node: ChatBranchNode) => {
    try {
      await navigator.clipboard.writeText(node.content);
      setCopiedId(node.id);
      toast.success(t('ai.chat.copied'));
      setTimeout(() => setCopiedId((prev) => (prev === node.id ? null : prev)), 1600);
    } catch {
      toast.error(t('ai.chat.copyFailed'));
    }
  };

  const handleComposerKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !isComposing && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void handleSendText(input);
    }
  };

  const handleRequestDeleteSessions = (sessionIds: string[]) => {
    const runningJobs = sessionIds.flatMap((sid) =>
      sharedLongTaskCenter
        .listBySession(sid)
        .filter((j) => j.status !== 'completed' && j.status !== 'cancelled' && j.status !== 'failed'),
    );
    if (runningJobs.length > 0) {
      setDeleteDialog({ sessionIds, runningJobs });
      return;
    }
    setConfirmDeleteSessionIds(sessionIds);
  };

  const handleConfirmDeleteSimpleSessions = () => {
    if (!confirmDeleteSessionIds) return;
    sharedChatSessionStore.deleteSessions(confirmDeleteSessionIds);
    if (activeSessionId && confirmDeleteSessionIds.includes(activeSessionId)) {
      setActiveSessionId(null);
    }
    setSelectedHistoryIds((prev) => prev.filter((id) => !confirmDeleteSessionIds.includes(id)));
    setConfirmDeleteSessionIds(null);
  };

  const handleConfirmClearTask = () => {
    if (!confirmClearTask) return;
    sharedLongTaskCenter.deleteTask(confirmClearTask.taskId);
    setConfirmClearTask(null);
  };

  const handleConfirmDeleteSessions = (cancelIndependentJobs: boolean) => {
    if (!deleteDialog) return;
    if (cancelIndependentJobs) {
      for (const job of deleteDialog.runningJobs) {
        sharedLongTaskCenter.cancelTask(job.taskId, t('ai.history.cancelledWithSession'));
      }
    }
    sharedChatSessionStore.deleteSessions(deleteDialog.sessionIds);
    if (activeSessionId && deleteDialog.sessionIds.includes(activeSessionId)) {
      setActiveSessionId(null);
    }
    setSelectedHistoryIds((prev) => prev.filter((id) => !deleteDialog.sessionIds.includes(id)));
    setDeleteDialog(null);
  };

  const handleExportSession = (sessionId: string) => {
    const md = sharedChatSessionStore.exportSessionDesensitized(sessionId, 'markdown');
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `fgaa-chat-${sessionId}.md`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handlePromotePlanToSchedule = (
    plan: LongTermPlanRecord,
    actionType: 'run_task' | 'notify',
  ) => {
    const store = useAppStore.getState();
    const target =
      store.instances.find((i) => i.id === scheduleInstanceId) ??
      store.getActiveInstance() ??
      store.instances[0];
    if (!target) return;
    const existing = target.schedulePolicies ?? [];
    store.updateInstance(target.id, {
      schedulePolicies: [
        ...existing,
        {
          id: `plan_${plan.planId}_${actionType}_${Date.now().toString(36)}`,
          name: actionType === 'notify' ? t('ai.plans.reminderPrefix', { title: plan.title }) : plan.title,
          enabled: true,
          weekdays: [0, 1, 2, 3, 4, 5, 6],
          times: actionType === 'notify' ? ['20:00'] : ['08:00', '20:00'],
          actionType,
          ...(actionType === 'notify'
            ? {
                notificationTitle: t('ai.plans.reminderNotifTitle', { title: plan.title }),
                notificationBody: t('ai.plans.reminderNotifBody', { title: plan.title }),
              }
            : {}),
        },
      ],
    });
    toast.success(
      actionType === 'notify' ? t('ai.chat.reminderAdded') : t('ai.chat.scheduleAdded'),
    );
  };

  // Bridge active conversation into assistant-ui ExternalStoreRuntime
  const externalMessages = useMemo(
    () => activeThread.map(({ node }) => toThreadMessageLike(node)),
    [activeThread],
  );
  const assistantUiRuntime = useExternalStoreRuntime({
    isRunning: Boolean(runningRunId),
    messages: externalMessages,
    convertMessage: (m) => m,
    onNew: async (message) => {
      const text = message.content
        .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
        .map((p) => p.text)
        .join('\n');
      await handleSendText(text);
    },
    onCancel: async () => {
      handleStop();
    },
  });

  const navItems: Array<{
    id: (typeof PRIMARY_ASSISTANT_TABS)[number];
    label: string;
    icon: typeof MessageSquare;
    badge?: number;
  }> = [
    { id: 'chat', label: t('ai.tabs.chat'), icon: MessageSquare },
    {
      id: 'plans',
      label: t('ai.tabs.plans'),
      icon: CalendarClock,
      badge: totalSchedulePolicies + plans.length > 0 ? totalSchedulePolicies + plans.length : undefined,
    },
    {
      id: 'tasks',
      label: t('ai.tabs.tasks'),
      icon: ListTodo,
      badge: activeBackgroundTaskCount > 0 ? activeBackgroundTaskCount : undefined,
    },
  ];

  const renderMoreMenu = () => (
    <div ref={moreMenuRef} className="relative">
      <button
        type="button"
        data-testid="fgaa-ai-more-menu-btn"
        aria-haspopup="menu"
        aria-expanded={moreMenuOpen}
        aria-label={t('ai.chat.moreMenuAria')}
        title={t('ai.chat.moreMenuAria')}
        onClick={() => setMoreMenuOpen((prev) => !prev)}
        className={`relative inline-flex min-h-[40px] min-w-[38px] sm:min-h-[32px] sm:min-w-0 items-center justify-center gap-1.5 rounded-xl border px-2 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
          moreMenuOpen
            ? 'border-accent/50 bg-accent/12 text-accent'
            : android
              ? 'border-transparent bg-transparent text-text-secondary hover:bg-bg-hover hover:text-text-primary'
              : 'border-transparent bg-bg-tertiary/70 text-text-secondary hover:bg-bg-hover hover:text-text-primary'
        }`}
      >
        <MoreHorizontal className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span className="hidden sm:inline">{t('ai.chat.moreMenuLabel')}</span>
        {externalSkillCount > 0 && (
          <span className="rounded-full bg-accent/15 px-1.5 py-0.5 text-[10px] font-semibold text-accent">
            +{externalSkillCount}
          </span>
        )}
      </button>

      {moreMenuOpen && (
        <div
          role="menu"
          data-testid="fgaa-ai-more-menu"
          className="mxu-overlay-surface absolute right-0 top-full z-30 mt-1.5 w-64 rounded-2xl border border-border bg-bg-secondary p-1.5 shadow-lg space-y-0.5"
        >
          <button
            type="button"
            role="menuitem"
            data-testid="fgaa-ai-menu-skills"
            onClick={() => {
              setMoreMenuOpen(false);
              setSubTab('skills');
            }}
            className="flex min-h-[44px] w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs transition-colors hover:bg-bg-hover"
          >
            <Blocks className="mt-0.5 h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <div className="flex items-center justify-between gap-2 font-medium text-text-primary">
                <span className="truncate">{t('ai.chat.extensionsMenuItem')}</span>
                {externalSkillCount > 0 && (
                  <span className="shrink-0 rounded-full bg-accent/15 px-1.5 py-0.5 text-[10px] font-semibold text-accent">
                    +{externalSkillCount}
                  </span>
                )}
              </div>
              <p className="text-[11px] text-text-secondary truncate">
                {t('ai.chat.extensionsMenuDesc')}
              </p>
            </div>
          </button>

          <button
            type="button"
            role="menuitem"
            data-testid="fgaa-ai-menu-pair-device"
            onClick={() => {
              setMoreMenuOpen(false);
              openRemoteConsoleSettings();
            }}
            className="flex min-h-[44px] w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs transition-colors hover:bg-bg-hover"
          >
            <Smartphone className="mt-0.5 h-4 w-4 shrink-0 text-text-secondary" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <div className="font-medium text-text-primary truncate">
                {t('ai.chat.pairDeviceMenuItem')}
              </div>
              <p className="text-[11px] text-text-secondary truncate">
                {t('ai.chat.pairDeviceMenuDesc')}
              </p>
            </div>
          </button>

          <button
            type="button"
            role="menuitem"
            data-testid="fgaa-ai-menu-history"
            onClick={() => {
              setMoreMenuOpen(false);
              setSubTab('history');
            }}
            className="flex min-h-[44px] w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs transition-colors hover:bg-bg-hover"
          >
            <History className="mt-0.5 h-4 w-4 shrink-0 text-text-secondary" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <div className="font-medium text-text-primary truncate">
                {t('ai.chat.manageHistoryMenuItem')}
              </div>
              <p className="text-[11px] text-text-secondary truncate">
                {t('ai.chat.manageHistoryMenuDesc')}
              </p>
            </div>
          </button>

          <div className="my-1 border-t border-border/70" />

          <button
            type="button"
            role="menuitem"
            data-testid="fgaa-ai-menu-ai-settings"
            onClick={() => {
              setMoreMenuOpen(false);
              openAiSettings();
            }}
            className="flex min-h-[44px] w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs transition-colors hover:bg-bg-hover"
          >
            <Settings className="mt-0.5 h-4 w-4 shrink-0 text-text-secondary" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <div className="font-medium text-text-primary truncate">
                {t('ai.chat.aiSettingsMenuItem')}
              </div>
              <p className="text-[11px] text-text-secondary truncate">
                {t('ai.chat.aiSettingsMenuDesc')}
              </p>
            </div>
          </button>
        </div>
      )}
    </div>
  );

  const renderTaskItem = (task: LongTaskRecord) => (
    <div
      key={task.taskId}
      className="rounded-xl border border-border bg-bg-secondary p-3.5 space-y-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="min-w-0">
          <div className="font-semibold text-text-primary truncate">{task.title}</div>
          <div className="text-[11px] text-text-secondary">
            {task.currentStep}
            {task.completed !== undefined && task.total !== undefined
              ? ` · ${task.completed}/${task.total}${task.unit ?? ''}`
              : ''}
            {' · '}
            {t('ai.tasks.lastSaved', {
              time: task.lastSavedAt ? new Date(task.lastSavedAt).toLocaleTimeString() : '-',
            })}
          </div>
          {task.waitingReason && (
            <div className="mt-1 text-[11px] text-amber-600 dark:text-amber-300">
              {t('ai.tasks.waitingReason', { reason: task.waitingReason })}
            </div>
          )}
          {task.nextStepHint && (
            <div className="text-[11px] text-text-secondary">
              {t('ai.tasks.nextStep', { hint: task.nextStepHint })}
            </div>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {task.status === 'awaiting_confirmation' && (
            <button
              type="button"
              onClick={() => void getSharedAiRuntime().scheduler.confirmAndResumeJob(task.taskId)}
              className="inline-flex min-h-[40px] sm:min-h-0 items-center gap-1 rounded-lg accent-action px-2.5 py-1 text-xs font-medium transition-opacity"
            >
              <Play className="h-3 w-3" />
              {t('ai.tasks.confirmResume')}
            </button>
          )}
          {(task.status === 'running' || task.status === 'queued') && (
            <button
              type="button"
              onClick={() => sharedLongTaskCenter.requestPause(task.taskId)}
              className="inline-flex min-h-[40px] sm:min-h-0 items-center gap-1 rounded-lg border border-border bg-bg-primary px-2 py-1 text-text-primary hover:bg-bg-hover"
            >
              <Pause className="h-3 w-3" />
              {t('ai.tasks.pause')}
            </button>
          )}
          {(task.status === 'paused' || task.status === 'waiting_network' || task.status === 'failed') && (
            <button
              type="button"
              onClick={() => void getSharedAiRuntime().scheduler.confirmAndResumeJob(task.taskId)}
              className="inline-flex min-h-[40px] sm:min-h-0 items-center gap-1 rounded-lg border border-border bg-bg-primary px-2 py-1 text-text-primary hover:bg-bg-hover"
            >
              <Play className="h-3 w-3" />
              {t('ai.tasks.resume')}
            </button>
          )}
          {task.sourceSessionId && sharedChatSessionStore.getSession(task.sourceSessionId) && (
            <button
              type="button"
              onClick={() => openChatSession(task.sourceSessionId!)}
              className="min-h-[40px] sm:min-h-0 rounded-lg border border-border bg-bg-primary px-2 py-1 text-text-secondary hover:bg-bg-hover"
            >
              {t('ai.tasks.backToChat')}
            </button>
          )}
          {(task.status === 'completed' || task.status === 'cancelled' || task.status === 'failed') && (
            <button
              type="button"
              onClick={() => setConfirmClearTask(task)}
              className="min-h-[40px] sm:min-h-0 rounded-lg border border-border bg-bg-primary px-2 py-1 text-text-secondary hover:text-error"
            >
              {t('ai.tasks.clear')}
            </button>
          )}
        </div>
      </div>
      <SkillProgressCard
        card={task.progressCard}
        onStop={(id) => sharedLongTaskCenter.cancelTask(id)}
      />
    </div>
  );

  return (
    <AssistantRuntimeProvider runtime={assistantUiRuntime}>
      <div className="flex h-full min-h-0 flex-1 bg-bg-primary text-text-primary">
        {/* PC Persistent Left Sidebar (Refined MXU workspace rail) */}
        {!android && (
          <aside className="flex w-60 shrink-0 flex-col border-r border-border/80 bg-bg-secondary/50">
            <div className="p-2.5">
              <button
                type="button"
                id="fgaa-ai-new-chat"
                onClick={() => {
                  startNewChat();
                  setSandboxCard(null);
                  setSandboxOpen(false);
                }}
                className="accent-action flex min-h-[38px] w-full items-center justify-center gap-1.5 rounded-xl px-3 py-2 text-xs font-semibold shadow-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>{t('ai.chat.newChat')}</span>
              </button>
            </div>

            <nav
              role="tablist"
              aria-orientation="vertical"
              aria-label={t('ai.chat.navAriaLabel')}
              className="space-y-0.5 px-2.5"
            >
              {navItems.map((item) => {
                const Icon = item.icon;
                const active = subTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    id={`fgaa-ai-tab-${item.id}`}
                    onClick={() => setSubTab(item.id)}
                    className={`flex w-full items-center justify-between rounded-xl px-3 py-2 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                      active
                        ? 'bg-accent/12 font-semibold text-accent ring-1 ring-accent/25'
                        : 'text-text-secondary hover:bg-bg-hover/90 hover:text-text-primary'
                    }`}
                  >
                    <span className="inline-flex items-center gap-2">
                      <Icon className="h-3.5 w-3.5" />
                      <span>{item.label}</span>
                    </span>
                    {item.badge !== undefined && (
                      <span
                        data-testid={item.id === 'tasks' ? 'fgaa-ai-tasks-badge' : undefined}
                        className={`rounded-full px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums ${
                          item.id === 'tasks'
                            ? 'bg-amber-500/20 text-amber-600 dark:text-amber-300'
                            : 'bg-bg-tertiary text-text-secondary'
                        }`}
                      >
                        {item.badge}
                      </span>
                    )}
                  </button>
                );
              })}
            </nav>

            {/* Recent sessions quick list */}
            <div className="mt-3 flex-1 overflow-y-auto border-t border-border/65 px-2.5 py-2.5">
              <div className="mb-1.5 flex items-center justify-between px-2 text-[11px] font-semibold text-text-muted">
                <span>{t('ai.chat.recentSessions')}</span>
                <button
                  type="button"
                  onClick={() => setSubTab('history')}
                  className="font-medium text-accent hover:underline"
                >
                  {t('ai.chat.viewAll')}
                </button>
              </div>
              {recentSessions.length === 0 ? (
                <p className="px-2 py-1 text-[11px] text-text-muted">{t('ai.chat.recentEmpty')}</p>
              ) : (
                <div className="space-y-0.5">
                  {recentSessions.map((sess) => {
                    const isCurrent = subTab === 'chat' && activeSessionId === sess.sessionId;
                    return (
                      <button
                        key={sess.sessionId}
                        type="button"
                        onClick={() => openChatSession(sess.sessionId)}
                        className={`flex w-full items-center gap-1.5 rounded-xl px-2.5 py-2 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                          isCurrent
                            ? 'bg-bg-primary font-medium text-text-primary ring-1 ring-border/80 shadow-xs'
                            : 'text-text-secondary hover:bg-bg-hover/85 hover:text-text-primary'
                        }`}
                      >
                        {sess.pinned && <Pin className="h-3 w-3 shrink-0 text-accent" />}
                        <span className="truncate">{sess.title}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Compact Region & Settings Utility Dock */}
            <div className="border-t border-border/65 p-2.5">
              <div className="space-y-2 rounded-xl bg-bg-tertiary/55 p-2">
                <div className="flex items-center justify-between gap-2 px-0.5 text-[11px]">
                  <span className="shrink-0 font-medium text-text-secondary">
                    {t('ai.chat.activeRegion')}
                  </span>
                  <SelectInput
                    aria-label={t('ai.chat.activeRegion')}
                    value={activeScope.region}
                    onValueChange={(val) => {
                      const next = val as GameRegion;
                      setRegionOverride(next === detectedRegion ? null : next);
                    }}
                    className="w-28"
                  >
                    {ALL_GAME_REGIONS.map((r) => (
                      <option key={r} value={r}>
                        {`${r}${r === detectedRegion ? t('ai.chat.regionDefaultSuffix') : ''}`}
                      </option>
                    ))}
                  </SelectInput>
                </div>
                <button
                  type="button"
                  onClick={openAiSettings}
                  className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-border/75 bg-bg-primary/85 px-2.5 py-1.5 text-xs font-medium text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  <Settings className="h-3.5 w-3.5" />
                  <span>{t('ai.chat.openSettings')}</span>
                </button>
              </div>
            </div>
          </aside>
        )}

        {/* Main workspace column */}
        <div className="flex min-w-0 flex-1 flex-col">
          {/* Desktop compact workspace top strip (secondary back nav + active model pill + Extensions/More menu) */}
          {!android && (
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/75 bg-bg-secondary/40 px-4 py-2">
              <div className="flex min-w-0 items-center gap-2">
                {isSecondaryView ? (
                  <>
                    <button
                      type="button"
                      data-testid="fgaa-ai-secondary-back-btn"
                      onClick={() => setSubTab('chat')}
                      className="inline-flex items-center gap-1 rounded-xl bg-bg-tertiary/70 px-2.5 py-1 text-xs font-medium text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary"
                    >
                      <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{t('ai.chat.backToChat')}</span>
                    </button>
                    <span className="truncate text-xs font-semibold text-text-primary">
                      {secondaryViewTitle}
                    </span>
                  </>
                ) : (
                  <span className="truncate text-xs font-semibold text-text-primary">
                    {subTab === 'chat'
                      ? (activeSessionId
                          ? sharedChatSessionStore.getSession(activeSessionId)?.title
                          : null) || t('ai.tabs.chat')
                      : subTab === 'plans'
                        ? t('ai.tabs.plans')
                        : t('ai.tabs.tasks')}
                  </span>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {activeProvider ? (
                  <button
                    type="button"
                    onClick={openAiSettings}
                    className="inline-flex max-w-[230px] items-center gap-1.5 rounded-xl bg-bg-tertiary/70 px-2.5 py-1.5 text-[11px] font-medium text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary"
                  >
                    <Sparkles className="h-3 w-3 shrink-0 text-accent" aria-hidden="true" />
                    <span className="truncate">
                      {t('ai.chat.currentModelPill', { model: activeProvider.model })}
                    </span>
                  </button>
                ) : (
                  <button
                    type="button"
                    data-testid="fgaa-ai-header-setup-btn"
                    onClick={() => setPresetModalOpen(true)}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-accent/35 bg-accent/10 px-2.5 py-1.5 text-[11px] font-semibold text-accent transition-colors hover:bg-accent/16"
                  >
                    <Sparkles className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span>{t('ai.chat.setupModelPill')}</span>
                  </button>
                )}
                {renderMoreMenu()}
              </div>
            </div>
          )}

          {/* Android sleek underline 3-tab strip (matches Wiki standard, eliminates crowded bordered pills) */}
          {android && !isSecondaryView && (
            <div className="flex h-11 shrink-0 items-center justify-between gap-1 border-b border-border/70 bg-bg-secondary/50 px-2">
              <div
                role="tablist"
                aria-label={t('ai.chat.navAriaLabel')}
                className="fgaa-no-scrollbar flex h-full min-w-0 flex-1 items-stretch gap-0.5 overflow-x-auto"
              >
                {navItems.map((item) => {
                  const active = subTab === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      id={`fgaa-ai-tab-${item.id}`}
                      onClick={() => setSubTab(item.id)}
                      className={`relative inline-flex h-full min-h-[40px] shrink-0 items-center gap-1 whitespace-nowrap px-2.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent ${
                        active
                          ? 'font-bold text-accent'
                          : 'font-medium text-text-secondary hover:text-text-primary'
                      }`}
                    >
                      <span>{item.label}</span>
                      {item.badge !== undefined && (
                        <span
                          data-testid={item.id === 'tasks' ? 'fgaa-ai-tasks-badge' : undefined}
                          className={`rounded-full px-1.5 py-0.2 font-mono text-[10px] font-semibold ${
                            item.id === 'tasks'
                              ? 'bg-amber-500/20 text-amber-600 dark:text-amber-300'
                              : 'bg-bg-tertiary text-text-secondary'
                          }`}
                        >
                          {item.badge}
                        </span>
                      )}
                      {active && (
                        <span
                          aria-hidden="true"
                          className="absolute inset-x-2 bottom-0 h-[2.5px] rounded-full bg-accent"
                        />
                      )}
                    </button>
                  );
                })}
              </div>
              <span aria-hidden="true" className="h-4 w-px shrink-0 bg-border/80" />
              <div className="flex shrink-0 items-center gap-0.5">
                <select
                  aria-label={t('ai.chat.activeRegion')}
                  data-testid="fgaa-android-ai-region-select"
                  value={activeScope.region}
                  onChange={(e) => {
                    const next = e.target.value as GameRegion;
                    setAndroidRegion(next);
                  }}
                  className="h-10 shrink-0 rounded-lg bg-transparent px-1.5 text-xs font-bold uppercase text-accent transition hover:bg-bg-hover focus:bg-bg-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  {ALL_GAME_REGIONS.map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  data-testid="fgaa-ai-mobile-history-btn"
                  onClick={() => setMobileHistoryOpen(true)}
                  title={t('ai.chat.mobileHistoryAria')}
                  aria-label={t('ai.chat.mobileHistoryAria')}
                  className="inline-flex min-h-[40px] min-w-[38px] shrink-0 items-center justify-center rounded-xl text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  <History className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={startNewChat}
                  title={t('ai.chat.newChat')}
                  aria-label={t('ai.chat.newChat')}
                  className="inline-flex min-h-[40px] min-w-[38px] shrink-0 items-center justify-center rounded-xl text-accent transition-colors hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  <Plus className="h-4 w-4" />
                </button>
                {renderMoreMenu()}
              </div>
            </div>
          )}

          {/* 0. EXTERNAL SKILL LIBRARY VIEW (reachable via top-right Extensions menu) */}
          {subTab === 'skills' && (
            <ExternalSkillsPanel onClose={android ? undefined : () => setSubTab('chat')} />
          )}

          {/* 1. CHAT VIEW */}
          {subTab === 'chat' && (
            <div className="flex min-h-0 flex-1">
              <div className="relative flex min-w-0 flex-1 flex-col">
                <RemoteTargetSwitcher
                  localScope={activeScope}
                  onOpenConsoleSettings={openRemoteConsoleSettings}
                />
                {/* Status / quick-enable banner (omitted on empty no-provider screen where the dedicated onboarding card leads) */}
                {!isAiReady && (activeProvider !== null || activeThread.length > 0) && (
                  <div
                    role="alert"
                    className="border-b border-amber-500/30 bg-amber-500/10 px-4 py-2 text-xs text-text-primary flex flex-wrap items-center justify-between gap-2"
                  >
                    <span>
                      {activeProvider
                        ? t('ai.chat.disabledWithProviderHint')
                        : t('ai.chat.noProviderHint')}
                    </span>
                    <div className="flex items-center gap-2">
                      {activeProvider && !config.enabled ? (
                        <button
                          type="button"
                          disabled={enablingAi}
                          onClick={() => void handleQuickEnableAi()}
                          className="inline-flex min-h-[40px] sm:min-h-0 items-center gap-1 rounded-lg accent-action px-2.5 py-1 text-xs font-medium disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                          {enablingAi && <Loader2 className="h-3 w-3 animate-spin" />}
                          <span>{t('ai.chat.enableNow')}</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setPresetModalOpen(true)}
                          className="inline-flex min-h-[40px] sm:min-h-0 items-center gap-1 rounded-lg accent-action px-2.5 py-1 text-xs font-medium"
                        >
                          <Sparkles className="h-3 w-3" />
                          <span>{t('ai.chat.composerSetupBtn')}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={openAiSettings}
                        className="min-h-[40px] sm:min-h-0 rounded-lg border border-border bg-bg-primary px-2.5 py-1 text-xs text-text-primary hover:bg-bg-hover"
                      >
                        {t('ai.chat.goToSettings')}
                      </button>
                    </div>
                  </div>
                )}

                {/* Pending host interactions banner if any */}
                {sandboxCount > 0 && !sandboxOpen && (
                  <div className="mx-auto w-full max-w-4xl px-2 pt-2 sm:px-4 sm:pt-3">
                    <button
                      type="button"
                      onClick={() => setSandboxOpen(true)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-accent/40 bg-accent/10 px-3 py-1.5 text-xs font-medium text-accent hover:bg-accent/15"
                    >
                      <span>{t('ai.sandbox.workspaceHeader')}</span>
                      <span className="rounded-full bg-bg-primary px-1.5 py-0.5 text-[10px]">
                        {sandboxCount}
                      </span>
                    </button>
                  </div>
                )}
                {pendingInteractions.length > 0 && activeThread.length === 0 && (
                  <div className="mx-auto w-full max-w-4xl px-2 pt-2 sm:px-4 sm:pt-3">
                    <div
                      role="alert"
                      className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300"
                    >
                      {t('ai.chat.pendingInteractionsBanner', { count: pendingInteractions.length })}
                    </div>
                  </div>
                )}

                <PostRunRecalcBanner
                  scope={activeScope}
                  activePlans={plans}
                  activeInstanceId={activeInstanceId}
                  busy={Boolean(runningRunId)}
                  onTriggerPrompt={(prompt, opts) => {
                    const visibleText = opts?.displayText?.trim() || prompt;
                    const hiddenCtx = opts?.displayText?.trim() ? prompt : undefined;
                    void handleSendText(visibleText, { hiddenContext: hiddenCtx });
                  }}
                />

                {/* Centered message stream (edge-efficient on Android/mobile, readable max-w-4xl on desktop) */}
                <div
                  ref={scrollContainerRef}
                  onScroll={handleScroll}
                  className="flex-1 overflow-y-auto px-2 py-2.5 sm:px-4 sm:py-4"
                >
                  <div
                    data-allow-text-select="true"
                    className="mx-auto w-full max-w-4xl space-y-3 sm:space-y-4 pb-5"
                  >
                    {activeThread.length === 0 ? (
                      <div className="mx-auto max-w-3xl py-4 sm:py-6 text-center space-y-5">
                        <div className="space-y-2">
                          <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-2xl bg-accent/12 text-accent ring-1 ring-accent/25 shadow-xs">
                            <Sparkles className="h-5 w-5" />
                          </div>
                          <div className="space-y-1">
                            <h2 className="text-lg font-bold tracking-tight text-text-primary">
                              {t('ai.chat.heroTitle', { region: activeScope.region })}
                            </h2>
                            <p className="mx-auto max-w-lg text-xs leading-relaxed text-text-secondary">
                              {t('ai.chat.heroSubtitle')}
                            </p>
                          </div>
                        </div>

                        {/* One-Step AI Onboarding Card when no model provider is configured */}
                        {!activeProvider && (
                          <div
                            data-testid="fgaa-ai-onboarding-card"
                            className="mx-auto max-w-2xl rounded-2xl border border-accent/30 bg-bg-secondary/95 p-4 text-left shadow-xs space-y-3.5"
                          >
                            <div className="flex items-start gap-3">
                              <span className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-accent/12 text-accent">
                                <KeyRound className="h-5 w-5" aria-hidden="true" />
                              </span>
                              <div className="min-w-0 flex-1 space-y-1">
                                <h3 className="text-sm font-semibold text-text-primary">
                                  {t('ai.chat.onboardingTitle')}
                                </h3>
                                <p className="text-xs leading-relaxed text-text-secondary">
                                  {t('ai.chat.onboardingDesc')}
                                </p>
                              </div>
                            </div>

                            <div className="flex flex-wrap items-center gap-2">
                              <button
                                type="button"
                                data-testid="fgaa-ai-onboarding-setup-btn"
                                onClick={() => setPresetModalOpen(true)}
                                className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl accent-action px-4 py-2 text-xs font-semibold shadow-xs"
                              >
                                <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                                <span>{t('ai.chat.onboardingPrimaryBtn')}</span>
                              </button>
                              <button
                                type="button"
                                data-testid="fgaa-ai-onboarding-settings-btn"
                                onClick={openAiSettings}
                                className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-border/80 bg-bg-primary/80 px-3.5 py-2 text-xs font-medium text-text-primary transition-colors hover:bg-bg-hover"
                              >
                                <Settings className="h-3.5 w-3.5" aria-hidden="true" />
                                <span>{t('ai.chat.onboardingAdvancedBtn')}</span>
                              </button>
                            </div>

                            <div
                              data-testid="fgaa-ai-local-available-note"
                              className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-bg-tertiary/55 px-3 py-2.5 text-xs"
                            >
                              <div className="min-w-0 flex-1 space-y-0.5">
                                <div className="font-medium text-text-primary">
                                  {t('ai.chat.onboardingLocalReadyTitle')}
                                </div>
                                <p className="text-[11px] text-text-secondary">
                                  {t('ai.chat.onboardingLocalReadyDesc')}
                                </p>
                              </div>
                              <button
                                type="button"
                                data-testid="fgaa-ai-onboarding-plans-btn"
                                onClick={() => setSubTab('plans')}
                                className="inline-flex min-h-[36px] shrink-0 items-center gap-1 rounded-xl border border-border/75 bg-bg-primary/90 px-3 py-1.5 text-xs font-medium text-text-primary transition-colors hover:bg-bg-hover"
                              >
                                <CalendarClock className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
                                <span>{t('ai.chat.onboardingGoPlansBtn')}</span>
                              </button>
                            </div>
                          </div>
                        )}

                        {!hideRecs && recommendations.length > 0 && (
                          <div className="space-y-2.5 pt-1 text-left">
                            <div className="flex items-center justify-between px-1 text-xs text-text-secondary">
                              <span className="font-medium text-text-secondary">
                                {t('ai.chat.guessYouAsk')}
                              </span>
                              <div className="flex items-center gap-3">
                                <button
                                  type="button"
                                  onClick={() => setRecOffset((v) => v + 1)}
                                  className="inline-flex items-center gap-1 font-medium text-accent hover:underline"
                                >
                                  <RefreshCw className="h-3 w-3" />
                                  {t('ai.chat.refreshRecs')}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setHideRecs(true)}
                                  className="text-text-muted hover:text-text-primary"
                                >
                                  {t('ai.chat.dismissRecs')}
                                </button>
                              </div>
                            </div>
                            <div
                              className={`grid grid-cols-1 gap-2.5 ${
                                recommendations.length === 3 ? 'sm:grid-cols-3' : 'sm:grid-cols-2'
                              }`}
                            >
                              {recommendations.map((rec) => (
                                <button
                                  key={rec.id}
                                  type="button"
                                  onClick={() => handleInputChange(rec.question)}
                                  className="group flex items-start justify-between gap-2 rounded-2xl border border-border/70 bg-bg-secondary/90 p-3.5 text-left text-xs shadow-[0_1px_2px_rgba(0,0,0,0.03)] transition-colors hover:border-accent/45 hover:bg-bg-hover/80"
                                >
                                  <span className="min-w-0 flex-1">
                                    <span className="block font-semibold text-text-primary transition-colors group-hover:text-accent">
                                      {rec.question}
                                    </span>
                                    <span className="mt-1 block text-[11px] leading-relaxed text-text-secondary">
                                      {rec.reason}
                                    </span>
                                  </span>
                                  <ChevronRight
                                    className="mt-0.5 h-4 w-4 shrink-0 text-text-muted transition-transform group-hover:translate-x-0.5 group-hover:text-accent"
                                    aria-hidden="true"
                                  />
                                </button>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    ) : (
                      activeThread.map(({ node, branchIndex, branchCount, siblingIds }) => {
                        const linkedTask = node.jobId
                          ? sharedLongTaskCenter.getTask(node.jobId)
                          : null;
                        const cardToRender = linkedTask?.progressCard ?? node.progressCard;
                        const isEditing = editingMsgId === node.id;

                        return (
                          <div
                            key={node.id}
                            className={`flex flex-col gap-1.5 ${
                              node.role === 'user' ? 'items-end' : 'items-start'
                            }`}
                          >
                            <div
                              className={`min-w-0 text-sm ${
                                node.role === 'user'
                                  ? 'accent-action max-w-[88%] sm:max-w-[78%] rounded-2xl rounded-br-md px-3.5 py-2 sm:px-4 sm:py-2.5 shadow-xs'
                                  : 'w-full rounded-2xl border border-border/65 bg-bg-secondary px-3 py-2.5 sm:px-4 sm:py-3.5 text-text-primary shadow-[0_1px_2px_rgba(0,0,0,0.03)]'
                              }`}
                            >
                              {isEditing ? (
                                <div className="space-y-2 rounded-xl border border-border bg-bg-secondary p-2.5 text-text-primary">
                                  <textarea
                                    rows={3}
                                    aria-label={t('ai.chat.editAndBranch')}
                                    value={editDraft}
                                    onChange={(e) => setEditDraft(e.target.value)}
                                    className="w-full rounded-lg border border-border bg-bg-primary p-2 text-xs text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                                  />
                                  <div className="flex justify-end gap-1.5 text-xs">
                                    <button
                                      type="button"
                                      onClick={() => setEditingMsgId(null)}
                                      className="rounded-lg border border-border bg-bg-primary px-2.5 py-1 text-text-secondary hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                                    >
                                      {t('ai.chat.cancel')}
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => void handleEditAndBranch(node.id)}
                                      className="rounded-lg accent-action px-2.5 py-1 font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                                    >
                                      {t('ai.chat.saveAndBranch')}
                                    </button>
                                  </div>
                                </div>
                              ) : (
                                <>
                                  {node.role === 'user' ? (
                                    <div className="whitespace-pre-wrap break-words">{node.content}</div>
                                  ) : (
                                    <div className="space-y-2.5">
                                      {cardToRender && cardToRender.stages.length > 0 && (
                                        <div className="space-y-1">
                                          <SkillProgressCard
                                            card={cardToRender}
                                            onStop={
                                              linkedTask
                                                ? (id) => sharedLongTaskCenter.cancelTask(id)
                                                : undefined
                                            }
                                          />
                                          <button
                                            type="button"
                                            onClick={() => {
                                              setSandboxCard(cardToRender);
                                              setSandboxOpen(true);
                                            }}
                                            className="text-[11px] text-accent hover:underline"
                                          >
                                            {android
                                              ? t('ai.chat.openSandboxMobile')
                                              : t('ai.chat.openSandboxDesktop')}
                                          </button>
                                        </div>
                                      )}

                                      {node.reasoningContent && (
                                        <details className="rounded-lg border border-border/70 bg-bg-primary/60 px-2.5 py-1.5 text-xs">
                                          <summary className="cursor-pointer font-medium text-text-secondary select-none">
                                            {t('ai.reasoning.summary')}
                                          </summary>
                                          <div className="mt-1.5 whitespace-pre-wrap break-words text-[11px] leading-relaxed text-text-secondary">
                                            {node.reasoningContent}
                                          </div>
                                        </details>
                                      )}

                                      {node.status === 'streaming' && !node.content ? (
                                        <div
                                          role="status"
                                          className="inline-flex items-center gap-1.5 text-xs text-text-secondary"
                                        >
                                          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-accent" />
                                          <span>{t('ai.chat.thinkingAndTools')}</span>
                                        </div>
                                      ) : (
                                        <SafeMarkdown
                                          content={node.content}
                                          onAskPrompt={(prompt) => {
                                            if (!runningRunId) void handleSendText(prompt);
                                          }}
                                        />
                                      )}

                                      {node.interactionSnapshot && (
                                        <HostInteractionCard
                                          interaction={node.interactionSnapshot}
                                          readOnly={node.interactionSnapshot.status !== 'pending'}
                                          onResolve={(ans) => void handleResolveInteraction(node, ans)}
                                        />
                                      )}

                                      {node.status === 'interrupted' && (
                                        <div className="flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-xs text-amber-600 dark:text-amber-300">
                                          <span>{t('ai.chat.replyInterrupted')}</span>
                                          <button
                                            type="button"
                                            onClick={() => void handleRegenerate(node.id)}
                                            className="font-medium underline"
                                          >
                                            {t('ai.chat.continueGenerate')}
                                          </button>
                                        </div>
                                      )}
                                    </div>
                                  )}

                                  {/* Attachments preview on user message (hidden tool-context payloads omitted) */}
                                  {(() => {
                                    const visibleAtts = (node.attachments ?? []).filter(
                                      (att) => att.mimeType !== HIDDEN_CONTEXT_ATTACHMENT_MIME,
                                    );
                                    if (visibleAtts.length === 0) return null;
                                    return (
                                      <div className="mt-2 flex flex-wrap gap-1.5">
                                        {visibleAtts.map((att) => (
                                          <span
                                            key={att.id}
                                            className="inline-flex items-center gap-1 rounded border border-border/50 bg-bg-secondary/90 px-2 py-0.5 text-[11px] text-text-primary"
                                          >
                                            <Paperclip className="h-3 w-3" />
                                            {att.name}
                                          </span>
                                        ))}
                                      </div>
                                    );
                                  })()}
                                </>
                              )}
                            </div>

                            {/* Message action bar + branch switcher */}
                            {!isEditing && (
                              <div className="flex items-center gap-2 px-1 text-[11px] text-text-muted">
                                {node.turnTimestamp && <span>{node.turnTimestamp}</span>}
                                {node.modelLabel && <span>{node.modelLabel}</span>}

                                {branchCount > 1 && (
                                  <span className="inline-flex items-center gap-0.5 rounded border border-border px-1 py-0.5">
                                    <button
                                      type="button"
                                      aria-label={t('ai.chat.prevBranchAria')}
                                      title={t('ai.chat.prevBranchAria')}
                                      disabled={branchIndex === 0}
                                      onClick={() =>
                                        activeSessionId &&
                                        sharedChatSessionStore.switchBranch(
                                          activeSessionId,
                                          node.parentId,
                                          siblingIds[branchIndex - 1],
                                        )
                                      }
                                      className="disabled:opacity-35 disabled:cursor-not-allowed"
                                    >
                                      <ChevronLeft className="h-3 w-3" />
                                    </button>
                                    <span>
                                      {branchIndex + 1}/{branchCount}
                                    </span>
                                    <button
                                      type="button"
                                      aria-label={t('ai.chat.nextBranchAria')}
                                      title={t('ai.chat.nextBranchAria')}
                                      disabled={branchIndex >= branchCount - 1}
                                      onClick={() =>
                                        activeSessionId &&
                                        sharedChatSessionStore.switchBranch(
                                          activeSessionId,
                                          node.parentId,
                                          siblingIds[branchIndex + 1],
                                        )
                                      }
                                      className="disabled:opacity-35 disabled:cursor-not-allowed"
                                    >
                                      <ChevronRight className="h-3 w-3" />
                                    </button>
                                  </span>
                                )}

                                <button
                                  type="button"
                                  onClick={() => void handleCopyMessage(node)}
                                  className="inline-flex items-center gap-0.5 hover:text-text-primary"
                                  title={t('ai.chat.copy')}
                                  aria-label={t('ai.chat.copy')}
                                >
                                  {copiedId === node.id ? (
                                    <Check className="h-3 w-3 text-emerald-500" />
                                  ) : (
                                    <Copy className="h-3 w-3" />
                                  )}
                                </button>

                                {node.role === 'user' && !runningRunId && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setEditingMsgId(node.id);
                                      setEditDraft(node.content);
                                    }}
                                    className="inline-flex items-center gap-0.5 hover:text-text-primary"
                                    title={t('ai.chat.editAndBranch')}
                                    aria-label={t('ai.chat.editAndBranch')}
                                  >
                                    <Edit3 className="h-3 w-3" />
                                  </button>
                                )}

                                {node.role === 'assistant' && !runningRunId && (
                                  <button
                                    type="button"
                                    onClick={() => void handleRegenerate(node.id)}
                                    className="inline-flex items-center gap-0.5 hover:text-text-primary"
                                    title={t('ai.chat.regenerateTitle')}
                                    aria-label={t('ai.chat.regenerateTitle')}
                                  >
                                    <RotateCcw className="h-3 w-3" />
                                  </button>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>

                {/* Jump to bottom pill when scrolled up */}
                {!isAtBottom && (
                  <button
                    type="button"
                    onClick={scrollToBottom}
                    className="absolute bottom-28 right-6 z-10 inline-flex items-center gap-1 rounded-full border border-border bg-bg-secondary px-3 py-1.5 text-xs shadow-md hover:bg-bg-hover"
                  >
                    <ArrowDown className="h-3.5 w-3.5" />
                    <span>{t('ai.chat.scrollToBottom')}</span>
                  </button>
                )}

                {/* Floating multi-line composer with IME protection, graceful unconfigured guidance & attachments */}
                <div className="border-t border-border/60 bg-bg-primary/95 px-2.5 py-2 sm:px-4 sm:py-3 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
                  <div className="mx-auto w-full max-w-4xl space-y-2">
                    {queuedPrompt && !isAiReady && (
                      <div
                        role="status"
                        data-testid="fgaa-ai-queued-prompt-banner"
                        className="rounded-xl border border-accent/35 bg-accent/10 px-3 py-2 text-xs space-y-1.5"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-medium text-text-primary">
                            {t('ai.chat.queuedPromptHeader')}
                          </span>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() =>
                                activeProvider
                                  ? void handleQuickEnableAi()
                                  : setPresetModalOpen(true)
                              }
                              className="inline-flex min-h-[32px] items-center gap-1 rounded-lg accent-action px-2.5 py-1 text-[11px] font-semibold"
                            >
                              <Sparkles className="h-3 w-3" aria-hidden="true" />
                              <span>{t('ai.chat.queuedPromptSendAfterSetup')}</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setQueuedPrompt(null);
                                setQueuedHiddenContext(null);
                              }}
                              className="inline-flex min-h-[32px] items-center rounded-lg border border-border bg-bg-primary px-2 py-1 text-[11px] text-text-secondary hover:bg-bg-hover"
                            >
                              {t('ai.chat.queuedPromptClear')}
                            </button>
                          </div>
                        </div>
                        <p className="line-clamp-3 whitespace-pre-wrap break-words text-[11px] text-text-secondary">
                          {queuedPrompt}
                        </p>
                      </div>
                    )}

                    {attachments.length > 0 && (
                      <div className="flex flex-wrap gap-2">
                        {attachments.map((att) => (
                          <div
                            key={att.id}
                            className={`flex items-center gap-2 rounded-lg border px-2 py-1 text-xs ${
                              att.uploadStatus === 'failed'
                                ? 'border-error/50 bg-error/10 text-error'
                                : 'border-border bg-bg-secondary text-text-primary'
                            }`}
                          >
                            {att.previewUrl && (
                              <img
                                src={att.previewUrl}
                                alt={att.name}
                                className="h-7 w-7 rounded object-cover"
                              />
                            )}
                            <div className="min-w-0">
                              <div className="truncate max-w-[140px] font-medium">{att.name}</div>
                              <div className="text-[11px] text-text-secondary">
                                {att.uploadStatus === 'failed'
                                  ? att.errorMessage
                                  : att.willSendToModel
                                    ? t('ai.chat.willSendToModel')
                                    : t('ai.chat.visionUnsupportedLocalOnly')}
                              </div>
                            </div>
                            <button
                              type="button"
                              aria-label={t('ai.chat.removeAttachmentAria')}
                              title={t('ai.chat.removeAttachmentAria')}
                              onClick={() =>
                                setAttachments((prev) => prev.filter((x) => x.id !== att.id))
                              }
                              className="inline-flex min-h-[40px] min-w-[40px] sm:min-h-0 sm:min-w-0 items-center justify-center rounded text-text-muted hover:text-text-primary"
                            >
                              <X className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        ))}
                      </div>
                    )}

                    <div className="flex items-end gap-1.5 sm:gap-2 rounded-2xl border border-border/80 bg-bg-secondary/95 p-1.5 sm:p-2 shadow-sm transition-colors focus-within:border-accent/60 focus-within:ring-2 focus-within:ring-accent/15">
                      <input
                        ref={fileInputRef}
                        type="file"
                        multiple
                        accept="image/*,.txt,.json,.md"
                        className="hidden"
                        onChange={(e) => {
                          if (e.target.files?.length) {
                            void addFilesAsAttachments(e.target.files);
                            e.target.value = '';
                          }
                        }}
                      />
                      <button
                        type="button"
                        onClick={() => fileInputRef.current?.click()}
                        title={t('ai.chat.addAttachmentTitle')}
                        aria-label={t('ai.chat.addAttachmentTitle')}
                        className="inline-flex min-h-[40px] min-w-[40px] sm:min-h-0 sm:min-w-0 shrink-0 items-center justify-center rounded-xl p-2 text-text-secondary hover:bg-bg-hover hover:text-text-primary"
                      >
                        <Paperclip className="h-4 w-4" />
                      </button>

                      <textarea
                        ref={composerRef}
                        rows={1}
                        value={input}
                        onChange={(e) => handleInputChange(e.target.value)}
                        onCompositionStart={() => setIsComposing(true)}
                        onCompositionEnd={() => setIsComposing(false)}
                        onKeyDown={handleComposerKeyDown}
                        onPaste={handlePaste}
                        placeholder={
                          !activeProvider
                            ? t('ai.chat.composerNeedModelPlaceholder')
                            : android
                              ? t('ai.chat.placeholderMobile')
                              : t('ai.chat.placeholderDesktop')
                        }
                        className="max-h-44 min-h-[40px] sm:min-h-[36px] flex-1 resize-none rounded-lg bg-transparent px-1 py-2 sm:py-1.5 text-[13px] sm:text-sm leading-5 text-text-primary placeholder:truncate placeholder:text-text-muted focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                      />

                      {runningRunId ? (
                        <button
                          type="button"
                          onClick={handleStop}
                          className="inline-flex min-h-[40px] sm:min-h-0 shrink-0 items-center gap-1 rounded-xl border border-error/30 bg-error/10 px-3 py-2 text-xs font-medium text-error hover:bg-error/20"
                        >
                          <Square className="h-3.5 w-3.5" />
                          <span>{t('ai.chat.stop')}</span>
                        </button>
                      ) : !activeProvider ? (
                        <button
                          type="button"
                          data-testid="fgaa-ai-composer-setup-btn"
                          onClick={() => {
                            if (input.trim()) setQueuedPrompt(input.trim());
                            setPresetModalOpen(true);
                          }}
                          className="inline-flex min-h-[40px] sm:min-h-0 shrink-0 items-center gap-1 rounded-xl accent-action px-3 py-2 text-xs font-medium"
                        >
                          <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>{t('ai.chat.composerSetupBtn')}</span>
                        </button>
                      ) : !config.enabled ? (
                        <button
                          type="button"
                          disabled={enablingAi}
                          onClick={() => void handleQuickEnableAi()}
                          className="inline-flex min-h-[40px] sm:min-h-0 shrink-0 items-center gap-1 rounded-xl accent-action px-3 py-2 text-xs font-medium disabled:opacity-50"
                        >
                          {enablingAi && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                          <span>{t('ai.chat.enableNow')}</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={!input.trim()}
                          onClick={() => void handleSendText(input)}
                          className="inline-flex min-h-[40px] sm:min-h-0 shrink-0 items-center gap-1 rounded-xl accent-action px-3 py-2 text-xs font-medium transition-opacity disabled:opacity-45 disabled:cursor-not-allowed"
                        >
                          <Send className="h-3.5 w-3.5" />
                          <span>{t('ai.chat.send')}</span>
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              </div>

              {/* PC right-side sandbox / details drawer */}
              {(sandboxOpen || Boolean(sandboxCard)) && !android && (
                <div className="w-80 shrink-0 border-l border-border bg-bg-secondary/60 p-3 overflow-y-auto space-y-3">
                  <div className="flex items-center justify-between">
                    <h3 className="text-xs font-semibold text-text-primary">
                      {t('ai.chat.sandboxTitle')}
                    </h3>
                    <button
                      type="button"
                      aria-label={t('ai.chat.closeSandboxAria')}
                      title={t('ai.chat.closeSandboxAria')}
                      onClick={() => {
                        setSandboxCard(null);
                        setSandboxOpen(false);
                      }}
                      className="rounded-lg p-1 text-text-secondary hover:bg-bg-hover"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                  <SandboxWorkspacePanel manager={sharedSandboxManager} scope={activeScope} />
                  {sandboxCard && <SkillProgressCard card={{ ...sandboxCard, expanded: true }} />}
                </div>
              )}

              {/* Android fullscreen sandbox overlay via ModalDialog */}
              {android && (
                <ModalDialog
                  open={sandboxOpen || Boolean(sandboxCard)}
                  onClose={() => {
                    setSandboxCard(null);
                    setSandboxOpen(false);
                  }}
                  zIndexClass="z-50"
                  ariaLabel={t('ai.chat.sandboxTitle')}
                  backdropClassName="items-stretch p-0"
                  panelClassName="h-full max-h-none rounded-none border-0 p-4"
                >
                  <div className="mb-3 flex shrink-0 items-center justify-between">
                    <h3 className="text-sm font-semibold text-text-primary">
                      {t('ai.chat.sandboxTitle')}
                    </h3>
                    <button
                      type="button"
                      aria-label={t('ai.chat.closeSandboxAria')}
                      title={t('ai.chat.closeSandboxAria')}
                      onClick={() => {
                        setSandboxCard(null);
                        setSandboxOpen(false);
                      }}
                      className="inline-flex min-h-[40px] min-w-[40px] items-center justify-center rounded-lg text-text-secondary hover:bg-bg-hover"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                  <div className="min-h-0 flex-1 overflow-y-auto space-y-3">
                    <SandboxWorkspacePanel manager={sharedSandboxManager} scope={activeScope} />
                    {sandboxCard && <SkillProgressCard card={{ ...sandboxCard, expanded: true }} />}
                  </div>
                </ModalDialog>
              )}
            </div>
          )}

          {/* 2. HISTORY VIEW */}
          {subTab === 'history' && (
            <div className="flex-1 overflow-y-auto px-2.5 py-3 sm:p-4">
              <div className="mx-auto max-w-4xl space-y-4">
                <div className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="text-base font-semibold">{t('ai.history.title')}</h2>
                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        aria-pressed={showArchived}
                        onClick={() => setShowArchived((v) => !v)}
                        className={`min-h-[40px] sm:min-h-0 rounded-lg border px-2.5 py-1 text-xs whitespace-nowrap ${
                          showArchived
                            ? 'border-accent bg-accent/10 text-accent'
                            : 'border-border bg-bg-secondary text-text-secondary'
                        }`}
                      >
                        {showArchived ? t('ai.history.hideArchived') : t('ai.history.showArchived')}
                      </button>
                      {selectedHistoryIds.length > 0 && (
                        <button
                          type="button"
                          onClick={() => handleRequestDeleteSessions(selectedHistoryIds)}
                          className="inline-flex min-h-[40px] sm:min-h-0 items-center gap-1 rounded-lg border border-error/30 bg-error/10 px-2.5 py-1 text-xs font-medium text-error hover:bg-error/20 whitespace-nowrap"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          {t('ai.history.deleteSelected', { count: selectedHistoryIds.length })}
                        </button>
                      )}
                    </div>
                  </div>
                  <p className="text-xs text-text-secondary">
                    {t('ai.history.subtitle', { region: activeScope.region })}
                  </p>
                </div>

                <div className="relative">
                  <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-text-muted" />
                  <input
                    type="text"
                    value={historyQuery}
                    onChange={(e) => setHistoryQuery(e.target.value)}
                    placeholder={t('ai.history.searchPlaceholder')}
                    className={`w-full rounded-xl border border-border bg-bg-secondary py-2 pl-9 text-xs text-text-primary focus:border-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                      historyQuery ? 'pr-8' : 'pr-3'
                    }`}
                  />
                  {historyQuery && (
                    <button
                      type="button"
                      aria-label={t('ai.history.clearSearch')}
                      onClick={() => setHistoryQuery('')}
                      className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-text-muted hover:bg-bg-hover hover:text-text-primary"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>

                {scopedSessions.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-border p-8 text-center text-xs text-text-secondary">
                    {t('ai.history.empty')}
                  </div>
                ) : (
                  <div className="space-y-4">
                    {groupSessionsByRecency(scopedSessions, {
                      pinned: t('ai.history.groupPinned'),
                      today: t('ai.history.groupToday'),
                      yesterday: t('ai.history.groupYesterday'),
                      last7Days: t('ai.history.groupLast7Days'),
                      earlier: t('ai.history.groupEarlier'),
                    }).map((group) => (
                      <div key={group.label} className="space-y-1.5">
                        <div className="text-[11px] font-semibold text-text-secondary">
                          {group.label}
                        </div>
                        {group.items.map((sess) => {
                          const checked = selectedHistoryIds.includes(sess.sessionId);
                          const isRenaming = renamingSessionId === sess.sessionId;
                          return (
                            <div
                              key={sess.sessionId}
                              className="flex items-center justify-between gap-2 rounded-xl border border-border bg-bg-secondary px-3 py-2.5 text-xs"
                            >
                              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                                <CheckboxInput
                                  aria-label={t('ai.history.selectSessionAria', { title: sess.title })}
                                  checked={checked}
                                  onChange={(e) =>
                                    setSelectedHistoryIds((prev) =>
                                      e.target.checked
                                        ? [...prev, sess.sessionId]
                                        : prev.filter((id) => id !== sess.sessionId),
                                    )
                                  }
                                />
                                {isRenaming ? (
                                  <div className="flex flex-1 items-center gap-1.5">
                                    <input
                                      type="text"
                                      aria-label={t('ai.history.rename')}
                                      value={renameDraft}
                                      onChange={(e) => setRenameDraft(e.target.value)}
                                      className={`${formInputClass} min-w-0 flex-1 bg-bg-primary px-2 py-1 text-xs`}
                                    />
                                    <button
                                      type="button"
                                      onClick={() => {
                                        sharedChatSessionStore.renameSession(
                                          sess.sessionId,
                                          renameDraft,
                                        );
                                        setRenamingSessionId(null);
                                      }}
                                      className="rounded-lg accent-action px-2.5 py-1 text-xs font-medium"
                                    >
                                      {t('ai.history.save')}
                                    </button>
                                  </div>
                                ) : (
                                  <button
                                    type="button"
                                    onClick={() => openChatSession(sess.sessionId)}
                                    className="min-w-0 flex-1 text-left"
                                  >
                                    <div className="flex items-center gap-1.5 font-medium text-text-primary truncate">
                                      {sess.pinned && <Pin className="h-3 w-3 text-accent shrink-0" />}
                                      {sess.archived && (
                                        <span className="rounded bg-bg-tertiary px-1 text-[11px] text-text-secondary">
                                          {t('ai.history.archivedBadge')}
                                        </span>
                                      )}
                                      <span className="truncate">{sess.title}</span>
                                    </div>
                                    <div className="text-[11px] text-text-muted">
                                      {t('ai.history.messageCountUpdated', {
                                        count: Object.keys(sess.nodes).length,
                                        time: new Date(sess.updatedAt).toLocaleString(),
                                      })}
                                    </div>
                                  </button>
                                )}
                              </div>

                              <div className="flex items-center gap-1 shrink-0">
                                <button
                                  type="button"
                                  title={t('ai.history.rename')}
                                  aria-label={t('ai.history.rename')}
                                  onClick={() => {
                                    setRenamingSessionId(sess.sessionId);
                                    setRenameDraft(sess.title);
                                  }}
                                  className="inline-flex min-h-[40px] min-w-[40px] sm:min-h-0 sm:min-w-0 items-center justify-center rounded p-1.5 text-text-secondary hover:bg-bg-hover"
                                >
                                  <Pencil className="h-3.5 w-3.5" />
                                </button>
                                <button
                                  type="button"
                                  title={sess.pinned ? t('ai.history.unpin') : t('ai.history.pin')}
                                  aria-label={sess.pinned ? t('ai.history.unpin') : t('ai.history.pin')}
                                  aria-pressed={Boolean(sess.pinned)}
                                  onClick={() => sharedChatSessionStore.togglePin(sess.sessionId)}
                                  className="inline-flex min-h-[40px] min-w-[40px] sm:min-h-0 sm:min-w-0 items-center justify-center rounded p-1.5 text-text-secondary hover:bg-bg-hover"
                                >
                                  <Pin className={`h-3.5 w-3.5 ${sess.pinned ? 'text-accent' : ''}`} />
                                </button>
                                <button
                                  type="button"
                                  title={
                                    sess.archived
                                      ? t('ai.history.unarchive')
                                      : t('ai.history.archive')
                                  }
                                  aria-label={
                                    sess.archived
                                      ? t('ai.history.unarchive')
                                      : t('ai.history.archive')
                                  }
                                  aria-pressed={Boolean(sess.archived)}
                                  onClick={() =>
                                    sharedChatSessionStore.setArchived(sess.sessionId, !sess.archived)
                                  }
                                  className="inline-flex min-h-[40px] min-w-[40px] sm:min-h-0 sm:min-w-0 items-center justify-center rounded p-1.5 text-text-secondary hover:bg-bg-hover"
                                >
                                  <Archive className="h-3.5 w-3.5" />
                                </button>
                                <button
                                  type="button"
                                  title={t('ai.history.exportMarkdown')}
                                  aria-label={t('ai.history.exportMarkdown')}
                                  onClick={() => handleExportSession(sess.sessionId)}
                                  className="inline-flex min-h-[40px] min-w-[40px] sm:min-h-0 sm:min-w-0 items-center justify-center rounded p-1.5 text-text-secondary hover:bg-bg-hover"
                                >
                                  <Download className="h-3.5 w-3.5" />
                                </button>
                                <button
                                  type="button"
                                  title={t('ai.history.deleteSession')}
                                  aria-label={t('ai.history.deleteSession')}
                                  onClick={() => handleRequestDeleteSessions([sess.sessionId])}
                                  className="inline-flex min-h-[40px] min-w-[40px] sm:min-h-0 sm:min-w-0 items-center justify-center rounded p-1.5 text-text-secondary hover:text-error"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* 3. LONG-TERM PLANS & SCHEDULED REMINDERS VIEW */}
          {subTab === 'plans' && (
            <div className="flex-1 overflow-y-auto px-2.5 py-3 sm:p-4">
              <div className="mx-auto max-w-4xl space-y-4 sm:space-y-5">
                <section className="rounded-2xl border border-border bg-bg-secondary p-3 sm:p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h2 className="text-sm font-semibold text-text-primary">
                        {t('ai.plans.scheduleTitle')}
                      </h2>
                      <p className="text-xs text-text-secondary">
                        {t('ai.plans.scheduleDesc')}
                      </p>
                    </div>
                    {instances.length > 1 && (
                      <SelectInput
                        aria-label={t('ai.plans.instanceSelectAria')}
                        value={scheduleInstanceId}
                        onValueChange={setScheduleInstanceId}
                        className="min-w-[140px]"
                      >
                        {instances.map((inst) => (
                          <option key={inst.id} value={inst.id}>
                            {inst.name}
                          </option>
                        ))}
                      </SelectInput>
                    )}
                  </div>
                  {scheduleInstanceId ? (
                    <SchedulePolicyEditor instanceId={scheduleInstanceId} />
                  ) : (
                    <p className="text-xs text-text-muted">{t('ai.plans.noInstance')}</p>
                  )}
                </section>

                <section className="rounded-2xl border border-border bg-bg-secondary p-3 sm:p-4 space-y-3">
                  <div>
                    <h2 className="text-sm font-semibold text-text-primary">
                      {t('ai.plans.planSectionTitle')}
                    </h2>
                    <p className="text-xs text-text-secondary">{t('ai.plans.planSectionHint')}</p>
                  </div>

                  {plans.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-border bg-bg-primary/50 p-6 text-center text-xs text-text-secondary">
                      {t('ai.plans.empty')}
                    </div>
                  ) : (
                    <div className="space-y-3">
                      {plans.map((plan) => (
                        <div
                          key={plan.planId}
                          className="rounded-xl border border-border bg-bg-primary p-3.5 space-y-2.5 text-xs"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div>
                              <span className="font-semibold text-text-primary">{plan.title}</span>
                              <span className="ml-2 rounded bg-bg-tertiary px-1.5 py-0.5 text-[11px] text-text-secondary">
                                {t(`ai.plans.status.${plan.status}`, { defaultValue: plan.status })}{' '}
                                · v{plan.revision}
                              </span>
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5">
                              {plan.status === 'draft' && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    sharedPlanStore.confirmPlan(plan.planId, activeScope);
                                    setPlans(sharedPlanStore.list(activeScope));
                                  }}
                                  className="min-h-[40px] sm:min-h-0 rounded-lg accent-action px-2.5 py-1 font-medium"
                                >
                                  {t('ai.plans.confirmSavePlan')}
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => handlePromotePlanToSchedule(plan, 'notify')}
                                className="inline-flex min-h-[40px] sm:min-h-0 items-center gap-1 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-amber-600 dark:text-amber-300"
                              >
                                <Bell className="h-3 w-3" />
                                {t('ai.plans.setReminder')}
                              </button>
                              <button
                                type="button"
                                onClick={() => handlePromotePlanToSchedule(plan, 'run_task')}
                                className="min-h-[40px] sm:min-h-0 rounded-lg border border-border bg-bg-secondary px-2 py-1 text-text-primary hover:bg-bg-hover"
                              >
                                {t('ai.plans.addToSchedule')}
                              </button>
                              {plan.status === 'active' && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    sharedPlanStore.setStatus(plan.planId, activeScope, 'archived');
                                    setPlans(sharedPlanStore.list(activeScope));
                                  }}
                                  className="min-h-[40px] sm:min-h-0 rounded-lg border border-border px-2 py-1 text-text-secondary hover:bg-bg-hover"
                                >
                                  {t('ai.plans.archive')}
                                </button>
                              )}
                            </div>
                          </div>

                          {plan.steps.length > 0 && (
                            <ul className="space-y-1 text-text-secondary list-disc pl-4">
                              {plan.steps.map((st) => (
                                <li key={st.stepId}>
                                  {st.title} (
                                  {t(`ai.plans.stepGroup.${st.group}`, { defaultValue: st.group })}{' '}
                                  ·{' '}
                                  {t(`ai.plans.confidence.${st.confidence}`, {
                                    defaultValue: st.confidence,
                                  })}
                                  )
                                </li>
                              ))}
                            </ul>
                          )}

                          {plan.reminders.length > 0 && (
                            <div className="rounded-lg bg-bg-secondary p-2 space-y-1 text-[11px] text-text-secondary">
                              <div className="font-medium text-text-primary">
                                {t('ai.plans.linkedReminders')}
                              </div>
                              {plan.reminders.map((rem) => (
                                <div key={rem.reminderId}>
                                  [
                                  {t(`ai.plans.reminderStatus.${rem.status}`, {
                                    defaultValue: rem.status,
                                  })}
                                  ] {rem.triggerAt} — {rem.message}
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              </div>
            </div>
          )}

          {/* 4. LONG TASK CENTER VIEW */}
          {subTab === 'tasks' && (
            <div className="flex-1 overflow-y-auto px-2.5 py-3 sm:p-4">
              <div className="mx-auto max-w-4xl space-y-4 sm:space-y-5">
                <div>
                  <h2 className="text-base font-semibold">{t('ai.tabs.tasks')}</h2>
                  <p className="text-xs text-text-secondary">{t('ai.tasks.subtitle')}</p>
                </div>

                <AccountScanReviewCard
                  reviewStore={sharedAccountScanReviewStore}
                  snapshotStore={getSharedAiRuntime().snapshotStore}
                  artifacts={sharedArtifactStore}
                  scope={activeScope}
                  wikiIndex={chaldeaWikiIndex}
                  onTriggerScans={(scanScopes, options) =>
                    triggerLiveAccountScan({
                      scopes: scanScopes,
                      region: activeScope.region,
                      autoNavigate: true,
                      maxScreens: options?.maxScreens,
                      instanceId: activeInstanceId ?? undefined,
                    })
                  }
                />

                {groupedTasks.needsAttention.length === 0 &&
                groupedTasks.inProgress.length === 0 &&
                groupedTasks.finished.length === 0 ? (
                  <div className="rounded-2xl border border-dashed border-border bg-bg-secondary/50 p-8 text-center space-y-2">
                    <ListTodo className="mx-auto h-8 w-8 text-text-muted" />
                    <div className="text-sm font-medium text-text-primary">
                      {t('ai.tasks.emptyTitle')}
                    </div>
                    <p className="text-xs text-text-secondary max-w-md mx-auto">
                      {t('ai.tasks.emptyHint')}
                    </p>
                  </div>
                ) : (
                  <>
                    {groupedTasks.needsAttention.length > 0 && (
                      <section className="space-y-2.5">
                        <h3 className="text-xs font-semibold text-amber-600 dark:text-amber-300">
                          {t('ai.tasks.needsAttention', {
                            count: groupedTasks.needsAttention.length,
                          })}
                        </h3>
                        {groupedTasks.needsAttention.map(renderTaskItem)}
                      </section>
                    )}
                    {groupedTasks.inProgress.length > 0 && (
                      <section className="space-y-2.5">
                        <h3 className="text-xs font-semibold text-accent">
                          {t('ai.tasks.inProgress', { count: groupedTasks.inProgress.length })}
                        </h3>
                        {groupedTasks.inProgress.map(renderTaskItem)}
                      </section>
                    )}
                    {groupedTasks.finished.length > 0 && (
                      <section className="space-y-2.5">
                        <h3 className="text-xs font-semibold text-text-secondary">
                          {t('ai.tasks.finished', { count: groupedTasks.finished.length })}
                        </h3>
                        {groupedTasks.finished.map(renderTaskItem)}
                      </section>
                    )}
                  </>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Delete session with running independent tasks dialog */}
        <ModalDialog
          open={Boolean(deleteDialog)}
          onClose={() => setDeleteDialog(null)}
          role="alertdialog"
          ariaLabelledBy="fgaa-ai-delete-session-title"
          panelClassName="max-w-md"
        >
          {deleteDialog && (
            <div className="min-h-0 flex-1 overflow-y-auto p-5 space-y-3">
              <h3
                id="fgaa-ai-delete-session-title"
                className="text-sm font-semibold text-text-primary"
              >
                {t('ai.history.deleteDialogTitle', { count: deleteDialog.runningJobs.length })}
              </h3>
              <p className="text-xs text-text-secondary leading-relaxed">
                {t('ai.history.deleteDialogDesc')}
              </p>
              <div className="flex flex-wrap justify-end gap-2 pt-2 text-xs">
                <button
                  type="button"
                  onClick={() => setDeleteDialog(null)}
                  className="min-h-[40px] sm:min-h-0 rounded-lg border border-border bg-bg-primary px-3 py-1.5 text-text-secondary hover:bg-bg-hover"
                >
                  {t('ai.history.cancelAction')}
                </button>
                <button
                  type="button"
                  onClick={() => handleConfirmDeleteSessions(false)}
                  className="min-h-[40px] sm:min-h-0 rounded-lg accent-action px-3 py-1.5 font-medium"
                >
                  {t('ai.history.deleteKeepTasks')}
                </button>
                <button
                  type="button"
                  onClick={() => handleConfirmDeleteSessions(true)}
                  className="min-h-[40px] sm:min-h-0 rounded-lg border border-error/30 bg-error/10 px-3 py-1.5 font-medium text-error hover:bg-error/20"
                >
                  {t('ai.history.deleteAndCancelTasks')}
                </button>
              </div>
            </div>
          )}
        </ModalDialog>

        {/* Delete session(s) without running tasks confirmation */}
        <ConfirmDialog
          open={Boolean(confirmDeleteSessionIds)}
          destructive
          title={t('ai.history.deleteConfirmTitle')}
          message={
            confirmDeleteSessionIds && confirmDeleteSessionIds.length > 1
              ? t('ai.history.deleteConfirmDescBatch', { count: confirmDeleteSessionIds.length })
              : t('ai.history.deleteConfirmDescSingle')
          }
          confirmText={t('ai.history.deleteSession')}
          cancelText={t('ai.history.cancelAction')}
          onConfirm={handleConfirmDeleteSimpleSessions}
          onCancel={() => setConfirmDeleteSessionIds(null)}
        />

        {/* Mobile Recent Sessions Bottom Sheet (replaces dedicated top-level History Tab) */}
        <ModalDialog
          open={mobileHistoryOpen}
          onClose={() => setMobileHistoryOpen(false)}
          ariaLabel={t('ai.chat.mobileHistoryTitle')}
          mobileVariant="sheet"
          panelClassName="max-w-lg"
          data-testid="fgaa-ai-mobile-history-sheet"
        >
          <ModalHeader
            title={t('ai.chat.mobileHistoryTitle')}
            onClose={() => setMobileHistoryOpen(false)}
            closeLabel={t('ai.chat.cancel')}
          />
          <ModalBody className="space-y-3">
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-text-muted" />
              <input
                type="text"
                value={mobileHistoryQuery}
                onChange={(e) => setMobileHistoryQuery(e.target.value)}
                placeholder={t('ai.history.searchPlaceholder')}
                className="w-full min-h-[40px] rounded-xl border border-border bg-bg-primary py-2 pl-9 pr-8 text-xs text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              />
              {mobileHistoryQuery && (
                <button
                  type="button"
                  aria-label={t('ai.history.clearSearch')}
                  onClick={() => setMobileHistoryQuery('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-text-muted hover:bg-bg-hover"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            {mobileDrawerSessions.length === 0 ? (
              <div className="rounded-xl border border-dashed border-border p-6 text-center text-xs text-text-secondary">
                {t('ai.chat.historyDrawerEmpty')}
              </div>
            ) : (
              <div className="space-y-1">
                {mobileDrawerSessions.map((sess) => {
                  const isCurrent = activeSessionId === sess.sessionId;
                  return (
                    <button
                      key={sess.sessionId}
                      type="button"
                      onClick={() => {
                        setMobileHistoryOpen(false);
                        openChatSession(sess.sessionId);
                      }}
                      className={`flex min-h-[44px] w-full items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left text-xs transition-colors ${
                        isCurrent
                          ? 'border-accent/40 bg-accent/10 font-medium text-text-primary'
                          : 'border-border bg-bg-primary text-text-primary hover:bg-bg-hover'
                      }`}
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        {sess.pinned && <Pin className="h-3 w-3 shrink-0 text-accent" />}
                        <span className="truncate">{sess.title}</span>
                      </span>
                      <span className="shrink-0 text-[11px] text-text-muted">
                        {Object.keys(sess.nodes).length}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </ModalBody>
          <ModalFooter>
            <button
              type="button"
              onClick={() => {
                setMobileHistoryOpen(false);
                startNewChat();
              }}
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-border bg-bg-primary px-3.5 py-2 text-xs font-medium text-text-primary hover:bg-bg-hover"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{t('ai.chat.newChat')}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setMobileHistoryOpen(false);
                setSubTab('history');
              }}
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl accent-action px-4 py-2 text-xs font-semibold"
            >
              <span>{t('ai.chat.mobileHistoryManageAll')}</span>
            </button>
          </ModalFooter>
        </ModalDialog>

        {/* One-Step AI Provider Preset Picker */}
        <AiProviderPresetModal
          open={presetModalOpen}
          mode="add"
          onClose={() => setPresetModalOpen(false)}
          onSelectPreset={handleSelectOnboardingPreset}
        />

        {/* Quick Connect Step (confirm model + API key and start chatting immediately) */}
        <ModalDialog
          open={Boolean(quickConnectDraft)}
          onClose={() => {
            if (!quickConnectBusy) setQuickConnectDraft(null);
          }}
          ariaLabel={t('ai.chat.quickConnectTitle', { name: quickConnectDraft?.name ?? '' })}
          mobileVariant="sheet"
          panelClassName="max-w-md"
          data-testid="fgaa-ai-quick-connect-modal"
        >
          {quickConnectDraft && (
            <>
              <ModalHeader
                title={t('ai.chat.quickConnectTitle', { name: quickConnectDraft.name })}
                subtitle={t('ai.chat.quickConnectSubtitle')}
                onClose={() => {
                  if (!quickConnectBusy) setQuickConnectDraft(null);
                }}
                closeLabel={t('ai.chat.cancel')}
              />
              <ModalBody className="space-y-3 text-xs">
                {quickConnectError && (
                  <div
                    role="alert"
                    className="rounded-xl border border-error/30 bg-error/10 px-3 py-2 text-xs text-error"
                  >
                    {quickConnectError}
                  </div>
                )}

                <div className="space-y-1">
                  <label className="block font-medium text-text-secondary">
                    {t('ai.chat.quickConnectModel')}
                  </label>
                  <input
                    type="text"
                    value={quickConnectDraft.model}
                    onChange={(e) =>
                      setQuickConnectDraft((prev) =>
                        prev ? { ...prev, model: e.target.value } : prev,
                      )
                    }
                    className={settingsInputClass}
                  />
                </div>

                <div className="space-y-1">
                  <label className="block font-medium text-text-secondary">
                    {t('ai.chat.quickConnectApiKey')}
                  </label>
                  <input
                    type="password"
                    autoComplete="off"
                    value={quickConnectDraft.apiKey}
                    onChange={(e) =>
                      setQuickConnectDraft((prev) =>
                        prev ? { ...prev, apiKey: e.target.value } : prev,
                      )
                    }
                    placeholder={
                      quickConnectDraft.requiresApiKey
                        ? t('ai.chat.quickConnectApiKeyPlaceholder')
                        : t('ai.settings.apiKeyOptionalPlaceholder')
                    }
                    className={settingsInputClass}
                  />
                  {!quickConnectDraft.requiresApiKey && (
                    <p className="text-[11px] text-text-secondary">
                      {t('ai.chat.quickConnectLocalNoKeyHint')}
                    </p>
                  )}
                </div>

                {!quickConnectDraft.preset && (
                  <div className="space-y-1">
                    <label className="block font-medium text-text-secondary">
                      {t('ai.chat.quickConnectBaseUrl')}
                    </label>
                    <input
                      type="text"
                      value={quickConnectDraft.baseUrl}
                      onChange={(e) =>
                        setQuickConnectDraft((prev) =>
                          prev ? { ...prev, baseUrl: e.target.value } : prev,
                        )
                      }
                      className={settingsInputClass}
                    />
                  </div>
                )}
              </ModalBody>
              <ModalFooter>
                <button
                  type="button"
                  disabled={quickConnectBusy}
                  onClick={() => void handleSaveQuickConnect(true)}
                  className="inline-flex min-h-[40px] items-center rounded-xl border border-border bg-bg-primary px-3 py-2 text-xs font-medium text-text-secondary hover:bg-bg-hover hover:text-text-primary disabled:opacity-50"
                >
                  {t('ai.chat.quickConnectSaveAndSettingsBtn')}
                </button>
                <button
                  type="button"
                  disabled={quickConnectBusy}
                  onClick={() => void handleSaveQuickConnect(false)}
                  className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl accent-action px-4 py-2 text-xs font-semibold disabled:opacity-50"
                >
                  {quickConnectBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>{t('ai.chat.quickConnectSaveBtn')}</span>
                </button>
              </ModalFooter>
            </>
          )}
        </ModalDialog>

        {/* Clear finished long task confirmation */}
        <ConfirmDialog
          open={Boolean(confirmClearTask)}
          destructive
          title={t('ai.tasks.clearConfirmTitle')}
          message={t('ai.tasks.clearConfirmDesc', { title: confirmClearTask?.title ?? '' })}
          confirmText={t('ai.tasks.clear')}
          cancelText={t('ai.history.cancelAction')}
          onConfirm={handleConfirmClearTask}
          onCancel={() => setConfirmClearTask(null)}
        />
      </div>
    </AssistantRuntimeProvider>
  );
}
