import { useEffect, useRef, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import clsx from 'clsx';

const activeModalStack: symbol[] = [];

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

interface ModalFocusTrapOptions {
  active?: boolean;
  containerRef: RefObject<HTMLElement | null>;
  initialFocusRef?: RefObject<HTMLElement | null>;
  onEscape: () => void;
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (element) =>
      element.getAttribute('aria-hidden') !== 'true' &&
      !element.closest('[inert]') &&
      element.getClientRects().length > 0,
  );
}

/** 为模态框提供 Escape 关闭、Tab 循环、初始焦点和关闭后的焦点恢复。 */
export function useModalFocusTrap({
  active = true,
  containerRef,
  initialFocusRef,
  onEscape,
}: ModalFocusTrapOptions): void {
  const onEscapeRef = useRef(onEscape);

  useEffect(() => {
    onEscapeRef.current = onEscape;
  }, [onEscape]);

  useEffect(() => {
    if (!active) return;

    const modalId = Symbol();
    activeModalStack.push(modalId);
    const previouslyFocused = document.activeElement as HTMLElement | null;
    const container = containerRef.current;
    const initialFocus =
      initialFocusRef?.current ?? (container && getFocusableElements(container)[0]);
    initialFocus?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (activeModalStack[activeModalStack.length - 1] !== modalId) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        onEscapeRef.current();
        return;
      }

      if (event.key !== 'Tab') return;

      const currentContainer = containerRef.current;
      if (!currentContainer) return;

      const focusableElements = getFocusableElements(currentContainer);
      if (focusableElements.length === 0) {
        event.preventDefault();
        return;
      }

      const first = focusableElements[0];
      const last = focusableElements[focusableElements.length - 1];
      const focused = document.activeElement as HTMLElement | null;

      if (event.shiftKey) {
        if (!focused || focused === first || !currentContainer.contains(focused)) {
          event.preventDefault();
          last.focus();
        }
      } else if (!focused || focused === last || !currentContainer.contains(focused)) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      const index = activeModalStack.indexOf(modalId);
      if (index >= 0) activeModalStack.splice(index, 1);
      if (previouslyFocused?.isConnected) previouslyFocused.focus();
    };
  }, [active, containerRef, initialFocusRef]);
}

/** 将模态框脱离局部 transform、overflow 和 stacking context。 */
export function ModalPortal({ children }: { children: ReactNode }) {
  if (typeof document === 'undefined') return null;
  return createPortal(children, document.body);
}

export interface ModalDialogProps {
  open: boolean;
  onClose: () => void;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  role?: 'dialog' | 'alertdialog';
  zIndexClass?: string;
  backdropClassName?: string;
  panelClassName?: string;
  closeOnBackdrop?: boolean;
  closeOnEscape?: boolean;
  initialFocusRef?: RefObject<HTMLElement | null>;
  id?: string;
  'data-testid'?: string;
  children: ReactNode;
}

/** 通用标准模态框：内置 ModalPortal、焦点陷阱、Escape/遮罩关闭、mxu-overlay-surface 与 85vh 内部滚动约束。 */
export function ModalDialog({
  open,
  onClose,
  ariaLabel,
  ariaLabelledBy,
  role = 'dialog',
  zIndexClass = 'z-50',
  backdropClassName,
  panelClassName,
  closeOnBackdrop = true,
  closeOnEscape = true,
  initialFocusRef,
  id,
  'data-testid': dataTestId,
  children,
}: ModalDialogProps) {
  const panelRef = useRef<HTMLDivElement>(null);

  useModalFocusTrap({
    active: open,
    containerRef: panelRef,
    initialFocusRef,
    onEscape: () => {
      if (closeOnEscape) onClose();
    },
  });

  if (!open) return null;

  const hasCustomAlign = /(?:^|\s)items-/.test(backdropClassName ?? '');
  const hasCustomPadding = /(?:^|\s)p(?:[xytrbl])?-/.test(backdropClassName ?? '');
  const hasCustomBackdropBg = /(?:^|\s)bg-/.test(backdropClassName ?? '');

  const hasCustomRadius = /(?:^|\s)rounded(?:$|\s|-)/.test(panelClassName ?? '');
  const hasCustomMaxHeight = /(?:^|\s)max-h-/.test(panelClassName ?? '');
  const hasCustomBorderColor =
    /(?:^|\s)border-(?!0\b|2\b|4\b|8\b|t\b|r\b|b\b|l\b|x\b|y\b|s\b|e\b|solid\b|dashed\b|dotted\b|double\b|none\b|collapse\b|separate\b)/.test(
      panelClassName ?? '',
    );

  return (
    <ModalPortal>
      <div
        className={clsx(
          'fixed inset-0 flex justify-center backdrop-blur-xs',
          !hasCustomAlign && 'items-center',
          !hasCustomPadding && 'p-4',
          !hasCustomBackdropBg && 'bg-black/50',
          zIndexClass,
          backdropClassName,
        )}
        onMouseDown={(event) => {
          if (closeOnBackdrop && event.target === event.currentTarget) {
            onClose();
          }
        }}
      >
        <div
          ref={panelRef}
          id={id}
          data-testid={dataTestId}
          role={role}
          aria-modal="true"
          aria-label={ariaLabel}
          aria-labelledby={ariaLabelledBy}
          className={clsx(
            'mxu-overlay-surface flex w-full flex-col overflow-hidden border bg-bg-secondary shadow-2xl',
            !hasCustomMaxHeight && 'max-h-[85vh]',
            !hasCustomRadius && 'rounded-2xl',
            !hasCustomBorderColor && 'border-border',
            panelClassName,
          )}
          onMouseDown={(event) => event.stopPropagation()}
        >
          {children}
        </div>
      </div>
    </ModalPortal>
  );
}
