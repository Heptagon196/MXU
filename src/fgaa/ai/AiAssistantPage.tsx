import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { MessageSquare, CalendarClock, ListTodo, Send, Square, RefreshCw, EyeOff } from 'lucide-react';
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

type SubTab = 'chat' | 'plans' | 'tasks';

interface ChatMessageItem {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  taskId?: string;
}

const DEFAULT_SCOPE: ProfileScope = { profileId: 'default', region: 'CN' };

export function AiAssistantPage() {
  const { t } = useTranslation('fgaa');
  const [subTab, setSubTab] = useState<SubTab>('chat');
  const [config, setConfig] = useState<AiHostConfig>(DEFAULT_AI_HOST_CONFIG);
  const [tasks, setTasks] = useState<LongTaskRecord[]>(() => sharedLongTaskCenter.listAll());
  const [plans, setPlans] = useState<LongTermPlanRecord[]>(() => sharedPlanStore.list(DEFAULT_SCOPE));
  const [messages, setMessages] = useState<ChatMessageItem[]>([]);
  const [input, setInput] = useState('');
  const [runningTaskId, setRunningTaskId] = useState<string | null>(null);
  const [recOffset, setRecOffset] = useState(0);
  const [hideRecs, setHideRecs] = useState(false);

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
      summary: '请求已记录，可通过配置好的 OpenAI 兼容端点执行技能工具链。',
    });
    setRunningTaskId(null);
  };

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
            type="button"
            onClick={() => {
              setSubTab(id);
              if (id === 'plans') setPlans(sharedPlanStore.list(DEFAULT_SCOPE));
            }}
            className={`inline-flex items-center gap-1.5 rounded px-3 py-1.5 text-sm ${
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
            {id === 'plans' && plans.length > 0 && (
              <span className="rounded-full bg-bg-tertiary px-1.5 text-xs">{plans.length}</span>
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

          {/* Local zero-LLM recommendation bar (collapsed into "猜你想问" once conversation has messages) */}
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
              className="flex-1 rounded border border-border bg-bg-primary px-3 py-2 text-sm"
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
                className="inline-flex items-center gap-1 rounded border border-border px-3 py-2 text-sm"
              >
                <Square className="h-4 w-4" />
                <span>{t('ai.chat.stop')}</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={handleSend}
                className="inline-flex items-center gap-1 rounded bg-accent px-3 py-2 text-sm text-white hover:opacity-90"
              >
                <Send className="h-4 w-4" />
                <span>{t('ai.chat.send')}</span>
              </button>
            )}
          </div>
        </div>
      )}

      {subTab === 'plans' && (
        <div className="flex-1 overflow-y-auto p-4 space-y-3">
          {plans.length === 0 ? (
            <p className="text-sm text-text-secondary">{t('ai.plans.empty')}</p>
          ) : (
            plans.map((plan) => (
              <div key={plan.planId} className="rounded-lg border border-border bg-bg-secondary p-3 space-y-2">
                <div className="flex items-center justify-between">
                  <div>
                    <h3 className="text-sm font-medium text-text-primary">{plan.title}</h3>
                    <p className="text-xs text-text-secondary">
                      状态：{plan.status} · v{plan.revision} · 截止：{plan.deadline ?? '未设期限'} · 每日 AP {plan.dailyApBudget}
                    </p>
                  </div>
                  <div className="flex items-center gap-2 text-xs">
                    {plan.status === 'draft' && (
                      <button
                        type="button"
                        onClick={() => {
                          sharedPlanStore.confirmPlan(plan.planId, DEFAULT_SCOPE);
                          setPlans(sharedPlanStore.list(DEFAULT_SCOPE));
                        }}
                        className="rounded bg-accent px-2.5 py-1 text-white"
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
                        className="rounded border border-border px-2.5 py-1 hover:bg-bg-tertiary"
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
            ))
          )}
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
