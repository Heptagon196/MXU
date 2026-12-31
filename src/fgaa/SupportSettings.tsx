import { useState } from 'react';
import { SwitchInput } from '@/components/FormControls';
import clsx from 'clsx';
import { useTranslation } from 'react-i18next';
import { Crown, CreditCard, Info, Users } from 'lucide-react';
import type { FgaConfig } from './battleLibrary';
import { ConfigSubpage } from './ConfigSubpage';
import './battlePreferences.css';
import { SupportImagePicker } from './SupportImagePicker';
import { supportName } from './supportNames';

type Props = { data: FgaConfig; onChanged(changes: FgaConfig): void };
const classes = [
  'All',
  'Saber',
  'Archer',
  'Lancer',
  'Rider',
  'Caster',
  'Assassin',
  'Berserker',
  'Extra',
  'Mix',
];

function LegacyPositioningNotice() {
  const { t } = useTranslation('fgaa');
  return (
    <div
      role="note"
      data-testid="legacy-support-positioning-notice"
      className="mx-4 mt-3 flex items-start gap-2 rounded-xl border border-border bg-bg-primary/80 px-3 py-2 text-xs text-text-secondary"
    >
      <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-text-muted" aria-hidden="true" />
      <span className="min-w-0 break-words">{t('supportLegacy.positioningNotice')}</span>
    </div>
  );
}

function PreferenceChoice({
  data,
  onChanged,
  field,
  fallback,
  options,
}: Props & {
  field: string;
  fallback: string;
  options: string[];
}) {
  const { t } = useTranslation('fgaa');
  const value = String(data[field] ?? fallback);
  const label = (item: string) => t(`settings.options.${item}`, { defaultValue: item });
  return (
    <label className="fga-config-select-row">
      <span>{t(`settings.${field}`)}</span>
      <span className="fga-config-selected-value" aria-hidden="true">
        {label(value)}
        <span>▾</span>
      </span>
      <select
        aria-label={t(`settings.${field}`)}
        value={value}
        onChange={(event) => onChanged({ [field]: event.target.value })}
      >
        {options.map((item) => (
          <option key={item} value={item}>
            {label(item)}
          </option>
        ))}
        {!options.includes(value) && <option value={value}>{value}</option>}
      </select>
    </label>
  );
}

function PreferenceSwitch({ data, onChanged, field }: Props & { field: string }) {
  const { t } = useTranslation('fgaa');
  return (
    <label className="fga-support-switch">
      <span>{t(`settings.${field}`)}</span>
      <SwitchInput
        checked={data[field] === true}
        onChange={(event) => onChanged({ [field]: event.target.checked })}
      />
    </label>
  );
}

function References({ data, onChanged, field }: Props & { field: string }) {
  const { t, i18n } = useTranslation('fgaa');
  const values = (data[field] ?? []) as string[];
  const [editing, setEditing] = useState(false);
  return (
    <div>
      <button type="button" className="fga-config-preference" onClick={() => setEditing(true)}>
        <span className="fga-config-label">{t(`settings.${field}`)}</span>
        <span className="fga-config-value">
          {values.map((value) => supportName(field, value, i18n.language)).join(', ') ||
            t('settings.anySupport')}
        </span>
      </button>
      {editing && (
        <SupportImagePicker
          field={field}
          selected={values}
          onClose={() => setEditing(false)}
          onApply={(values) => {
            onChanged({ [field]: values });
            setEditing(false);
          }}
        />
      )}
    </div>
  );
}

export function PreferredSupport({ data, onChanged, onClose }: Props & { onClose(): void }) {
  const { t } = useTranslation('fgaa');
  const props = { data, onChanged };
  const servants = (data.support_pref_servant_list ?? []) as string[];
  const ces = (data.support_pref_ce_list ?? []) as string[];
  return (
    <ConfigSubpage title={t('settings.preferred')} onClose={onClose}>
      <div
        role="note"
        data-testid="legacy-preferred-positioning-notice"
        className="mx-auto mb-3 flex max-w-[900px] items-start gap-2 rounded-xl border border-border bg-bg-secondary px-3.5 py-2.5 text-xs text-text-secondary"
      >
        <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-text-muted" aria-hidden="true" />
        <span className="min-w-0 break-words">{t('supportLegacy.positioningNotice')}</span>
      </div>
      <section className="fga-config-card fga-support-card">
        <h2>{t('settings.support_pref_servant_list')}</h2>
        <References {...props} field="support_pref_servant_list" />
        {servants.length > 0 && (
          <>
            <PreferenceSwitch {...props} field="support_max_ascended" />
            <PreferenceSwitch {...props} field="support_grand_servant" />
            <div
              className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm"
              data-testid="support-max-skills-group"
            >
              <span className="text-text-primary">{t('settings.maxSkills')}</span>
              <div className="flex items-center gap-2">
                {[1, 2, 3].map((index) => {
                  const pressed = data[`support_skill_max_${index}`] === true;
                  return (
                    <button
                      type="button"
                      key={index}
                      data-testid={`support-skill-max-${index}`}
                      aria-label={t(`settings.support_skill_max_${index}`)}
                      aria-pressed={pressed}
                      onClick={() =>
                        onChanged({
                          [`support_skill_max_${index}`]: !pressed,
                        })
                      }
                      className={clsx(
                        'inline-flex min-h-[36px] min-w-[54px] items-center justify-center rounded-lg px-2.5 py-1.5 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                        pressed
                          ? 'accent-action'
                          : 'border border-border bg-bg-primary text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                      )}
                    >
                      {t('supportLegacy.skillShort', { index })}: {pressed ? '10' : '×'}
                    </button>
                  );
                })}
              </div>
            </div>
          </>
        )}
      </section>
      <section className="fga-config-card fga-support-card">
        <h2>{t('settings.support_pref_ce_list')}</h2>
        <References {...props} field="support_pref_ce_list" />
        {ces.length > 0 && (
          <>
            <PreferenceSwitch {...props} field="support_pref_ce_mlb" />
            {data.support_grand_servant === true && (
              <>
                <PreferenceChoice
                  {...props}
                  field="support_bond_ce_effect"
                  fallback="Ignore"
                  options={['Ignore', 'Default', 'NP']}
                />
                <PreferenceSwitch
                  {...props}
                  field="support_require_both_normal_and_reward_match"
                />
              </>
            )}
          </>
        )}
      </section>
      <section className="fga-config-card fga-support-card">
        <h2>{t('settings.support_friend_names_list')}</h2>
        <PreferenceSwitch {...props} field="support_friends_only" />
        {data.support_friends_only === true && (
          <References {...props} field="support_friend_names_list" />
        )}
      </section>
    </ConfigSubpage>
  );
}

export function SupportSettings({ data, onChanged }: Props) {
  const { t, i18n } = useTranslation('fgaa');
  const [editing, setEditing] = useState(false);
  const mode = String(data.support_mode ?? 'Preferred');
  const selectedClass = String(data.autoskill_support_class ?? 'None');
  const props = { data, onChanged };
  const summary = (field: string) =>
    ((data[field] ?? []) as string[])
      .map((value) => supportName(field, value, i18n.language))
      .join(', ') || t('settings.anySupport');
  return (
    <>
      <section className="fga-config-card fga-support-card" aria-label={t('settings.support')}>
        <h2>{t('settings.support')}</h2>
        <LegacyPositioningNotice />
        <div
          className="fga-support-classes !gap-1.5 !justify-start sm:!justify-between"
          role="group"
          aria-label={t('settings.autoskill_support_class')}
        >
          {classes.map((item) => {
            const label = t(`settings.options.${item}`);
            const pressed = selectedClass === item;
            return (
              <button
                type="button"
                key={item}
                data-testid={`support-class-btn-${item}`}
                aria-label={label}
                title={label}
                aria-pressed={pressed}
                onClick={() =>
                  onChanged({ autoskill_support_class: pressed ? 'None' : item })
                }
                className={clsx(
                  '!flex !flex-none !w-auto !h-auto min-w-[44px] min-h-[46px] flex-col items-center justify-center gap-0.5 rounded-lg border px-1.5 py-1 transition-colors',
                  pressed
                    ? '!opacity-100 border-accent bg-accent/12 text-accent'
                    : 'border-transparent bg-bg-primary/60 text-text-secondary hover:!opacity-90 hover:bg-bg-hover',
                )}
              >
                <img
                  src={`/fga/support/${item.toLowerCase()}.png`}
                  alt=""
                  className="!h-5 !w-5 object-contain"
                />
                <span className="text-[11px] font-medium leading-tight whitespace-nowrap">
                  {label}
                </span>
              </button>
            );
          })}
        </div>
        {!['None', ...classes].includes(selectedClass) && (
          <p className="fga-config-value">{t('unknownParty', { value: selectedClass })}</p>
        )}
        {mode !== 'Manual' && !['None', 'All', 'Mix'].includes(selectedClass) && (
          <PreferenceSwitch {...props} field="also_check_all" />
        )}
        <div className="fga-config-columns">
          <PreferenceChoice
            {...props}
            field="support_mode"
            fallback="Preferred"
            options={['First', 'Manual', 'Preferred']}
          />
          {mode === 'Preferred' && (
            <div
              className="fga-config-stepper-row"
              role="group"
              aria-label={t('settings.support_fallback')}
            >
              <span>{t('settings.support_fallback')}</span>
              <div className="fga-support-segments">
                {['First', 'Manual'].map((value) => (
                  <button
                    type="button"
                    key={value}
                    aria-pressed={String(data.support_fallback ?? 'Manual') === value}
                    onClick={() => onChanged({ support_fallback: value })}
                  >
                    {t(`settings.options.${value}`)}
                  </button>
                ))}
              </div>
              {!['First', 'Manual'].includes(String(data.support_fallback ?? 'Manual')) && (
                <span>{String(data.support_fallback)}</span>
              )}
            </div>
          )}
        </div>
        {mode === 'Preferred' && (
          <>
            <button
              type="button"
              className="fga-config-preference"
              aria-label={t('settings.preferred')}
              onClick={() => setEditing(true)}
            >
              <span className="fga-config-label">{t('settings.preferred')}</span>
              <span className="fga-support-summary">
                <Crown size={20} />
                <span>{summary('support_pref_servant_list')}</span>
                <span className="font-mono text-xs">
                  {[1, 2, 3]
                    .map(
                      (index) =>
                        `${t('supportLegacy.skillShort', { index })}:${data[`support_skill_max_${index}`] === true ? '10' : '×'}`,
                    )
                    .join(' / ')}
                </span>
              </span>
              <span className="fga-support-summary">
                <CreditCard size={20} />
                <span>{summary('support_pref_ce_list')}</span>
              </span>
              {data.support_friends_only === true && (
                <span className="fga-support-summary">
                  <Users size={20} />
                  <span>{summary('support_friend_names_list')}</span>
                </span>
              )}
            </button>
            {!(data.support_pref_servant_list as string[] | undefined)?.length &&
              !(data.support_pref_ce_list as string[] | undefined)?.length && (
                <p className="fga-support-empty">
                  {t('runtime.reasons.preferred_support_missing')}
                </p>
              )}
          </>
        )}
      </section>
      {editing && <PreferredSupport {...props} onClose={() => setEditing(false)} />}
    </>
  );
}
