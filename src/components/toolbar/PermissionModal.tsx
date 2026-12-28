import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { ShieldAlert, Loader2 } from 'lucide-react';
import clsx from 'clsx';
import { ModalBody, ModalDialog, ModalFooter, ModalHeader } from '@/components/ui/Modal';

interface PermissionModalProps {
  isOpen: boolean;
  isRestarting: boolean;
  onCancel: () => void;
  onRestart: () => void;
}

export function PermissionModal({
  isOpen,
  isRestarting,
  onCancel,
  onRestart,
}: PermissionModalProps) {
  const { t } = useTranslation();
  const titleId = useId();

  return (
    <ModalDialog
      open={isOpen}
      onClose={onCancel}
      ariaLabelledBy={titleId}
      closeOnBackdrop={!isRestarting}
      closeOnEscape={!isRestarting}
      panelClassName="max-w-md"
    >
      <ModalHeader
        titleId={titleId}
        title={t('permission.title')}
        icon={<ShieldAlert className="h-4 w-4" />}
        iconClassName="bg-warning/15 text-warning"
        onClose={!isRestarting ? onCancel : undefined}
        closeLabel={t('common.close')}
      />

      <ModalBody>
        <p className="text-sm leading-relaxed text-text-secondary">{t('permission.message')}</p>
        <p className="mt-3 text-xs leading-relaxed text-text-muted">{t('permission.hint')}</p>
      </ModalBody>

      <ModalFooter>
        <button
          type="button"
          onClick={onCancel}
          disabled={isRestarting}
          className="min-h-[38px] rounded-xl border border-border bg-bg-primary/80 px-4 py-2 text-sm font-medium text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50"
        >
          {t('common.cancel')}
        </button>
        <button
          type="button"
          onClick={onRestart}
          disabled={isRestarting}
          className={clsx(
            'flex min-h-[38px] items-center gap-2 rounded-xl px-4 py-2 text-sm font-medium transition-colors',
            isRestarting ? 'cursor-wait bg-accent text-on-accent opacity-80' : 'accent-action',
          )}
        >
          {isRestarting ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              <span>{t('permission.restarting')}</span>
            </>
          ) : (
            <>
              <ShieldAlert className="h-4 w-4" aria-hidden="true" />
              <span>{t('permission.restart')}</span>
            </>
          )}
        </button>
      </ModalFooter>
    </ModalDialog>
  );
}
