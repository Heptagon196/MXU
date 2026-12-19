import { useEffect, useState } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import { ConfigSubpage } from './ConfigSubpage';
import { supportName } from './supportNames';

export function SupportImagePicker({
  field,
  selected,
  onApply,
  onClose,
}: {
  field: string;
  selected: string[];
  onApply(values: string[]): void;
  onClose(): void;
}) {
  const { t, i18n } = useTranslation('fgaa');
  const kind =
    field === 'support_pref_servant_list'
      ? 'servant'
      : field === 'support_pref_ce_list'
        ? 'ce'
        : 'friend';
  const native = isTauri();
  const [draft, setDraft] = useState(selected.join('\n'));
  const [items, setItems] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [revision, setRevision] = useState(0);
  const [copied, setCopied] = useState<number | null>(null);
  const values = [
    ...new Set(
      draft
        .split(/\r?\n/)
        .map((value) => value.trim())
        .filter(Boolean),
    ),
  ];
  const entries = [...new Set([...items, ...selected, ...values])].sort((a, b) =>
    supportName(field, a, i18n.language).localeCompare(supportName(field, b, i18n.language)),
  );
  useEffect(() => {
    if (!native) return;
    let active = true;
    setBusy(true);
    setError(false);
    invoke<string[]>('fgaa_list_support_images', { kind })
      .then((result) => {
        if (active) setItems(result);
      })
      .catch(() => {
        if (active) setError(true);
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [kind, native, revision]);
  return (
    <ConfigSubpage
      compact
      title={t(`settings.${field}`)}
      onClose={onClose}
      footer={
        <div className="fga-support-picker-actions">
          <button onClick={() => setDraft('')}>{t('settings.clear')}</button>
          <button onClick={onClose}>{t('skill.cancel')}</button>
          <button onClick={() => onApply(values)}>{t('settings.applyReferences')}</button>
        </div>
      }
    >
      <div className="fga-support-picker">
        {!native && <p>{t('settings.supportNativeOnly')}</p>}
        {error && (
          <p role="alert">
            {t('settings.supportReadFailed')}{' '}
            <button onClick={() => setRevision((x) => x + 1)}>{t('retry')}</button>
          </p>
        )}
        {busy && <p role="status">{t('globals.loading')}</p>}
        {entries.length === 0 && !busy && <p>{t('settings.supportEmpty')}</p>}
        <div className="fga-support-picker-list">
          {entries.map((name) => (
            <label key={name}>
              <input
                type="checkbox"
                checked={values.includes(name)}
                onChange={(event) =>
                  setDraft(
                    (event.target.checked
                      ? [...values, name]
                      : values.filter((x) => x !== name)
                    ).join('\n'),
                  )
                }
              />
              <span>
                {supportName(field, name, i18n.language)}
                {!items.includes(name) && <small>{t('settings.supportUnresolved')}</small>}
              </span>
            </label>
          ))}
        </div>
        <details>
          <summary>{t('settings.editReferences')}</summary>
          <label>
            {t(`settings.${field}`)}
            <textarea rows={3} value={draft} onChange={(event) => setDraft(event.target.value)} />
          </label>
          <p>{t('settings.referenceHint')}</p>
        </details>
        {native && (
          <button
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setError(false);
              try {
                setCopied(await invoke<number>('fgaa_extract_support_images'));
                setRevision((x) => x + 1);
              } catch {
                setError(true);
              } finally {
                setBusy(false);
              }
            }}
          >
            {t('settings.extractSupport')}
          </button>
        )}
        {copied !== null && (
          <p role="status">{t('settings.supportExtracted', { count: copied })}</p>
        )}
      </div>
    </ConfigSubpage>
  );
}
