import { Download, Loader2, Settings2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ModalDialog } from '@/components/ui/Modal';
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
  const { t } = useTranslation('fgaa');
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

  const pct =
    progress && progress.totalBytes > 0
      ? Math.min(100, Math.round((progress.downloadedBytes / progress.totalBytes) * 100))
      : 0;

  return (
    <ModalDialog
      open={promptOpen}
      onClose={closePrompt}
      ariaLabelledBy="automation-component-prompt-title"
      panelClassName="max-w-md"
    >
      <div className="min-h-0 flex-1 overflow-y-auto p-5 space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2
              id="automation-component-prompt-title"
              className="text-base font-semibold text-text-primary"
            >
              {t('automationComponent.promptTitle')}
            </h2>
            <p className="mt-1 text-xs text-text-secondary">
              {promptReason || t('automationComponent.promptDefaultReason')}
            </p>
          </div>
          <button
            type="button"
            aria-label={t('skill.cancel')}
            onClick={closePrompt}
            className="inline-flex min-h-[40px] min-w-[40px] sm:min-h-0 sm:min-w-0 items-center justify-center rounded-lg p-1 text-text-muted hover:bg-bg-hover hover:text-text-primary"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <dl className="grid grid-cols-2 gap-2 rounded-xl bg-bg-primary p-3 text-xs">
          <div>
            <dt className="text-text-muted">{t('automationComponent.estimatedDownload')}</dt>
            <dd className="mt-0.5 font-mono font-medium text-text-primary">
              {status ? formatBytesMiB(status.downloadTotalBytes) : t('boot.autoApproxSize')}
            </dd>
          </div>
          <div>
            <dt className="text-text-muted">{t('automationComponent.upstreamSource')}</dt>
            <dd className="mt-0.5 text-text-primary">
              {t('automationComponent.upstreamSourceValue')}
            </dd>
          </div>
        </dl>

        {busy && progress && (
          <div className="space-y-1.5 rounded-xl border border-border bg-bg-primary p-3">
            <div className="flex items-center justify-between text-xs">
              <span className="truncate font-medium text-text-primary">
                {progress.currentFileLabel ??
                  progress.message ??
                  t('automationComponent.downloadingProgress')}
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
                {t('boot.currentRoute', { route: progress.currentRoute, suffix: '' })}
              </div>
            )}
          </div>
        )}

        {lastMessage && (
          <p
            role="status"
            className="max-h-28 overflow-y-auto rounded-lg bg-bg-primary px-3 py-2 text-xs text-text-secondary [overflow-wrap:anywhere]"
          >
            {lastMessage}
          </p>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          {!busy ? (
            <>
              <button
                type="button"
                onClick={closePrompt}
                className="min-h-[40px] sm:min-h-0 rounded-lg border border-border bg-bg-primary px-3 py-1.5 text-xs font-medium text-text-secondary hover:bg-bg-hover"
              >
                {t('automationComponent.later')}
              </button>
              <button
                type="button"
                onClick={() => {
                  closePrompt();
                  onOpenSettings();
                }}
                className="min-h-[40px] sm:min-h-0 rounded-lg border border-border bg-bg-primary px-3 py-1.5 text-xs font-medium text-text-primary hover:bg-bg-hover"
              >
                <Settings2 className="mr-1 inline h-3.5 w-3.5" />
                {t('automationComponent.offlineOrAccelSettings')}
              </button>
              <button
                type="button"
                onClick={() => void startInstall()}
                className="min-h-[40px] sm:min-h-0 rounded-lg accent-action px-3.5 py-1.5 text-xs font-medium"
              >
                <Download className="mr-1 inline h-3.5 w-3.5" />
                {status?.hasResumableCache
                  ? t('automationComponent.resumeDownload')
                  : t('automationComponent.downloadNow')}
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => void cancelInstall()}
              className="min-h-[40px] sm:min-h-0 rounded-lg border border-border bg-bg-primary px-3 py-1.5 text-xs font-medium text-text-primary hover:bg-bg-hover"
            >
              <Loader2 className="mr-1 inline h-3.5 w-3.5 animate-spin" />
              {t('automationComponent.cancelKeepBreakpoint')}
            </button>
          )}
        </div>
      </div>
    </ModalDialog>
  );
}
