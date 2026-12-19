import { useEffect, useMemo, useState } from 'react';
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
} from 'lucide-react';
import { useAppStore } from '@/stores/appStore';
import { SchedulePolicyEditor } from '@/components/SchedulePanel';
import { useShellNavigationStore } from '../shellNavigationStore';
import { loadAiHostConfig, sharedLongTaskCenter, sharedPlanStore } from './aiHostBridge';
import {
  generateLocalChatRecommendations,
  type LongTermPlanRecord,
} from './longTermPlanner';
import { SkillProgressCard } from './SkillProgressCard';
import {
  DEFAULT_AI_HOST_CONFIG,
  type AiHostConfig,
  type LongTaskRecord,
  type ProfileScope,
} from './types';

interface ChatMessageItem {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  taskId?: string;
}

const DEFAULT_SCOPE: ProfileScope = { profileId: 'default', region: 'CN' };

export function AiAssistantPage() {
  const { t } = useTranslation('fgaa');
  const subTab = useShellNavigationStore((s) => s.assistantSubTab);
  const setSubTab = useShellNavigationStore((s) => s.setAssistantSubTab);
  const instances = useAppStore((s) => s.instances);
  const activeInstanceId = useAppStore((s) => s.activeInstanceId);
  const updateInstance = useAppStore((s) => s.updateInstance);

  const [selectedScheduleInstanceId, setSelectedScheduleInstanceId] = useState<string>('');
  const [config, setConfig] = useState<AiHostConfig>(DEFAULT_AI_HOST_CONFIG);
  const [tasks, setTasks] = useState<LongTaskRecord[]>(() => sharedLongTaskCenter.listAll());
  const [plans, setPlans] = useState<LongTermPlanRecord[]>(() => sharedPlanStore.list(DEFAULT_SCOPE));
  const [messages, setMessages] = useState<ChatMessageItem[]>([]);
  const [input, setInput] = useState('');
  const [runningTaskId, setRunningTaskId] = useState<string | null>(null);
  const [recOffset, setRecOffset] = useState(0);
  const [hideRecs, setHideRecs] = useState(false);

  const scheduleInstanceId =
    selectedScheduleInstanceId && instances.some((i) => i.id === selectedScheduleInstanceId)
      ? selectedScheduleInstanceId
      : activeInstanceId || instances[0]?.id || '';

  const totalSchedulePolicies = useMemo(
    () => instances.reduce((sum, inst) => sum + (inst.schedulePolicies?.length ?? 0), 0),
    [instances],
  );

  useEffect(() => {
    void loadAiHostConfig().then(setConfig).catch(() => {});
    return sharedLongTaskCenter.subscribe(setTasks);
  }, []);

  // Zero-LLM local recommendations generated synchronously from local plans & schedule state.
  const recommendations = useMemo(
    () =>
      hideRecs
        ? []
        : generateLocalChatRecommendations({
            scope: DEFAULT_SCOPE,
            nowIso: new Date().toISOString(),
            events: [],
            plans,
            maxCount: 4,
            offset: recOffset,
          }),
    [hideRecs, plans, recOffset],
  );

  const handleSend = () => {
    const trimmed = input.trim();
    if (!trimmed) return;
    setMessages((prev) => [...prev, { id: `u_${Date.now()}`, role: 'user', text: trimmed }]);
    setInput('');
    if (!config.enabled || config.providers.length === 0) {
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
    const rec = sharedLongTaskCenter.createTask({
      title: trimmed.slice(0, 40),
      scope: DEFAULT_SCOPE,
      sessionScope: 'chat',
      modelLabel: config.providers[0]?.model ?? 'unconfigured',
      dataScopeSummary: 'CN · default',
    });
    setRunningTaskId(rec.taskId);
    setMessages((prev) => [
      ...prev,
      { id: `a_${Date.now() + 1}`, role: 'assistant', text: '', taskId: rec.taskId },
    ]);
    sharedLongTaskCenter.emitProgress({
      taskId: rec.taskId,
      stepId: 'queued',
      attempt: 1,
      seq: 1,
      timestamp: new Date().toISOString(),
      stageLabel: '已提交至宿主队列',
      status: 'completed',
      summary: '请求已记录，可通过配置好的 OpenAI 兼容端点执行技能与定时工具链。',
    });
    setRunningTaskId(null);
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
      <div className="flex items-center gap-1 border-b border-border bg-bg-secondary px-3 py-2">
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
              if (id === 'plans') setPlans(sharedPlanStore.list(DEFAULT_SCOPE));
            }}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm transition-colors ${
              subTab === id
                ? 'bg-accent/15 text-accent font-medium'
                : 'text-text-secondary hover:bg-bg-tertiary'
            }`}
          >
            <Icon className="h-4 w-4" />
            <span>{label}</span>
            {id === 'tasks' && tasks.length > 0 && (
              <span className="rounded-full bg-bg-tertiary px-1.5 text-xs">{tasks.length}</span>
            )}
            {id === 'plans' && scheduleBadgeCount > 0 && (
              <span className="rounded-full bg-bg-tertiary px-1.5 text-xs">
                {scheduleBadgeCount}
              </span>
            )}
          </button>
        ))}
      </div>

      {subTab === 'chat' && (
        <div className="flex flex-1 min-h-0 flex-col">
          <div className="flex-1 overflow-y-auto p-4 space-y-3">
            {messages.length === 0 && (
              <p className="text-sm text-text-secondary">{t('ai.chat.noProviderHint')}</p>
            )}
            {messages.map((msg) => {
              const linkedTask = msg.taskId
                ? tasks.find((tItem) => tItem.taskId === msg.taskId)
                : undefined;
              return (
                <div
                  key={msg.id}
                  className={
                    msg.role === 'user'
                      ? 'ml-auto max-w-[80%] rounded-lg bg-accent/15 px-3 py-2 text-sm'
                      : 'mr-auto max-w-[90%] space-y-2'
                  }
                >
                  {linkedTask && (
                    <SkillProgressCard
                      card={linkedTask.progressCard}
                      onStop={(id) => sharedLongTaskCenter.cancelTask(id)}
                    />
                  )}
                  {msg.text && <p className="text-sm whitespace-pre-wrap">{msg.text}</p>}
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
              className="flex-1 rounded-lg border border-border bg-bg-primary px-3 py-2 text-sm"
              placeholder={t('ai.chat.placeholder')}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  handleSend();
                }
              }}
            />
            {runningTaskId ? (
              <button
                type="button"
                onClick={() => sharedLongTaskCenter.cancelTask(runningTaskId)}
                className="inline-flex items-center gap-1 rounded-lg border border-border px-3 py-2 text-sm"
              >
                <Square className="h-4 w-4" />
                <span>{t('ai.chat.stop')}</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={handleSend}
                className="inline-flex items-center gap-1 rounded-lg bg-accent px-3 py-2 text-sm text-white hover:opacity-90"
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
          <section className="rounded-xl border border-border bg-bg-secondary p-4 space-y-3">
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
                  className="rounded-lg border border-border bg-bg-primary px-2.5 py-1.5 text-xs text-text-primary"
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
              <p className="text-xs text-text-muted">{t('ai.plans.empty')}</p>
            )}
          </section>

          {/* Section 2: Periodic Farming & Growth Plans (former Long-Term Plans) */}
          <section className="rounded-xl border border-border bg-bg-secondary p-4 space-y-3">
            <div className="space-y-0.5">
              <h2 className="flex items-center gap-2 text-sm font-semibold text-text-primary">
                <Sparkles className="h-4 w-4 text-accent" />
                <span>{t('ai.plans.planSectionTitle')}</span>
              </h2>
              <p className="text-xs text-text-secondary">{t('ai.plans.planSectionHint')}</p>
            </div>
            {plans.length === 0 ? (
              <p className="rounded-lg border border-dashed border-border bg-bg-primary/50 p-4 text-xs text-text-secondary">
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
                              sharedPlanStore.confirmPlan(plan.planId, DEFAULT_SCOPE);
                              setPlans(sharedPlanStore.list(DEFAULT_SCOPE));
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
                              sharedPlanStore.setStatus(plan.planId, DEFAULT_SCOPE, 'archived');
                              setPlans(sharedPlanStore.list(DEFAULT_SCOPE));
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
            <p className="text-sm text-text-secondary">{t('ai.tasks.empty')}</p>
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
