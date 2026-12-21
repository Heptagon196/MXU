import { useId, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  SettingsSectionBlock,
  settingsInputClass,
  settingsPrimaryButtonClass,
  settingsSelectClass,
} from '@/components/settings/SettingsPrimitives';

export function SupportImageImport({
  server = null,
  onImported,
}: {
  server?: string | null;
  onImported: () => void;
}) {
  const { t } = useTranslation('fgaa');
  const kindId = useId();
  const fileId = useId();
  const nameId = useId();
  const [kind, setKind] = useState('servant');
  const [name, setName] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<'success' | 'failed' | null>(null);
  const [preview, setPreview] = useState<string | null>(null);

  return (
    <SettingsSectionBlock
      title={t('globals.importImage')}
      description={t('globals.imageImportHint')}
    >
      <div className="space-y-3 p-4">
        <div className="space-y-1.5">
          <label htmlFor={kindId} className="block text-sm text-text-primary">
            {t('globals.imageKind')}
          </label>
          <select
            id={kindId}
            className={`${settingsSelectClass} w-full`}
            value={kind}
            disabled={busy}
            onChange={(e) => {
              setKind(e.target.value);
              setStatus(null);
              setPreview(null);
            }}
          >
            {['servant', 'ce', 'friend'].map((value) => (
              <option key={value} value={value}>
                {t(`globals.imageKinds.${value}`)}
              </option>
            ))}
          </select>
        </div>

        <div className="space-y-1.5">
          <label htmlFor={fileId} className="block text-sm text-text-primary">
            {t('globals.imageFile')}
          </label>
          <input
            id={fileId}
            className={settingsInputClass}
            type="file"
            accept="image/png,.png"
            disabled={busy}
            onChange={(e) => {
              const selected = e.target.files?.[0] ?? null;
              setFile(selected);
              setName(selected?.name ?? '');
              setStatus(null);
              setPreview(null);
            }}
          />
        </div>

        <div className="space-y-1.5">
          <label htmlFor={nameId} className="block text-sm text-text-primary">
            {t('globals.imageName')}
          </label>
          <input
            id={nameId}
            className={settingsInputClass}
            value={name}
            disabled={busy}
            maxLength={240}
            onChange={(e) => {
              setName(e.target.value);
              setStatus(null);
              setPreview(null);
            }}
          />
        </div>

        <div>
          <button
            className={settingsPrimaryButtonClass}
            disabled={busy || !file || !name}
            type="button"
            onClick={async (event) => {
              event.preventDefault();
              if (!file || busy) return;
              setBusy(true);
              setStatus(null);
              setPreview(null);
              try {
                if (file.size > 4 * 1024 * 1024) throw new Error('size');
                const data = await new Promise<string>((resolve, reject) => {
                  const reader = new FileReader();
                  reader.onload = () => resolve(String(reader.result).split(',')[1]);
                  reader.onerror = () => reject(reader.error);
                  reader.readAsDataURL(file);
                });
                await invoke(
                  'fgaa_import_support_image',
                  server ? { kind, name, data, server } : { kind, name, data },
                );
                setStatus('success');
                onImported();
                // A preview failure must not misreport an already completed import.
                try {
                  setPreview(
                    await invoke<string>(
                      'fgaa_preview_support_image',
                      server ? { kind, name, server } : { kind, name },
                    ),
                  );
                } catch {
                  /* Import remains successful. */
                }
              } catch {
                setStatus('failed');
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy && <Loader2 className="h-4 w-4 animate-spin" />}
            <span>{t(busy ? 'globals.loading' : 'globals.importImage')}</span>
          </button>
        </div>

        {status && (
          <p
            role={status === 'failed' ? 'alert' : 'status'}
            className={
              status === 'failed'
                ? 'rounded-xl border border-error/30 bg-error/10 px-3 py-2 text-xs text-error'
                : 'rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-600 dark:text-emerald-400'
            }
          >
            {t(`globals.imageImport${status === 'success' ? 'Success' : 'Failed'}`)}
          </p>
        )}

        {preview && (
          <img
            src={preview}
            alt={name}
            className="max-h-48 max-w-full self-start rounded-xl border border-border object-contain"
          />
        )}
      </div>
    </SettingsSectionBlock>
  );
}
