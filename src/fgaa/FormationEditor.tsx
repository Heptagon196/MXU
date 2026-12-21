import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, Redo2, Swords, Trash2, Undo2 } from 'lucide-react';
import { ModalPortal, useModalFocusTrap } from '@/components/ui/Modal';
import type { FgaConfig } from './battleLibrary';
import { FormationCustomPassives } from './FormationCustomPassives';
import { FormationAllowedSkills } from './FormationAllowedSkills';
import { FormationExtraPassives } from './FormationExtraPassives';
import { FormationClassBoards } from './FormationClassBoards';
import { FormationSupportFilter } from './FormationSupportFilter';
import { FormationTurnWorkspace } from './FormationTurnWorkspace';
import { FormationWorkspaceCheck } from './FormationWorkspaceCheck';
import { CatalogPicker } from './CatalogPicker';
import { SkillEditor } from './SkillEditor';
import { FgoAssetImage } from './FgoAssetImage';
import { queryChaldeaCatalog, type CatalogEntry, type CatalogKind } from './chaldeaCatalog';
import type { ChaldeaRegion } from './chaldeaConfig';
import { emptyFormation, chooseFormationServant, chooseFormationCe, swapFormationSlots, servantStatRanges, type Formation } from './formation';
import { swapSlotMeta } from './actionRoster';
import { calculatePartyCost } from './partyCost';
import {
  buildWorkspaceCheckReport,
  swapPartyCraftEssences,
  swapPartyMembers,
  type WorkspaceCheckJump,
  type WorkspaceTab,
} from './partyWorkspace';
import {
  addSupportCeCandidate,
  defaultSlotMeta,
  emptyExtendedSupportCriteria,
  emptyPartyEditorConfig,
  resolveEffectiveSupportSummary,
  setSupportCriteriaServant,
  type PartyEditorConfig,
} from './partyEditorConfig';
import {
  analyzeMysticCodeClear,
  applyFormSwitch,
  applyMysticCodeClear,
  buildFormDescriptorsFromCatalog,
  previewFormSwitch,
  resolveDisplayedFormVersions,
} from './formationForms';
import { readConditionalBattlePlan } from './conditionalBattle';
import { actionCommand, parseCommand, planCommand, type SkillPlan } from './skillPlan';
import './formationEditor.css';

interface EditorSnapshot {
  formation: Formation;
  partyEditor: PartyEditorConfig;
  skillCommand: string;
}

export function FormationEditor({ initial, initialPartyEditor, legacyConfig, region, onSave, onClose }: {
  initial: Formation | null;
  initialPartyEditor?: PartyEditorConfig | null;
  legacyConfig?: FgaConfig;
  region: ChaldeaRegion;
  onSave(
    value: Formation | null,
    dataVersion?: number,
    partyEditor?: PartyEditorConfig | null,
    nextSkillCommand?: string,
  ): void;
  onClose(): void;
}) {
  const { t } = useTranslation('fgaa');
  const root = useRef<HTMLDivElement>(null);

  const [history, setHistory] = useState<EditorSnapshot[]>(() => {
    const formation = structuredClone(initial ?? emptyFormation());
    const partyEditor = structuredClone(
      initialPartyEditor ?? emptyPartyEditorConfig(formation.supportSlot),
    );
    const skillCommand = String(legacyConfig?.autoskill_cmd ?? '');
    return [{ formation, partyEditor, skillCommand }];
  });
  const [cursor, setCursor] = useState(0);
  const [active, setActive] = useState(0);
  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceTab>('party');
  const [dragState, setDragState] = useState<{ kind: 'member' | 'ce'; from: number } | null>(null);
  const [dragError, setDragError] = useState<string | null>(null);
  const [memberOpen, setMemberOpen] = useState(false);
  const [memberTab, setMemberTab] = useState('attributes');
  const [battleStageOpen, setBattleStageOpen] = useState(false);
  const [formSwitchTargetId, setFormSwitchTargetId] = useState<number | null>(null);
  const [mcClearOpen, setMcClearOpen] = useState(false);
  const closePage = () => {
    if (battleStageOpen) { setBattleStageOpen(false); return; }
    if (formSwitchTargetId !== null) { setFormSwitchTargetId(null); return; }
    if (mcClearOpen) { setMcClearOpen(false); return; }
    if (memberOpen) { setMemberOpen(false); return; }
    onClose();
  };
  useModalFocusTrap({ containerRef: root, onEscape: closePage });
  const openMember = (index: number, tab = 'attributes') => { setWorkspaceTab('party'); setActive(index); setMemberTab(tab); setMemberOpen(true); };

  const [picker, setPicker] = useState<'servant' | 'craftEssence' | 'mysticCode' | 'commandCode' | null>(null);
  const [supportPicker, setSupportPicker] = useState<'servant' | 'normalCe' | 'extraCe' | null>(null);
  const [equipTarget, setEquipTarget] = useState<'normal' | 'bondEquip' | 'rewardEquip'>('normal');
  const [codeCard, setCodeCard] = useState(0);
  const [version, setVersion] = useState<number>();
  const [entries, setEntries] = useState<Record<string, CatalogEntry>>({});
  const snapshot = history[cursor];
  const draft = snapshot.formation;
  const partyEditor = snapshot.partyEditor;
  const slot = draft.slots[active];
  const supportCriteriaServantIds = [
    partyEditor.formationSupportCriteria?.servantId,
    partyEditor.customSupportCriteria?.servantId,
  ].filter((id): id is number => typeof id === 'number');
  const supportCriteriaCeIds = [
    ...(partyEditor.formationSupportCriteria?.normalCeCandidates ?? []),
    ...(partyEditor.formationSupportCriteria?.extraCeCandidates ?? []),
    ...(partyEditor.customSupportCriteria?.normalCeCandidates ?? []),
    ...(partyEditor.customSupportCriteria?.extraCeCandidates ?? []),
  ].map((c) => c.ceId);
  const signature = JSON.stringify([
    draft.slots.map(s => s.svtId),
    draft.slots.map(s => s.ceId),
    draft.mysticCode.id,
    draft.slots.map(s => s.commandCodeIds),
    draft.slots.map(s => s.transformId),
    draft.slots.map(s => [s.bondEquip?.id, s.rewardEquip?.id]),
    supportCriteriaServantIds,
    supportCriteriaCeIds,
  ]);
  useEffect(() => {
    const controller = new AbortController();
    const ids: [CatalogKind, number[]][] = [
      ['servant', [...draft.slots.flatMap(s => [s.svtId, s.transformId].flatMap(id => id ? [id] : [])), ...supportCriteriaServantIds]],
      ['craftEssence', [...draft.slots.flatMap(s => [s.ceId, s.bondEquip?.id, s.rewardEquip?.id].flatMap(id => id ? [id] : [])), ...supportCriteriaCeIds]],
      ['mysticCode', draft.mysticCode.id ? [draft.mysticCode.id] : []],
      ['commandCode', draft.slots.flatMap(s => (s.commandCodeIds ?? []).flatMap(id => id ? [id] : []))],
    ];
    for (const [kind, values] of ids) if (values.length) {
      void queryChaldeaCatalog({ kind, region, ids: [...new Set(values)], limit: 100 }, controller.signal)
        .then(result => { if (!controller.signal.aborted) setEntries(previous => ({ ...previous,
          ...Object.fromEntries(result.entries.map(e => [`${kind}:${e.id}`, e])) })); })
        .catch(() => { /* IDs remain visible even while the data module is unavailable. */ });
    }
    return () => controller.abort();
    // The identity signature intentionally excludes growth edits.
  }, [signature, region]);

  // Fetch transformed form metadata whenever a base servant entry exposes a transformId not yet loaded.
  const missingTransformIds = [...new Set(
    draft.slots
      .map((s) => (s.svtId ? entries[`servant:${s.svtId}`]?.transformId : undefined))
      .filter((tid): tid is number => typeof tid === 'number' && tid > 0 && !entries[`servant:${tid}`]),
  )];
  const missingTransformSig = missingTransformIds.join(',');
  useEffect(() => {
    if (!missingTransformSig) return;
    const controller = new AbortController();
    const ids = missingTransformSig.split(',').map(Number);
    void queryChaldeaCatalog({ kind: 'servant', region, ids, limit: 100 }, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) {
          setEntries((previous) => ({
            ...previous,
            ...Object.fromEntries(result.entries.map((e) => [`servant:${e.id}`, e])),
          }));
        }
      })
      .catch(() => { /* Offline/unavailable fallback keeps IDs visible. */ });
    return () => controller.abort();
  }, [missingTransformSig, region]);

  const commit = (change: (value: EditorSnapshot) => void) => {
    const next = structuredClone(snapshot);
    change(next);
    setHistory([...history.slice(0, cursor + 1), next]);
    setCursor(cursor + 1);
  };
  const edit = (change: (value: Formation) => void) => commit((s) => change(s.formation));
  const editParty = (change: (value: PartyEditorConfig) => void) => commit((s) => change(s.partyEditor));
  const name = (kind: CatalogKind, id: number | null) => id === null ? t('formation.empty') : entries[`${kind}:${id}`]?.name ?? `ID ${id}`;
  const image = (kind: CatalogKind, id: number | null) => {
    const entry = entries[`${kind}:${id}`];
    return entry?.icon ? <img src={entry.icon} alt="" onError={e => { e.currentTarget.style.visibility = 'hidden'; }} /> : <span aria-hidden="true">＋</span>;
  };
  const slotMetas = partyEditor.slots ?? defaultSlotMeta(draft.supportSlot);
  const effectiveLegacyConfig: FgaConfig = {
    ...(legacyConfig ?? {}),
    autoskill_cmd: snapshot.skillCommand,
  };
  const costSummary = calculatePartyCost(
    draft,
    entries,
    partyEditor.costLimit ?? null,
    slotMetas.map((m) => m.memberType),
  );
  const supportSummary = resolveEffectiveSupportSummary(effectiveLegacyConfig, partyEditor, draft);
  const checkReport = buildWorkspaceCheckReport({
    formation: draft,
    partyEditor,
    legacyConfig: effectiveLegacyConfig,
    catalog: entries,
  });

  // Offline multi-form preview & explicit-import version resolution (read-only on open).
  const availableForms = buildFormDescriptorsFromCatalog(slot, entries, {
    baseLabel: t('formation.baseForm'),
    transformedLabel: t('formation.transformedForm'),
  });
  const displayedFormVersions = resolveDisplayedFormVersions(slot, availableForms[0] ?? null);
  const currentFormDescriptor =
    availableForms.find((f) => f.formId === (slot.transformId ?? 0)) ?? availableForms[0] ?? null;
  const targetFormDescriptor =
    formSwitchTargetId !== null
      ? (availableForms.find((f) => f.formId === formSwitchTargetId) ?? null)
      : null;
  const formSwitchPreview =
    targetFormDescriptor !== null
      ? previewFormSwitch(slot, currentFormDescriptor, targetFormDescriptor)
      : null;

  const parseDraftSkillPlan = (): SkillPlan => {
    try {
      return parseCommand(snapshot.skillCommand);
    } catch {
      return [[]];
    }
  };
  const readyConditionalPlan = (() => {
    const state = readConditionalBattlePlan(partyEditor.conditionalBattle);
    return state.kind === 'ready' ? state.value : null;
  })();
  const mcClearImpact = mcClearOpen
    ? analyzeMysticCodeClear({
        formation: draft,
        plan: parseDraftSkillPlan(),
        conditionalBattle: readyConditionalPlan,
        slotMeta: slotMetas,
      })
    : null;
  const handleConfirmMcClear = () => {
    const plan = parseDraftSkillPlan();
    const result = applyMysticCodeClear({
      formation: draft,
      plan,
      conditionalBattle: readyConditionalPlan,
      slotMeta: slotMetas,
    });
    const nextSkillCmd = snapshot.skillCommand ? planCommand(result.after.plan) : snapshot.skillCommand;
    commit((s) => {
      s.formation = result.after.formation;
      s.partyEditor.conditionalBattle = result.after.conditionalBattle;
      s.skillCommand = nextSkillCmd;
    });
    setMcClearOpen(false);
  };
  const handleDropSwap = (targetKind: 'member' | 'ce', targetIndex: number) => {
    if (!dragState) return;
    const source = dragState;
    setDragState(null);
    if (source.from === targetIndex) return;
    if (source.kind !== targetKind) return;
    const result =
      source.kind === 'member'
        ? swapPartyMembers(draft, partyEditor, source.from, targetIndex)
        : swapPartyCraftEssences(draft, partyEditor, source.from, targetIndex);
    if (!result.ok) {
      setDragError(result.reason);
      return;
    }
    setDragError(null);
    commit((s) => {
      s.formation = result.formation;
      s.partyEditor = result.partyEditor;
    });
  };
  const handleCheckJump = (jump: WorkspaceCheckJump) => {
    setWorkspaceTab(jump.tab);
    if (jump.slotIndex !== undefined) {
      openMember(jump.slotIndex, jump.memberTab ?? 'attributes');
    } else {
      setMemberOpen(false);
    }
  };
  return <ModalPortal><div ref={root} className="fgaa-formation" data-member-open={memberOpen} role="dialog" aria-modal="true" aria-label={t('formation.title')}
    onContextMenu={event => { if (!picker && !supportPicker && formSwitchTargetId === null && !mcClearOpen) { event.preventDefault(); closePage(); } }}>
    <header>
      <button type="button" className="formation-ghost-btn" onClick={closePage}>
        <ArrowLeft size={16} />
        <span>{t(memberOpen ? 'formation.backToTeam' : 'formation.cancel')}</span>
      </button>
      <h1>{memberOpen ? name('servant', slot.svtId) : t('formation.title')}</h1>
      <button
        type="button"
        className="formation-icon-btn"
        aria-label={t('formation.undo')}
        title={t('formation.undo')}
        disabled={cursor === 0}
        onClick={() => setCursor(cursor - 1)}
      >
        <Undo2 size={16} />
      </button>
      <button
        type="button"
        className="formation-icon-btn"
        aria-label={t('formation.redo')}
        title={t('formation.redo')}
        disabled={cursor === history.length - 1}
        onClick={() => setCursor(cursor + 1)}
      >
        <Redo2 size={16} />
      </button>
      {!memberOpen && (
        <button
          type="button"
          className="formation-icon-btn"
          aria-label={t('formation.remove')}
          title={t('formation.remove')}
          onClick={() => onSave(null)}
        >
          <Trash2 size={15} />
        </button>
      )}
      <button
        type="button"
        className="confirm"
        onClick={() => onSave(draft, version, partyEditor, snapshot.skillCommand)}
      >
        {t('formation.save')}
      </button>
    </header>
    {!memberOpen && (
      <nav className="formation-workspace-tabs" aria-label={t('formation.title')}>
        {(['party', 'turns', 'check'] as const).map((tab) => (
          <button
            type="button"
            key={tab}
            aria-current={workspaceTab === tab ? 'page' : undefined}
            onClick={() => setWorkspaceTab(tab)}
          >
            {t(`formation.workspace.tabs.${tab}`)}
            {tab === 'check' && checkReport.blocking.length > 0 && ` (${checkReport.blocking.length})`}
          </button>
        ))}
      </nav>
    )}
    <div className="fgaa-formation-scroll">
      <div className="fgaa-formation-container">
      {!memberOpen && workspaceTab === 'party' && <><p className="formation-notice">{t('formation.workspace.dragHint')}</p>
      {dragError && (
        <p role="alert" className="formation-warning">
          {t(`formation.workspace.dragErrors.${dragError}`, { defaultValue: dragError })}
        </p>
      )}
      <div className="formation-ranks"><strong>{t('formation.front')}</strong><strong>{t('formation.back')}</strong></div>
      <div className="formation-team">
        {draft.slots.map((member, index) => {
          const activeSvtId = member.transformId || member.svtId;
          const svtEntry = activeSvtId ? entries[`servant:${activeSvtId}`] : undefined;
          const ceEntry = member.ceId ? entries[`craftEssence:${member.ceId}`] : undefined;
          const isSupport = draft.supportSlot === index;
          const isStoryNpc = isSupport && slotMetas[index]?.memberType === 'story_npc';
          const skillText = member.skillLvs.map((v) => (v == null ? '-' : String(v))).join('/');
          const svtCost = isSupport ? 0 : svtEntry?.cost ?? null;
          const ceCost = isSupport ? 0 : ceEntry?.cost ?? null;
          const deckCards = svtEntry?.cards && svtEntry.cards.length > 0 ? svtEntry.cards : [];
          return (
            <article
              key={index}
              className="fgo-party-card"
              data-rank={index < 3 ? 'front' : 'back'}
              data-active={active === index}
              data-support={isSupport}
            >
              <button type="button" className="formation-position" onClick={() => openMember(index)} aria-pressed={active === index}>
                <span>{t('formation.position', { number: index + 1 })}</span>
                {isSupport && (
                  <b className="fgo-party-card-support-tag">
                    {isStoryNpc ? t('formation.storyNpc') : t('formation.support')}
                  </b>
                )}
              </button>
              <button
                type="button"
                className="formation-portrait"
                data-filled={member.svtId !== null}
                draggable
                data-drag-kind="member"
                onDragStart={() => { setDragError(null); setDragState({ kind: 'member', from: index }); }}
                onDragOver={(e) => { if (dragState?.kind === 'member') e.preventDefault(); }}
                onDrop={(e) => { e.preventDefault(); handleDropSwap('member', index); }}
                onDragEnd={() => setDragState(null)}
                onClick={() => { openMember(index); }}
                aria-label={t('formation.chooseServant', { number: index + 1 })}
              >
                {svtEntry?.classIcon && (
                  <FgoAssetImage src={svtEntry.classIcon} className="fgo-party-class-badge" />
                )}
                {typeof svtEntry?.rarity === 'number' && svtEntry.rarity > 0 && (
                  <span className="fgo-party-stars" aria-hidden="true">
                    {'★'.repeat(Math.min(svtEntry.rarity, 5))}
                  </span>
                )}
                {member.svtId !== null ? (
                  <FgoAssetImage
                    src={svtEntry?.narrowFigure}
                    fallbackSrc={svtEntry?.icon}
                    className="fgo-party-portrait-img"
                    fallback={<span className="fgo-party-empty-plus" aria-hidden="true">＋</span>}
                  />
                ) : (
                  <span className="fgo-party-empty-plus" aria-hidden="true">＋</span>
                )}
                <div className="fgo-party-portrait-overlay">
                  {member.svtId !== null && (
                    <div className="fgo-party-skills-np">
                      <span>{skillText}</span>
                      {member.tdLv !== null && <span>NP{member.tdLv}</span>}
                    </div>
                  )}
                  <small>{name('servant', member.svtId)}</small>
                </div>
              </button>
              <button
                type="button"
                className="formation-equip"
                data-filled={member.ceId !== null}
                draggable
                data-drag-kind="ce"
                onDragStart={() => { setDragError(null); setDragState({ kind: 'ce', from: index }); }}
                onDragOver={(e) => { if (dragState?.kind === 'ce') e.preventDefault(); }}
                onDrop={(e) => { e.preventDefault(); handleDropSwap('ce', index); }}
                onDragEnd={() => setDragState(null)}
                onClick={() => { openMember(index, 'equipment'); }}
                aria-label={t('formation.chooseCe', { number: index + 1 })}
              >
                {member.ceLimitBreak && <span className="fgo-party-mlb-star">MLB</span>}
                {member.ceId !== null && (
                  <FgoAssetImage
                    src={ceEntry?.equipFace}
                    fallbackSrc={ceEntry?.icon}
                    fallback={<span aria-hidden="true">＋</span>}
                  />
                )}
                <small>{member.ceId !== null ? name('craftEssence', member.ceId) : `+ ${t('catalog.kinds.craftEssence')}`}</small>
              </button>
              <div className="fgo-party-stat-strip">
                <span>{member.lv !== null ? `Lv.${member.lv}` : 'Lv.—'}</span>
                {deckCards.length > 0 && (
                  <span className="fgo-party-deck-pips" aria-hidden="true">
                    {deckCards.slice(0, 5).map((card, ci) => (
                      <span key={ci} className="fgo-deck-pip" data-card={card} />
                    ))}
                  </span>
                )}
                <span>
                  {isSupport
                    ? 'COST 0'
                    : svtCost !== null || ceCost !== null
                      ? `${svtCost ?? '?'}+${ceCost ?? 0}`
                      : '—'}
                </span>
              </div>
            </article>
          );
        })}
      </div>
      <section className="formation-cost-bar" aria-label={t('formation.cost.title')}>
        <div className="formation-cost-row">
          <strong>
            {costSummary.limit !== null
              ? t('formation.cost.withLimit', { total: costSummary.knownTotal, limit: costSummary.limit })
              : t('formation.cost.knownTotal', { total: costSummary.knownTotal })}
          </strong>
          <label>
            {t('formation.cost.limit')}
            <input
              type="number"
              min={0}
              max={999}
              step={1}
              value={partyEditor.costLimit ?? ''}
              placeholder={t('formation.cost.limitPlaceholder')}
              onChange={(e) => {
                const raw = e.target.value;
                if (raw === '') {
                  editParty((p) => { p.costLimit = null; });
                  return;
                }
                if (/^\d+$/.test(raw)) {
                  const n = Number(raw);
                  if (Number.isSafeInteger(n) && n >= 0 && n <= 999) {
                    editParty((p) => { p.costLimit = n; });
                  }
                }
              }}
            />
          </label>
          {costSummary.remaining !== null && !costSummary.overLimit && (
            <span className="formation-muted">
              {t('formation.cost.remaining', { remaining: costSummary.remaining })}
            </span>
          )}
          <span className="formation-muted">
            {t('formation.cost.supportExcluded', { slot: costSummary.excludedSupportSlot + 1 })}
          </span>
        </div>
        {costSummary.overLimit && (
          <p role="alert" className="formation-warning">
            {t('formation.cost.overLimit', { overflow: costSummary.overflowAmount })}
          </p>
        )}
        {costSummary.hasUnknown && (
          <div className="formation-warning" role="status">
            <span>{t('formation.cost.unknownCount', { count: costSummary.unknownSources.length })}</span>
            <ul className="formation-unknown-list">
              {costSummary.unknownSources.map((src, idx) => (
                <li key={`${src.slotIndex}:${src.kind}:${src.entityId}:${idx}`}>
                  {t('formation.cost.unknownSlot', {
                    slot: src.slotIndex + 1,
                    kind: src.kind,
                    id: src.entityId,
                    reason: t(`formation.cost.reasons.${src.reason}`),
                  })}
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>
      <section className="formation-panel" aria-label={t('formation.supportFilter.effectiveTitle')}>
        <div className="formation-tools">
          <strong>{t('formation.supportFilter.effectiveTitle')}</strong>
          <button type="button" onClick={() => openMember(draft.supportSlot, 'supportFilter')}>
            {t('formation.tabs.supportFilter')}
          </button>
        </div>
        {supportSummary.source === 'legacy' && supportSummary.legacySummary ? (
          <p className="formation-muted">
            {t('formation.supportFilter.legacyActive', {
              mode: supportSummary.legacySummary.mode,
              supportClass: supportSummary.legacySummary.supportClass,
              servants: supportSummary.legacySummary.servants.join(', ') || t('formation.supportFilter.unlimited'),
              ces: supportSummary.legacySummary.craftEssences.join(', ') || t('formation.supportFilter.unlimited'),
            })}
          </p>
        ) : (
          supportSummary.activeCriteria && (
            <p className="formation-muted">
              {t('formation.supportFilter.extendedActive', {
                source: t(`formation.supportFilter.sources.${supportSummary.source}`),
                memberType: t(`formation.memberTypes.${supportSummary.activeCriteria.memberType}`),
                servant: supportSummary.activeCriteria.servantId === null
                  ? t('formation.supportFilter.anyServant')
                  : name('servant', supportSummary.activeCriteria.servantId),
                tab: t(`formation.supportFilter.classTabs.${supportSummary.activeCriteria.classTab}`),
              })}
            </p>
          )
        )}
        {supportSummary.requiresExtendedRuntime && supportSummary.unsupportedReasons.length === 0 && !supportSummary.issues.some((i) => i.severity === 'error') && (
          <p role="status" className="formation-ready-badge">
            {t('formation.supportFilter.hostRuntimeReady')}
          </p>
        )}
        {supportSummary.requiresExtendedRuntime && (supportSummary.unsupportedReasons.length > 0 || supportSummary.issues.some((i) => i.severity === 'error')) && (
          <p role="alert" className="formation-warning">
            {t('formation.supportFilter.runtimeUnsupported')}
          </p>
        )}
      </section>
      <section className="formation-master">
        {draft.mysticCode.id && (
          <FgoAssetImage
            src={entries[`mysticCode:${draft.mysticCode.id}`]?.masterFace}
            fallbackSrc={entries[`mysticCode:${draft.mysticCode.id}`]?.icon}
            className="fgo-master-bar-avatar"
          />
        )}
        <button type="button" onClick={() => setPicker('mysticCode')}>{t('formation.master')}：{name('mysticCode', draft.mysticCode.id)}</button>
        <label>{t('formation.masterLevel')}<input type="number" min={1} max={10} value={draft.mysticCode.level ?? ''} placeholder={t('formation.unconfirmed')}
          onChange={e => { const n = e.target.value === '' ? null : Number(e.target.value); if (n === null || Number.isInteger(n) && n >= 1 && n <= 10) edit(v => { v.mysticCode.level = n; }); }} /></label>
        {draft.mysticCode.id !== null && (
          <button type="button" onClick={() => setMcClearOpen(true)}>
            {t('formation.mysticCodeClear.button')}
          </button>
        )}
        {draft.mysticCode.id === null && (
          <span className="formation-muted">{t('formation.mysticCodeClear.unsetSimHint')}</span>
        )}
        <button
          type="button"
          className="confirm ml-auto"
          onClick={() => setBattleStageOpen(true)}
        >
          <Swords size={15} />
          <span>{t('skill.battleOpenInParty')}</span>
        </button>
      </section>
      </>}
      {!memberOpen && workspaceTab === 'turns' && (
        <FormationTurnWorkspace
          formation={draft}
          partyEditor={partyEditor}
          skillCommand={snapshot.skillCommand}
          entries={entries}
          report={checkReport}
          region={region}
          onCommit={commit}
        />
      )}
      {!memberOpen && workspaceTab === 'check' && (
        <FormationWorkspaceCheck
          report={checkReport}
          onJump={handleCheckJump}
          formation={draft}
          skillCommand={snapshot.skillCommand}
          region={region}
        />
      )}
      {memberOpen && <section className="formation-details" aria-label={t('formation.details')}>
        <div className="formation-member-bar">
          <h2>{t('formation.position', { number: active + 1 })}</h2>
          <button type="button" disabled={draft.supportSlot === active} onClick={() => commit(s => {
            const previousSupport = s.formation.supportSlot;
            s.formation.supportSlot = active;
            const metas = structuredClone(s.partyEditor.slots ?? defaultSlotMeta(previousSupport));
            const previousType = metas[previousSupport]?.memberType === 'story_npc' ? 'story_npc' : 'player_support';
            for (let i = 0; i < 6; i++) {
              if (i === active) metas[i].memberType = previousType;
              else metas[i].memberType = 'own';
            }
            s.partyEditor.slots = metas;
          })}>{t('formation.makeSupport')}</button>
          <label>{t('formation.swap')}<select aria-label={t('formation.swap')} value="" onChange={e => {
            if (e.target.value === '') return;
            const target = Number(e.target.value);
            commit(s => {
              Object.assign(s.formation, swapFormationSlots(s.formation, active, target));
              const metas = s.partyEditor.slots ?? defaultSlotMeta(draft.supportSlot);
              s.partyEditor.slots = swapSlotMeta(metas, active, target);
            }); setActive(target);
          }}><option value="">—</option>{draft.slots.map((_, i) => i !== active && <option key={i} value={i}>{i + 1}</option>)}</select></label>
        </div>
        <nav className="formation-member-tabs" aria-label={t('formation.details')}>
          {['attributes', 'skills', 'equipment', 'cards', 'advanced', 'supportFilter'].map(tab => <button type="button" key={tab}
            aria-current={memberTab === tab ? 'page' : undefined} onClick={() => setMemberTab(tab)}>{t(`formation.tabs.${tab}`)}</button>)}
        </nav>
        {memberTab === 'attributes' && <button type="button" className="formation-member-choice" onClick={() => setPicker('servant')}>
          {image('servant', slot.svtId)}{t('formation.chooseServant', { number: active + 1 })} · {name('servant', slot.svtId)}
        </button>}
        <div className="formation-stats">

          {memberTab === 'skills' && <label>{t('formation.form')}<select aria-label={t('formation.form')} value={slot.transformId ?? ''}
            disabled={!slot.svtId} onChange={e => edit(v => {
              const value = e.target.value === '' ? null : Number(e.target.value);
              if (v.slots[active].transformId === value) return;
              v.slots[active].transformId = value;
              v.slots[active].skillIds = [null, null, null]; v.slots[active].tdId = null;
            })}>
            <option value="">{t('formation.unconfirmed')}</option>
            <option value="0">{t('formation.baseForm')}</option>
            {!!entries[`servant:${slot.svtId}`]?.transformId && <option value={entries[`servant:${slot.svtId}`].transformId}>
              {t('formation.transformedForm')} · ID {entries[`servant:${slot.svtId}`].transformId}
            </option>}
            {!!slot.transformId && slot.transformId !== entries[`servant:${slot.svtId}`]?.transformId && <option value={slot.transformId}>ID {slot.transformId}</option>}
          </select></label>}
          {memberTab === 'skills' && availableForms.length > 1 && (
            <button
              type="button"
              onClick={() => {
                const alt = availableForms.find((f) => f.formId !== (slot.transformId ?? 0)) ?? availableForms[0];
                setFormSwitchTargetId(alt.formId);
              }}
            >
              {t('formation.formSwitch.openButton')}
            </button>
          )}
          {memberTab === 'skills' && displayedFormVersions.usedExplicitImport && (
            <p className="formation-muted">{t('formation.formSwitch.explicitImportNote')}</p>
          )}
          {memberTab === 'skills' && ([0, 1, 2, 'np'] as const).map(position => {
            const np = position === 'np';
            const id = np ? slot.tdId : slot.skillIds?.[position];
            const entry = entries[`servant:${slot.transformId || slot.svtId}`];
            const choices = np ? entry?.npChoices ?? [] : (entry?.skillChoices ?? []).filter(c => c.slot === position + 1);
            const label = np ? t('formation.npVersion') : t('formation.skillVersion', { number: position + 1 });
            return <label key={position}>{label}<select aria-label={label} value={id ?? ''} disabled={!slot.svtId}
              onChange={e => edit(v => {
                const value = e.target.value === '' ? null : Number(e.target.value);
                if (np) v.slots[active].tdId = value;
                else { v.slots[active].skillIds ??= [null, null, null]; v.slots[active].skillIds[position] = value; }
              })}>
              <option value="">{t('formation.unconfirmed')}</option>
              {id && !choices.some(c => c.id === id) && <option value={id}>ID {id}</option>}
              {choices.map(c => <option key={`${c.slot}:${c.id}`} value={c.id}>{t('formation.versionChoice', { name: c.name, status: c.strengthStatus, id: c.id })}</option>)}
            </select></label>;
          })}
          {Object.entries(servantStatRanges).filter(([key]) => key === 'ceLv' ? memberTab === 'equipment' : memberTab === 'attributes').map(([key, [min, max]]) => <label key={key}>{t(`formation.stats.${key}`)}
            <input type="number" min={min} max={max} step={1} value={slot[key] as number | null ?? ''} placeholder={t('formation.unconfirmed')}
              onChange={e => { const n = e.target.value === '' ? null : Number(e.target.value); if (n === null || Number.isInteger(n) && n >= min && n <= max) edit(v => { v.slots[active][key] = n; }); }} />
          </label>)}
          {memberTab === 'attributes' && (['fixedAtk', 'fixedHp'] as const).map(key => <label key={key}>{t(`formation.${key}`)}
            <input type="number" min={0} max={2147483647} step={1} value={slot[key] ?? ''} placeholder={t('formation.calculatedStat')}
              onChange={e => { const n = e.target.value === '' ? null : Number(e.target.value); if (n === null || Number.isInteger(n) && n >= 0 && n <= 2147483647) edit(v => { v.slots[active][key] = n; }); }} />
          </label>)}
          {memberTab === 'attributes' && <p>{t('formation.fixedStatHint')}</p>}
          {memberTab === 'equipment' && <><button type="button" onClick={() => { setEquipTarget('normal'); setPicker('craftEssence'); }}>{t('catalog.kinds.craftEssence')} · {name('craftEssence', slot.ceId)}</button><label>{t('formation.limitBreak')}<select value={slot.ceLimitBreak === null ? '' : String(slot.ceLimitBreak)} onChange={e => edit(v => { v.slots[active].ceLimitBreak = e.target.value === '' ? null : e.target.value === 'true'; })}>
            <option value="">{t('formation.unconfirmed')}</option><option value="false">{t('formation.no')}</option><option value="true">{t('formation.yes')}</option>
          </select></label>
          </>}
          {(['skillLvs', 'appendLvs', 'cardStrengthens'] as const).filter(key => memberTab === (key === 'cardStrengthens' ? 'cards' : 'skills')).map(key => slot[key].map((value, index) => <label key={`${key}:${index}`}>
            {t(`formation.stats.${key}`, { number: index + 1 })}<input type="number" min={key === 'skillLvs' ? 1 : 0} max={key === 'cardStrengthens' ? 500 : 10}
              value={value ?? ''} placeholder={t('formation.unconfirmed')} onChange={e => {
                const n = e.target.value === '' ? null : Number(e.target.value);
                if (n === null || Number.isInteger(n) && n >= (key === 'skillLvs' ? 1 : 0) && n <= (key === 'cardStrengthens' ? 500 : 10)) edit(v => { v.slots[active][key][index] = n; });
              }} />
          </label>))}
        </div>
        {memberTab === 'advanced' && <><div className="formation-stats">
          <label>{t('formation.grandSvt')}<select aria-label={t('formation.grandSvt')} value={String(slot.grandSvt ?? false)} onChange={e => edit(v => { v.slots[active].grandSvt = e.target.value === 'true'; })}>
            <option value="false">{t('formation.no')}</option><option value="true">{t('formation.yes')}</option>
          </select></label>
        </div>
        <label>{t('formation.grandBondEquipSkillChange')}<select aria-label={t('formation.grandBondEquipSkillChange')} value={String(slot.grandBondEquipSkillChange ?? false)}
          onChange={e => edit(v => { v.slots[active].grandBondEquipSkillChange = e.target.value === 'true'; })}>
          <option value="false">{t('formation.no')}</option><option value="true">{t('formation.yes')}</option>
        </select></label>
        <FormationCustomPassives selected={slot.customPassives??[]} region={region} onVersion={setVersion} onChange={skills=>edit(v=>{v.slots[active].customPassives=skills;})}/>
        <FormationAllowedSkills selected={slot.allowedExtraSkillIds??[]} entry={entries[`servant:${slot.transformId || slot.svtId}`]} onChange={ids=>edit(v=>{v.slots[active].allowedExtraSkillIds=ids;})}/>
        <FormationExtraPassives selected={slot.extraPassiveIds??[]} entry={entries[`servant:${slot.transformId || slot.svtId}`]} onChange={ids=>edit(v=>{v.slots[active].extraPassiveIds=ids;})}/>
        <FormationClassBoards slot={slot} entry={entries[`servant:${slot.transformId || slot.svtId}`]} onChange={value=>edit(v=>Object.assign(v.slots[active],value))}/>
        </>}
        {memberTab === 'supportFilter' && (
          <FormationSupportFilter
            slotIndex={active}
            formation={draft}
            partyEditor={partyEditor}
            legacyConfig={legacyConfig}
            entries={entries}
            onCommit={commit}
            onPickSupportServant={() => setSupportPicker('servant')}
            onPickSupportCe={(slotKind) => setSupportPicker(slotKind === 'normal' ? 'normalCe' : 'extraCe')}
          />
        )}
        {memberTab === 'equipment' && <><p>{t('formation.extraEquipHint')}</p>
        {(['bondEquip', 'rewardEquip'] as const).map(target => <div className="formation-stats" key={target}>
          <button type="button" onClick={() => { setEquipTarget(target); setPicker('craftEssence'); }}>{t(`formation.${target}`)}：{name('craftEssence', slot[target]?.id ?? null)}</button>
          <label>{t('formation.extraEquipLevel', { kind: t(`formation.${target}`) })}<input type="number" min={1} max={100} value={slot[target]?.level ?? ''} disabled={!slot[target]?.id}
            onChange={e => { const n = e.target.value === '' ? null : Number(e.target.value); if (n === null || Number.isInteger(n) && n >= 1 && n <= 100) edit(v => { if (v.slots[active][target]) v.slots[active][target]!.level = n; }); }} /></label>
          <label>{t('formation.extraEquipMlb', { kind: t(`formation.${target}`) })}<select aria-label={t('formation.extraEquipMlb', { kind: t(`formation.${target}`) })} value={slot[target]?.limitBreak == null ? '' : String(slot[target]?.limitBreak)} disabled={!slot[target]?.id}
            onChange={e => edit(v => { if (v.slots[active][target]) v.slots[active][target]!.limitBreak = e.target.value === '' ? null : e.target.value === 'true'; })}>
            <option value="">{t('formation.unconfirmed')}</option><option value="false">{t('formation.no')}</option><option value="true">{t('formation.yes')}</option>
          </select></label>
        </div>)}
        </>}
        {memberTab === 'cards' && <><div className="formation-tools">
          <h3>{t('catalog.kinds.commandCode')}</h3>
          <button type="button" onClick={() => edit(v => { v.slots[active].commandCodeIds = [0, 0, 0, 0, 0]; })}>{t('formation.noCommandCodes')}</button>
        </div>
        <div className="formation-stats">
          {Array.from({ length: 5 }, (_, card) => {
            const id = slot.commandCodeIds?.[card];
            return <button type="button" key={card} aria-label={t('formation.commandCodeCard', { number: card + 1 })}
              onClick={() => { setCodeCard(card); setPicker('commandCode'); }}>
              {t('formation.commandCodeCard', { number: card + 1 })}：{id == null ? t('formation.unconfirmed') : id === 0 ? t('formation.noCode') : name('commandCode', id)}
            </button>;
          })}
        </div>
        </>}
      </section>}
      </div>
    </div>
    {battleStageOpen && (
      <SkillEditor
        name={String(legacyConfig?.autoskill_name ?? t('formation.title'))}
        command={snapshot.skillCommand}
        configuration={{
          ...effectiveLegacyConfig,
          fgaa_chaldea: {
            ...(typeof effectiveLegacyConfig.fgaa_chaldea === 'object' && effectiveLegacyConfig.fgaa_chaldea
              ? (effectiveLegacyConfig.fgaa_chaldea as Record<string, unknown>)
              : {}),
            version: 1,
            region,
            formation: draft,
          },
        }}
        onChanged={(nextCommand) => commit((s) => { s.skillCommand = nextCommand; })}
        onClose={() => setBattleStageOpen(false)}
        onUndo={() => setCursor((c) => Math.max(0, c - 1))}
        onRedo={() => setCursor((c) => Math.min(history.length - 1, c + 1))}
        canUndo={cursor > 0}
        canRedo={cursor < history.length - 1}
      />
    )}
    {picker && <CatalogPicker kind={picker} region={region} selected={(() => { const id = picker === 'servant' ? slot.svtId : picker === 'craftEssence' ? (equipTarget === 'normal' ? slot.ceId : slot[equipTarget]?.id) : picker === 'commandCode' ? slot.commandCodeIds?.[codeCard] : draft.mysticCode.id; return id ? [id] : []; })()}
      onClose={() => setPicker(null)} onApply={(ids, dataVersion) => {
        const id = ids[0] ?? null;
        edit(v => {
          if (picker === 'servant') v.slots[active] = chooseFormationServant(v.slots[active], id);
          else if (picker === 'craftEssence') {
            if (equipTarget === 'normal') v.slots[active] = chooseFormationCe(v.slots[active], id);
            else if (v.slots[active][equipTarget]?.id !== id) v.slots[active][equipTarget] = id ? {id, level: null, limitBreak: null} : null;
          }
          else if (picker === 'commandCode') {
            v.slots[active].commandCodeIds ??= [null, null, null, null, null];
            v.slots[active].commandCodeIds[codeCard] = id ?? 0;
          }
          else if (v.mysticCode.id !== id) v.mysticCode = { ...v.mysticCode, id, level: null };
        }); setVersion(dataVersion); setPicker(null);
      }} />}
    {supportPicker && (
      <CatalogPicker
        kind={supportPicker === 'servant' ? 'servant' : 'craftEssence'}
        region={region}
        selected={(() => {
          const source = partyEditor.supportSource ?? 'legacy';
          const activeCriteria =
            source === 'formation'
              ? partyEditor.formationSupportCriteria
              : source === 'custom'
                ? partyEditor.customSupportCriteria
                : null;
          if (!activeCriteria) return [];
          if (supportPicker === 'servant') {
            return activeCriteria.servantId ? [activeCriteria.servantId] : [];
          }
          const key = supportPicker === 'normalCe' ? 'normalCeCandidates' : 'extraCeCandidates';
          return activeCriteria[key].map((c) => c.ceId);
        })()}
        onClose={() => setSupportPicker(null)}
        onApply={(ids, dataVersion) => {
          const id = ids[0] ?? null;
          editParty((p) => {
            const source = p.supportSource ?? 'legacy';
            if (source === 'legacy') return;
            const field = source === 'formation' ? 'formationSupportCriteria' : 'customSupportCriteria';
            const current = structuredClone(p[field] ?? emptyExtendedSupportCriteria());
            if (supportPicker === 'servant') {
              p[field] = setSupportCriteriaServant(current, id);
            } else if (id !== null) {
              const targetKey = supportPicker === 'normalCe' ? 'normalCeCandidates' : 'extraCeCandidates';
              if (!current[targetKey].some((c) => c.ceId === id) && current[targetKey].length < 3) {
                current[targetKey] = addSupportCeCandidate(current[targetKey], {
                  ceId: id,
                  requireMlb: false,
                });
                p[field] = current;
              }
            }
          });
          setVersion(dataVersion);
          setSupportPicker(null);
        }}
      />
    )}
    {formSwitchTargetId !== null && formSwitchPreview && targetFormDescriptor && (
      <div
        className="formation-submodal-backdrop"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) setFormSwitchTargetId(null);
        }}
      >
        <div
          className="mxu-overlay-surface formation-submodal"
          role="dialog"
          aria-modal="true"
          aria-label={t('formation.formSwitch.title')}
          onMouseDown={(event) => event.stopPropagation()}
        >
          <h3>{t('formation.formSwitch.title')}</h3>
          <p className="formation-warning">{t('formation.formSwitch.offlineNotice')}</p>
          <label>
            {t('formation.formSwitch.targetForm')}
            <select
              aria-label={t('formation.formSwitch.targetForm')}
              value={formSwitchTargetId}
              onChange={(e) => setFormSwitchTargetId(Number(e.target.value))}
            >
              {availableForms.map((f) => (
                <option key={f.formId} value={f.formId}>
                  {f.label} ({f.formId === 0 ? t('formation.baseForm') : `ID ${f.formId}`})
                </option>
              ))}
            </select>
          </label>
          {!formSwitchPreview.hasAnyChange ? (
            <p className="formation-muted">{t('formation.formSwitch.noChange')}</p>
          ) : (
            <table className="formation-diff-table">
              <tbody>
                <tr className={formSwitchPreview.portrait.changed ? 'formation-diff-changed' : undefined}>
                  <th>{t('formation.formSwitch.diffPortrait')}</th>
                  <td>
                    {formSwitchPreview.portrait.before ? (
                      <img className="formation-diff-portrait" src={formSwitchPreview.portrait.before} alt="" />
                    ) : '—'}
                  </td>
                  <td>
                    {formSwitchPreview.portrait.after ? (
                      <img className="formation-diff-portrait" src={formSwitchPreview.portrait.after} alt="" />
                    ) : '—'}
                  </td>
                </tr>
                <tr className={formSwitchPreview.rarity.changed ? 'formation-diff-changed' : undefined}>
                  <th>{t('formation.formSwitch.diffRarity')}</th>
                  <td>{formSwitchPreview.rarity.before ?? '—'}</td>
                  <td>{formSwitchPreview.rarity.after ?? '—'}</td>
                </tr>
                <tr className={formSwitchPreview.cost.changed ? 'formation-diff-changed' : undefined}>
                  <th>{t('formation.formSwitch.diffCost')}</th>
                  <td>{formSwitchPreview.cost.before ?? '—'}</td>
                  <td>{formSwitchPreview.cost.after ?? '—'}</td>
                </tr>
                <tr className={formSwitchPreview.limitCount.changed ? 'formation-diff-changed' : undefined}>
                  <th>{t('formation.formSwitch.diffLimitCount')}</th>
                  <td>{formSwitchPreview.limitCount.before ?? '—'}</td>
                  <td>{formSwitchPreview.limitCount.after ?? '—'}</td>
                </tr>
                {formSwitchPreview.skills.map((sk) => (
                  <tr key={sk.slotIndex} className={sk.changed ? 'formation-diff-changed' : undefined}>
                    <th>{t('formation.formSwitch.diffSkill', { number: sk.slotIndex + 1 })}</th>
                    <td>{sk.beforeId ?? '—'}</td>
                    <td>{sk.afterId ?? '—'}</td>
                  </tr>
                ))}
                <tr className={formSwitchPreview.np.changed ? 'formation-diff-changed' : undefined}>
                  <th>{t('formation.formSwitch.diffNp')}</th>
                  <td>{formSwitchPreview.np.before ?? '—'}</td>
                  <td>{formSwitchPreview.np.after ?? '—'}</td>
                </tr>
              </tbody>
            </table>
          )}
          <div className="formation-tools">
            <button
              type="button"
              className="confirm"
              disabled={!formSwitchPreview.hasAnyChange}
              onClick={() => {
                commit((s) => {
                  s.formation.slots[active] = applyFormSwitch(s.formation.slots[active], targetFormDescriptor);
                });
                setFormSwitchTargetId(null);
              }}
            >
              {t('formation.formSwitch.confirm')}
            </button>
            <button type="button" onClick={() => setFormSwitchTargetId(null)}>
              {t('formation.formSwitch.cancel')}
            </button>
          </div>
        </div>
      </div>
    )}
    {mcClearOpen && mcClearImpact && (
      <div
        className="formation-submodal-backdrop"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) setMcClearOpen(false);
        }}
      >
        <div
          className="mxu-overlay-surface formation-submodal"
          role="dialog"
          aria-modal="true"
          aria-label={t('formation.mysticCodeClear.title')}
          onMouseDown={(event) => event.stopPropagation()}
        >
          <h3>{t('formation.mysticCodeClear.title')}</h3>
          <p role="alert" className="formation-warning">
            {t('formation.mysticCodeClear.simulationWarning')}
          </p>
          {mcClearImpact.totalAffectedCount === 0 ? (
            <p className="formation-muted">{t('formation.mysticCodeClear.noAffected')}</p>
          ) : (
            <>
              <p>{t('formation.mysticCodeClear.affectedSummary', { count: mcClearImpact.totalAffectedCount })}</p>
              <ul className="formation-diff-list">
                {mcClearImpact.affectedMainActions.map((item, idx) => (
                  <li key={`main-${idx}`}>
                    {t('formation.mysticCodeClear.affectedMain', {
                      wave: item.wave + 1,
                      turn: item.turn + 1,
                      step: item.actionIndex + 1,
                      action: actionCommand(item.action),
                    })}
                  </li>
                ))}
                {mcClearImpact.affectedExtraActions.map((item, idx) => (
                  <li key={`extra-${idx}`}>
                    {t('formation.mysticCodeClear.affectedExtra', {
                      label: item.extraLabel ?? 'extra',
                      wave: item.wave + 1,
                      turn: item.turn + 1,
                      step: item.actionIndex + 1,
                      action: actionCommand(item.action),
                    })}
                  </li>
                ))}
                {mcClearImpact.affectedConditionalIds.length > 0 && (
                  <li>
                    {t('formation.mysticCodeClear.affectedConditional', {
                      ids: mcClearImpact.affectedConditionalIds.join(', '),
                    })}
                  </li>
                )}
              </ul>
            </>
          )}
          {mcClearImpact.rosterConflictsAfterRemoval.length > 0 && (
            <p role="alert" className="formation-warning">
              {t('formation.mysticCodeClear.conflictsAfter', {
                count: mcClearImpact.rosterConflictsAfterRemoval.length,
              })}
            </p>
          )}
          <div className="formation-tools">
            <button type="button" className="confirm" onClick={handleConfirmMcClear}>
              {t('formation.mysticCodeClear.confirm')}
            </button>
            <button type="button" onClick={() => setMcClearOpen(false)}>
              {t('formation.mysticCodeClear.cancel')}
            </button>
          </div>
        </div>
      </div>
    )}
  </div></ModalPortal>;
}
