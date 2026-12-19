import { useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import { formInputClass, primaryButtonClass } from '../components/FormControls';

export function SupportImageImport({ onImported }: { onImported: () => void }) {
  const { t } = useTranslation('fgaa');
  const [kind, setKind] = useState('servant');
  const [name, setName] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<'success' | 'failed' | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  return (
    <div className="flex flex-col gap-3 p-4">
      <p className="text-sm text-text-secondary">{t('globals.imageImportHint')}</p>
      <label>
        {t('globals.imageKind')}
        <select
          className={formInputClass}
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
      </label>
      <label>
        {t('globals.imageFile')}
        <input
          className={formInputClass}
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
      </label>
      <label>
        {t('globals.imageName')}
        <input
          className={formInputClass}
          value={name}
          disabled={busy}
          maxLength={240}
          onChange={(e) => {
            setName(e.target.value);
            setStatus(null);
            setPreview(null);
          }}
        />
      </label>
      <button
        className={primaryButtonClass}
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
            await invoke('fgaa_import_support_image', { kind, name, data });
            setStatus('success');
            onImported();
            // A preview failure must not misreport an already completed import.
            try {
              setPreview(await invoke<string>('fgaa_preview_support_image', { kind, name }));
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
        {t(busy ? 'globals.loading' : 'globals.importImage')}
      </button>
      {status && (
        <p role={status === 'failed' ? 'alert' : 'status'}>
          {t(`globals.imageImport${status === 'success' ? 'Success' : 'Failed'}`)}
        </p>
      )}
      {preview && (
        <img src={preview} alt={name} className="max-h-48 max-w-full self-start object-contain" />
      )}
    </div>
  );
}
