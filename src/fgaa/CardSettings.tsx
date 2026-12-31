import { SwitchInput } from '@/components/FormControls';
import clsx from 'clsx';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { FgaConfig } from './battleLibrary';
import { PrioritySort } from './PrioritySort';
import {
  defaultCards,
  defaultServants,
  priorityRows,
  serializePriority,
  movePriority,
} from './cardPolicy';

export type CardPriorityPresetId = 'default' | 'buster' | 'arts' | 'quick';

export const CARD_PRIORITY_PRESETS: readonly {
  id: CardPriorityPresetId;
  cards: readonly string[];
}[] = [
  { id: 'default', cards: ['WB', 'WA', 'WQ', 'B', 'A', 'Q', 'RB', 'RA', 'RQ'] },
  { id: 'buster', cards: ['WB', 'B', 'WA', 'WQ', 'A', 'Q', 'RB', 'RA', 'RQ'] },
  { id: 'arts', cards: ['WA', 'A', 'WB', 'WQ', 'B', 'Q', 'RA', 'RB', 'RQ'] },
  { id: 'quick', cards: ['WQ', 'Q', 'WB', 'WA', 'B', 'A', 'RQ', 'RB', 'RA'] },
];

export function applyCardPriorityPreset(
  rows: string[][],
  wave: number,
  presetId: CardPriorityPresetId,
): string[][] {
  const preset = CARD_PRIORITY_PRESETS.find((p) => p.id === presetId);
  if (!preset) return rows;
  return rows.map((row, idx) => (idx === wave ? [...preset.cards] : [...row]));
}

export function CardSettings({
  data,
  onChanged,
}: {
  data: FgaConfig;
  onChanged(changes: FgaConfig): void;
}) {
  const { t } = useTranslation('fgaa');
  const [selected, setSelected] = useState(0);
  let cards: string[][], servants: string[][];
  try {
    cards = priorityRows(String(data.card_priority ?? ''));
    servants = priorityRows(String(data.servant_priority ?? ''), true);
  } catch {
    return (
      <section className="fga-config-card fga-config-details">
        <p role="alert">{t('cards.unsupported')}</p>
        <button
          type="button"
          onClick={() =>
            onChanged({
              card_priority: serializePriority([defaultCards]),
              servant_priority: serializePriority([defaultServants]),
            })
          }
        >
          {t('cards.reset')}
        </button>
      </section>
    );
  }
  const flags = (field: string, fallback: string) =>
    String(data[field] ?? '') ? String(data[field]).split(',') : [fallback];
  const brave = flags('auto_skill_brave_chains', 'None');
  const rearrange = flags('auto_skill_rearrange_cards', 'F');
  const count = Math.max(cards.length, servants.length, brave.length, rearrange.length);
  const wave = Math.min(selected, count - 1);
  const expand = (rows: string[][]) =>
    Array.from({ length: count }, (_, i) => [...rows[Math.min(i, rows.length - 1)]]);
  // FGA Card.inCurrentWave reuses the final configured value for later waves.
  // Preserve that effective value when editing a different wave in a short import.
  const flagAtWave = (rows: string[], index: number, fallback: string) =>
    rows[Math.min(index, rows.length - 1)] ?? fallback;
  const expandFlags = (rows: string[], fallback: string) =>
    Array.from({ length: count }, (_, i) => flagAtWave(rows, i, fallback));
  const braveValue = flagAtWave(brave, wave, 'None');
  const rearrangeValue = flagAtWave(rearrange, wave, 'F');
  const activeWaveCards = cards[Math.min(wave, cards.length - 1)];
  const activeCardsKey = activeWaveCards.join(',');
  const setFlag = (field: string, rows: string[], fallback: string, value: string) =>
    onChanged({
      [field]: expandFlags(rows, fallback)
        .map((old, i) => (i === wave ? value : old))
        .join(','),
    });
  const addWave = () => {
    onChanged({
      card_priority: serializePriority([...expand(cards), [...cards[0]]]),
      servant_priority: serializePriority([...expand(servants), [...servants[0]]]),
      auto_skill_brave_chains: [...expandFlags(brave, 'None'), 'None'].join(','),
      auto_skill_rearrange_cards: [...expandFlags(rearrange, 'F'), 'F'].join(','),
    });
    setSelected(count);
  };
  const removeLast = () => {
    onChanged({
      card_priority: serializePriority(cards.slice(0, count - 1)),
      servant_priority: serializePriority(servants.slice(0, count - 1)),
      auto_skill_brave_chains: brave.slice(0, count - 1).join(','),
      auto_skill_rearrange_cards: rearrange.slice(0, count - 1).join(','),
    });
    setSelected(Math.min(wave, count - 2));
  };
  return (
    <section className="fga-card-page space-y-3">
      {/* One-Click Card Priority Presets */}
      <div
        className="rounded-2xl border border-border bg-bg-secondary p-3.5 space-y-2"
        data-testid="card-priority-presets"
      >
        <div className="text-xs font-semibold text-text-secondary">{t('cards.presetsLabel')}</div>
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('cards.presetsLabel')}>
          {CARD_PRIORITY_PRESETS.map((preset) => {
            const active = activeCardsKey === preset.cards.join(',');
            return (
              <button
                key={preset.id}
                type="button"
                data-testid={`card-preset-${preset.id}`}
                aria-pressed={active}
                onClick={() =>
                  onChanged({
                    card_priority: serializePriority(
                      applyCardPriorityPreset(expand(cards), wave, preset.id),
                    ),
                  })
                }
                className={clsx(
                  'inline-flex min-h-[36px] items-center rounded-full px-3.5 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                  active
                    ? 'accent-action'
                    : 'border border-border bg-bg-primary text-text-secondary hover:border-accent/40 hover:bg-bg-hover hover:text-text-primary',
                )}
              >
                {t(`cards.presets.${preset.id}`)}
              </button>
            );
          })}
        </div>
      </div>

      <label className="fga-support-switch fga-config-card">
        <span>{t('cards.useServants')}</span>
        <SwitchInput
          checked={data.use_servant_priority === true}
          onChange={(event) => onChanged({ use_servant_priority: event.target.checked })}
        />
      </label>
      <div className="fga-card-wave-selector" role="group" aria-label={t('cards.waves')}>
        <div>
          {Array.from({ length: count }, (_, i) => (
            <button
              type="button"
              key={i}
              aria-pressed={wave === i}
              onClick={() => setSelected(i)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  setSelected(i);
                }
              }}
            >
              {t('skill.wave', { number: i + 1 })}
            </button>
          ))}
        </div>
        {count > 1 && (
          <button type="button" aria-label={t('cards.removeWave')} onClick={removeLast}>
            ×
          </button>
        )}
        {count < 3 && (
          <button type="button" className="fga-card-add" aria-label={t('cards.addWave')} onClick={addWave}>
            +
          </button>
        )}
      </div>
      <div role="group" aria-label={t('cards.priority')}>
        <PrioritySort
          values={activeWaveCards}
          name={(token) => t(`cards.types.${token}`)}
          onMove={(from, to) =>
            onChanged({
              card_priority: serializePriority(movePriority(expand(cards), wave, from, to)),
            })
          }
        />
      </div>
      <div className="fga-config-card fga-card-options !flex-col sm:!flex-row !items-stretch">
        <label className="fga-config-select-row">
          <span>{t('cards.brave')}</span>
          <span className="fga-config-selected-value" aria-hidden="true">
            {t(`cards.options.${braveValue}`, { defaultValue: braveValue })}
            <span>▾</span>
          </span>
          <select
            aria-label={t('cards.brave')}
            value={braveValue}
            onChange={(event) =>
              setFlag('auto_skill_brave_chains', brave, 'None', event.target.value)
            }
          >
            {[...new Set(['None', 'WithNP', 'Avoid', braveValue])].map((value) => (
              <option key={value} value={value}>
                {t(`cards.options.${value}`, { defaultValue: value })}
              </option>
            ))}
          </select>
        </label>
        <label className="fga-support-switch">
          <span className="min-w-0 flex-1">
            <span className="block">{t('cards.rearrange')}</span>
            <small className="mt-1 block text-xs font-normal text-text-secondary">
              {t('cards.rearrangeHint')}
            </small>
          </span>
          <SwitchInput
            checked={rearrangeValue === 'T'}
            onChange={(event) =>
              setFlag(
                'auto_skill_rearrange_cards',
                rearrange,
                'F',
                event.target.checked ? 'T' : 'F',
              )
            }
          />
        </label>
        {!['T', 'F'].includes(rearrangeValue) && (
          <span className="fga-config-value">{rearrangeValue}</span>
        )}
      </div>
      {data.use_servant_priority === true && (
        <div role="group" aria-label={t('cards.servants')}>
          <h2>{t('cards.servants')}</h2>
          <PrioritySort
            values={servants[Math.min(wave, servants.length - 1)]}
            name={(token) => t('cards.slot', { number: token })}
            onMove={(from, to) =>
              onChanged({
                servant_priority: serializePriority(movePriority(expand(servants), wave, from, to)),
              })
            }
          />
        </div>
      )}
    </section>
  );
}
