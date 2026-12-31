import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Info } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ConfigSubpage } from './ConfigSubpage';
import { CheckboxInput, formButtonClass, formInputClass, primaryButtonClass } from '../components/FormControls';
import { composeSupportImagePath } from './SupportImageImport';

type Candidate = {
  file: string;
  image?: string;
  checked: boolean;
  group: string;
  name: string;
  failed: boolean;
};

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
            return { file, image, checked: false, group: '', name: '', failed: !image };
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
                    const resolvedName = composeSupportImagePath(item.group, item.name);
                    if (!resolvedName) {
                      update(item.file, { failed: true });
                      continue;
                    }
                    try {
                      await invoke('fgaa_save_captured_support_image', {
                        session,
                        file: item.file,
                        name: resolvedName,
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
          <div className="space-y-2 p-4 pb-2">
            <div
              role="note"
              data-testid="capture-namer-legacy-notice"
              className="flex items-start gap-2 rounded-xl border border-border bg-bg-secondary px-3 py-2 text-xs text-text-secondary"
            >
              <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-text-muted" aria-hidden="true" />
              <span className="min-w-0 break-words">{t('supportLegacy.positioningNotice')}</span>
            </div>
            <p className="text-sm text-text-secondary">{t('globals.captureNamingHint')}</p>
          </div>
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
          {items.map((item) => {
            const resolvedPath = composeSupportImagePath(item.group, item.name);
            return (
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
                  <div className="space-y-2">
                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                      <label className="flex flex-col gap-1.5 text-xs font-medium text-text-secondary">
                        <span>{t('supportLegacy.groupLabel')}</span>
                        <input
                          className={formInputClass}
                          value={item.group}
                          disabled={saving}
                          maxLength={120}
                          placeholder={t('supportLegacy.groupPlaceholder')}
                          onChange={(event) =>
                            update(item.file, { group: event.target.value, failed: false })
                          }
                        />
                      </label>
                      <label className="flex flex-col gap-1.5 text-xs font-medium text-text-secondary">
                        <span>{t('supportLegacy.itemNameLabel')}</span>
                        <input
                          className={formInputClass}
                          value={item.name}
                          disabled={saving}
                          maxLength={236}
                          placeholder={t('supportLegacy.itemNamePlaceholder')}
                          onChange={(event) =>
                            update(item.file, { name: event.target.value, failed: false })
                          }
                        />
                      </label>
                    </div>
                    {resolvedPath && (
                      <p className="font-mono text-xs text-text-muted">
                        {t('supportLegacy.resolvedPathPreview', { path: resolvedPath })}
                      </p>
                    )}
                  </div>
                )}
                {item.failed && <p role="alert">{t('globals.imageImportFailed')}</p>}
              </div>
            );
          })}
        </ConfigSubpage>
      )}
    </>
  );
}
