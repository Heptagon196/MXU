import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle } from 'lucide-react';
import { ModalBody, ModalDialog, ModalFooter, ModalHeader } from '@/components/ui/Modal';

interface VersionWarningModalProps {
  current: string;
  minimum: string;
  onClose: () => void;
}

export function VersionWarningModal({ current, minimum, onClose }: VersionWarningModalProps) {
  const { t } = useTranslation();
  const titleId = useId();

  return (
    <ModalDialog open onClose={onClose} ariaLabelledBy={titleId} panelClassName="max-w-md">
      <ModalHeader
        titleId={titleId}
        title={t('versionWarning.title')}
        icon={<AlertCircle className="h-4 w-4" />}
        iconClassName="bg-warning/15 text-warning"
        onClose={onClose}
        closeLabel={t('common.close')}
      />
      <ModalBody className="space-y-3">
        <p className="text-sm leading-relaxed text-text-secondary">
          {t('versionWarning.message', {
            current,
            minimum,
          })}
        </p>
        <p className="text-xs leading-relaxed text-text-muted">{t('versionWarning.suggestion')}</p>
      </ModalBody>
      <ModalFooter>
        <button
          type="button"
          onClick={onClose}
          className="accent-action min-h-[38px] rounded-xl px-4 py-2 text-sm font-medium transition-colors"
        >
          {t('versionWarning.understand')}
        </button>
      </ModalFooter>
    </ModalDialog>
  );
}
