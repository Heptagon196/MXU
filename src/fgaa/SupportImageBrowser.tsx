import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import { formInputClass } from '../components/FormControls';

export function SupportImageBrowser({ revision }: { revision: number }) {
  const { t } = useTranslation('fgaa');
  const [kind, setKind] = useState('servant');
  const [files, setFiles] = useState<string[]>([]);
  const [selected, setSelected] = useState('');
  const [image, setImage] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    let alive = true;
    setFiles([]);
    setSelected('');
    setImage(null);
    setError(false);
    setLoading(true);
    invoke<string[]>('fgaa_list_support_image_files', { kind })
      .then((names) => {
        if (alive) setFiles(names);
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
  }, [kind, revision]);
  useEffect(() => {
    let alive = true;
    setImage(null);
    if (selected) {
      setError(false);
      invoke<string>('fgaa_preview_support_image', { kind, name: selected })
        .then((data) => {
          if (alive) setImage(data);
        })
        .catch(() => {
          if (alive) setError(true);
        });
    }
    return () => {
      alive = false;
    };
  }, [kind, selected, revision]);
  return (
    <div className="flex flex-col gap-3 border-t border-border p-4">
      <h3 className="font-medium">{t('globals.browseImages')}</h3>
      <label>
        {t('globals.browseImageKind')}
        <select
          className={formInputClass}
          value={kind}
          onChange={(event) => {
            setSelected('');
            setKind(event.target.value);
          }}
        >
          {['servant', 'ce', 'friend'].map((value) => (
            <option value={value} key={value}>
              {t(`globals.imageKinds.${value}`)}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t('globals.savedImage')}
        <select
          className={formInputClass}
          value={selected}
          disabled={loading || !files.length}
          onChange={(event) => setSelected(event.target.value)}
        >
          <option value="">
            {t(
              loading
                ? 'globals.loading'
                : files.length
                  ? 'globals.chooseImage'
                  : 'globals.noImages',
            )}
          </option>
          {files.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
      </label>
      {error && <p role="alert">{t('settings.supportReadFailed')}</p>}
      {image && (
        <img src={image} alt={selected} className="max-h-64 max-w-full self-start object-contain" />
      )}
    </div>
  );
}
