import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { FgaConfig } from './battleLibrary';
import { chaldeaRegionForFga, type ChaldeaRegion } from './chaldeaConfig';
import type { CatalogEntry, CatalogKind } from './chaldeaCatalog';
import type { Formation } from './formation';
import { FormationChoicePills, FormationSliderControl } from './FormationTouchControls';
import { SupportLiquidityBar } from './telemetry/SupportLiquidityBar';
import type { TelemetryServer, TelemetrySupportClassTab } from './telemetry/types';
import {
  MAX_SUPPORT_CE_CANDIDATES,
  SUPPORT_SCORE_MAX,
  SUPPORT_SCORE_MIN,
  bondCeEffects,
  buildCriteriaFromSimulationSlot,
  clearSupportCeSlot,
  defaultSlotMeta,
  emptyExtendedSupportCriteria,
  formatScorePair,
  memberTypes,
  removeSupportCeCandidate,
  resolveEffectiveSupportSummary,
  setSupportCeCandidateMlb,
  setSupportCriteriaServant,
  supportClassTabs,
  supportCriteriaSources,
  type BondCeEffect,
  type ExtendedSupportCriteria,
  type MemberType,
  type PartyEditorConfig,
  type SupportCeCandidate,
  type SupportClassTab,
  type SupportCriteriaDiff,
  type SupportCriteriaSource,
} from './partyEditorConfig';

function regionToTelemetryServer(region: ChaldeaRegion | null | undefined): TelemetryServer {
  switch (region) {
    case 'jp':
      return 'JP';
    case 'na':
      return 'NA';
    case 'tw':
      return 'TW';
    case 'kr':
      return 'KR';
    case 'cn':
    default:
      return 'CN';
  }
}

function classIdToSupportTab(classId: number | undefined): TelemetrySupportClassTab | undefined {
  switch (classId) {
    case 1:
      return 'SABER';
    case 2:
      return 'ARCHER';
    case 3:
      return 'LANCER';
    case 4:
      return 'RIDER';
    case 5:
      return 'CASTER';
    case 6:
      return 'ASSASSIN';
    case 7:
      return 'BERSERKER';
    default:
      return typeof classId === 'number' && classId > 0 ? 'EXTRA' : undefined;
  }
}

export function FormationSupportFilter({
  slotIndex,
  formation,
  partyEditor,
  legacyConfig,
  entries,
  region,
  onCommit,
  onPickSupportServant,
  onPickSupportCe,
}: {
  slotIndex: number;
  formation: Formation;
  partyEditor: PartyEditorConfig;
  legacyConfig?: FgaConfig;
  entries: Record<string, CatalogEntry>;
  region?: ChaldeaRegion | null;
  onCommit(change: (value: { formation: Formation; partyEditor: PartyEditorConfig }) => void): void;
  onPickSupportServant(): void;
  onPickSupportCe(slot: 'normal' | 'extra'): void;
}) {
  const { t } = useTranslation('fgaa');
  const [pendingCopy, setPendingCopy] = useState<{
    next: ExtendedSupportCriteria;
    diffs: SupportCriteriaDiff[];
  } | null>(null);

  const slots = partyEditor.slots ?? defaultSlotMeta(formation.supportSlot);
  const currentMemberType: MemberType =
    slots[slotIndex]?.memberType ??
    (slotIndex === formation.supportSlot ? 'player_support' : 'own');
  const isSupportSlot = slotIndex === formation.supportSlot;
  const source: SupportCriteriaSource = partyEditor.supportSource ?? 'legacy';
  const summary = resolveEffectiveSupportSummary(legacyConfig ?? {}, partyEditor, formation);

  const name = (kind: CatalogKind, id: number | null) =>
    id === null ? t('formation.supportFilter.anyServant') : entries[`${kind}:${id}`]?.name ?? `ID ${id}`;

  const activeField =
    source === 'formation' ? 'formationSupportCriteria' : 'customSupportCriteria';
  const activeCriteria: ExtendedSupportCriteria | null =
    source === 'legacy'
      ? null
      : (partyEditor[activeField] ?? emptyExtendedSupportCriteria());

  const updateCriteria = (mutate: (criteria: ExtendedSupportCriteria) => ExtendedSupportCriteria | void) => {
    if (source === 'legacy') return;
    onCommit(({ partyEditor: draft }) => {
      const current = structuredClone(draft[activeField] ?? emptyExtendedSupportCriteria());
      const replaced = mutate(current);
      draft[activeField] = replaced ?? current;
    });
  };

  const handleMemberTypeChange = (nextType: MemberType) => {
    if (nextType === currentMemberType) return;
    if (nextType === 'own' && isSupportSlot) return;
    onCommit(({ formation: nextFormation, partyEditor: draft }) => {
      const previousSupport = nextFormation.supportSlot;
      if (nextType !== 'own') {
        nextFormation.supportSlot = slotIndex;
      }
      const nextSlots = structuredClone(draft.slots ?? defaultSlotMeta(previousSupport));
      for (let i = 0; i < 6; i++) {
        if (i === slotIndex) {
          nextSlots[i].memberType = nextType;
        } else if (nextType !== 'own' && nextSlots[i].memberType !== 'own') {
          nextSlots[i].memberType = 'own';
        }
      }
      draft.slots = nextSlots;
      if (nextType !== 'own' && draft.formationSupportCriteria) {
        draft.formationSupportCriteria.memberType = nextType;
      }
    });
  };

  const handleSourceChange = (nextSource: SupportCriteriaSource) => {
    setPendingCopy(null);
    onCommit(({ formation: nextFormation, partyEditor: draft }) => {
      draft.supportSource = nextSource;
      if (nextSource === 'formation' && !draft.formationSupportCriteria) {
        const supportType =
          (draft.slots?.[nextFormation.supportSlot]?.memberType ?? 'player_support') === 'story_npc'
            ? 'story_npc'
            : 'player_support';
        draft.formationSupportCriteria = emptyExtendedSupportCriteria({
          memberType: supportType,
        });
      }
      if (nextSource === 'custom' && !draft.customSupportCriteria) {
        draft.customSupportCriteria = emptyExtendedSupportCriteria();
      }
    });
  };

  const renderCeSlot = (
    slotKind: 'normal' | 'extra',
    title: string,
    candidates: SupportCeCandidate[],
  ) => (
    <div className="formation-ce-slot">
      <div className="formation-tools">
        <strong>{title}</strong>
        <span className="formation-muted">
          {t('formation.supportFilter.candidateCount', { count: candidates.length })}
        </span>
        <button
          type="button"
          disabled={candidates.length >= MAX_SUPPORT_CE_CANDIDATES}
          onClick={() => onPickSupportCe(slotKind)}
        >
          {t('formation.supportFilter.addCandidate')}
        </button>
        {candidates.length > 0 && (
          <button
            type="button"
            onClick={() => updateCriteria((c) => clearSupportCeSlot(c, slotKind))}
          >
            {t('formation.supportFilter.clearSlot')}
          </button>
        )}
      </div>
      {candidates.length > 0 && (
        <ul className="formation-ce-list">
          {candidates.map((candidate, index) => (
            <li key={candidate.ceId} className="formation-ce-item">
              <span>
                {index === 0 && (
                  <b className="formation-badge">{t('formation.supportFilter.primaryBadge')}</b>
                )}{' '}
                {entries[`craftEssence:${candidate.ceId}`]?.name ?? `ID ${candidate.ceId}`}
              </span>
              <label className="formation-inline-check">
                <input
                  type="checkbox"
                  checked={candidate.requireMlb}
                  onChange={(e) =>
                    updateCriteria((c) => {
                      const key = slotKind === 'normal' ? 'normalCeCandidates' : 'extraCeCandidates';
                      c[key] = setSupportCeCandidateMlb(c[key], candidate.ceId, e.target.checked);
                    })
                  }
                />
                <span>
                  {candidate.requireMlb
                    ? t('formation.supportFilter.requireMlb')
                    : t('formation.supportFilter.anyMlb')}
                </span>
              </label>
              <button
                type="button"
                onClick={() =>
                  updateCriteria((c) => {
                    const key = slotKind === 'normal' ? 'normalCeCandidates' : 'extraCeCandidates';
                    c[key] = removeSupportCeCandidate(c[key], candidate.ceId);
                  })
                }
              >
                {t('formation.supportFilter.removeCandidate')}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );

  return (
    <div className="formation-support-filter">
      <section className="formation-panel">
        <div className="formation-stats">
          <label>
            {t('formation.memberType')}
            <select
              aria-label={t('formation.memberType')}
              value={currentMemberType}
              onChange={(e) => handleMemberTypeChange(e.target.value as MemberType)}
            >
              {memberTypes.map((type) => (
                <option key={type} value={type} disabled={type === 'own' && isSupportSlot}>
                  {t(`formation.memberTypes.${type}`)}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t('formation.supportFilter.source')}
            <select
              aria-label={t('formation.supportFilter.source')}
              value={source}
              onChange={(e) => handleSourceChange(e.target.value as SupportCriteriaSource)}
            >
              {supportCriteriaSources.map((src) => (
                <option key={src} value={src}>
                  {t(`formation.supportFilter.sources.${src}`)}
                </option>
              ))}
            </select>
          </label>
        </div>
        <p className="formation-notice">{t('formation.supportFilter.sourceHint')}</p>
      </section>

      <section className="formation-panel formation-effective-summary" aria-label={t('formation.supportFilter.effectiveTitle')}>
        <h3>{t('formation.supportFilter.effectiveTitle')}</h3>
        {summary.source === 'legacy' && summary.legacySummary ? (
          <p>
            {t('formation.supportFilter.legacyActive', {
              mode: summary.legacySummary.mode,
              supportClass: summary.legacySummary.supportClass,
              servants: summary.legacySummary.servants.join(', ') || t('formation.supportFilter.unlimited'),
              ces: summary.legacySummary.craftEssences.join(', ') || t('formation.supportFilter.unlimited'),
            })}
          </p>
        ) : (
          summary.activeCriteria && (
            <div className="formation-summary-lines">
              <p>
                {t('formation.supportFilter.extendedActive', {
                  source: t(`formation.supportFilter.sources.${summary.source}`),
                  memberType: t(`formation.memberTypes.${summary.activeCriteria.memberType}`),
                  servant: name('servant', summary.activeCriteria.servantId),
                  tab: t(`formation.supportFilter.classTabs.${summary.activeCriteria.classTab}`),
                })}
              </p>
              {(summary.activeCriteria.classScore !== null ||
                summary.activeCriteria.grandScore !== null) && (
                <p className="formation-muted">
                  {t('formation.supportFilter.classScore')} / {t('formation.supportFilter.grandScore')}:{' '}
                  {formatScorePair(
                    summary.activeCriteria.classScore,
                    summary.activeCriteria.grandScore,
                  )}
                </p>
              )}
            </div>
          )
        )}
        {summary.requiresExtendedRuntime && summary.unsupportedReasons.length === 0 && !summary.issues.some((i) => i.severity === 'error') && (
          <p role="status" className="formation-ready-badge">
            {t('formation.supportFilter.hostRuntimeReady')}
          </p>
        )}
        {summary.requiresExtendedRuntime && (summary.unsupportedReasons.length > 0 || summary.issues.some((i) => i.severity === 'error')) && (
          <p role="alert" className="formation-warning">
            {t('formation.supportFilter.runtimeUnsupported')}
          </p>
        )}
        {summary.issues.length > 0 && (
          <ul className="formation-issue-list" role="alert">
            {summary.issues.map((issue, i) => (
              <li key={`${issue.field}:${issue.code}:${i}`}>
                {t(`formation.supportFilter.issues.${issue.code}`, { defaultValue: issue.code })}
              </li>
            ))}
          </ul>
        )}
      </section>

      {activeCriteria && (
        <section className="formation-panel">
          <div className="formation-tools">
            <button type="button" onClick={onPickSupportServant}>
              {t('formation.supportFilter.chooseServant')} · {name('servant', activeCriteria.servantId)}
            </button>
            {activeCriteria.servantId !== null && (
              <button
                type="button"
                onClick={() => updateCriteria((c) => setSupportCriteriaServant(c, null))}
              >
                {t('formation.supportFilter.clearServant')}
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                const preview = buildCriteriaFromSimulationSlot(
                  formation.slots[formation.supportSlot],
                  activeCriteria,
                );
                setPendingCopy(preview);
              }}
            >
              {t('formation.supportFilter.copyFromSim')}
            </button>
          </div>
          <p className="formation-notice">{t('formation.supportFilter.clearServantHint')}</p>

          {pendingCopy && (
            <div className="formation-confirm-box" role="region">
              <strong>
                {t('formation.supportFilter.copyConfirmTitle', {
                  count: pendingCopy.diffs.length,
                })}
              </strong>
              {pendingCopy.diffs.length === 0 ? (
                <p className="formation-muted">{t('formation.supportFilter.copyNoDiff')}</p>
              ) : (
                <ul className="formation-diff-list">
                  {pendingCopy.diffs.map((diff) => (
                    <li key={diff.field}>
                      {diff.field}: {String(diff.before ?? '—')} → {String(diff.after ?? '—')}
                    </li>
                  ))}
                </ul>
              )}
              <div className="formation-tools">
                <button
                  type="button"
                  className="confirm"
                  onClick={() => {
                    const next = pendingCopy.next;
                    setPendingCopy(null);
                    updateCriteria(() => next);
                  }}
                >
                  {t('formation.supportFilter.copyApply')}
                </button>
                <button type="button" onClick={() => setPendingCopy(null)}>
                  {t('formation.supportFilter.copyCancel')}
                </button>
              </div>
            </div>
          )}

          <div className="formation-stats">
            <label>
              {t('formation.supportFilter.form')}
              <select
                aria-label={t('formation.supportFilter.form')}
                disabled={activeCriteria.servantId === null}
                value={activeCriteria.formId === null ? '' : String(activeCriteria.formId)}
                onChange={(e) => {
                  const val = e.target.value === '' ? null : Number(e.target.value);
                  updateCriteria((c) => {
                    c.formId = val;
                  });
                }}
              >
                <option value="">{t('formation.supportFilter.formAny')}</option>
                <option value="0">{t('formation.baseForm')}</option>
                {!!entries[`servant:${activeCriteria.servantId}`]?.transformId && (
                  <option value={entries[`servant:${activeCriteria.servantId}`].transformId}>
                    {t('formation.transformedForm')} · ID{' '}
                    {entries[`servant:${activeCriteria.servantId}`].transformId}
                  </option>
                )}
                {activeCriteria.formId != null &&
                  activeCriteria.formId > 0 &&
                  activeCriteria.formId !== entries[`servant:${activeCriteria.servantId}`]?.transformId && (
                    <option value={activeCriteria.formId}>ID {activeCriteria.formId}</option>
                  )}
              </select>
            </label>

            <FormationSliderControl
              label={t('formation.supportFilter.minLevel')}
              value={activeCriteria.minLevel}
              min={1}
              max={120}
              step={1}
              showStepper
              compact
              disabled={activeCriteria.servantId === null}
              placeholder={t('formation.supportFilter.unlimited')}
              onChange={(parsed) => updateCriteria((c) => { c.minLevel = parsed; })}
            />

            <FormationSliderControl
              label={t('formation.supportFilter.minNpLevel')}
              value={activeCriteria.minNpLevel}
              min={1}
              max={5}
              step={1}
              compact
              disabled={activeCriteria.servantId === null}
              placeholder={t('formation.supportFilter.unlimited')}
              onChange={(parsed) => updateCriteria((c) => { c.minNpLevel = parsed; })}
            />

            <FormationChoicePills
              label={t('formation.supportFilter.maxAscended')}
              value={activeCriteria.maxAscended === null ? '' : String(activeCriteria.maxAscended)}
              disabled={activeCriteria.servantId === null}
              compact
              options={[
                { value: '', label: t('formation.supportFilter.unlimited') },
                { value: 'true', label: t('formation.yes') },
                { value: 'false', label: t('formation.no') },
              ]}
              onChange={(val) => updateCriteria((c) => {
                c.maxAscended = val === '' ? null : val === 'true';
              })}
            />

            {[0, 1, 2].map((index) => (
              <FormationSliderControl
                key={`s:${index}`}
                label={t('formation.supportFilter.minSkill', { number: index + 1 })}
                value={activeCriteria.minSkillLevels[index]}
                min={1}
                max={10}
                step={1}
                compact
                disabled={activeCriteria.servantId === null}
                placeholder={t('formation.supportFilter.unlimited')}
                onChange={(parsed) => updateCriteria((c) => { c.minSkillLevels[index] = parsed; })}
              />
            ))}

            {[0, 1, 2, 3, 4].map((index) => (
              <FormationSliderControl
                key={`a:${index}`}
                label={t('formation.supportFilter.minAppend', { number: index + 1 })}
                value={activeCriteria.minAppendLevels[index]}
                min={1}
                max={10}
                step={1}
                compact
                disabled={activeCriteria.servantId === null}
                placeholder={t('formation.supportFilter.unlimited')}
                onChange={(parsed) => updateCriteria((c) => { c.minAppendLevels[index] = parsed; })}
              />
            ))}
          </div>

          <div className="formation-stats">
            <label>
              {t('formation.supportFilter.classTab')}
              <select
                aria-label={t('formation.supportFilter.classTab')}
                value={activeCriteria.classTab}
                onChange={(e) =>
                  updateCriteria((c) => {
                    c.classTab = e.target.value as SupportClassTab;
                    if (c.classTab !== 'class') {
                      c.alsoCheckAll = false;
                      c.alsoCheckMix = false;
                    }
                  })
                }
              >
                {supportClassTabs.map((tab) => (
                  <option
                    key={tab}
                    value={tab}
                    disabled={
                      (tab === 'class' && activeCriteria.servantId === null) ||
                      (tab === 'current' && activeCriteria.servantId !== null)
                    }
                  >
                    {t(`formation.supportFilter.classTabs.${tab}`)}
                  </option>
                ))}
              </select>
            </label>

            {activeCriteria.classTab === 'class' && (
              <>
                <label className="formation-inline-check">
                  <input
                    type="checkbox"
                    checked={activeCriteria.alsoCheckAll === true}
                    onChange={(e) =>
                      updateCriteria((c) => {
                        c.alsoCheckAll = e.target.checked;
                      })
                    }
                  />
                  <span>{t('formation.supportFilter.alsoCheckAll')}</span>
                </label>
                <label className="formation-inline-check">
                  <input
                    type="checkbox"
                    checked={activeCriteria.alsoCheckMix === true}
                    onChange={(e) =>
                      updateCriteria((c) => {
                        c.alsoCheckMix = e.target.checked;
                      })
                    }
                  />
                  <span>{t('formation.supportFilter.alsoCheckMix')}</span>
                </label>
              </>
            )}

            <FormationSliderControl
              label={t('formation.supportFilter.classScore')}
              value={activeCriteria.classScore}
              min={SUPPORT_SCORE_MIN}
              max={Math.min(SUPPORT_SCORE_MAX, 100)}
              step={1}
              showStepper
              compact
              placeholder={t('formation.supportFilter.unlimited')}
              onChange={(parsed) => updateCriteria((c) => { c.classScore = parsed; })}
            />

            <FormationSliderControl
              label={t('formation.supportFilter.grandScore')}
              value={activeCriteria.grandScore}
              min={SUPPORT_SCORE_MIN}
              max={Math.min(SUPPORT_SCORE_MAX, 100)}
              step={1}
              showStepper
              compact
              placeholder={t('formation.supportFilter.unlimited')}
              onChange={(parsed) => updateCriteria((c) => { c.grandScore = parsed; })}
            />
          </div>
          <p className="formation-notice">{t('formation.supportFilter.scoreHint')}</p>

          <div className="formation-stats">
            <label>
              {t('formation.supportFilter.grandSupport')}
              <select
                aria-label={t('formation.supportFilter.grandSupport')}
                value={String(activeCriteria.grandSupport)}
                onChange={(e) =>
                  updateCriteria((c) => {
                    c.grandSupport = e.target.value === 'true';
                  })
                }
              >
                <option value="false">{t('formation.no')}</option>
                <option value="true">{t('formation.yes')}</option>
              </select>
            </label>

            {activeCriteria.grandSupport && (
              <label>
                {t('formation.supportFilter.bondCeSlot')}
                <select
                  aria-label={t('formation.supportFilter.bondCeSlot')}
                  value={activeCriteria.bondCeEffect}
                  onChange={(e) =>
                    updateCriteria((c) => {
                      c.bondCeEffect = e.target.value as BondCeEffect;
                    })
                  }
                >
                  {bondCeEffects.map((effect) => (
                    <option key={effect} value={effect}>
                      {t(`formation.supportFilter.bondCeEffects.${effect}`)}
                    </option>
                  ))}
                </select>
              </label>
            )}

            <label>
              {t('formation.supportFilter.friendsOnly')}
              <select
                aria-label={t('formation.supportFilter.friendsOnly')}
                value={
                  activeCriteria.friendsOnly === null ? '' : String(activeCriteria.friendsOnly)
                }
                onChange={(e) =>
                  updateCriteria((c) => {
                    c.friendsOnly = e.target.value === '' ? null : e.target.value === 'true';
                  })
                }
              >
                <option value="">{t('formation.supportFilter.unlimited')}</option>
                <option value="true">{t('formation.yes')}</option>
                <option value="false">{t('formation.no')}</option>
              </select>
            </label>

            <label className="formation-inline-check">
              <input
                type="checkbox"
                checked={activeCriteria.allowStoryNpcFallback}
                onChange={(e) =>
                  updateCriteria((c) => {
                    c.allowStoryNpcFallback = e.target.checked;
                  })
                }
              />
              <span>{t('formation.supportFilter.allowStoryNpcFallback')}</span>
            </label>
          </div>

          {renderCeSlot(
            'normal',
            t('formation.supportFilter.normalCeSlot'),
            activeCriteria.normalCeCandidates,
          )}
          {activeCriteria.grandSupport &&
            renderCeSlot(
              'extra',
              t('formation.supportFilter.extraCeSlot'),
              activeCriteria.extraCeCandidates,
            )}

          <SupportLiquidityBar
            criteria={activeCriteria}
            server={regionToTelemetryServer(
              region ?? chaldeaRegionForFga(String(legacyConfig?.battle_config_server ?? '')),
            )}
            resolvedClassTab={
              activeCriteria.servantId !== null
                ? classIdToSupportTab(entries[`servant:${activeCriteria.servantId}`]?.classId)
                : undefined
            }
            onApplyPatch={(patch) =>
              updateCriteria((c) => {
                for (const [k, v] of Object.entries(patch)) {
                  if (v !== undefined) {
                    (c as Record<string, unknown>)[k] = v;
                  }
                }
              })
            }
          />
        </section>
      )}
    </div>
  );
}
