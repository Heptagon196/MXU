import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { MessageSquare, CalendarClock, ListTodo, Send, Square } from 'lucide-react';
import { loadAiHostConfig, sharedLongTaskCenter } from './aiHostBridge';
import { SkillProgressCard } from './SkillProgressCard';
import { DEFAULT_AI_HOST_CONFIG, type AiHostConfig, type LongTaskRecord } from './types';

type SubTab = 'chat' | 'plans' | 'tasks';

interface ChatMessageItem {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  taskId?: string;
}

export function AiAssistantPage() {
  const { t } = useTranslation('fgaa');
  const [subTab, setSubTab] = useState<SubTab>('chat');
  const [config, setConfig] = useState<AiHostConfig>(DEFAULT_AI_HOST_CONFIG);
  const [tasks, setTasks] = useState<LongTaskRecord[]>(() => sharedLongTaskCenter.listAll());
  const [messages, setMessages] = useState<ChatMessageItem[]>([]);
  const [input, setInput] = useState('');
  const [runningTaskId, setRunningTaskId] = useState<string | null>(null);

  useEffect(() => {
    void loadAiHostConfig().then(setConfig).catch(() => {});
    return sharedLongTaskCenter.subscribe(setTasks);
  }, []);

  const handleSend = () => {
    const trimmed = input.trim();
    if (!trimmed) return;
    setMessages((prev) => [
      ...prev,
      { id: `u_${Date.now()}`, role: 'user', text: trimmed },
    ]);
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
      scope: { profileId: 'default', region: 'CN' },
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
            onClick={() => setSubTab(id)}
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
              const linkedTask = msg.taskId ? tasks.find((tItem) => tItem.taskId === msg.taskId) : undefined;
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
        <div className="flex-1 overflow-y-auto p-4">
          <p className="text-sm text-text-secondary">{t('ai.plans.empty')}</p>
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
