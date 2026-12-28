import { useRef, type ReactNode } from 'react';
import { ArrowLeft, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  isTopMostModal,
  ModalPortal,
  useBackdropPointerClose,
  useModalFocusTrap,
  useSheetSwipeToDismiss,
} from '@/components/ui/Modal';
import './battlePreferences.css';

export function ConfigSubpage({
  title,
  onClose,
  children,
  compact = false,
  footer,
}: {
  title: string;
  onClose(): void;
  children: ReactNode;
  compact?: boolean;
  footer?: ReactNode;
}) {
  const { t } = useTranslation('fgaa');
  const root = useRef<HTMLDivElement>(null);
  const nativeInsets = typeof window !== 'undefined' && '__FGAA_ANDROID__' in window;

  const { modalId } = useModalFocusTrap({
    containerRef: root,
    onEscape: onClose,
    zIndex: 150,
  });

  const backdropPointer = useBackdropPointerClose({
    enabled: compact,
    onClose,
    modalId,
  });

  const sheetSwipe = useSheetSwipeToDismiss({
    enabled: compact,
    panelRef: root,
    onDismiss: onClose,
    modalId,
  });

  return (
    <ModalPortal>
      <div
        className={compact ? 'fga-config-dialog-backdrop' : undefined}
        data-native-insets={nativeInsets ? 'true' : undefined}
        data-modal-z-index={150}
        onPointerDown={compact ? backdropPointer.onPointerDown : undefined}
        onPointerUp={compact ? backdropPointer.onPointerUp : undefined}
        onPointerCancel={compact ? backdropPointer.onPointerCancel : undefined}
      >
        <div
          ref={root}
          className={`mxu-overlay-surface fga-config-surface fga-config-subpage ${compact ? 'fga-config-dialog' : ''}`}
          role="dialog"
          aria-modal="true"
          aria-label={title}
          data-compact={compact ? 'true' : 'false'}
          data-modal-z-index={150}
          data-native-insets={nativeInsets ? 'true' : undefined}
          data-sheet-dragging={compact && sheetSwipe.isDragging ? 'true' : undefined}
          style={compact ? sheetSwipe.panelStyle : undefined}
          onPointerDown={compact ? sheetSwipe.onHandlePointerDown : undefined}
          onContextMenu={(event) => {
            if (event.defaultPrevented) return;
            if (!isTopMostModal(modalId)) return;
            if (root.current && event.target instanceof Node && !root.current.contains(event.target)) {
              return;
            }
            event.preventDefault();
            event.stopPropagation();
            onClose();
          }}
        >
          {compact && (
            <div
              className="fga-config-dialog-handle"
              data-modal-mobile-handle="true"
              aria-hidden="true"
            />
          )}
          <header className="fga-config-subpage-header">
            {compact ? (
              <>
                <h1>{title}</h1>
                <button
                  type="button"
                  aria-label={`${t('battleLibrary.close')} ${title}`}
                  onClick={onClose}
                >
                  <X size={16} aria-hidden="true" />
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  aria-label={t('skill.back')}
                  onClick={onClose}
                >
                  <ArrowLeft size={18} aria-hidden="true" />
                </button>
                <h1>{title}</h1>
              </>
            )}
          </header>
          <div className="fga-config-subpage-content">{children}</div>
          {footer && <footer className="fga-config-subpage-footer">{footer}</footer>}
        </div>
      </div>
    </ModalPortal>
  );
}
