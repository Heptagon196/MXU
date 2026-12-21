import { useRef, type ReactNode } from 'react';
import { ArrowLeft } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ModalPortal, useModalFocusTrap } from '@/components/ui/Modal';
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
  useModalFocusTrap({ containerRef: root, onEscape: onClose });
  return (
    <ModalPortal>
      <div
        className={compact ? 'fga-config-dialog-backdrop' : undefined}
        onMouseDown={
          compact
            ? (event) => {
                if (event.target === event.currentTarget) onClose();
              }
            : undefined
        }
      >
        <div
          ref={root}
          className={`mxu-overlay-surface fga-config-surface fga-config-subpage ${compact ? 'fga-config-dialog' : ''}`}
          role="dialog"
          aria-modal="true"
          aria-label={title}
          onContextMenu={(event) => {
            if (event.defaultPrevented) return;
            event.preventDefault();
            event.stopPropagation();
            onClose();
          }}
        >
          <header>
            <button type="button" aria-label={t('skill.back')} onClick={onClose}>
              <ArrowLeft />
            </button>
            <h1>{title}</h1>
          </header>
          <div className="fga-config-subpage-content">{children}</div>
          {footer && <footer className="fga-config-subpage-footer">{footer}</footer>}
        </div>
      </div>
    </ModalPortal>
  );
}
