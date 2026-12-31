import { Download, Loader2, Settings2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ModalBody, ModalDialog, ModalFooter, ModalHeader } from '@/components/ui/Modal';
import { formatFriendlyRouteLabel } from './AppBootScreen';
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

  const progressStageLabel = (() => {
    if (!progress) return t('automationComponent.downloadingProgress');
    if (
      progress.phase === 'extracting' ||
      progress.phase === 'verifying' ||
      progress.state === 'verifying'
    ) {
      return t('boot.autoPhaseVerifying');
    }
    if (progress.phase === 'self_check' || progress.state === 'loading') {
      return t('boot.autoPhaseLoading');
    }
    return t('automationComponent.downloadingProgress');
  })();

  return (
    <ModalDialog
      open={promptOpen}
      onClose={closePrompt}
      ariaLabelledBy="automation-component-prompt-title"
      mobileVariant="sheet"
      panelClassName="max-w-md"
    >
      <ModalHeader
        icon={<Download className="h-4 w-4" aria-hidden="true" />}
        title={t('automationComponent.promptTitle')}
        titleId="automation-component-prompt-title"
        subtitle={promptReason || t('automationComponent.promptDefaultReason')}
        onClose={closePrompt}
        closeLabel={t('skill.cancel')}
      />

      <ModalBody className="space-y-4">
        <dl className="grid grid-cols-2 gap-2 rounded-xl border border-border/70 bg-bg-primary p-3 text-xs">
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
                {progressStageLabel}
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
                {t('boot.currentRoute', {
                  route: formatFriendlyRouteLabel(
                    progress.currentRoute,
                    progress.currentRouteThirdParty,
                    t,
                  ),
                  suffix: '',
                })}
              </div>
            )}
          </div>
        )}

        {lastMessage && (
          <p
            role="status"
            className="max-h-28 overflow-y-auto rounded-xl border border-border/70 bg-bg-primary px-3 py-2 text-xs text-text-secondary [overflow-wrap:anywhere]"
          >
            {lastMessage}
          </p>
        )}
      </ModalBody>

      <ModalFooter className="flex-wrap">
        {!busy ? (
          <>
            <button
              type="button"
              onClick={closePrompt}
              className="min-h-[40px] sm:min-h-[36px] rounded-xl border border-border bg-bg-primary px-3 py-1.5 text-xs font-medium text-text-secondary transition-colors hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              {t('automationComponent.later')}
            </button>
            <button
              type="button"
              onClick={() => {
                closePrompt();
                onOpenSettings();
              }}
              className="inline-flex min-h-[40px] sm:min-h-[36px] items-center gap-1 rounded-xl border border-border bg-bg-primary px-3 py-1.5 text-xs font-medium text-text-primary transition-colors hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <Settings2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{t('automationComponent.offlineOrAccelSettings')}</span>
            </button>
            <button
              type="button"
              onClick={() => void startInstall()}
              className="inline-flex min-h-[40px] sm:min-h-[36px] items-center gap-1 rounded-xl accent-action px-3.5 py-1.5 text-xs font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <Download className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>
                {status?.hasResumableCache
                  ? t('automationComponent.resumeDownload')
                  : t('automationComponent.downloadNow')}
              </span>
            </button>
          </>
        ) : (
          <button
            type="button"
            onClick={() => void cancelInstall()}
            className="inline-flex min-h-[40px] sm:min-h-[36px] items-center gap-1 rounded-xl border border-border bg-bg-primary px-3 py-1.5 text-xs font-medium text-text-primary transition-colors hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
            <span>{t('automationComponent.cancelKeepBreakpoint')}</span>
          </button>
        )}
      </ModalFooter>
    </ModalDialog>
  );
}
