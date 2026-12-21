import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import { ConfigSubpage } from './ConfigSubpage';
import { CheckboxInput, formButtonClass, formInputClass, primaryButtonClass } from '../components/FormControls';

type Candidate = { file: string; image?: string; checked: boolean; name: string; failed: boolean };

export function SupportCaptureNamer({
  session,
  server = null,
  onClosed,
}: {
  session: string;
  server?: string | null;
  onClosed?: () => void;
}) {
  const { t } = useTranslation('fgaa');
  const [open, setOpen] = useState(true);
  const [items, setItems] = useState<Candidate[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(false);
    invoke<string[]>('fgaa_list_captured_support_images', { session })
      .then(async (files) => {
        const candidates = await Promise.all(
          files.map(async (file) => {
            let image: string | undefined;
            try {
              image = await invoke<string>('fgaa_preview_captured_support_image', {
                session,
                file,
              });
            } catch {
              /* Keep an unreadable candidate visible. */
            }
            return { file, image, checked: false, name: '', failed: !image };
          }),
        );
        if (alive) setItems(candidates);
      })
      .catch(() => {
        if (alive) setError(true);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [session, revision]);
  const update = (file: string, change: Partial<Candidate>) =>
    setItems((current) =>
      current.map((item) => (item.file === file ? { ...item, ...change } : item)),
    );
  return (
    <>
      <button type="button" className={`${formButtonClass} mt-2`} onClick={() => setOpen(true)}>
        {t('globals.nameCapturedImages')}
      </button>
      {open && (
        <ConfigSubpage
          title={t('globals.nameCapturedImages')}
          onClose={() => {
            if (!saving) {
              setOpen(false);
              onClosed?.();
            }
          }}
          footer={
            <button
              type="button"
              className={primaryButtonClass}
              disabled={loading || saving || !items.some((item) => item.checked)}
              onClick={async () => {
                setSaving(true);
                try {
                  for (const item of items.filter((item) => item.checked)) {
                    if (!item.name.trim()) {
                      update(item.file, { failed: true });
                      continue;
                    }
                    try {
                      await invoke('fgaa_save_captured_support_image', {
                        session,
                        file: item.file,
                        name: `${item.name}.png`,
                        ...(server ? { server } : {}),
                      });
                      setItems((current) =>
                        current.filter((candidate) => candidate.file !== item.file),
                      );
                    } catch {
                      update(item.file, { failed: true });
                    }
                  }
                } finally {
                  setSaving(false);
                }
              }}
            >
              {t(saving ? 'globals.loading' : 'globals.saveCapturedImages')}
            </button>
          }
        >
          <p className="p-4 text-sm text-text-secondary">{t('globals.captureNamingHint')}</p>
          {loading && (
            <p role="status" className="p-4">
              {t('globals.loading')}
            </p>
          )}
          {error && (
            <div className="p-4">
              <p role="alert">{t('settings.supportReadFailed')}</p>
              <button
                type="button"
                className={formButtonClass}
                onClick={() => setRevision((value) => value + 1)}
              >
                {t('globals.refreshStorage')}
              </button>
            </div>
          )}
          {!loading && !error && !items.length && (
            <p role="status" className="p-4">
              {t('globals.noCapturedImages')}
            </p>
          )}
          {items.map((item) => (
            <div key={item.file} className="flex flex-col gap-3 border-b border-border p-4">
              <label className="flex items-center gap-3">
                <CheckboxInput
                  checked={item.checked}
                  disabled={saving || !item.image}
                  onChange={(event) => update(item.file, { checked: event.target.checked })}
                />
                {t(`globals.imageKinds.${item.file.split('_')[0]}`)}{' '}
                {Number(item.file.split('_')[1].split('.')[0]) + 1}
                {item.image && (
                  <img
                    src={item.image}
                    alt={item.file}
                    className="max-h-32 max-w-[50%] object-contain"
                  />
                )}
              </label>
              {item.checked && (
                <label className="flex flex-col gap-2">
                  {t('globals.imageName')}
                  <input
                    className={formInputClass}
                    value={item.name}
                    disabled={saving}
                    maxLength={236}
                    onChange={(event) =>
                      update(item.file, { name: event.target.value, failed: false })
                    }
                  />
                </label>
              )}
              {item.failed && <p role="alert">{t('globals.imageImportFailed')}</p>}
            </div>
          ))}
        </ConfigSubpage>
      )}
    </>
  );
}
