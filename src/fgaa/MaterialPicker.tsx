import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import catalog from '@/i18n/locales/fgaa-materials.json';

const entries: Record<string, { en: string; zh: string }> = catalog;
export function MaterialIcon({ id, label }: { id: string; label: string }) {
  return Object.prototype.hasOwnProperty.call(entries, id) ? (
    <img className="fga-material-icon" src={`/fga/materials/${id}.png`} alt={label} title={label} />
  ) : (
    <span className="fga-material-unknown" title={label}>
      {label}
    </span>
  );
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
  const label = (id: string) => entries[id]?.[i18n.language.startsWith('zh') ? 'zh' : 'en'] ?? id;
  const search = query.trim().toLocaleLowerCase();
  const visible = [...new Set([...draft, ...selected, ...Object.keys(entries)])].filter((id) =>
    `${id} ${entries[id]?.en ?? ''} ${entries[id]?.zh ?? ''}`.toLocaleLowerCase().includes(search),
  );
  return (
    <div className="fga-material-picker">
      <div className="fga-material-tools">
        <input
          type="search"
          aria-label={t('materials.search')}
          placeholder={t('materials.search')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <button disabled={!draft.length} onClick={() => setDraft([])}>
          {t('materials.clear')}
        </button>
      </div>
      <div className="fga-material-list" role="group" aria-label={t('materials.title')}>
        {visible.map((id) => (
          <label key={id}>
            <input
              type="checkbox"
              aria-label={label(id)}
              checked={draft.includes(id)}
              onChange={(event) =>
                setDraft(
                  event.target.checked ? [...draft, id] : draft.filter((value) => value !== id),
                )
              }
            />
            <MaterialIcon id={id} label={label(id)} />
            {Object.prototype.hasOwnProperty.call(entries, id) && <span>{label(id)}</span>}
          </label>
        ))}
        {!visible.length && <p>{t('materials.noResults')}</p>}
      </div>
      <div className="fga-dialog-actions">
        <button onClick={onClose}>{t('skill.cancel')}</button>
        <button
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
