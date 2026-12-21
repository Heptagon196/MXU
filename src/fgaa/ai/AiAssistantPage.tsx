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
  ListTodo,
  MessageSquare,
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
  Sparkles,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { useAppStore } from '@/stores/appStore';
import { isTauri } from '@/utils/paths';
import { SchedulePolicyEditor } from '@/components/SchedulePanel';
import { useShellNavigationStore, type AssistantSubTab } from '../shellNavigationStore';
import {
  getCachedAiHostConfig,
  getSharedAiRuntime,
  loadAiHostConfig,
  saveAiHostConfig,
  sharedChatSessionStore,
  sharedInteractionManager,
  sharedLongTaskCenter,
  sharedPlanStore,
  subscribeAiHostConfig,
} from './aiHostBridge';
import type { ChatAttachmentItem, ChatBranchNode, ChatSessionRecord } from './chatSessionStore';
import { HostInteractionCard } from './HostInteractionCard';
import { createTauriProxyTransport } from './hostProxyStream';
import type { UserInteractionAnswer } from './interactionTools';
import { generateLocalChatRecommendations, type LongTermPlanRecord } from './longTermPlanner';
import {
  ALL_GAME_REGIONS,
  formatLocalDateTimeWithSeconds,
  resolveActiveProfileScope,
  type GameRegion,
} from './profileScopeResolver';
import { SafeMarkdown } from './SafeMarkdown';
import { SkillProgressCard } from './SkillProgressCard';
import { ExternalSkillsPanel } from '../ugc/ExternalSkillsPanel';
import type { AiHostConfig, LongTaskRecord, PendingUserInteraction, SkillProgressCardModel } from './types';
import type { AgentEvent, AgentMessage } from '@earendil-works/pi-agent-core';

const ALWAYS_EXPOSED_CHAT_TOOLS = [
  'catalog.resolve',
  'catalog.effects',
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

function groupSessionsByRecency(sessions: ChatSessionRecord[]): Array<{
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
    { label: '置顶', items: pinned },
    { label: '今天', items: today },
    { label: '昨天', items: yesterday },
    { label: '近 7 天', items: week },
    { label: '更早', items: earlier },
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
  const activeSessionId = useShellNavigationStore((s) => s.activeChatSessionId);
  const setActiveSessionId = useShellNavigationStore((s) => s.setActiveChatSessionId);
  const startNewChat = useShellNavigationStore((s) => s.startNewChat);
  const openChatSession = useShellNavigationStore((s) => s.openChatSession);
  const setShellPage = useShellNavigationStore((s) => s.setPage);
  const chaldeaData = useShellNavigationStore((s) => s.chaldeaData);
  const setSettingsTargetSection = useAppStore((s) => s.setSettingsTargetSection);

  const instances = useAppStore((s) => s.instances);
  const activeInstanceId = useAppStore((s) => s.activeInstanceId);

  const [regionOverride, setRegionOverride] = useState<GameRegion | null>(null);
  const { scope: activeScope, detectedRegion } = useMemo(
    () =>
      resolveActiveProfileScope({
        instances,
        activeInstanceId,
        overrideRegion: regionOverride,
      }),
    [instances, activeInstanceId, regionOverride],
  );

  const [config, setConfig] = useState<AiHostConfig>(() => getCachedAiHostConfig());
  const [tasks, setTasks] = useState<LongTaskRecord[]>(() => sharedLongTaskCenter.listAll());
  const [plans, setPlans] = useState<LongTermPlanRecord[]>(() => sharedPlanStore.list(activeScope));
  const [pendingInteractions, setPendingInteractions] = useState<PendingUserInteraction[]>(() =>
    sharedInteractionManager.listPending(),
  );
  const [sessionVersion, setSessionVersion] = useState(0);

  // Composer & UI states
  const [input, setInput] = useState('');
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
  const [externalSkillCount, setExternalSkillCount] = useState(
    () => getSharedAiRuntime().orchestrator.catalog.listExternalPackages().length,
  );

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
    void loadAiHostConfig().then(setConfig).catch(() => {});
    const unsubCfg = subscribeAiHostConfig(setConfig);
    const unsubTasks = sharedLongTaskCenter.subscribe((all) => setTasks(all));
    const unsubSessions = sharedChatSessionStore.subscribe(() => setSessionVersion((v) => v + 1));
    const unsubInt = sharedInteractionManager.subscribe(setPendingInteractions);
    const unsubCatalog = getSharedAiRuntime().orchestrator.catalog.subscribe(() => {
      setExternalSkillCount(getSharedAiRuntime().orchestrator.catalog.listExternalPackages().length);
    });
    return () => {
      unsubCfg();
      unsubTasks();
      unsubSessions();
      unsubInt();
      unsubCatalog();
    };
  }, []);

  useEffect(() => {
    setPlans(sharedPlanStore.list(activeScope));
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
    return sharedChatSessionStore.listSessions(activeScope).slice(0, 6);
  }, [activeScope, sessionVersion]);

  const groupedTasks = useMemo(
    () => sharedLongTaskCenter.groupForCenter(activeScope),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tasks, activeScope],
  );
  const needsAttentionCount = groupedTasks.needsAttention.length;

  const totalSchedulePolicies = useMemo(
    () => instances.reduce((sum, inst) => sum + (inst.schedulePolicies?.length ?? 0), 0),
    [instances],
  );

  const recommendations = useMemo(
    () =>
      generateLocalChatRecommendations({
        scope: activeScope,
        nowIso: new Date().toISOString(),
        events: [],
        plans,
        offset: recOffset,
        maxCount: 4,
      }),
    [activeScope, plans, recOffset],
  );

  // Active provider resolution
  const activeProvider = useMemo(() => {
    if (config.providers.length === 0) return null;
    return (
      config.providers.find((p) => p.id === config.plannerModel?.providerId) ??
      config.providers[0]
    );
  }, [config]);
  const isAiReady = config.enabled && activeProvider !== null;
  const modelSupportsVision = Boolean(activeProvider?.supportsVision);

  // Auto-follow scroll when user is already at bottom
  useEffect(() => {
    if (!isAtBottom || !scrollContainerRef.current) return;
    scrollContainerRef.current.scrollTop = scrollContainerRef.current.scrollHeight;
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

  const handleQuickEnableAi = async () => {
    const next: AiHostConfig = { ...config, enabled: true };
    const saved = await saveAiHostConfig(next);
    setConfig(saved);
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
          throw new Error('文件超过 10MB 上限');
        }
        if (isImage) {
          const dataUrl = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result ?? ''));
            reader.onerror = () => reject(new Error('图片读取失败'));
            reader.readAsDataURL(file);
          });
          nextItems.push({
            id,
            name: file.name || '粘贴截图.png',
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
          name: file.name || '附件',
          mimeType: file.type || 'application/octet-stream',
          sizeBytes: file.size,
          willSendToModel: false,
          uploadStatus: 'failed',
          errorMessage: err instanceof Error ? err.message : '读取失败',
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
      } else if (node.role === 'assistant' && node.content.trim()) {
        out.push({
          role: 'assistant',
          content: [{ type: 'text', text: node.content }],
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
      const latestConfig = await loadAiHostConfig().catch(() => config);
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
          content: '浏览器预览模式不包含宿主代理，请在桌面端或 Android 客户端中发起真实 AI 请求。',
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

        // Append text attachments sent to model into prompt payload without mutating display bubble
        const sentTextAtts = (params.userNode.attachments ?? [])
          .filter((a) => a.willSendToModel && a.textContent)
          .map((a) => `\n[附件：${a.name}]\n${a.textContent}`)
          .join('');
        const fullPrompt = `${params.userNode.content}${sentTextAtts}`;

        const dataAvail = [
          `Chaldea=${chaldeaData.readyOnce || chaldeaData.phase === 'ready' ? '已就绪' : '未同步'}`,
          `联网=${typeof navigator !== 'undefined' && navigator.onLine === false ? '离线' : '在线(Bing→百度→搜狗)'}`,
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
            ? '已停止生成。'
            : res.errorMessage
              ? `请求未完成：${res.errorMessage}`
              : '已完成工具调用，未返回附加文本。');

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
        sharedChatSessionStore.updateMessage(params.sessionId, params.assistantNodeId, {
          content: `请求异常：${msg}`,
          status: 'failed',
          errorMessage: msg,
        });
      } finally {
        abortControllerRef.current = null;
        setRunningRunId(null);
        setLiveProgressCard(null);
      }
    },
    [activeScope, chaldeaData.phase, chaldeaData.readyOnce, config, t],
  );

  const handleSendText = useCallback(
    async (rawText: string) => {
      const prompt = rawText.trim();
      if (!prompt || runningRunId) return;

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
      const sentAttachments = [...attachments];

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
    [activeScope, activeSessionId, attachments, executeAssistantTurn, runningRunId, setActiveSessionId],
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
      const choiceText = [
        `[已通过宿主卡片确认：${resolved.interaction.title}]`,
        `选择：${answer.selectedOptionIds.join(', ')}`,
        answer.dataDestination ? `数据去向：${answer.dataDestination}` : '',
        answer.freeText ? `补充：${answer.freeText}` : '',
        resolved.interaction.resumeContext?.originalPrompt
          ? `请基于本次选择继续原问题：${resolved.interaction.resumeContext.originalPrompt}`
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
      setTimeout(() => setCopiedId((prev) => (prev === node.id ? null : prev)), 1600);
    } catch {
      // Ignore clipboard failures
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
    sharedChatSessionStore.deleteSessions(sessionIds);
    if (activeSessionId && sessionIds.includes(activeSessionId)) {
      setActiveSessionId(null);
    }
    setSelectedHistoryIds((prev) => prev.filter((id) => !sessionIds.includes(id)));
  };

  const handleConfirmDeleteSessions = (cancelIndependentJobs: boolean) => {
    if (!deleteDialog) return;
    if (cancelIndependentJobs) {
      for (const job of deleteDialog.runningJobs) {
        sharedLongTaskCenter.cancelTask(job.taskId, '随原会话一同取消');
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
          name: actionType === 'notify' ? `提醒：${plan.title}` : plan.title,
          enabled: true,
          weekdays: [0, 1, 2, 3, 4, 5, 6],
          times: actionType === 'notify' ? ['20:00'] : ['08:00', '20:00'],
          actionType,
          ...(actionType === 'notify'
            ? {
                notificationTitle: `养成计划提醒 · ${plan.title}`,
                notificationBody: `请检查「${plan.title}」的当前进度与素材缺口。`,
              }
            : {}),
        },
      ],
    });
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
    id: AssistantSubTab;
    label: string;
    icon: typeof MessageSquare;
    badge?: number;
  }> = [
    { id: 'chat', label: t('ai.tabs.chat', '对话'), icon: MessageSquare },
    { id: 'history', label: t('ai.tabs.history', '历史'), icon: History },
    {
      id: 'plans',
      label: t('ai.tabs.plans', '长期计划'),
      icon: CalendarClock,
      badge: totalSchedulePolicies + plans.length > 0 ? totalSchedulePolicies + plans.length : undefined,
    },
    {
      id: 'tasks',
      label: t('ai.tabs.tasks', '长任务中心'),
      icon: ListTodo,
      badge: needsAttentionCount > 0 ? needsAttentionCount : undefined,
    },
  ];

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
            {' · '}上次保存 {task.lastSavedAt ? new Date(task.lastSavedAt).toLocaleTimeString() : '-'}
          </div>
          {task.waitingReason && (
            <div className="mt-1 text-[11px] text-amber-600 dark:text-amber-300">
              等待原因：{task.waitingReason}
            </div>
          )}
          {task.nextStepHint && (
            <div className="text-[11px] text-text-secondary">下一步：{task.nextStepHint}</div>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {task.status === 'awaiting_confirmation' && (
            <button
              type="button"
              onClick={() => void getSharedAiRuntime().scheduler.confirmAndResumeJob(task.taskId)}
              className="inline-flex items-center gap-1 rounded-lg bg-accent px-2.5 py-1 text-xs font-medium text-white hover:opacity-90"
            >
              <Play className="h-3 w-3" />
              确认继续
            </button>
          )}
          {(task.status === 'running' || task.status === 'queued') && (
            <button
              type="button"
              onClick={() => sharedLongTaskCenter.requestPause(task.taskId)}
              className="inline-flex items-center gap-1 rounded-lg border border-border bg-bg-primary px-2 py-1 text-text-primary hover:bg-bg-hover"
            >
              <Pause className="h-3 w-3" />
              {t('ai.tasks.pause', '暂停')}
            </button>
          )}
          {(task.status === 'paused' || task.status === 'waiting_network' || task.status === 'failed') && (
            <button
              type="button"
              onClick={() => void getSharedAiRuntime().scheduler.confirmAndResumeJob(task.taskId)}
              className="inline-flex items-center gap-1 rounded-lg border border-border bg-bg-primary px-2 py-1 text-text-primary hover:bg-bg-hover"
            >
              <Play className="h-3 w-3" />
              {t('ai.tasks.resume', '继续')}
            </button>
          )}
          {task.sourceSessionId && sharedChatSessionStore.getSession(task.sourceSessionId) && (
            <button
              type="button"
              onClick={() => openChatSession(task.sourceSessionId!)}
              className="rounded-lg border border-border bg-bg-primary px-2 py-1 text-text-secondary hover:bg-bg-hover"
            >
              回原对话
            </button>
          )}
          {(task.status === 'completed' || task.status === 'cancelled' || task.status === 'failed') && (
            <button
              type="button"
              onClick={() => sharedLongTaskCenter.deleteTask(task.taskId)}
              className="rounded-lg border border-border bg-bg-primary px-2 py-1 text-text-secondary hover:text-error"
            >
              清理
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
        {/* PC Persistent Left Sidebar (ChatGPT/Claude/Codex style, MXU theme) */}
        {!android && (
          <aside className="flex w-60 shrink-0 flex-col border-r border-border bg-bg-secondary/60">
            <div className="p-3">
              <button
                type="button"
                id="fgaa-ai-new-chat"
                onClick={() => {
                  startNewChat();
                  setSandboxCard(null);
                }}
                className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-accent/40 bg-accent/10 px-3 py-2 text-xs font-medium text-accent hover:bg-accent/15 transition-colors"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>新建对话</span>
              </button>
            </div>

            <nav className="space-y-0.5 px-2" aria-label="AI 助手入口">
              {navItems.map((item) => {
                const Icon = item.icon;
                const active = subTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    id={`fgaa-ai-tab-${item.id}`}
                    onClick={() => setSubTab(item.id)}
                    className={`flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-xs transition-colors ${
                      active
                        ? 'bg-accent/15 font-medium text-accent'
                        : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary'
                    }`}
                  >
                    <span className="inline-flex items-center gap-2">
                      <Icon className="h-3.5 w-3.5" />
                      <span>{item.label}</span>
                    </span>
                    {item.badge !== undefined && (
                      <span
                        className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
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
              <button
                type="button"
                id="fgaa-ai-tab-skills"
                onClick={() => setSubTab('skills')}
                className={`flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-xs transition-colors ${
                  subTab === 'skills'
                    ? 'bg-accent/15 font-medium text-accent'
                    : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary'
                }`}
              >
                <span className="inline-flex items-center gap-2">
                  <Blocks className="h-3.5 w-3.5" />
                  <span>{t('ugc.skills.tabLabel', '技能库')}</span>
                </span>
                {externalSkillCount > 0 && (
                  <span className="rounded-full bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-300">
                    +{externalSkillCount}
                  </span>
                )}
              </button>
            </nav>

            {/* Recent sessions quick list */}
            <div className="mt-3 flex-1 overflow-y-auto border-t border-border/70 px-2 py-2.5">
              <div className="mb-1.5 flex items-center justify-between px-2 text-[11px] font-medium text-text-secondary">
                <span>最近会话</span>
                <button
                  type="button"
                  onClick={() => setSubTab('history')}
                  className="text-accent hover:underline"
                >
                  全部
                </button>
              </div>
              {recentSessions.length === 0 ? (
                <p className="px-2 text-[11px] text-text-muted">发送首条消息后自动保存在此处</p>
              ) : (
                <div className="space-y-0.5">
                  {recentSessions.map((sess) => {
                    const isCurrent = subTab === 'chat' && activeSessionId === sess.sessionId;
                    return (
                      <button
                        key={sess.sessionId}
                        type="button"
                        onClick={() => openChatSession(sess.sessionId)}
                        className={`flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-xs transition-colors ${
                          isCurrent
                            ? 'bg-bg-primary font-medium text-text-primary shadow-xs'
                            : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary'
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

            {/* Region & Settings footer */}
            <div className="border-t border-border p-2.5 space-y-2">
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="text-text-secondary">当前区服</span>
                <select
                  aria-label="当前区服"
                  value={activeScope.region}
                  onChange={(e) => {
                    const next = e.target.value as GameRegion;
                    setRegionOverride(next === detectedRegion ? null : next);
                  }}
                  className="rounded border border-border bg-bg-primary px-1.5 py-0.5 text-[11px] text-text-primary"
                >
                  {ALL_GAME_REGIONS.map((r) => (
                    <option key={r} value={r}>
                      {r}
                      {r === detectedRegion ? ' (默认)' : ''}
                    </option>
                  ))}
                </select>
              </div>
              <button
                type="button"
                onClick={openAiSettings}
                className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-border bg-bg-primary px-2.5 py-1.5 text-xs text-text-secondary hover:bg-bg-hover hover:text-text-primary"
              >
                <Settings className="h-3.5 w-3.5" />
                <span>AI 服务与模型设置</span>
              </button>
            </div>
          </aside>
        )}

        {/* Main workspace column */}
        <div className="flex min-w-0 flex-1 flex-col">
          {/* Android compact top bar (PC uses left sidebar) */}
          {android && (
            <div className="flex items-center justify-between gap-2 border-b border-border bg-bg-secondary px-3 py-2">
              <div className="flex items-center gap-1 overflow-x-auto">
                {navItems.map((item) => {
                  const active = subTab === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      id={`fgaa-ai-tab-${item.id}`}
                      onClick={() => setSubTab(item.id)}
                      className={`shrink-0 rounded-lg px-2.5 py-1 text-xs font-medium ${
                        active ? 'bg-accent text-white' : 'text-text-secondary hover:bg-bg-hover'
                      }`}
                    >
                      {item.label}
                      {item.badge !== undefined ? ` (${item.badge})` : ''}
                    </button>
                  );
                })}
                <button
                  type="button"
                  id="fgaa-ai-tab-skills"
                  onClick={() => setSubTab('skills')}
                  className={`shrink-0 rounded-lg px-2.5 py-1 text-xs font-medium ${
                    subTab === 'skills'
                      ? 'bg-accent text-white'
                      : 'text-text-secondary hover:bg-bg-hover'
                  }`}
                >
                  {t('ugc.skills.tabLabel', '技能库')}
                  {externalSkillCount > 0 ? ` (+${externalSkillCount})` : ''}
                </button>
              </div>
              <button
                type="button"
                onClick={startNewChat}
                title="新建对话"
                className="shrink-0 rounded-lg border border-border bg-bg-primary p-1.5 text-accent"
              >
                <Plus className="h-4 w-4" />
              </button>
            </div>
          )}

          {/* 0. EXTERNAL SKILL LIBRARY VIEW */}
          {subTab === 'skills' && <ExternalSkillsPanel />}

          {/* 1. CHAT VIEW */}
          {subTab === 'chat' && (
            <div className="flex min-h-0 flex-1">
              <div className="relative flex min-w-0 flex-1 flex-col">
                {/* Status / quick-enable banner */}
                {!isAiReady && (
                  <div className="border-b border-amber-500/30 bg-amber-500/10 px-4 py-2 text-xs text-text-primary flex flex-wrap items-center justify-between gap-2">
                    <span>
                      {activeProvider
                        ? 'AI 助手当前已关闭（已配置服务，开启后即可对话；本地定时与计划仍可用）。'
                        : t('ai.chat.noProviderHint')}
                    </span>
                    <div className="flex items-center gap-2">
                      {activeProvider && !config.enabled && (
                        <button
                          type="button"
                          onClick={handleQuickEnableAi}
                          className="rounded-lg bg-accent px-2.5 py-1 text-xs font-medium text-white"
                        >
                          立即开启
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={openAiSettings}
                        className="rounded-lg border border-border bg-bg-primary px-2.5 py-1 text-xs text-text-primary"
                      >
                        前往设置
                      </button>
                    </div>
                  </div>
                )}

                {/* Pending host interactions banner if any */}
                {pendingInteractions.length > 0 && activeThread.length === 0 && (
                  <div className="mx-auto w-full max-w-3xl px-4 pt-3">
                    <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
                      有 {pendingInteractions.length} 项待确认的数据补充/操作请求等待处理。
                    </div>
                  </div>
                )}

                {/* Centered message stream */}
                <div
                  ref={scrollContainerRef}
                  onScroll={handleScroll}
                  className="flex-1 overflow-y-auto px-4 py-4"
                >
                  <div className="mx-auto w-full max-w-3xl space-y-4 pb-6">
                    {activeThread.length === 0 ? (
                      <div className="py-10 text-center space-y-4">
                        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl border border-border bg-bg-secondary">
                          <Sparkles className="h-6 w-6 text-accent" />
                        </div>
                        <div className="space-y-1">
                          <h2 className="text-base font-semibold text-text-primary">
                            FGO 游戏助手 · {activeScope.region}
                          </h2>
                          <p className="text-xs text-text-secondary">
                            优先核对 Chaldea 实库（自动对照当前服与日服），支持配队验证、养成缺口、定时弹窗提醒与长任务断点续做。
                          </p>
                        </div>
                        {!hideRecs && recommendations.length > 0 && (
                          <div className="pt-2 space-y-2">
                            <div className="flex items-center justify-center gap-3 text-xs text-text-secondary">
                              <span>{t('ai.chat.guessYouAsk')}</span>
                              <button
                                type="button"
                                onClick={() => setRecOffset((v) => v + 1)}
                                className="inline-flex items-center gap-1 text-accent hover:underline"
                              >
                                <RefreshCw className="h-3 w-3" />
                                {t('ai.chat.refreshRecs')}
                              </button>
                              <button
                                type="button"
                                onClick={() => setHideRecs(true)}
                                className="hover:text-text-primary"
                              >
                                {t('ai.chat.dismissRecs')}
                              </button>
                            </div>
                            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 text-left">
                              {recommendations.map((rec) => (
                                <button
                                  key={rec.id}
                                  type="button"
                                  onClick={() => handleInputChange(rec.question)}
                                  className="rounded-xl border border-border bg-bg-secondary p-3 text-xs hover:border-accent/50 hover:bg-bg-hover transition-colors"
                                >
                                  <div className="font-medium text-text-primary">{rec.question}</div>
                                  <div className="mt-1 text-[11px] text-text-secondary">{rec.reason}</div>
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
                              className={`max-w-[92%] sm:max-w-[85%] rounded-2xl px-4 py-3 text-sm ${
                                node.role === 'user'
                                  ? 'bg-accent text-white'
                                  : 'w-full border border-border bg-bg-secondary text-text-primary'
                              }`}
                            >
                              {isEditing ? (
                                <div className="space-y-2">
                                  <textarea
                                    rows={3}
                                    value={editDraft}
                                    onChange={(e) => setEditDraft(e.target.value)}
                                    className="w-full rounded-lg border border-white/30 bg-black/15 p-2 text-xs text-white focus:outline-none"
                                  />
                                  <div className="flex justify-end gap-1.5 text-xs">
                                    <button
                                      type="button"
                                      onClick={() => setEditingMsgId(null)}
                                      className="rounded-lg bg-white/15 px-2.5 py-1"
                                    >
                                      取消
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => void handleEditAndBranch(node.id)}
                                      className="rounded-lg bg-white px-2.5 py-1 font-medium text-accent"
                                    >
                                      保存并分支重问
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
                                            onClick={() => setSandboxCard(cardToRender)}
                                            className="text-[11px] text-accent hover:underline"
                                          >
                                            {android ? '全屏查看过程与依据' : '在右侧沙盒栏展开详情'}
                                          </button>
                                        </div>
                                      )}

                                      {node.status === 'streaming' && !node.content ? (
                                        <div className="text-xs text-text-secondary">
                                          正在思考并调用工具…
                                        </div>
                                      ) : (
                                        <SafeMarkdown content={node.content} />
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
                                          <span>回复已中断</span>
                                          <button
                                            type="button"
                                            onClick={() => void handleRegenerate(node.id)}
                                            className="font-medium underline"
                                          >
                                            继续生成
                                          </button>
                                        </div>
                                      )}
                                    </div>
                                  )}

                                  {/* Attachments preview on user message */}
                                  {node.attachments && node.attachments.length > 0 && (
                                    <div className="mt-2 flex flex-wrap gap-1.5">
                                      {node.attachments.map((att) => (
                                        <span
                                          key={att.id}
                                          className="inline-flex items-center gap-1 rounded bg-black/15 px-2 py-0.5 text-[11px]"
                                        >
                                          <Paperclip className="h-3 w-3" />
                                          {att.name}
                                        </span>
                                      ))}
                                    </div>
                                  )}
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
                                      disabled={branchIndex === 0}
                                      onClick={() =>
                                        activeSessionId &&
                                        sharedChatSessionStore.switchBranch(
                                          activeSessionId,
                                          node.parentId,
                                          siblingIds[branchIndex - 1],
                                        )
                                      }
                                      className="disabled:opacity-35"
                                    >
                                      <ChevronLeft className="h-3 w-3" />
                                    </button>
                                    <span>
                                      {branchIndex + 1}/{branchCount}
                                    </span>
                                    <button
                                      type="button"
                                      disabled={branchIndex >= branchCount - 1}
                                      onClick={() =>
                                        activeSessionId &&
                                        sharedChatSessionStore.switchBranch(
                                          activeSessionId,
                                          node.parentId,
                                          siblingIds[branchIndex + 1],
                                        )
                                      }
                                      className="disabled:opacity-35"
                                    >
                                      <ChevronRight className="h-3 w-3" />
                                    </button>
                                  </span>
                                )}

                                <button
                                  type="button"
                                  onClick={() => void handleCopyMessage(node)}
                                  className="inline-flex items-center gap-0.5 hover:text-text-primary"
                                  title="复制"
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
                                    title="编辑并分支重问"
                                  >
                                    <Edit3 className="h-3 w-3" />
                                  </button>
                                )}

                                {node.role === 'assistant' && !runningRunId && (
                                  <button
                                    type="button"
                                    onClick={() => void handleRegenerate(node.id)}
                                    className="inline-flex items-center gap-0.5 hover:text-text-primary"
                                    title="重新生成（不重放已完成写操作）"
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
                    <span>返回底部</span>
                  </button>
                )}

                {/* Floating multi-line composer with IME protection & attachments */}
                <div className="border-t border-border bg-bg-primary/95 px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
                  <div className="mx-auto w-full max-w-3xl space-y-2">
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
                              <div className="text-[10px] text-text-secondary">
                                {att.uploadStatus === 'failed'
                                  ? att.errorMessage
                                  : att.willSendToModel
                                    ? '将发送给模型'
                                    : '当前模型不支持图像（仅本地保留）'}
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={() =>
                                setAttachments((prev) => prev.filter((x) => x.id !== att.id))
                              }
                              className="text-text-muted hover:text-text-primary"
                            >
                              <X className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        ))}
                      </div>
                    )}

                    <div className="flex items-end gap-2 rounded-2xl border border-border bg-bg-secondary p-2 focus-within:border-accent">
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
                        title="添加附件或截图"
                        className="shrink-0 rounded-xl p-2 text-text-secondary hover:bg-bg-hover hover:text-text-primary"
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
                          android
                            ? '提问、查活动或设置定时提醒…'
                            : '提问、查从者/活动、设提醒或贴入攻略（Enter 发送，Shift+Enter 换行）…'
                        }
                        className="max-h-44 min-h-[36px] flex-1 resize-none bg-transparent py-1.5 text-sm text-text-primary placeholder:text-text-muted focus:outline-none"
                      />

                      {runningRunId ? (
                        <button
                          type="button"
                          onClick={handleStop}
                          className="inline-flex shrink-0 items-center gap-1 rounded-xl bg-red-500 px-3 py-2 text-xs font-medium text-white hover:opacity-90"
                        >
                          <Square className="h-3.5 w-3.5" />
                          <span>{t('ai.chat.stop')}</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={!input.trim()}
                          onClick={() => void handleSendText(input)}
                          className="inline-flex shrink-0 items-center gap-1 rounded-xl bg-accent px-3 py-2 text-xs font-medium text-white hover:opacity-90 disabled:opacity-45"
                        >
                          <Send className="h-3.5 w-3.5" />
                          <span>{t('ai.chat.send')}</span>
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              </div>

              {/* PC right-side sandbox / details drawer OR Android fullscreen overlay */}
              {sandboxCard && (
                <div
                  className={
                    android
                      ? 'fixed inset-0 z-40 flex flex-col bg-bg-primary p-4'
                      : 'w-80 shrink-0 border-l border-border bg-bg-secondary/60 p-3 overflow-y-auto'
                  }
                >
                  <div className="mb-3 flex items-center justify-between">
                    <h3 className="text-xs font-semibold text-text-primary">过程、来源与沙盒预览</h3>
                    <button
                      type="button"
                      onClick={() => setSandboxCard(null)}
                      className="rounded-lg p-1 text-text-secondary hover:bg-bg-hover"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                  <SkillProgressCard card={{ ...sandboxCard, expanded: true }} />
                </div>
              )}
            </div>
          )}

          {/* 2. HISTORY VIEW */}
          {subTab === 'history' && (
            <div className="flex-1 overflow-y-auto p-4">
              <div className="mx-auto max-w-3xl space-y-4">
                <div className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="text-base font-semibold">历史对话</h2>
                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setShowArchived((v) => !v)}
                        className={`rounded-lg border px-2.5 py-1 text-xs whitespace-nowrap ${
                          showArchived
                            ? 'border-accent bg-accent/10 text-accent'
                            : 'border-border bg-bg-secondary text-text-secondary'
                        }`}
                      >
                        {showArchived ? '隐藏已归档' : '显示已归档'}
                      </button>
                      {selectedHistoryIds.length > 0 && (
                        <button
                          type="button"
                          onClick={() => handleRequestDeleteSessions(selectedHistoryIds)}
                          className="inline-flex items-center gap-1 rounded-lg bg-red-500 px-2.5 py-1 text-xs font-medium text-white whitespace-nowrap"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          删除所选 ({selectedHistoryIds.length})
                        </button>
                      )}
                    </div>
                  </div>
                  <p className="text-xs text-text-secondary">
                    按档案与区服隔离（{activeScope.region}），支持检索、置顶、归档、批量删除与导出。
                  </p>
                </div>

                <div className="relative">
                  <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-text-muted" />
                  <input
                    type="text"
                    value={historyQuery}
                    onChange={(e) => setHistoryQuery(e.target.value)}
                    placeholder="搜索对话标题或正文内容…"
                    className={`w-full rounded-xl border border-border bg-bg-secondary py-2 pl-9 text-xs text-text-primary focus:border-accent focus:outline-none ${
                      historyQuery ? 'pr-8' : 'pr-3'
                    }`}
                  />
                  {historyQuery && (
                    <button
                      type="button"
                      aria-label="清除搜索"
                      onClick={() => setHistoryQuery('')}
                      className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-text-muted hover:bg-bg-hover hover:text-text-primary"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>

                {scopedSessions.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-border p-8 text-center text-xs text-text-secondary">
                    暂无匹配的对话记录。发起新对话并发送消息后将自动保存在此。
                  </div>
                ) : (
                  <div className="space-y-4">
                    {groupSessionsByRecency(scopedSessions).map((group) => (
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
                                <input
                                  type="checkbox"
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
                                      value={renameDraft}
                                      onChange={(e) => setRenameDraft(e.target.value)}
                                      className="flex-1 rounded border border-accent bg-bg-primary px-2 py-1 text-xs"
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
                                      className="rounded bg-accent px-2 py-1 text-white"
                                    >
                                      保存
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
                                        <span className="rounded bg-bg-tertiary px-1 text-[10px] text-text-secondary">
                                          已归档
                                        </span>
                                      )}
                                      <span className="truncate">{sess.title}</span>
                                    </div>
                                    <div className="text-[11px] text-text-muted">
                                      {Object.keys(sess.nodes).length} 条消息 · 更新于{' '}
                                      {new Date(sess.updatedAt).toLocaleString()}
                                    </div>
                                  </button>
                                )}
                              </div>

                              <div className="flex items-center gap-1 shrink-0">
                                <button
                                  type="button"
                                  title="重命名"
                                  onClick={() => {
                                    setRenamingSessionId(sess.sessionId);
                                    setRenameDraft(sess.title);
                                  }}
                                  className="rounded p-1.5 text-text-secondary hover:bg-bg-hover"
                                >
                                  <Pencil className="h-3.5 w-3.5" />
                                </button>
                                <button
                                  type="button"
                                  title={sess.pinned ? '取消置顶' : '置顶'}
                                  onClick={() => sharedChatSessionStore.togglePin(sess.sessionId)}
                                  className="rounded p-1.5 text-text-secondary hover:bg-bg-hover"
                                >
                                  <Pin className={`h-3.5 w-3.5 ${sess.pinned ? 'text-accent' : ''}`} />
                                </button>
                                <button
                                  type="button"
                                  title={sess.archived ? '取消归档' : '归档'}
                                  onClick={() =>
                                    sharedChatSessionStore.setArchived(sess.sessionId, !sess.archived)
                                  }
                                  className="rounded p-1.5 text-text-secondary hover:bg-bg-hover"
                                >
                                  <Archive className="h-3.5 w-3.5" />
                                </button>
                                <button
                                  type="button"
                                  title="脱敏导出 Markdown"
                                  onClick={() => handleExportSession(sess.sessionId)}
                                  className="rounded p-1.5 text-text-secondary hover:bg-bg-hover"
                                >
                                  <Download className="h-3.5 w-3.5" />
                                </button>
                                <button
                                  type="button"
                                  title="删除会话"
                                  onClick={() => handleRequestDeleteSessions([sess.sessionId])}
                                  className="rounded p-1.5 text-text-secondary hover:text-error"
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
            <div className="flex-1 overflow-y-auto p-4">
              <div className="mx-auto max-w-3xl space-y-5">
                <section className="rounded-2xl border border-border bg-bg-secondary p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h2 className="text-sm font-semibold text-text-primary">
                        定时策略与弹窗提醒
                      </h2>
                      <p className="text-xs text-text-secondary">
                        支持「执行新任务」与「定时弹窗通知」两种模式；AI 助手可直接帮您设置单次或周期提醒。
                      </p>
                    </div>
                    {instances.length > 1 && (
                      <select
                        value={scheduleInstanceId}
                        onChange={(e) => setScheduleInstanceId(e.target.value)}
                        className="rounded-lg border border-border bg-bg-primary px-2 py-1 text-xs"
                      >
                        {instances.map((inst) => (
                          <option key={inst.id} value={inst.id}>
                            {inst.name}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                  {scheduleInstanceId ? (
                    <SchedulePolicyEditor instanceId={scheduleInstanceId} />
                  ) : (
                    <p className="text-xs text-text-muted">暂无可用实例。</p>
                  )}
                </section>

                <section className="rounded-2xl border border-border bg-bg-secondary p-4 space-y-3">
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
                              <span className="ml-2 rounded bg-bg-tertiary px-1.5 py-0.5 text-[10px] text-text-secondary">
                                {plan.status} · v{plan.revision}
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
                                  className="rounded-lg bg-accent px-2.5 py-1 text-white"
                                >
                                  确认保存计划
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => handlePromotePlanToSchedule(plan, 'notify')}
                                className="inline-flex items-center gap-1 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-amber-600 dark:text-amber-300"
                              >
                                <Bell className="h-3 w-3" />
                                设为弹窗提醒
                              </button>
                              <button
                                type="button"
                                onClick={() => handlePromotePlanToSchedule(plan, 'run_task')}
                                className="rounded-lg border border-border bg-bg-secondary px-2 py-1 text-text-primary"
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
                                  className="rounded-lg border border-border px-2 py-1 text-text-secondary"
                                >
                                  归档
                                </button>
                              )}
                            </div>
                          </div>

                          {plan.steps.length > 0 && (
                            <ul className="space-y-1 text-text-secondary list-disc pl-4">
                              {plan.steps.map((st) => (
                                <li key={st.stepId}>
                                  {st.title}（{st.group} · {st.confidence}）
                                </li>
                              ))}
                            </ul>
                          )}

                          {plan.reminders.length > 0 && (
                            <div className="rounded-lg bg-bg-secondary p-2 space-y-1 text-[11px] text-text-secondary">
                              <div className="font-medium text-text-primary">已关联提醒：</div>
                              {plan.reminders.map((rem) => (
                                <div key={rem.reminderId}>
                                  [{rem.status}] {rem.triggerAt} — {rem.message}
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
            <div className="flex-1 overflow-y-auto p-4">
              <div className="mx-auto max-w-3xl space-y-5">
                <div>
                  <h2 className="text-base font-semibold">长任务中心</h2>
                  <p className="text-xs text-text-secondary">
                    仅展示支持独立调度与断点续做的后台长作业，普通问答不会出现在此。
                  </p>
                </div>

                {groupedTasks.needsAttention.length === 0 &&
                groupedTasks.inProgress.length === 0 &&
                groupedTasks.finished.length === 0 ? (
                  <div className="rounded-2xl border border-dashed border-border bg-bg-secondary/50 p-8 text-center space-y-2">
                    <ListTodo className="mx-auto h-8 w-8 text-text-muted" />
                    <div className="text-sm font-medium text-text-primary">当前档案暂无长任务</div>
                    <p className="text-xs text-text-secondary max-w-md mx-auto">
                      当您发起「扫描仓库与练度」「批量验证候选队伍」「多阶段下载/重算」等可断点续做的工作时，任务会在此持久化展示并支持重启自动恢复。
                    </p>
                  </div>
                ) : (
                  <>
                    {groupedTasks.needsAttention.length > 0 && (
                      <section className="space-y-2.5">
                        <h3 className="text-xs font-semibold text-amber-600 dark:text-amber-300">
                          需要处理 ({groupedTasks.needsAttention.length})
                        </h3>
                        {groupedTasks.needsAttention.map(renderTaskItem)}
                      </section>
                    )}
                    {groupedTasks.inProgress.length > 0 && (
                      <section className="space-y-2.5">
                        <h3 className="text-xs font-semibold text-accent">
                          进行中 ({groupedTasks.inProgress.length})
                        </h3>
                        {groupedTasks.inProgress.map(renderTaskItem)}
                      </section>
                    )}
                    {groupedTasks.finished.length > 0 && (
                      <section className="space-y-2.5">
                        <h3 className="text-xs font-semibold text-text-secondary">
                          已结束 ({groupedTasks.finished.length})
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
        {deleteDialog && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
            <div className="w-full max-w-md rounded-2xl border border-border bg-bg-primary p-5 shadow-xl space-y-3">
              <h3 className="text-sm font-semibold text-text-primary">
                所选会话包含 {deleteDialog.runningJobs.length} 个独立运行中的长任务
              </h3>
              <p className="text-xs text-text-secondary leading-relaxed">
                删除历史对话不会隐式取消独立长任务。请选择保留后台任务（完成后仍可在长任务中心打开成果），或明确一并取消。
              </p>
              <div className="flex flex-wrap justify-end gap-2 pt-2 text-xs">
                <button
                  type="button"
                  onClick={() => setDeleteDialog(null)}
                  className="rounded-lg border border-border px-3 py-1.5 text-text-secondary"
                >
                  取消操作
                </button>
                <button
                  type="button"
                  onClick={() => handleConfirmDeleteSessions(false)}
                  className="rounded-lg bg-accent px-3 py-1.5 font-medium text-white"
                >
                  仅删会话（保留独立任务）
                </button>
                <button
                  type="button"
                  onClick={() => handleConfirmDeleteSessions(true)}
                  className="rounded-lg bg-red-500 px-3 py-1.5 font-medium text-white"
                >
                  删会话并取消任务
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </AssistantRuntimeProvider>
  );
}
