import { useEffect, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

/** Native modal dialog supplies focus trapping, Escape and focus restoration. */
export function NavigationDrawer({ open, onClose, title, children }: {
  open: boolean; onClose: () => void; title: string; children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const { t } = useTranslation('fgaa');
  useEffect(() => {
    const dialog = ref.current;
    if (open && !dialog?.open) dialog?.showModal();
    if (!open && dialog?.open) dialog.close();
  }, [open]);
  return <dialog ref={ref} aria-label={title} onCancel={onClose} onClose={onClose}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}
    className="fgaa-navigation-drawer mxu-overlay-surface m-0 h-dvh max-h-none w-80 max-w-[85vw] border-0 p-0 bg-bg-secondary text-text-primary backdrop:bg-black/40">
    <div className="h-full flex flex-col" onClick={event => event.stopPropagation()}>
      <header className="flex shrink-0 items-center justify-between border-b border-border p-3">
        <h2 className="font-semibold">{title}</h2>
        <button type="button" className="p-3 rounded-md hover:bg-bg-hover" aria-label={t('shell.closeNavAria')} onClick={onClose}><X size={20}/></button>
      </header>
      <div className="flex-1 min-h-0 overflow-y-auto">{children}</div>
    </div>
  </dialog>;
}
