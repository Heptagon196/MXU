import { Download, Loader2, Settings2, X } from 'lucide-react';
import { ModalPortal } from '@/components/ui/Modal';
import {
  formatBytesMiB,
  formatSpeed,
  useAutomationComponentStore,
} from './automationComponent';

export function AutomationComponentPromptModal({
  onOpenSettings,
}: {
  onOpenSettings: () => void;
}) {
  const {
    promptOpen,
    promptReason,
    status,
    progress,
    busy,
    lastMessage,
    startInstall,
    cancelInstall,
    closePrompt,
  } = useAutomationComponentStore();

  if (!promptOpen) return null;

  const pct =
    progress && progress.totalBytes > 0
      ? Math.min(100, Math.round((progress.downloadedBytes / progress.totalBytes) * 100))
      : 0;

  return (
    <ModalPortal>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="automation-component-prompt-title"
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
      >
        <div className="w-full max-w-md rounded-2xl border border-border bg-bg-secondary p-5 shadow-2xl space-y-4">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2
                id="automation-component-prompt-title"
                className="text-base font-semibold text-text-primary"
              >
                需要安装自动化组件（MaaFramework + OCR）
              </h2>
              <p className="mt-1 text-xs text-text-secondary">
                {promptReason ||
                  '当前为极致精简版，首次连接设备或执行自动化任务前需下载运行库与中英文 OCR 模型（仅需确认一次）。'}
              </p>
            </div>
            <button
              type="button"
              aria-label="关闭"
              onClick={closePrompt}
              className="rounded-lg p-1 text-text-muted hover:bg-bg-hover hover:text-text-primary"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <dl className="grid grid-cols-2 gap-2 rounded-xl bg-bg-primary p-3 text-xs">
            <div>
              <dt className="text-text-muted">预计总下载量</dt>
              <dd className="mt-0.5 font-mono font-medium text-text-primary">
                {status ? formatBytesMiB(status.downloadTotalBytes) : '约 80–117 MiB'}
              </dd>
            </div>
            <div>
              <dt className="text-text-muted">上游来源</dt>
              <dd className="mt-0.5 text-text-primary">GitHub 官方 + 内置 SHA-256</dd>
            </div>
          </dl>

          {busy && progress && (
            <div className="space-y-1.5 rounded-xl border border-border bg-bg-primary p-3">
              <div className="flex items-center justify-between text-xs">
                <span className="truncate font-medium text-text-primary">
                  {progress.currentFileLabel ?? progress.message ?? '正在下载…'}
                </span>
                <span className="font-mono text-text-secondary">
                  {pct}% {formatSpeed(progress.speedBytesPerSec)}
                </span>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-bg-tertiary">
                <div
                  className="h-full rounded-full bg-accent transition-all duration-150"
                  style={{ width: `${pct}%` }}
                />
              </div>
              {progress.currentRoute && (
                <div className="text-[11px] text-text-muted">
                  当前线路：{progress.currentRoute}
                </div>
              )}
            </div>
          )}

          {lastMessage && (
            <p className="rounded-lg bg-bg-primary px-3 py-2 text-xs text-text-secondary">
              {lastMessage}
            </p>
          )}

          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            {!busy ? (
              <>
                <button
                  type="button"
                  onClick={closePrompt}
                  className="rounded-lg border border-border bg-bg-primary px-3 py-1.5 text-xs font-medium text-text-secondary hover:bg-bg-hover"
                >
                  稍后
                </button>
                <button
                  type="button"
                  onClick={() => {
                    closePrompt();
                    onOpenSettings();
                  }}
                  className="rounded-lg border border-border bg-bg-primary px-3 py-1.5 text-xs font-medium text-text-primary hover:bg-bg-hover"
                >
                  <Settings2 className="mr-1 inline h-3.5 w-3.5" />
                  离线导入 / 加速设置
                </button>
                <button
                  type="button"
                  onClick={() => void startInstall()}
                  className="rounded-lg bg-accent px-3.5 py-1.5 text-xs font-medium text-white hover:opacity-95"
                >
                  <Download className="mr-1 inline h-3.5 w-3.5" />
                  {status?.hasResumableCache ? '继续下载' : '立即下载'}
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={() => void cancelInstall()}
                className="rounded-lg border border-border bg-bg-primary px-3 py-1.5 text-xs font-medium text-text-primary hover:bg-bg-hover"
              >
                <Loader2 className="mr-1 inline h-3.5 w-3.5 animate-spin" />
                取消（保留断点）
              </button>
            )}
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}
