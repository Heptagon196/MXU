import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { convertFileSrc } from '@tauri-apps/api/core';
import { formInputClass } from '@/components/FormControls';
import catalog from '@/i18n/locales/fgaa-materials.json';
import { isTauri } from '@/utils/windowUtils';
import { pickLocalizedLookup, type LocalizedLookupEntry } from './supportNames';

const entries = catalog as Record<string, LocalizedLookupEntry>;
export function MaterialIcon({ id, label }: { id: string; label: string }) {
  if (!Object.prototype.hasOwnProperty.call(entries, id)) {
    return (
      <span className="fga-material-unknown" title={label}>
        {label}
      </span>
    );
  }
  const src = isTauri() ? convertFileSrc(`materials/${id}.png`, 'fgaa-res') : `/fga/materials/${id}.png`;
  return <img className="fga-material-icon" src={src} alt={label} title={label} />;
}

export function MaterialPicker({
  selected,
  onChanged,
  onClose,
}: {
  selected: string[];
  onChanged(values: string[]): void;
  onClose(): void;
}) {
  const { t, i18n } = useTranslation('fgaa');
  const [query, setQuery] = useState('');
  const [draft, setDraft] = useState([...selected]);
  const label = (id: string) => pickLocalizedLookup(entries[id], i18n.language, id);
  const search = query.trim().toLocaleLowerCase();
  const visible = [...new Set([...draft, ...selected, ...Object.keys(entries)])].filter((id) => {
    const entry = entries[id];
    const haystack = entry ? `${id} ${Object.values(entry).filter(Boolean).join(' ')}` : id;
    return haystack.toLocaleLowerCase().includes(search);
  });
  return (
    <div className="fga-material-picker space-y-2.5">
      <div className="flex items-center gap-2">
        <input
          type="search"
          aria-label={t('materials.search')}
          placeholder={t('materials.search')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          className={`${formInputClass} min-w-0 flex-1 rounded-xl bg-bg-primary`}
        />
        <button
          type="button"
          disabled={!draft.length}
          onClick={() => setDraft([])}
          className="shrink-0 rounded-xl border border-border bg-bg-primary px-3 py-1.5 text-xs font-medium text-text-secondary hover:bg-bg-hover disabled:opacity-45"
        >
          {t('materials.clear')}
        </button>
      </div>
      <div
        className="grid max-h-[50dvh] grid-cols-3 gap-1.5 overflow-y-auto p-0.5 sm:grid-cols-5"
        role="group"
        aria-label={t('materials.title')}
      >
        {visible.map((id) => {
          const checked = draft.includes(id);
          return (
            <label
              key={id}
              className={`relative flex cursor-pointer flex-col items-center gap-1 rounded-xl border p-2 text-center transition-colors ${
                checked
                  ? 'border-accent bg-accent/12 text-accent'
                  : 'border-border bg-bg-primary text-text-primary hover:bg-bg-hover'
              }`}
              title={label(id)}
            >
              <input
                type="checkbox"
                aria-label={label(id)}
                checked={checked}
                className="absolute inset-0 z-10 h-full w-full cursor-pointer opacity-0"
                onChange={(event) =>
                  setDraft(
                    event.target.checked ? [...draft, id] : draft.filter((value) => value !== id),
                  )
                }
              />
              <MaterialIcon id={id} label={label(id)} />
              {Object.prototype.hasOwnProperty.call(entries, id) && (
                <span className="w-full truncate text-[11px] font-medium leading-tight">
                  {label(id)}
                </span>
              )}
            </label>
          );
        })}
        {!visible.length && (
          <p className="col-span-full py-6 text-center text-xs text-text-secondary">
            {t('materials.noResults')}
          </p>
        )}
      </div>
      <div className="fga-dialog-actions">
        <button type="button" onClick={onClose}>
          {t('skill.cancel')}
        </button>
        <button
          type="button"
          onClick={() => {
            onChanged(draft);
            onClose();
          }}
        >
          {t('preferences.confirm')}
        </button>
      </div>
    </div>
  );
}
