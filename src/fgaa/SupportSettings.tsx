import { useRef, useState } from 'react';
import { SwitchInput } from '@/components/FormControls';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, Crown, CreditCard, Users } from 'lucide-react';
import { ModalPortal, useModalFocusTrap } from '@/components/ui/Modal';
import type { FgaConfig } from './battleLibrary';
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
      <button className="fga-config-preference" onClick={() => setEditing(true)}>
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

function PreferredSupport({ data, onChanged, onClose }: Props & { onClose(): void }) {
  const { t } = useTranslation('fgaa');
  const root = useRef<HTMLDivElement>(null);
  useModalFocusTrap({ containerRef: root, onEscape: onClose });
  const props = { data, onChanged };
  const servants = (data.support_pref_servant_list ?? []) as string[];
  const ces = (data.support_pref_ce_list ?? []) as string[];
  return (
    <ModalPortal>
      <div
        ref={root}
        className="fga-config-surface fga-config-subpage"
        role="dialog"
        aria-modal="true"
        aria-label={t('settings.preferred')}
        onContextMenu={(event) => {
          if (!event.defaultPrevented) {
            event.preventDefault();
            onClose();
          }
        }}
      >
        <header>
          <button aria-label={t('skill.back')} onClick={onClose}>
            <ArrowLeft />
          </button>
          <h1>{t('settings.preferred')}</h1>
        </header>
        <div className="fga-config-subpage-content">
          <section className="fga-config-card fga-support-card">
            <h2>{t('settings.support_pref_servant_list')}</h2>
            <References {...props} field="support_pref_servant_list" />
            {servants.length > 0 && (
              <>
                <PreferenceSwitch {...props} field="support_max_ascended" />
                <PreferenceSwitch {...props} field="support_grand_servant" />
                <div className="fga-support-skills">
                  <span>{t('settings.maxSkills')}</span>
                  {[1, 2, 3].map((index) => (
                    <button
                      key={index}
                      aria-label={t(`settings.support_skill_max_${index}`)}
                      aria-pressed={data[`support_skill_max_${index}`] === true}
                      onClick={() =>
                        onChanged({
                          [`support_skill_max_${index}`]:
                            data[`support_skill_max_${index}`] !== true,
                        })
                      }
                    >
                      {data[`support_skill_max_${index}`] === true ? '10' : 'x'}
                    </button>
                  ))}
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
        </div>
      </div>
    </ModalPortal>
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
        <div
          className="fga-support-classes"
          role="group"
          aria-label={t('settings.autoskill_support_class')}
        >
          {classes.map((item) => (
            <button
              key={item}
              aria-label={t(`settings.options.${item}`)}
              aria-pressed={selectedClass === item}
              onClick={() =>
                onChanged({ autoskill_support_class: selectedClass === item ? 'None' : item })
              }
            >
              <img src={`/fga/support/${item.toLowerCase()}.png`} alt="" />
            </button>
          ))}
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
              className="fga-config-preference"
              aria-label={t('settings.preferred')}
              onClick={() => setEditing(true)}
            >
              <span className="fga-config-label">{t('settings.preferred')}</span>
              <span className="fga-support-summary">
                <Crown size={20} />
                <span>{summary('support_pref_servant_list')}</span>
                <span>
                  {[1, 2, 3]
                    .map((index) => (data[`support_skill_max_${index}`] === true ? '10' : 'x'))
                    .join('/')}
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
