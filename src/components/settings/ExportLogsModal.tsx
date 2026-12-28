import { useState, useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2, CheckCircle, XCircle, Archive, FolderOpen, Copy, Check } from 'lucide-react';
import { ModalBody, ModalDialog, ModalFooter, ModalHeader } from '@/components/ui/Modal';

type ExportStatus = 'exporting' | 'success' | 'error';

interface ExportLogsModalProps {
  show: boolean;
  status: ExportStatus;
  zipPath?: string;
  error?: string;
  onClose: () => void;
  onOpen?: () => void;
}

export function ExportLogsModal({
  show,
  status,
  zipPath,
  error,
  onClose,
  onOpen,
}: ExportLogsModalProps) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const canClose = status !== 'exporting';

  const handleCopy = useCallback(async () => {
    if (!zipPath) return;
    try {
      await navigator.clipboard.writeText(zipPath);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // 复制失败，静默处理
    }
  }, [zipPath]);

  return (
    <ModalDialog
      open={show}
      onClose={onClose}
      ariaLabel={t('debug.exportLogs')}
      closeOnBackdrop={canClose}
      closeOnEscape={canClose}
      panelRef={panelRef}
      initialFocusRef={panelRef}
      panelTabIndex={-1}
      panelClassName="max-w-sm"
    >
      <ModalHeader
        title={t('debug.exportLogs')}
        icon={<Archive className="h-4 w-4" />}
        onClose={canClose ? onClose : undefined}
        closeLabel={t('common.close')}
      />

      <ModalBody className="space-y-4">
        <div aria-live="polite" className="space-y-4">
          {status === 'exporting' && (
            <div role="status" className="flex items-center gap-3 text-sm text-text-primary">
              <Loader2 className="h-5 w-5 animate-spin text-accent" aria-hidden="true" />
              <span>{t('debug.exportingLogs')}</span>
            </div>
          )}

          {status === 'success' && (
            <div className="space-y-3">
              <div
                role="status"
                className="flex items-center gap-2 rounded-xl bg-success/10 p-3 text-success"
              >
                <CheckCircle className="h-5 w-5 shrink-0" aria-hidden="true" />
                <span className="text-sm">{t('debug.logsExported')}</span>
              </div>
              {zipPath && (
                <div className="flex items-center gap-2 rounded-xl border border-border/70 bg-bg-tertiary/50 px-3 py-2">
                  <p className="min-w-0 flex-1 break-all font-mono text-xs text-text-muted">
                    {zipPath}
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      void handleCopy();
                    }}
                    className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-text-muted transition-colors hover:bg-bg-hover hover:text-text-primary"
                    aria-label={t('logs.copyAll')}
                    title={t('logs.copyAll')}
                  >
                    {copied ? (
                      <Check className="h-3.5 w-3.5 text-success" aria-hidden="true" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                  </button>
                </div>
              )}
            </div>
          )}

          {status === 'error' && (
            <div role="alert" className="space-y-3">
              <div className="flex items-center gap-2 rounded-xl border border-error/30 bg-error/10 p-3 text-error">
                <XCircle className="h-5 w-5 shrink-0" aria-hidden="true" />
                <span className="text-sm">{t('debug.exportLogsFailed')}</span>
              </div>
              {error && <p className="break-all text-xs text-text-muted">{error}</p>}
            </div>
          )}
        </div>
      </ModalBody>

      {canClose && (
        <ModalFooter>
          {status === 'success' && onOpen && (
            <button
              type="button"
              onClick={onOpen}
              className="accent-action flex min-h-[38px] items-center gap-1.5 rounded-xl px-4 py-2 text-sm font-medium transition-colors"
            >
              <FolderOpen className="h-4 w-4" aria-hidden="true" />
              {t('common.open')}
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="min-h-[38px] rounded-xl border border-border bg-bg-primary/80 px-4 py-2 text-sm font-medium text-text-primary transition-colors hover:bg-bg-hover"
          >
            {t('common.close')}
          </button>
        </ModalFooter>
      )}
    </ModalDialog>
  );
}
