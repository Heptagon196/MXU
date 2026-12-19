import { useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import {
  MessageSquare,
  CalendarClock,
  ListTodo,
  Send,
  Square,
  RefreshCw,
  EyeOff,
  Clock,
  Sparkles,
  Settings,
} from 'lucide-react';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { isTauri } from '@/utils/paths';
import { useAppStore } from '@/stores/appStore';
import { SchedulePolicyEditor } from '@/components/SchedulePanel';
import { useShellNavigationStore } from '../shellNavigationStore';
import {
  getCachedAiHostConfig,
  getSharedAiRuntime,
  loadAiHostConfig,
  saveAiHostConfig,
  sharedLongTaskCenter,
  sharedPlanStore,
  subscribeAiHostConfig,
} from './aiHostBridge';
import { createTauriProxyTransport } from './hostProxyStream';
import {
  generateLocalChatRecommendations,
  type LongTermPlanRecord,
} from './longTermPlanner';
import { SkillProgressCard } from './SkillProgressCard';
import { ALL_GAME_REGIONS, resolveActiveProfileScope } from './profileScopeResolver';
import type { AiHostConfig, AiRegion, LongTaskRecord } from './types';

interface ChatMessageItem {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  taskId?: string;
  isError?: boolean;
}

const DEFAULT_CHAT_GRANTED_TOOLS = [
  'skills.find',
  'skills.open',
  'schedule.list',
  'schedule.upsert',
  'schedule.toggle',
  'schedule.delete',
  'plans.list',
  'plans.read',
  'plans.draft',
  'plans.conflicts',
  'plans.recalculate',
  'reminders.preview',
  'sources.search',
  'calendar.search',
  'quest.inspect',
  'web.search',
  'web.read',
  'web.find',
  'browser',
  'growth.cost',
  'inventory.allocate',
  'events.exchange',
  'materials.sources',
  'farm.optimize',
  'farm.compare',
  'memory.read',
  'account.read',
  'battle.validate',
  'battle.draft',
  'battle.patch',
  'battle.optimize',
] as const;

export function AiAssistantPage() {
  const { t } = useTranslation('fgaa');
  const currentShellPage = useShellNavigationStore((s) => s.page);
  const setShellPage = useShellNavigationStore((s) => s.setPage);
  const subTab = useShellNavigationStore((s) => s.assistantSubTab);
  const setSubTab = useShellNavigationStore((s) => s.setAssistantSubTab);
  const instances = useAppStore((s) => s.instances);
  const activeInstanceId = useAppStore((s) => s.activeInstanceId);
  const updateInstance = useAppStore((s) => s.updateInstance);
  const setSettingsTargetSection = useAppStore((s) => s.setSettingsTargetSection);

  const [regionOverride, setRegionOverride] = useState<AiRegion | null>(null);
  const { scope: activeScope, detectedRegion } = useMemo(
    () =>
      resolveActiveProfileScope({
        instances,
        activeInstanceId,
        overrideRegion: regionOverride,
      }),
    [instances, activeInstanceId, regionOverride],
  );

  const [selectedScheduleInstanceId, setSelectedScheduleInstanceId] = useState<string>('');
  const [config, setConfig] = useState<AiHostConfig>(() => getCachedAiHostConfig());
  const [tasks, setTasks] = useState<LongTaskRecord[]>(() => sharedLongTaskCenter.listAll());
  const [plans, setPlans] = useState<LongTermPlanRecord[]>(() => sharedPlanStore.list(activeScope));
  const [messages, setMessages] = useState<ChatMessageItem[]>([]);
  const [input, setInput] = useState('');
  const [runningTaskId, setRunningTaskId] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [recOffset, setRecOffset] = useState(0);
  const [hideRecs, setHideRecs] = useState(false);
  const abortControllerRef = useRef<AbortController | null>(null);
  const agentHistoryRef = useRef<AgentMessage[]>([]);

  const scheduleInstanceId =
    selectedScheduleInstanceId && instances.some((i) => i.id === selectedScheduleInstanceId)
      ? selectedScheduleInstanceId
      : activeInstanceId || instances[0]?.id || '';

  const totalSchedulePolicies = useMemo(
    () => instances.reduce((sum, inst) => sum + (inst.schedulePolicies?.length ?? 0), 0),
    [instances],
  );

  // Subscribe to config updates from Settings AND reload whenever entering the Assistant page.
  useEffect(() => {
    const unsubConfig = subscribeAiHostConfig(setConfig);
    const unsubTasks = sharedLongTaskCenter.subscribe(setTasks);
    void loadAiHostConfig().then(setConfig).catch(() => {});
    return () => {
      unsubConfig();
      unsubTasks();
    };
  }, []);

  useEffect(() => {
    if (currentShellPage === 'assistant') {
      void loadAiHostConfig().then(setConfig).catch(() => {});
      setPlans(sharedPlanStore.list(activeScope));
    }
  }, [currentShellPage, activeScope]);

  useEffect(() => {
    setPlans(sharedPlanStore.list(activeScope));
    setRecOffset(0);
  }, [activeScope.profileId, activeScope.region]);

  const activeProvider = useMemo(() => {
    if (config.providers.length === 0) return null;
    if (config.plannerModel?.providerId) {
      return (
        config.providers.find((p) => p.id === config.plannerModel?.providerId) ?? config.providers[0]
      );
    }
    return config.providers[0];
  }, [config]);

  const activeModelName = config.plannerModel?.model?.trim() || activeProvider?.model || '';
  const hasProvider = config.providers.length > 0;
  const aiReady = config.enabled && hasProvider;

  // Zero-LLM local recommendations generated synchronously from local plans & schedule state.
  const recommendations = useMemo(
    () =>
      hideRecs
        ? []
        : generateLocalChatRecommendations({
            scope: activeScope,
            nowIso: new Date().toISOString(),
            events: [],
            plans,
            maxCount: 4,
            offset: recOffset,
          }),
    [hideRecs, activeScope, plans, recOffset],
  );

  const openAiSettings = () => {
    setSettingsTargetSection('fgaa-ai');
    setShellPage('settings');
  };

  const handleQuickEnableAi = async () => {
    try {
      const saved = await saveAiHostConfig({ ...config, enabled: true });
      setConfig(saved);
    } catch {
      openAiSettings();
    }
  };

  const handleStop = () => {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    if (runningTaskId) {
      sharedLongTaskCenter.cancelTask(runningTaskId);
    }
    setSending(false);
    setRunningTaskId(null);
  };

  const handleSend = async () => {
    const trimmed = input.trim();
    if (!trimmed || sending) return;

    // Fetch latest persisted config right before sending so Settings changes are never stale.
    let currentConfig = config;
    try {
      currentConfig = await loadAiHostConfig();
      setConfig(currentConfig);
    } catch {
      // Keep last known config
    }

    const userMsgId = `u_${Date.now()}`;
    setMessages((prev) => [...prev, { id: userMsgId, role: 'user', text: trimmed }]);
    setInput('');

    if (currentConfig.providers.length === 0) {
      setMessages((prev) => [
        ...prev,
        {
          id: `a_${Date.now() + 1}`,
          role: 'assistant',
          text: t('ai.chat.noProviderHint'),
        },
      ]);
      return;
    }

    if (!currentConfig.enabled) {
      setMessages((prev) => [
        ...prev,
        {
          id: `a_${Date.now() + 1}`,
          role: 'assistant',
          text: '已检测到配置好的 AI 服务，但「启用 AI 助手」开关处于关闭状态。请前往「设置 → AI 助手」开启后重试。',
        },
      ]);
      return;
    }

    if (!isTauri()) {
      setMessages((prev) => [
        ...prev,
        {
          id: `a_${Date.now() + 1}`,
          role: 'assistant',
          text: '当前为浏览器预览环境，无宿主代理连接。请在 Android 或桌面客户端中发送消息以调用真实模型接口。',
        },
      ]);
      return;
    }

    const assistantMsgId = `a_${Date.now() + 1}`;
    const controller = new AbortController();
    abortControllerRef.current = controller;
    setSending(true);
    setMessages((prev) => [
      ...prev,
      { id: assistantMsgId, role: 'assistant', text: '正在思考并调用模型…' },
    ]);

    try {
      const runtime = getSharedAiRuntime();
      const transport = createTauriProxyTransport(invoke);
      const result = await runtime.orchestrator.run({
        prompt: trimmed,
        scope: activeScope,
        sessionScope: 'chat',
        config: currentConfig,
        allowNetworkPublicRead: true,
        transportForProvider: () => transport,
        grantedTools: DEFAULT_CHAT_GRANTED_TOOLS,
        alwaysExposedTools: ['schedule.list', 'plans.list'],
        initialMessages: agentHistoryRef.current,
        taskTitle: trimmed.slice(0, 40),
        signal: controller.signal,
      });

      setRunningTaskId(result.taskId);
      setPlans(sharedPlanStore.list(activeScope));

      if (result.status === 'completed' || result.status === 'incomplete') {
        const replyText = result.finalText?.trim() || '已完成处理（模型未返回正文）。';
        agentHistoryRef.current = [
          ...agentHistoryRef.current,
          { role: 'user', content: trimmed, timestamp: Date.now() },
          {
            role: 'assistant',
            content: [{ type: 'text', text: replyText }],
            api: 'openai-completions',
            provider: activeProvider?.id ?? 'default',
            model: activeModelName || 'unknown',
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: 'stop',
            timestamp: Date.now(),
          },
        ];
        setMessages((prev) =>
          prev.map((m) =>
            m.id === assistantMsgId ? { ...m, text: replyText, taskId: result.taskId } : m,
          ),
        );
      } else if (result.status === 'cancelled') {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === assistantMsgId ? { ...m, text: '已停止本次回复。', taskId: result.taskId } : m,
          ),
        );
      } else {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === assistantMsgId
              ? {
                  ...m,
                  text: `调用失败：${result.errorMessage || result.status}`,
                  taskId: result.taskId,
                  isError: true,
                }
              : m,
          ),
        );
      }
    } catch (err) {
      const errText = err instanceof Error ? err.message : String(err);
      setMessages((prev) =>
        prev.map((m) =>
          m.id === assistantMsgId
            ? { ...m, text: `调用异常：${errText}`, isError: true }
            : m,
        ),
      );
    } finally {
      abortControllerRef.current = null;
      setSending(false);
      setRunningTaskId(null);
    }
  };

  const handlePromotePlanToSchedule = (plan: LongTermPlanRecord) => {
    if (!scheduleInstanceId) return;
    const inst = instances.find((i) => i.id === scheduleInstanceId);
    if (!inst) return;
    const existing = inst.schedulePolicies ?? [];
    updateInstance(scheduleInstanceId, {
      schedulePolicies: [
        ...existing,
        {
          id: `plan_${Date.now().toString(36)}`,
          name: plan.title,
          enabled: true,
          weekdays: [0, 1, 2, 3, 4, 5, 6],
          times: ['08:00', '20:00'],
        },
      ],
    });
  };

  const scheduleBadgeCount = totalSchedulePolicies + plans.length;

  return (
    <div className="flex h-full min-h-0 flex-col bg-bg-primary text-text-primary">
      <div className="flex items-center gap-1 overflow-x-auto border-b border-border bg-bg-secondary px-2.5 py-2">
        {(
          [
            { id: 'chat', icon: MessageSquare, label: t('ai.tabs.chat') },
            { id: 'plans', icon: CalendarClock, label: t('ai.tabs.plans') },
            { id: 'tasks', icon: ListTodo, label: t('ai.tabs.tasks') },
          ] as const
        ).map(({ id, icon: Icon, label }) => (
          <button
            key={id}
            id={`fgaa-ai-tab-${id}`}
            type="button"
            onClick={() => {
              setSubTab(id);
              if (id === 'plans') setPlans(sharedPlanStore.list(activeScope));
            }}
            className={`inline-flex shrink-0 whitespace-nowrap items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs sm:text-sm transition-colors ${
              subTab === id
                ? 'bg-accent/15 text-accent font-medium'
                : 'text-text-secondary hover:bg-bg-tertiary'
            }`}
          >
            <Icon className="h-3.5 w-3.5 sm:h-4 sm:w-4 shrink-0" />
            <span>{label}</span>
            {id === 'tasks' && tasks.length > 0 && (
              <span className="rounded-full bg-bg-tertiary px-1.5 text-[11px]">{tasks.length}</span>
            )}
            {id === 'plans' && scheduleBadgeCount > 0 && (
              <span className="rounded-full bg-bg-tertiary px-1.5 text-[11px]">
                {scheduleBadgeCount}
              </span>
            )}
          </button>
        ))}
        <div className="ml-auto flex shrink-0 items-center gap-1 text-xs text-text-secondary pl-1">
          <span className="hidden sm:inline whitespace-nowrap">区服</span>
          <select
            aria-label="当前区服"
            value={regionOverride ?? ''}
            onChange={(e) => {
              const v = e.target.value;
              setRegionOverride(v ? (v as AiRegion) : null);
            }}
            className="rounded-lg border border-border bg-bg-primary px-2 py-1 text-xs text-text-primary"
          >
            <option value="">{detectedRegion}</option>
            {ALL_GAME_REGIONS.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
        </div>
      </div>

      {subTab === 'chat' && (
        <div className="flex flex-1 min-h-0 flex-col">
          <div className="flex-1 overflow-y-auto p-4 space-y-3">
            {messages.length === 0 &&
              (aiReady && activeProvider ? (
                <div className="rounded-2xl border border-border bg-bg-secondary p-4 space-y-2">
                  <div className="flex items-center gap-2.5">
                    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-accent/12 text-accent">
                      <Sparkles className="h-4 w-4" />
                    </span>
                    <div className="min-w-0">
                      <div className="truncate text-sm font-semibold text-text-primary">
                        AI 助手已就绪
                      </div>
                      <div className="truncate text-xs text-text-secondary">
                        {activeProvider.name} · {activeModelName}
                      </div>
                    </div>
                  </div>
                  <p className="text-xs leading-relaxed text-text-secondary">
                    可以直接咨询攻略、验证打法、管理「定时」执行策略或规划周期刷本。
                  </p>
                </div>
              ) : (
                <div className="rounded-2xl border border-border bg-bg-secondary p-4 space-y-3">
                  <div className="flex items-start gap-2.5">
                    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-accent/12 text-accent">
                      <Sparkles className="h-4 w-4" />
                    </span>
                    <p className="text-sm leading-relaxed text-text-secondary">
                      {hasProvider && !config.enabled
                        ? '已配置 AI 服务，但尚未打开「启用 AI 助手」开关。'
                        : t('ai.chat.noProviderHint')}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {hasProvider && !config.enabled && (
                      <button
                        type="button"
                        onClick={() => void handleQuickEnableAi()}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-accent px-3.5 py-2 text-xs font-medium text-white hover:opacity-90"
                      >
                        <Sparkles className="h-3.5 w-3.5" />
                        <span>立即启用 AI 助手</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={openAiSettings}
                      className={
                        hasProvider && !config.enabled
                          ? 'inline-flex items-center gap-1.5 rounded-xl border border-border bg-bg-primary px-3.5 py-2 text-xs font-medium text-text-primary hover:bg-bg-hover'
                          : 'inline-flex items-center gap-1.5 rounded-xl bg-accent px-3.5 py-2 text-xs font-medium text-white hover:opacity-90'
                      }
                    >
                      <Settings className="h-3.5 w-3.5" />
                      <span>前往 AI 助手设置</span>
                    </button>
                  </div>
                </div>
              ))}
            {messages.map((msg) => {
              const linkedTask = msg.taskId
                ? tasks.find((tItem) => tItem.taskId === msg.taskId)
                : undefined;
              return (
                <div
                  key={msg.id}
                  className={
                    msg.role === 'user'
                      ? 'ml-auto max-w-[82%] rounded-2xl bg-accent/15 px-3.5 py-2.5 text-sm'
                      : 'mr-auto max-w-[92%] space-y-2'
                  }
                >
                  {linkedTask && (
                    <SkillProgressCard
                      card={linkedTask.progressCard}
                      onStop={(id) => sharedLongTaskCenter.cancelTask(id)}
                    />
                  )}
                  {msg.text && (
                    <p
                      className={`text-sm whitespace-pre-wrap rounded-2xl ${
                        msg.role === 'assistant'
                          ? msg.isError
                            ? 'border border-error/30 bg-error/10 px-3.5 py-2.5 text-error'
                            : 'border border-border bg-bg-secondary px-3.5 py-2.5 text-text-primary'
                          : ''
                      }`}
                    >
                      {msg.text}
                    </p>
                  )}
                </div>
              );
            })}
          </div>

          {recommendations.length > 0 && (
            <div className="border-t border-border bg-bg-secondary/70 px-3 py-2 space-y-1.5">
              <div className="flex items-center justify-between text-xs text-text-secondary">
                <span>{t('ai.chat.guessYouAsk')}</span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setRecOffset((v) => v + 1)}
                    className="inline-flex items-center gap-1 hover:text-text-primary"
                  >
                    <RefreshCw className="h-3 w-3" />
                    <span>{t('ai.chat.refreshRecs')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setHideRecs(true)}
                    className="inline-flex items-center gap-1 hover:text-text-primary"
                  >
                    <EyeOff className="h-3 w-3" />
                    <span>{t('ai.chat.dismissRecs')}</span>
                  </button>
                </div>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {recommendations.map((rec) => (
                  <button
                    key={rec.id}
                    type="button"
                    title={rec.reason}
                    onClick={() => setInput(rec.question)}
                    className="rounded-full border border-border bg-bg-primary px-2.5 py-1 text-xs text-text-primary hover:border-accent"
                  >
                    {rec.question}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="border-t border-border bg-bg-secondary p-3 flex items-center gap-2">
            <input
              type="text"
              className="flex-1 min-h-[40px] rounded-xl border border-border bg-bg-primary px-3.5 py-2 text-sm text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/20"
              placeholder={t('ai.chat.placeholder')}
              value={input}
              disabled={sending}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
            />
            {sending ? (
              <button
                type="button"
                onClick={handleStop}
                className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-border bg-bg-primary px-3.5 py-2 text-sm font-medium text-text-primary hover:bg-bg-hover"
              >
                <Square className="h-4 w-4" />
                <span>{t('ai.chat.stop')}</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void handleSend()}
                className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl bg-accent px-4 py-2 text-sm font-medium text-white hover:opacity-90"
              >
                <Send className="h-4 w-4" />
                <span>{t('ai.chat.send')}</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* Unified Schedule Engine ("定时"): MAA SchedulePolicies + Periodic Farming Plans */}
      {subTab === 'plans' && (
        <div className="flex-1 overflow-y-auto p-4 space-y-5">
          {/* Section 1: MAA Scheduled Execution Policies */}
          <section className="rounded-2xl border border-border bg-bg-secondary p-4 space-y-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="space-y-0.5">
                <h2 className="flex items-center gap-2 text-sm font-semibold text-text-primary">
                  <Clock className="h-4 w-4 text-accent" />
                  <span>{t('ai.plans.scheduleSectionTitle')}</span>
                </h2>
                <p className="text-xs text-text-secondary">
                  {t('ai.plans.scheduleSectionHint')}
                </p>
              </div>
              {instances.length > 1 && (
                <select
                  aria-label="选择实例"
                  value={scheduleInstanceId}
                  onChange={(e) => setSelectedScheduleInstanceId(e.target.value)}
                  className="rounded-xl border border-border bg-bg-primary px-2.5 py-1.5 text-xs text-text-primary"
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
              <p className="rounded-xl border border-dashed border-border bg-bg-primary/50 p-3.5 text-xs text-text-secondary">
                暂无可用任务实例，加载任务配置后即可在此添加定时执行策略。
              </p>
            )}
          </section>

          {/* Section 2: Periodic Farming & Growth Plans (former Long-Term Plans) */}
          <section className="rounded-2xl border border-border bg-bg-secondary p-4 space-y-3">
            <div className="space-y-0.5">
              <h2 className="flex items-center gap-2 text-sm font-semibold text-text-primary">
                <Sparkles className="h-4 w-4 text-accent" />
                <span>{t('ai.plans.planSectionTitle')}</span>
              </h2>
              <p className="text-xs text-text-secondary">{t('ai.plans.planSectionHint')}</p>
            </div>
            {plans.length === 0 ? (
              <p className="rounded-xl border border-dashed border-border bg-bg-primary/50 p-3.5 text-xs text-text-secondary">
                {t('ai.plans.empty')}
              </p>
            ) : (
              <div className="space-y-2.5">
                {plans.map((plan) => (
                  <div
                    key={plan.planId}
                    className="rounded-lg border border-border bg-bg-primary p-3 space-y-2"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <h3 className="text-sm font-medium text-text-primary">{plan.title}</h3>
                        <p className="text-xs text-text-secondary">
                          状态：{plan.status} · v{plan.revision} · 截止：
                          {plan.deadline ?? '未设期限'} · 每日 AP {plan.dailyApBudget}
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 text-xs">
                        {scheduleInstanceId && (
                          <button
                            type="button"
                            onClick={() => handlePromotePlanToSchedule(plan)}
                            className="rounded-lg border border-border px-2.5 py-1 hover:bg-bg-hover"
                          >
                            {t('ai.plans.addToSchedule')}
                          </button>
                        )}
                        {plan.status === 'draft' && (
                          <button
                            type="button"
                            onClick={() => {
                              sharedPlanStore.confirmPlan(plan.planId, activeScope);
                              setPlans(sharedPlanStore.list(activeScope));
                            }}
                            className="rounded-lg bg-accent px-2.5 py-1 text-white"
                          >
                            确认计划
                          </button>
                        )}
                        {plan.status === 'active' && (
                          <button
                            type="button"
                            onClick={() => {
                              sharedPlanStore.setStatus(plan.planId, activeScope, 'archived');
                              setPlans(sharedPlanStore.list(activeScope));
                            }}
                            className="rounded-lg border border-border px-2.5 py-1 hover:bg-bg-tertiary"
                          >
                            归档
                          </button>
                        )}
                      </div>
                    </div>
                    {plan.steps.length > 0 && (
                      <ul className="space-y-1 text-xs text-text-secondary list-disc pl-4">
                        {plan.steps.map((s) => (
                          <li key={s.stepId}>
                            [{s.group}] {s.title}（建议 {s.suggestedRuns} 场，可信度：{s.confidence}）
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}

      {subTab === 'tasks' && (
        <div className="flex-1 overflow-y-auto p-4 space-y-3">
          {tasks.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-border bg-bg-secondary p-6 text-center text-xs text-text-secondary">
              {t('ai.tasks.empty')}
            </div>
          ) : (
            tasks.map((task) => (
              <div key={task.taskId} className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-text-secondary">
                  <span>
                    模型：{task.modelLabel} · 数据范围：{task.dataScopeSummary}
                  </span>
                  <div className="flex items-center gap-2">
                    {task.status === 'running' && (
                      <button
                        type="button"
                        onClick={() => sharedLongTaskCenter.pauseTask(task.taskId)}
                        className="rounded border border-border px-2 py-0.5 hover:bg-bg-tertiary"
                      >
                        {t('ai.tasks.pause')}
                      </button>
                    )}
                    {task.status === 'paused' && (
                      <button
                        type="button"
                        onClick={() => sharedLongTaskCenter.resumeTask(task.taskId)}
                        className="rounded border border-border px-2 py-0.5 hover:bg-bg-tertiary"
                      >
                        {t('ai.tasks.resume')}
                      </button>
                    )}
                  </div>
                </div>
                <SkillProgressCard
                  card={task.progressCard}
                  onStop={(id) => sharedLongTaskCenter.cancelTask(id)}
                />
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}
