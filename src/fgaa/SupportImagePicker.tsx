import { useEffect, useState } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { Info } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { CheckboxInput, formInputClass } from '@/components/FormControls';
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
  const [query, setQuery] = useState('');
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
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const entries = [...new Set([...items, ...selected, ...values])]
    .sort((a, b) =>
      supportName(field, a, i18n.language).localeCompare(supportName(field, b, i18n.language)),
    )
    .filter(
      (name) =>
        !normalizedQuery ||
        `${name} ${supportName(field, name, i18n.language)}`.toLocaleLowerCase().includes(normalizedQuery),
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
          <button
            type="button"
            className="rounded-lg border border-border bg-bg-primary !px-3 !py-1.5 text-xs font-medium !text-text-secondary hover:bg-bg-hover hover:!text-text-primary"
            onClick={() => setDraft('')}
          >
            {t('settings.clear')}
          </button>
          <button
            type="button"
            className="rounded-lg border border-border bg-bg-primary !px-3 !py-1.5 text-xs font-medium !text-text-secondary hover:bg-bg-hover hover:!text-text-primary"
            onClick={onClose}
          >
            {t('skill.cancel')}
          </button>
          <button
            type="button"
            data-testid="support-picker-confirm-btn"
            className="accent-action rounded-lg !px-3.5 !py-1.5 text-xs font-semibold"
            onClick={() => onApply(values)}
          >
            {t('settings.applyReferences')}
          </button>
        </div>
      }
    >
      <div className="fga-support-picker space-y-2.5">
        <div
          role="note"
          data-testid="support-picker-legacy-notice"
          className="flex items-start gap-2 rounded-xl border border-border bg-bg-primary px-3 py-2 text-xs text-text-secondary"
        >
          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-text-muted" aria-hidden="true" />
          <span className="min-w-0 break-words">{t('supportLegacy.positioningNotice')}</span>
        </div>
        {!native && <p className="text-xs text-text-secondary">{t('settings.supportNativeOnly')}</p>}
        {error && (
          <p role="alert" className="text-xs text-error">
            {t('settings.supportReadFailed')}{' '}
            <button type="button" className="underline" onClick={() => setRevision((x) => x + 1)}>
              {t('retry')}
            </button>
          </p>
        )}
        <div className="flex items-center gap-2">
          <input
            type="search"
            value={query}
            placeholder={t('catalog.search')}
            aria-label={t('catalog.search')}
            onChange={(e) => setQuery(e.target.value)}
            className={`${formInputClass} min-w-0 flex-1 rounded-xl bg-bg-primary text-xs`}
          />
          {native && (
            <button
              type="button"
              disabled={busy}
              className="shrink-0 rounded-xl border border-border bg-bg-primary px-2.5 py-1.5 text-xs font-medium text-text-primary hover:bg-bg-hover disabled:opacity-50"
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
        </div>
        {busy && <p role="status" className="text-xs text-text-secondary">{t('globals.loading')}</p>}
        {entries.length === 0 && !busy && <p className="text-xs text-text-secondary">{t('settings.supportEmpty')}</p>}
        <div className="grid max-h-[42dvh] grid-cols-2 gap-1.5 overflow-y-auto sm:grid-cols-3">
          {entries.map((name) => {
            const checked = values.includes(name);
            return (
              <label
                key={name}
                className={`flex cursor-pointer items-center gap-2 rounded-xl border px-2.5 py-2 text-xs transition-colors ${
                  checked
                    ? 'border-accent bg-accent/12 text-accent'
                    : 'border-border bg-bg-primary text-text-primary hover:bg-bg-hover'
                }`}
              >
                <CheckboxInput
                  checked={checked}
                  onChange={(event) =>
                    setDraft(
                      (event.target.checked
                        ? [...values, name]
                        : values.filter((x) => x !== name)
                      ).join('\n'),
                    )
                  }
                />
                <span className="min-w-0 truncate">
                  {supportName(field, name, i18n.language)}
                  {!items.includes(name) && (
                    <>
                      {' '}
                      <small className="ml-1 opacity-70">{t('settings.supportUnresolved')}</small>
                    </>
                  )}
                </span>
              </label>
            );
          })}
        </div>
        <details className="rounded-xl border border-border bg-bg-primary px-3 py-2 text-xs">
          <summary className="cursor-pointer font-medium text-text-secondary">
            {t('settings.editReferences')}
          </summary>
          <label className="mt-2 block space-y-1">
            <span>{t(`settings.${field}`)}</span>
            <textarea
              rows={3}
              className={`${formInputClass} w-full rounded-lg p-2 text-xs`}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
            />
          </label>
          <p className="mt-1 text-[11px] text-text-muted">{t('settings.referenceHint')}</p>
        </details>
        {copied !== null && (
          <p role="status" className="text-xs text-emerald-600 dark:text-emerald-400">
            {t('settings.supportExtracted', { count: copied })}
          </p>
        )}
      </div>
    </ConfigSubpage>
  );
}
