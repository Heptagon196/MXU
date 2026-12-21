import { useEffect, useId, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  SettingsSectionBlock,
  settingsSelectClass,
} from '@/components/settings/SettingsPrimitives';

export function SupportImageBrowser({
  revision,
  server = null,
}: {
  revision: number;
  server?: string | null;
}) {
  const { t } = useTranslation('fgaa');
  const kindId = useId();
  const savedId = useId();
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
    invoke<string[]>('fgaa_list_support_image_files', server ? { kind, server } : { kind })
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
  }, [kind, revision, server]);

  useEffect(() => {
    let alive = true;
    setImage(null);
    if (selected) {
      setError(false);
      invoke<string>(
        'fgaa_preview_support_image',
        server ? { kind, name: selected, server } : { kind, name: selected },
      )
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
  }, [kind, selected, revision, server]);

  return (
    <SettingsSectionBlock title={t('globals.browseImages')}>
      <div className="space-y-3 p-4">
        <div className="space-y-1.5">
          <label htmlFor={kindId} className="block text-sm text-text-primary">
            {t('globals.browseImageKind')}
          </label>
          <select
            id={kindId}
            className={`${settingsSelectClass} w-full`}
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
        </div>

        <div className="space-y-1.5">
          <label htmlFor={savedId} className="block text-sm text-text-primary">
            {t('globals.savedImage')}
          </label>
          <select
            id={savedId}
            className={`${settingsSelectClass} w-full`}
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
        </div>

        {loading && (
          <div role="status" className="flex items-center gap-2 text-xs text-text-secondary">
            <Loader2 className="h-4 w-4 shrink-0 animate-spin text-accent" />
            <span>{t('globals.loading')}</span>
          </div>
        )}

        {error && (
          <p
            role="alert"
            className="rounded-xl border border-error/30 bg-error/10 px-3 py-2 text-xs text-error"
          >
            {t('settings.supportReadFailed')}
          </p>
        )}

        {image && (
          <img
            src={image}
            alt={selected}
            className="max-h-64 max-w-full self-start rounded-xl border border-border object-contain"
          />
        )}
      </div>
    </SettingsSectionBlock>
  );
}
