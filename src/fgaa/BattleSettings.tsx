import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { FgaConfig } from './battleLibrary';
import { ConfigSubpage } from './ConfigSubpage';
import { MaterialPicker, MaterialIcon } from './MaterialPicker';
import { ShuffleSettings } from './ShuffleSettings';
import { CardSettings } from './CardSettings';
import { SpamSettings } from './SpamSettings';
import { SupportSettings } from './SupportSettings';
import { LegacySettings } from './LegacySettings';
import { ChaldeaBattleSettings } from './ChaldeaBattleSettings';
import { decodeSpam } from './spamPolicy';
import { priorityRows } from './cardPolicy';
import catalog from '@/i18n/locales/fgaa-materials.json';
import { pickLocalizedLookup, type LocalizedLookupEntry } from './supportNames';

type Section = 'materials' | 'spam' | 'server' | 'party' | 'raid' | 'cards';
export function BattleSettings({
  data,
  onChanged,
}: {
  data: FgaConfig;
  onChanged(changes: FgaConfig): void;
}) {
  const { t, i18n } = useTranslation('fgaa');
  const [section, setSection] = useState<Section | null>(null);
  const titles: Record<Section, string> = {
    materials: t('materials.title'),
    spam: t('spam.title'),
    server: t('settings.battle_config_server'),
    party: t('party'),
    raid: t('settings.add_raid_delay'),
    cards: t('cards.title'),
  };
  const party = String(data.autoskill_party ?? '-1');
  const partyLabel = (value: string) =>
    value === '-1'
      ? t('currentParty')
      : /^(?:[0-9]|1[0-4])$/.test(value)
        ? t('partyNumber', { number: Number(value) + 1 })
        : value;
  const server = String(data.battle_config_server ?? '');
  const serverLabel = (value: string) =>
    t(`settings.options.${value || 'Any'}`, { defaultValue: value });
  const materials = (data.battle_config_mat ?? []) as string[];
  const entries = catalog as Record<string, LocalizedLookupEntry>;
  const materialName = (id: string) => pickLocalizedLookup(entries[id], i18n.language, id);
  let spamState: string;
  try {
    spamState = decodeSpam(data.spam_x as string | undefined).some(
      (slot) => slot.np.spam !== 'None' || slot.skills.some((skill) => skill.spam !== 'None'),
    )
      ? t('preferences.enabled')
      : t('preferences.disabled');
  } catch {
    spamState = t('preferences.unknown');
  }
  let cards: string[][] | null;
  try {
    cards = priorityRows(String(data.card_priority ?? ''));
  } catch {
    cards = null;
  }
  const cell = (key: Section, label: string, value: ReactNode) => (
    <button
      type="button"
      className={`fga-summary-cell ${key === 'materials' ? 'fga-summary-materials' : ''}`}
      aria-label={titles[key]}
      onClick={() => setSection(key)}
    >
      <span>{label}</span>
      <strong>{value}</strong>
    </button>
  );
  const choices = (
    field: string,
    value: string,
    options: string[],
    label: (value: string) => string,
  ) => (
    <div
      className="fga-config-card fga-choice-list"
      role="radiogroup"
      aria-label={section ? titles[section] : ''}
    >
      {[...options, ...(!options.includes(value) ? [value] : [])].map((item) => (
        <label key={item}>
          <span>{label(item)}</span>
          <input
            type="radio"
            name={field}
            value={item}
            checked={item === value}
            onChange={() => onChanged({ [field]: item })}
          />
        </label>
      ))}
    </div>
  );
  return (
    <div className="space-y-4">
      <ChaldeaBattleSettings data={data} onChanged={onChanged} />
      <section className="fga-config-card" aria-label={t('settings.battle')}>
        <div className="fga-summary-row fga-summary-row-4">
          {cell('spam', t('preferences.spam'), spamState)}
          {cell('server', t('preferences.server'), serverLabel(server))}
          {cell('party', t('preferences.party'), partyLabel(party))}
          {cell(
            'raid',
            t('battleStage.raidSummaryLabel'),
            data.add_raid_delay === true
              ? `${String(data.raid_delay_seconds ?? '3')}s`
              : t('preferences.disabled'),
          )}
        </div>
        <div>
          <button
            type="button"
            className="fga-config-preference"
            aria-label={t('cards.title')}
            onClick={() => setSection('cards')}
          >
            <span className="fga-config-label">{t('cards.priority')}</span>
            {cards ? (
              cards.map((row, index) => (
                <span className="fga-card-summary" key={index}>
                  <span>W{index + 1}:</span>
                  <span>
                    {row.map((token, i) => (
                      <span
                        key={i}
                        className={
                          token.endsWith('B')
                            ? 'text-red-600 dark:text-red-400'
                            : token.endsWith('A')
                              ? 'text-blue-600 dark:text-blue-400'
                              : 'text-emerald-700 dark:text-emerald-400'
                        }
                      >
                        {token}
                        {i < row.length - 1 ? ', ' : ''}
                      </span>
                    ))}
                  </span>
                </span>
              ))
            ) : (
              <span className="fga-config-value">{String(data.card_priority)}</span>
            )}
          </button>
        </div>
      </section>
      <LegacySettings data={data}>
        <div className="fga-summary-row">
          {cell('materials', t('preferences.materials'), materials.length ? (
            <span className="fga-material-summary">
              {materials.map((id, index) => (
                <MaterialIcon key={`${id}:${index}`} id={id} label={materialName(id)} />
              ))}
            </span>
          ) : t('materials.empty'))}
        </div>
        <SupportSettings data={data} onChanged={onChanged} />
      </LegacySettings>
      <ShuffleSettings data={data} onChanged={onChanged} />
      {section && (
        <ConfigSubpage
          compact={['party', 'raid', 'server', 'materials'].includes(section)}
          title={titles[section]}
          onClose={() => setSection(null)}
        >
          {section === 'materials' && (
            <MaterialPicker
              selected={materials}
              onClose={() => setSection(null)}
              onChanged={(values) => onChanged({ battle_config_mat: values })}
            />
          )}
          {section === 'spam' && (
            <SpamSettings
              source={data.spam_x as string | undefined}
              autoChooseTarget={data.auto_choose_target === true}
              onTargetChanged={(value) => onChanged({ auto_choose_target: value })}
              onChanged={(value) => onChanged({ spam_x: value })}
            />
          )}
          {section === 'cards' && (
            <>
              <CardSettings data={data} onChanged={onChanged} />
            </>
          )}
          {section === 'server' &&
            choices(
              'battle_config_server',
              server,
              ['', 'En', 'En BFGO', 'Jp', 'Jp BFGO', 'Cn', 'Tw', 'Kr'],
              serverLabel,
            )}
          {section === 'party' && (
            <>
              <div className="fga-party-grid">
                {Array.from({ length: 15 }, (_, i) => (
                  <button
                    type="button"
                    key={i}
                    aria-label={partyLabel(String(i))}
                    aria-pressed={party === String(i)}
                    onClick={() => {
                      onChanged({ autoskill_party: String(i) });
                      setSection(null);
                    }}
                  >
                    {i + 1}
                  </button>
                ))}
              </div>
              {!Array.from({ length: 16 }, (_, i) => String(i - 1)).includes(party) && (
                <p>{party}</p>
              )}
              <div className="fga-dialog-actions">
                <button
                  type="button"
                  onClick={() => {
                    onChanged({ autoskill_party: '-1' });
                    setSection(null);
                  }}
                >
                  {t('currentParty')}
                </button>
              </div>
            </>
          )}
          {section === 'raid' && (
            <RaidSettings data={data} onChanged={onChanged} onClose={() => setSection(null)} />
          )}
        </ConfigSubpage>
      )}
    </div>
  );
}

function RaidSettings({
  data,
  onChanged,
  onClose,
}: {
  data: FgaConfig;
  onChanged(changes: FgaConfig): void;
  onClose(): void;
}) {
  const { t } = useTranslation('fgaa');
  const [enabled, setEnabled] = useState(data.add_raid_delay === true);
  const [seconds, setSeconds] = useState(String(data.raid_delay_seconds ?? '3'));
  const number = Number(seconds);
  return (
    <>
      <p className="fga-config-value">{t('preferences.raidHint')}</p>
      <div className="fga-raid-modes">
        {[true, false].map((value) => (
          <button
            type="button"
            key={String(value)}
            aria-pressed={enabled === value}
            onClick={() => setEnabled(value)}
          >
            {t(value ? 'preferences.enabled' : 'preferences.disabled')}
          </button>
        ))}
      </div>
      {enabled && (
        <div
          className="fga-config-stepper fga-raid-stepper"
          role="group"
          aria-label={t('settings.raid_delay_seconds')}
        >
          <button
            type="button"
            aria-label={t('preferences.decreaseDelay')}
            disabled={!Number.isFinite(number) || number <= 1}
            onClick={() => setSeconds(String(Math.max(1, number - 1)))}
          >
            −
          </button>
          <output>{seconds}s</output>
          <button
            type="button"
            aria-label={t('preferences.increaseDelay')}
            disabled={!Number.isFinite(number) || number >= 10}
            onClick={() => setSeconds(String(Math.min(10, number + 1)))}
          >
            +
          </button>
        </div>
      )}
      <div className="fga-dialog-actions">
        <button
          type="button"
          onClick={() => {
            setEnabled(false);
            setSeconds('3');
          }}
        >
          {t('skill.reset')}
        </button>
        <button type="button" onClick={onClose}>{t('skill.cancel')}</button>
        <button
          type="button"
          onClick={() => {
            onChanged({ add_raid_delay: enabled, raid_delay_seconds: seconds });
            onClose();
          }}
        >
          {t('preferences.confirm')}
        </button>
      </div>
    </>
  );
}
