import { useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  ModalPortal,
  useBackdropPointerClose,
  useModalFocusTrap,
} from '@/components/ui/Modal';

/**
 * Unified ModalPortal navigation drawer stacked at z-40.
 * Avoids native HTMLDialogElement Top Layer inertness so higher modals
 * (e.g. ConfirmDialog at z-50, ConfigSubpage at z-[150]) remain visible,
 * interactive, and focusable above the drawer.
 */
export function NavigationDrawer({
  open,
  onClose,
  title,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const { t } = useTranslation('fgaa');

  const { modalId } = useModalFocusTrap({
    active: open,
    containerRef: panelRef,
    onEscape: onClose,
    zIndex: 40,
  });

  const backdropPointer = useBackdropPointerClose({
    enabled: open,
    onClose,
    modalId,
  });

  if (!open) return null;

  return (
    <ModalPortal>
      <div
        data-modal-z-index={40}
        className="fixed inset-0 z-40 flex bg-black/50 backdrop-blur-xs"
        onPointerDown={backdropPointer.onPointerDown}
        onPointerUp={backdropPointer.onPointerUp}
        onPointerCancel={backdropPointer.onPointerCancel}
      >
        <div
          ref={panelRef}
          role="dialog"
          aria-modal="true"
          aria-label={title}
          data-open="true"
          data-modal-z-index={40}
          className="fgaa-navigation-drawer mxu-overlay-surface flex h-dvh max-h-none w-80 max-w-[85vw] flex-col border-r border-border bg-bg-secondary text-text-primary shadow-2xl motion-safe:animate-[fgaa-drawer-enter_180ms_ease-out]"
        >
          <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-bg-secondary/95 pb-3 pl-[calc(1rem+env(safe-area-inset-left,0px))] pr-4 pt-[calc(0.75rem+env(safe-area-inset-top,0px))]">
            <h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-text-primary">
              {title}
            </h2>
            <button
              type="button"
              className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-border/80 bg-bg-primary/80 text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              aria-label={t('shell.closeNavAria')}
              onClick={onClose}
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto pb-[env(safe-area-inset-bottom,0px)] pl-[env(safe-area-inset-left,0px)]">
            {children}
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}
