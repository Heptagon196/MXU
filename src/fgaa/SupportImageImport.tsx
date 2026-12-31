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

/**
 * Composes a backend-compatible FGA relative support image path (`name.png` or `group/name.png`).
 * Preserves backward compatibility if the user enters a relative path directly into `rawName`.
 */
export function composeSupportImagePath(group: string, rawName: string): string {
  const cleanName = rawName.trim().replace(/^\/+|\/+$/g, '');
  if (!cleanName) return '';
  const withExt = cleanName.toLowerCase().endsWith('.png') ? cleanName : `${cleanName}.png`;
  const cleanGroup = group.trim().replace(/^\/+|\/+$/g, '');
  if (!cleanGroup) return withExt;
  return `${cleanGroup}/${withExt}`;
}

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
  const groupId = useId();
  const nameId = useId();
  const [kind, setKind] = useState('servant');
  const [group, setGroup] = useState('');
  const [name, setName] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<'success' | 'failed' | null>(null);
  const [preview, setPreview] = useState<string | null>(null);

  const resolvedPath = composeSupportImagePath(group, name);

  return (
    <SettingsSectionBlock
      title={t('globals.importImage')}
      description={`${t('supportLegacy.positioningNotice')} · ${t('globals.imageImportHint')}`}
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
              setName(selected ? selected.name.replace(/\.png$/i, '') : '');
              setStatus(null);
              setPreview(null);
            }}
          />
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <label htmlFor={groupId} className="block text-sm text-text-primary">
              {t('supportLegacy.groupLabel')}
            </label>
            <input
              id={groupId}
              data-testid="support-import-group-input"
              className={settingsInputClass}
              value={group}
              disabled={busy}
              maxLength={120}
              placeholder={t('supportLegacy.groupPlaceholder')}
              onChange={(e) => {
                setGroup(e.target.value);
                setStatus(null);
                setPreview(null);
              }}
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor={nameId} className="block text-sm text-text-primary">
              {t('supportLegacy.itemNameLabel')}
            </label>
            <input
              id={nameId}
              data-testid="support-import-name-input"
              className={settingsInputClass}
              value={name}
              disabled={busy}
              maxLength={236}
              placeholder={t('supportLegacy.itemNamePlaceholder')}
              onChange={(e) => {
                setName(e.target.value);
                setStatus(null);
                setPreview(null);
              }}
            />
          </div>
        </div>

        {resolvedPath && (
          <p className="font-mono text-xs text-text-secondary" data-testid="support-import-path-preview">
            {t('supportLegacy.resolvedPathPreview', { path: resolvedPath })}
          </p>
        )}

        <div>
          <button
            className={settingsPrimaryButtonClass}
            disabled={busy || !file || !resolvedPath}
            type="button"
            onClick={async (event) => {
              event.preventDefault();
              if (!file || busy || !resolvedPath) return;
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
                  server ? { kind, name: resolvedPath, data, server } : { kind, name: resolvedPath, data },
                );
                setStatus('success');
                onImported();
                // A preview failure must not misreport an already completed import.
                try {
                  setPreview(
                    await invoke<string>(
                      'fgaa_preview_support_image',
                      server ? { kind, name: resolvedPath, server } : { kind, name: resolvedPath },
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
            alt={resolvedPath}
            className="max-h-48 max-w-full self-start rounded-xl border border-border object-contain"
          />
        )}
      </div>
    </SettingsSectionBlock>
  );
}
