import { useRef, type ReactNode } from 'react';
import clsx from 'clsx';
import { AlertTriangle } from 'lucide-react';
import { ModalBody, ModalDialog, ModalFooter, ModalHeader } from '@/components/ui/Modal';

export function ConfirmDialog({
  open,
  title,
  message,
  children,
  confirmText,
  secondaryConfirmText,
  cancelText,
  destructive,
  confirmDisabled,
  secondaryConfirmDisabled,
  secondaryDestructive,
  zIndexClass = 'z-50',
  onConfirm,
  onSecondaryConfirm,
  onCancel,
}: {
  open: boolean;
  title: string;
  message?: string;
  children?: ReactNode;
  confirmText: string;
  secondaryConfirmText?: string;
  cancelText: string;
  destructive?: boolean;
  confirmDisabled?: boolean;
  secondaryConfirmDisabled?: boolean;
  secondaryDestructive?: boolean;
  zIndexClass?: string;
  onConfirm: () => void;
  onSecondaryConfirm?: () => void;
  onCancel: () => void;
}) {
  const cancelBtnRef = useRef<HTMLButtonElement>(null);

  return (
    <ModalDialog
      open={open}
      onClose={onCancel}
      ariaLabel={title}
      zIndexClass={zIndexClass}
      size="sm"
      initialFocusRef={cancelBtnRef}
    >
      <ModalHeader
        title={title}
        icon={destructive ? <AlertTriangle className="h-4 w-4" /> : undefined}
        iconClassName={destructive ? 'bg-error/12 text-error' : undefined}
      />

      {(message || children) && (
        <ModalBody>
          {message && (
            <p className="break-words text-sm leading-relaxed text-text-secondary">{message}</p>
          )}
          {children && <div className={clsx(message && 'mt-3')}>{children}</div>}
        </ModalBody>
      )}

      <ModalFooter wrap>
        <button
          type="button"
          onClick={onCancel}
          ref={cancelBtnRef}
          className="min-h-[38px] rounded-xl border border-border bg-bg-primary/80 px-4 py-2 text-sm font-medium text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          {cancelText}
        </button>
        {secondaryConfirmText && onSecondaryConfirm && (
          <button
            type="button"
            onClick={onSecondaryConfirm}
            disabled={secondaryConfirmDisabled}
            className={clsx(
              'min-h-[38px] rounded-xl px-4 py-2 text-sm font-medium transition-colors shadow-sm focus-visible:outline-none focus-visible:ring-2',
              secondaryConfirmDisabled
                ? 'cursor-not-allowed bg-bg-active text-text-muted shadow-none'
                : secondaryDestructive
                  ? 'bg-red-600 text-white hover:bg-red-700 focus-visible:ring-error'
                  : 'accent-action focus-visible:ring-accent',
            )}
          >
            {secondaryConfirmText}
          </button>
        )}
        <button
          type="button"
          onClick={onConfirm}
          disabled={confirmDisabled}
          className={clsx(
            'min-h-[38px] rounded-xl px-4 py-2 text-sm font-medium transition-colors shadow-sm focus-visible:outline-none focus-visible:ring-2',
            confirmDisabled
              ? 'cursor-not-allowed bg-bg-active text-text-muted shadow-none'
              : destructive
                ? 'bg-red-600 text-white hover:bg-red-700 focus-visible:ring-error'
                : 'accent-action focus-visible:ring-accent',
          )}
        >
          {confirmText}
        </button>
      </ModalFooter>
    </ModalDialog>
  );
}
