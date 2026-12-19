import { primaryButtonClass } from '@/components/FormControls';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { SwitchInput } from '@/components/FormControls';
import { SettingsGroup } from '@/components/ui/SettingsGroup';
import { chaldeaGroups, requestChaldeaSettings, type ChaldeaSettings } from './chaldeaSettings';

export function ChaldeaSettingsPage({ active, embedded = false }: { active: boolean; embedded?: boolean }) {
  const { t } = useTranslation('fgaa');
  const [values, setValues] = useState<ChaldeaSettings>();
  const [status, setStatus] = useState('loading');
  const [attempt, setAttempt] = useState(0);
  const [category, setCategory] = useState('updates');
  const content = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!active || status === 'dirty' || status === 'saving') return;
    let current = true;
    setStatus('loading');
    requestChaldeaSettings()
      .then((next) => {
        if (current) {
          setValues(next);
          setStatus('');
        }
      })
      .catch(() => {
        if (current) setStatus('error');
      });
    return () => {
      current = false;
    };
    // Refresh on entering the category, preserving an unsaved form across categories.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, attempt]);
  useEffect(() => {
    const preventLoss = (event: BeforeUnloadEvent) => {
      if (status === 'dirty' || status === 'saving') {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', preventLoss);
    return () => window.removeEventListener('beforeunload', preventLoss);
  }, [status]);
  return (
    <section className={`fga-settings-layout ${embedded ? 'fga-settings-embedded' : ''}`}>
      {!embedded && <nav className="fga-global-tabs" aria-label={t('globals.categories')}>
        {Object.keys(chaldeaGroups).map((group) => (
          <button
            key={group}
            type="button"
            aria-pressed={category === group}
            onClick={() => {
              setCategory(group);
              content.current
                ?.querySelector(`#chaldea-settings-${group}`)
                ?.scrollIntoView({ block: 'start', behavior: 'smooth' });
            }}
          >
            {t(`chaldeaSettings.${group}`)}
          </button>
        ))}
      </nav>}
      <div ref={content} className="fga-settings-content space-y-5">
        <div>
          <p className="mt-2 text-sm text-text-secondary">{t('chaldeaSettings.detail')}</p>
        </div>
        {values && (
          <form
            className="space-y-6"
            onSubmit={async (event) => {
              event.preventDefault();
              setStatus('saving');
              try {
                setValues(await requestChaldeaSettings(values));
                setStatus('saved');
              } catch {
                setStatus('error');
              }
            }}
          >
            {Object.entries(chaldeaGroups).map(([group, keys]) => (
              <section key={group} id={`chaldea-settings-${group}`} className="scroll-mt-6">
                <SettingsGroup
                  key={group}
                  title={t(`chaldeaSettings.${group}`)}
                  disabled={status === 'saving' || status === 'loading'}
                >
                  <p className="mb-4 text-sm text-text-secondary">
                    {t(`chaldeaSettings.${group}Detail`)}
                  </p>
                  <div className="divide-y divide-border">
                    {keys.map((key) => (
                      <label
                        key={key}
                        className="flex items-center justify-between gap-4 py-3 first:pt-0 last:pb-0 text-sm text-text-primary"
                      >
                        {t(`chaldeaSettings.fields.${key}`)}
                        <SwitchInput
                          checked={values[key]}
                          onChange={(event) => {
                            setValues({ ...values, [key]: event.target.checked });
                            setStatus('dirty');
                          }}
                        />
                      </label>
                    ))}
                  </div>
                </SettingsGroup>
              </section>
            ))}
            <button
              disabled={status === 'saving' || status === 'loading'}
              className={primaryButtonClass}
              type="submit"
            >
              {t('chaldeaSettings.save')}
            </button>
          </form>
        )}
        <p role="status">{status && t(`chaldeaSettings.${status}`)}</p>
        {status === 'error' && (
          <button className="text-accent" onClick={() => setAttempt((value) => value + 1)}>
            {t('chaldeaRetry')}
          </button>
        )}
      </div>
    </section>
  );
}
