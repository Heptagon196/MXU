import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';

export function NavigationEvidenceImage({ hash }: { hash: string }) {
  const { t } = useTranslation('fgaa');
  const [open, setOpen] = useState(false);
  const [image, setImage] = useState<string>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!open) return;
    let alive = true;
    invoke<string>('fgaa_preview_navigation_evidence', { hash })
      .then(value => { if (alive) setImage(value); })
      .catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [hash, open]);
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer text-text-secondary">{t('runtime.navigationImage')}</summary>
    {failed ? <p>{t('runtime.navigationImageUnavailable')}</p>
      : image ? <img src={image} alt={t('runtime.navigationImage')} className="mt-2 max-h-80 max-w-full object-contain" />
        : open ? <p>{t('runtime.navigationImageLoading')}</p> : null}
  </details>;
}
