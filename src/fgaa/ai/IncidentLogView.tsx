import { useState } from 'react';
import { Copy, FileText, ShieldCheck } from 'lucide-react';
import { sharedIncidentRecorder } from './aiHostBridge';
import type { IncidentRecord, SanitizedExportBundle } from './incidentRecorder';

export function IncidentLogView() {
  const [incidents] = useState<IncidentRecord[]>(() => sharedIncidentRecorder.listIncidents());
  const [selectedId, setSelectedId] = useState<string | null>(incidents[0]?.incidentId ?? null);
  const [bundle, setBundle] = useState<SanitizedExportBundle | null>(null);
  const [copied, setCopied] = useState(false);

  const selected = incidents.find((i) => i.incidentId === selectedId) ?? null;

  const handleGenerateReport = (incident: IncidentRecord) => {
    const out = sharedIncidentRecorder.exportDiagnosticBundle(incident.incidentId, {});
    setBundle(out);
    setCopied(false);
  };

  const handleCopy = async () => {
    if (!bundle) return;
    try {
      await navigator.clipboard.writeText(bundle.reportMd);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  if (incidents.length === 0) {
    return (
      <div className="p-3 text-xs text-text-secondary space-y-1 font-sans">
        <p className="font-medium text-text-primary">暂无刷本中断记录</p>
        <p>即使关闭 AI 或未配置模型，刷本异常与本地恢复时间线也会自动记录在此，并支持脱敏导出错误报告。</p>
      </div>
    );
  }

  return (
    <div className="space-y-3 p-1 font-sans text-xs">
      <div className="flex flex-wrap gap-1.5">
        {incidents.map((inc) => (
          <button
            key={inc.incidentId}
            type="button"
            onClick={() => {
              setSelectedId(inc.incidentId);
              setBundle(null);
            }}
            className={`rounded border px-2 py-1 text-left ${
              inc.incidentId === selectedId
                ? 'border-accent bg-accent/10 text-text-primary'
                : 'border-border bg-bg-primary text-text-secondary'
            }`}
          >
            <div className="font-medium">
              {inc.firstAnomalyCode} · {inc.recoveryOutcome}
            </div>
            <div className="text-[11px] opacity-80">
              进度 {inc.progressAtInterrupt} → {inc.finalProgress}
            </div>
          </button>
        ))}
      </div>

      {selected && (
        <div className="rounded border border-border bg-bg-primary p-2.5 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div>
              <div className="font-medium text-text-primary">
                首次异常：{selected.firstAnomalyCode}（{selected.firstAnomalyStep}）
              </div>
              <div className="text-text-secondary">
                目标：{selected.targetGoalSummary} · 恢复结果：{selected.recoveryOutcome}
              </div>
            </div>
            <button
              type="button"
              onClick={() => handleGenerateReport(selected)}
              className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 hover:bg-bg-tertiary"
            >
              <FileText className="h-3.5 w-3.5" />
              <span>生成脱敏错误报告</span>
            </button>
          </div>

          <ol className="space-y-1 border-t border-border pt-2 list-decimal pl-4 text-text-secondary">
            {selected.timeline.map((ev) => (
              <li key={ev.eventId}>
                <span className="font-medium text-text-primary">
                  [{ev.eventId}] {ev.actor} / {ev.actionId}
                </span>
                ：{ev.observed} ({ev.outcome})
              </li>
            ))}
          </ol>

          {bundle && (
            <div className="space-y-2 border-t border-border pt-2">
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1 text-emerald-500">
                  <ShieldCheck className="h-3.5 w-3.5" />
                  <span>已完成密钥/路径/账号/ADB 地址脱敏预览</span>
                </span>
                <button
                  type="button"
                  onClick={() => void handleCopy()}
                  className="inline-flex items-center gap-1 rounded border border-border px-2 py-0.5 hover:bg-bg-tertiary"
                >
                  <Copy className="h-3 w-3" />
                  <span>{copied ? '已复制' : '复制反馈摘要'}</span>
                </button>
              </div>
              <textarea
                readOnly
                rows={8}
                className="w-full rounded border border-border bg-bg-secondary p-2 font-mono text-[11px]"
                value={bundle.reportMd}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
