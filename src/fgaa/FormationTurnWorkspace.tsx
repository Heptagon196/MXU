import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { buildFormationRoster } from './actionRoster';
import type { CatalogEntry } from './chaldeaCatalog';
import { FgoAssetImage } from './FgoAssetImage';
import type { Formation } from './formation';
import type { PartyEditorConfig } from './partyEditorConfig';
import {
  readConditionalBattlePlan,
  validateConditionalBattlePlan,
  type AtomicCondition,
  type CardColor,
  type CardSlotRequirement,
  type ComparisonOp,
  type ConditionExpr,
  type ConditionalBattlePlan,
  type ConditionalInstruction,
  type ConditionalValidationIssue,
  type MemberRef,
  type UnknownBranchHandler,
} from './conditionalBattle';
import {
  addBranchCase,
  addConditionalTurn,
  COMPARISON_OPS,
  CORE_INSTRUCTION_TYPES,
  createDefaultHandTesterConfig,
  createDefaultInstruction,
  createEmptyConditionalPlan,
  createMedusaPresetHand,
  decodeMemberRef,
  encodeMemberRef,
  indexIssuesByInstructionId,
  insertInstructionAtPath,
  moveBranchCase,
  moveConditionalTurn,
  moveInstructionAtPath,
  P0_SUBJECT_ATTRIBUTES,
  P0_SUBJECTS,
  removeBranchCase,
  removeConditionalTurn,
  removeInstructionById,
  runInteractiveHandTest,
  toggleBranchElse,
  updateBranchCase,
  updateBranchOnUnknown,
  updateCardSlotRequirement,
  updateConditionalTurn,
  updateInstructionById,
  type HandTesterConfig,
  type InstructionListPath,
  type P0Subject,
} from './conditionalBattleEditor';
import {
  buildMedusaSaberFormation,
  buildMedusaSaberPartyEditorConfig,
} from './medusaFixture';
import {
  runConditionalPlanOnKernel,
  runMedusaConditionalBranchesOnKernel,
  type ConditionalKernelRunResult,
  type MedusaBranchKernelReport,
} from './laplace/battleIrDriver';
import { chaldeaBuildBattleBundle } from './laplace/laplaceWorkerClient';
import { useBattleSessionStore } from './laplace/useBattleSessionStore';
import type { BattleQuestRef } from './laplace/types';
import type { ChaldeaRegion } from './chaldeaConfig';
import type { WorkspaceCheckReport } from './partyWorkspace';

interface MemberOption {
  value: string;
  label: string;
}

const READ_STATE_FIELDS = [
  'battle_progress',
  'ally_roster',
  'command_cards',
  'np',
  'execution_log',
] as const;

function buildMemberRefOptions(
  formation: Formation,
  partyEditor: PartyEditorConfig,
  entries: Record<string, CatalogEntry>,
  supportLabel: string,
): MemberOption[] {
  const roster = buildFormationRoster(formation, partyEditor.slots);
  const all = [...roster.frontline, ...roster.backline];
  const opts: MemberOption[] = [
    { value: 'frontSlot:1', label: 'Front #1' },
    { value: 'frontSlot:2', label: 'Front #2' },
    { value: 'frontSlot:3', label: 'Front #3' },
    { value: 'bound:output', label: 'Bound: output' },
    { value: 'support', label: supportLabel },
  ];
  for (const m of all) {
    if (!m) continue;
    const svtName = m.svtId ? (entries[`servant:${m.svtId}`]?.name ?? `ID ${m.svtId}`) : 'Empty';
    opts.push({
      value: `instance:${m.instanceId}`,
      label: `${m.instanceId} · ${svtName}${m.isSupport ? ` (${supportLabel})` : ''}`,
    });
  }
  return opts;
}

function MemberRefSelect({
  value,
  options,
  allowEmpty = false,
  ariaLabel,
  onChange,
}: {
  value: MemberRef | null | undefined;
  options: MemberOption[];
  allowEmpty?: boolean;
  ariaLabel: string;
  onChange(next: MemberRef | null): void;
}) {
  const encoded = encodeMemberRef(value);
  const hasCurrent = encoded !== '' && options.some((o) => o.value === encoded);
  return (
    <select
      aria-label={ariaLabel}
      value={encoded}
      onChange={(e) => onChange(decodeMemberRef(e.target.value))}
    >
      {allowEmpty && <option value="">—</option>}
      {encoded !== '' && !hasCurrent && <option value={encoded}>{encoded}</option>}
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

function AtomicConditionEditor({
  condition,
  memberOptions,
  t,
  onChange,
}: {
  condition: ConditionExpr;
  memberOptions: MemberOption[];
  t: (key: string, opts?: Record<string, unknown>) => string;
  onChange(next: ConditionExpr): void;
}) {
  if (condition.kind !== 'atomic') {
    return <code>{JSON.stringify(condition)}</code>;
  }
  const atomic: AtomicCondition = condition;
  const isP0Subject = P0_SUBJECTS.includes(atomic.subject as P0Subject);
  const subject: P0Subject = isP0Subject ? (atomic.subject as P0Subject) : 'command_cards';
  const attrList = P0_SUBJECT_ATTRIBUTES[subject];
  const spec = attrList.find((a) => a.attribute === atomic.attribute) ?? attrList[0];

  const patchAtomic = (patch: Partial<AtomicCondition>) => {
    const next = structuredClone(atomic);
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete next[k];
      else next[k] = v;
    }
    onChange(next);
  };

  return (
    <div className="formation-cond-row">
      <select
        aria-label={t('formation.workspace.turns.subject')}
        value={atomic.subject}
        onChange={(e) => {
          const nextSub = e.target.value as P0Subject;
          const first = P0_SUBJECT_ATTRIBUTES[nextSub][0];
          const next: AtomicCondition = {
            kind: 'atomic',
            subject: nextSub,
            attribute: first.attribute,
            op: first.defaultOp,
            value: first.defaultValue,
          };
          if (first.usesMember) next.member = atomic.member ?? { kind: 'instance', instanceId: 'slot-1' };
          if (first.usesColor) next.color = atomic.color ?? 'quick';
          if (first.usesFrontSlot) next.frontSlot = 1;
          if (first.usesGroupId) next.groupId = 'group-1';
          if (first.usesBranchId) next.branchId = 'branch-1';
          if (first.usesActionId) next.actionId = 'skill-1';
          onChange(next);
        }}
      >
        {!isP0Subject && <option value={atomic.subject}>{atomic.subject}</option>}
        {P0_SUBJECTS.map((s) => (
          <option key={s} value={s}>
            {s}
          </option>
        ))}
      </select>

      <select
        aria-label={t('formation.workspace.turns.attribute')}
        value={atomic.attribute}
        onChange={(e) => {
          const chosen = attrList.find((a) => a.attribute === e.target.value);
          if (!chosen) return;
          const next: AtomicCondition = {
            kind: 'atomic',
            subject,
            attribute: chosen.attribute,
            op: chosen.defaultOp,
            value: chosen.defaultValue,
          };
          if (chosen.usesMember) next.member = atomic.member ?? { kind: 'instance', instanceId: 'slot-1' };
          if (chosen.usesColor) next.color = atomic.color ?? 'quick';
          if (chosen.usesFrontSlot) next.frontSlot = atomic.frontSlot ?? 1;
          if (chosen.usesGroupId) next.groupId = atomic.groupId ?? 'group-1';
          if (chosen.usesBranchId) next.branchId = atomic.branchId ?? 'branch-1';
          if (chosen.usesActionId) next.actionId = atomic.actionId ?? 'skill-1';
          onChange(next);
        }}
      >
        {!attrList.some((a) => a.attribute === atomic.attribute) && (
          <option value={atomic.attribute}>{atomic.attribute}</option>
        )}
        {attrList.map((a) => (
          <option key={a.attribute} value={a.attribute}>
            {a.attribute}
          </option>
        ))}
      </select>

      {spec.usesMember && (
        <MemberRefSelect
          ariaLabel={t('formation.workspace.turns.memberRef')}
          value={atomic.member}
          options={memberOptions}
          allowEmpty
          onChange={(member) => {
            const next = { ...atomic };
            if (member) next.member = member;
            else delete next.member;
            onChange(next);
          }}
        />
      )}

      {spec.usesColor && (
        <select
          aria-label={t('formation.workspace.turns.cardColor')}
          value={atomic.color ?? 'quick'}
          onChange={(e) => patchAtomic({ color: e.target.value as 'buster' | 'arts' | 'quick' })}
        >
          <option value="buster">buster</option>
          <option value="arts">arts</option>
          <option value="quick">quick</option>
        </select>
      )}

      {spec.usesFrontSlot && (
        <select
          aria-label={t('formationTurnAria.frontSlot')}
          value={atomic.frontSlot ?? 1}
          onChange={(e) => patchAtomic({ frontSlot: Number(e.target.value) as 1 | 2 | 3 })}
        >
          <option value={1}>{t('formationTurnAria.frontSlotOption', { slot: 1 })}</option>
          <option value={2}>{t('formationTurnAria.frontSlotOption', { slot: 2 })}</option>
          <option value={3}>{t('formationTurnAria.frontSlotOption', { slot: 3 })}</option>
        </select>
      )}

      {spec.usesGroupId && (
        <input
          type="text"
          aria-label={t('formationTurnAria.groupId')}
          value={atomic.groupId ?? ''}
          placeholder={t('formationTurnAria.groupIdPlaceholder')}
          onChange={(e) => patchAtomic({ groupId: e.target.value })}
        />
      )}
      {spec.usesBranchId && (
        <input
          type="text"
          aria-label={t('formationTurnAria.branchId')}
          value={atomic.branchId ?? ''}
          placeholder={t('formationTurnAria.branchIdPlaceholder')}
          onChange={(e) => patchAtomic({ branchId: e.target.value })}
        />
      )}
      {spec.usesActionId && (
        <input
          type="text"
          aria-label={t('formationTurnAria.actionId')}
          value={atomic.actionId ?? ''}
          placeholder={t('formationTurnAria.actionIdPlaceholder')}
          onChange={(e) => patchAtomic({ actionId: e.target.value })}
        />
      )}

      <select
        aria-label={t('formation.workspace.turns.operator')}
        value={atomic.op}
        onChange={(e) => patchAtomic({ op: e.target.value as ComparisonOp })}
      >
        {COMPARISON_OPS.map((op) => (
          <option key={op} value={op}>
            {op}
          </option>
        ))}
      </select>

      {spec.valueType === 'boolean' ? (
        <select
          aria-label={t('formation.workspace.turns.value')}
          value={String(atomic.value ?? true)}
          onChange={(e) => patchAtomic({ value: e.target.value === 'true' })}
        >
          <option value="true">true</option>
          <option value="false">false</option>
        </select>
      ) : spec.valueType === 'number' ? (
        <>
          <input
            type="number"
            aria-label={t('formation.workspace.turns.value')}
            style={{ width: 68 }}
            value={typeof atomic.value === 'number' ? atomic.value : 0}
            onChange={(e) => patchAtomic({ value: Number(e.target.value) || 0 })}
          />
          {atomic.op === 'between' && (
            <input
              type="number"
              aria-label={t('formation.workspace.turns.valueMax')}
              style={{ width: 68 }}
              value={typeof atomic.valueMax === 'number' ? atomic.valueMax : 0}
              onChange={(e) => patchAtomic({ valueMax: Number(e.target.value) || 0 })}
            />
          )}
        </>
      ) : (
        <input
          type="text"
          aria-label={t('formation.workspace.turns.value')}
          value={typeof atomic.value === 'string' ? atomic.value : ''}
          onChange={(e) => patchAtomic({ value: e.target.value })}
        />
      )}
    </div>
  );
}

function AddInstructionBar({
  onAdd,
  t,
}: {
  onAdd(type: ConditionalInstruction['type']): void;
  t: (key: string, opts?: Record<string, unknown>) => string;
}) {
  const [selectedType, setSelectedType] = useState<ConditionalInstruction['type']>('useSkill');
  return (
    <div className="formation-cond-row">
      <select
        aria-label={t('formation.workspace.turns.addInstruction')}
        value={selectedType}
        onChange={(e) => setSelectedType(e.target.value as ConditionalInstruction['type'])}
      >
        {CORE_INSTRUCTION_TYPES.map((type) => (
          <option key={type} value={type}>
            {type}
          </option>
        ))}
      </select>
      <button type="button" onClick={() => onAdd(selectedType)}>
        + {t('formation.workspace.turns.addInstruction')}
      </button>
    </div>
  );
}

export function FormationTurnWorkspace({
  formation,
  partyEditor,
  skillCommand,
  entries,
  report,
  region = 'cn',
  questRef,
  onCommit,
}: {
  formation: Formation;
  partyEditor: PartyEditorConfig;
  skillCommand: string;
  entries: Record<string, CatalogEntry>;
  report: WorkspaceCheckReport;
  region?: ChaldeaRegion;
  questRef?: BattleQuestRef | null;
  onCommit(change: (value: { formation: Formation; partyEditor: PartyEditorConfig }) => void): void;
}) {
  const { t } = useTranslation('fgaa');
  const sessionStore = useBattleSessionStore();
  const [kernelSimBusy, setKernelSimBusy] = useState(false);
  const [kernelSimError, setKernelSimError] = useState<string | null>(null);
  const [kernelSimResult, setKernelSimResult] = useState<ConditionalKernelRunResult | null>(null);
  const [medusaKernelReports, setMedusaKernelReports] = useState<MedusaBranchKernelReport[] | null>(null);
  const conditionalState = readConditionalBattlePlan(partyEditor.conditionalBattle);
  const readyPlan = conditionalState.kind === 'ready' ? conditionalState.value : null;

  const conditionalIssues = useMemo(
    () => (readyPlan ? validateConditionalBattlePlan(readyPlan, formation, partyEditor.slots) : []),
    [readyPlan, formation, partyEditor.slots],
  );
  const issuesByInstId = useMemo(
    () => indexIssuesByInstructionId(conditionalIssues),
    [conditionalIssues],
  );
  const memberOptions = useMemo(
    () => buildMemberRefOptions(formation, partyEditor, entries, t('formation.support')),
    [formation, partyEditor, entries, t],
  );

  // Interactive 5-card hand tester state
  const [handConfig, setHandConfig] = useState<HandTesterConfig>(() =>
    createDefaultHandTesterConfig(formation, partyEditor, 0),
  );
  useEffect(() => {
    if (!readyPlan) return;
    setHandConfig((prev) => {
      const clampedTurnIdx = Math.min(prev.turnIndex, Math.max(0, readyPlan.turns.length - 1));
      const targetTurn = readyPlan.turns[clampedTurnIdx];
      return {
        ...prev,
        turnIndex: clampedTurnIdx,
        wave: targetTurn?.wave ?? 1,
        turn: targetTurn?.turn ?? 1,
      };
    });
  }, [readyPlan]);

  const rosterForTester = useMemo(
    () => buildFormationRoster(formation, partyEditor.slots),
    [formation, partyEditor.slots],
  );
  const allTesterMembers = useMemo(
    () => [...rosterForTester.frontline, ...rosterForTester.backline].filter((m) => m !== null),
    [rosterForTester],
  );
  const handTestResult = useMemo(
    () => (readyPlan && readyPlan.turns.length > 0 ? runInteractiveHandTest(readyPlan, formation, partyEditor, handConfig) : null),
    [readyPlan, formation, partyEditor, handConfig],
  );

  const runCurrentHandOnKernel = async () => {
    if (!readyPlan) return;
    setKernelSimBusy(true);
    setKernelSimError(null);
    try {
      const effectiveQuest = questRef ?? sessionStore.questRef ?? { questId: 93000001, phase: 3 };
      const bundle =
        sessionStore.bundle ??
        (await chaldeaBuildBattleBundle({
          region,
          formation,
          questRef: effectiveQuest,
        }));
      const res = await runConditionalPlanOnKernel({
        bundle,
        formation,
        partyEditor,
        plan: readyPlan,
        turnIndex: handConfig.turnIndex,
        initialHandOverride: handConfig.cards,
        postSwapDeckMode: handConfig.postSwapDeckMode,
      });
      setKernelSimResult(res);
      sessionStore.hydrateExternalSnapshot({
        sessionId: res.sessionId,
        snapshot: res.finalSnapshot,
        formation,
        questRef: effectiveQuest,
        region,
      });
    } catch (reason) {
      setKernelSimError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setKernelSimBusy(false);
    }
  };

  const runMedusaSuiteOnKernel = async () => {
    setKernelSimBusy(true);
    setKernelSimError(null);
    try {
      const effectiveQuest = questRef ?? sessionStore.questRef ?? { questId: 93000001, phase: 3 };
      const medusaFormation = buildMedusaSaberFormation();
      const bundle =
        sessionStore.bundle ??
        (await chaldeaBuildBattleBundle({
          region,
          formation: medusaFormation,
          questRef: effectiveQuest,
        }));
      const reports = await runMedusaConditionalBranchesOnKernel({ bundle });
      setMedusaKernelReports(reports);
    } catch (reason) {
      setKernelSimError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setKernelSimBusy(false);
    }
  };

  const commitPlan = (updater: (plan: ConditionalBattlePlan) => ConditionalBattlePlan) => {
    if (!readyPlan) return;
    const next = updater(readyPlan);
    onCommit((draft) => {
      draft.partyEditor.conditionalBattle = next;
    });
  };

  const memberLabel = (instanceId: string | undefined | null, svtId?: number | null, isSupport?: boolean) => {
    if (!instanceId) return t('formation.empty');
    const svtName = svtId ? (entries[`servant:${svtId}`]?.name ?? `ID ${svtId}`) : t('formation.empty');
    return `${svtName} [${instanceId}${isSupport ? ` · ${t('formation.support')}` : ''}]`;
  };

  const renderInstructionList = (
    list: ConditionalInstruction[],
    path: InstructionListPath,
  ): React.ReactNode => {
    return (
      <>
        <ul>
          {list.map((inst, idx) => {
            const instIssues: ConditionalValidationIssue[] = issuesByInstId[inst.id] ?? [];
            const hasErr = instIssues.some((i) => i.severity === 'error');
            const errCodes = instIssues.map((i) => i.code).join(', ');
            return (
              <li
                key={inst.id}
                className={hasErr ? 'formation-cond-node formation-cond-error' : 'formation-cond-node'}
                title={instIssues.length > 0 ? t('formation.workspace.turns.stepErrorTooltip', { codes: errCodes }) : undefined}
              >
                <div className="formation-cond-row">
                  <strong>{inst.type}</strong>
                  <code className="formation-muted">{inst.id}</code>
                  {instIssues.map((iss, issIdx) => (
                    <span key={`${iss.code}-${issIdx}`} className="formation-cond-issue-tag">
                      {iss.code}
                      {iss.detail ? ` (${iss.detail})` : ''}
                    </span>
                  ))}
                  <button
                    type="button"
                    aria-label={t('formation.workspace.turns.moveUp')}
                    disabled={idx === 0}
                    onClick={() => commitPlan((p) => moveInstructionAtPath(p, path, idx, idx - 1))}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    aria-label={t('formation.workspace.turns.moveDown')}
                    disabled={idx === list.length - 1}
                    onClick={() => commitPlan((p) => moveInstructionAtPath(p, path, idx, idx + 1))}
                  >
                    ↓
                  </button>
                  <button
                    type="button"
                    onClick={() => commitPlan((p) => removeInstructionById(p, path.turnIndex, inst.id))}
                  >
                    {t('formation.workspace.turns.deleteStep')}
                  </button>
                </div>

                {inst.type === 'readState' && (
                  <div className="formation-cond-row">
                    {READ_STATE_FIELDS.map((field) => (
                      <label key={field} className="formation-inline-check">
                        <input
                          type="checkbox"
                          checked={inst.fields.includes(field)}
                          onChange={(e) =>
                            commitPlan((p) =>
                              updateInstructionById(p, path.turnIndex, inst.id, (cur) => {
                                if (cur.type !== 'readState') return cur;
                                const nextFields = e.target.checked
                                  ? [...new Set([...cur.fields, field])]
                                  : cur.fields.filter((f) => f !== field);
                                return { ...cur, fields: nextFields };
                              }),
                            )
                          }
                        />
                        {field}
                      </label>
                    ))}
                    <label className="formation-inline-check">
                      <input
                        type="checkbox"
                        checked={inst.beforeSkills ?? false}
                        onChange={(e) =>
                          commitPlan((p) =>
                            updateInstructionById(p, path.turnIndex, inst.id, (cur) =>
                              cur.type === 'readState' ? { ...cur, beforeSkills: e.target.checked } : cur,
                            ),
                          )
                        }
                      />
                      beforeSkills
                    </label>
                  </div>
                )}

                {inst.type === 'useSkill' && (
                  <div className="formation-cond-row">
                    <span>actor:</span>
                    <MemberRefSelect
                      ariaLabel="actor"
                      value={inst.actor}
                      options={memberOptions}
                      onChange={(actor) => {
                        if (!actor) return;
                        commitPlan((p) =>
                          updateInstructionById(p, path.turnIndex, inst.id, (cur) =>
                            cur.type === 'useSkill' ? { ...cur, actor } : cur,
                          ),
                        );
                      }}
                    />
                    <span>{t('formationTurnAria.skillLabel')}</span>
                    <select
                      aria-label={t('formationTurnAria.skillSlot')}
                      value={inst.skillSlot}
                      onChange={(e) =>
                        commitPlan((p) =>
                          updateInstructionById(p, path.turnIndex, inst.id, (cur) =>
                            cur.type === 'useSkill'
                              ? { ...cur, skillSlot: Number(e.target.value) as 1 | 2 | 3 }
                              : cur,
                          ),
                        )
                      }
                    >
                      <option value={1}>S1</option>
                      <option value={2}>S2</option>
                      <option value={3}>S3</option>
                    </select>
                    <span>target:</span>
                    <MemberRefSelect
                      ariaLabel="target"
                      value={inst.target}
                      options={memberOptions}
                      allowEmpty
                      onChange={(target) =>
                        commitPlan((p) =>
                          updateInstructionById(p, path.turnIndex, inst.id, (cur) =>
                            cur.type === 'useSkill' ? { ...cur, target } : cur,
                          ),
                        )
                      }
                    />
                  </div>
                )}

                {inst.type === 'masterSkill' && (
                  <div className="formation-cond-row">
                    <span>{t('formationTurnAria.skillLabel')}</span>
                    <select
                      aria-label={t('formationTurnAria.masterSkillSlot')}
                      value={inst.skillSlot}
                      onChange={(e) =>
                        commitPlan((p) =>
                          updateInstructionById(p, path.turnIndex, inst.id, (cur) =>
                            cur.type === 'masterSkill'
                              ? { ...cur, skillSlot: Number(e.target.value) as 1 | 2 | 3 }
                              : cur,
                          ),
                        )
                      }
                    >
                      <option value={1}>M1</option>
                      <option value={2}>M2</option>
                      <option value={3}>M3</option>
                    </select>
                    <span>target:</span>
                    <MemberRefSelect
                      ariaLabel="masterTarget"
                      value={inst.target}
                      options={memberOptions}
                      allowEmpty
                      onChange={(target) =>
                        commitPlan((p) =>
                          updateInstructionById(p, path.turnIndex, inst.id, (cur) =>
                            cur.type === 'masterSkill' ? { ...cur, target } : cur,
                          ),
                        )
                      }
                    />
                  </div>
                )}

                {inst.type === 'orderChange' && (
                  <div className="formation-cond-row">
                    <span>front:</span>
                    <MemberRefSelect
                      ariaLabel="orderChangeStarting"
                      value={inst.starting}
                      options={memberOptions}
                      onChange={(starting) => {
                        if (!starting) return;
                        commitPlan((p) =>
                          updateInstructionById(p, path.turnIndex, inst.id, (cur) =>
                            cur.type === 'orderChange' ? { ...cur, starting } : cur,
                          ),
                        );
                      }}
                    />
                    <span>↔ sub:</span>
                    <MemberRefSelect
                      ariaLabel="orderChangeSub"
                      value={inst.sub}
                      options={memberOptions}
                      onChange={(sub) => {
                        if (!sub) return;
                        commitPlan((p) =>
                          updateInstructionById(p, path.turnIndex, inst.id, (cur) =>
                            cur.type === 'orderChange' ? { ...cur, sub } : cur,
                          ),
                        );
                      }}
                    />
                  </div>
                )}

                {inst.type === 'selectBind' && (
                  <div className="formation-cond-row">
                    <span>{t('formationTurnAria.bindKeyLabel')}</span>
                    <input
                      type="text"
                      aria-label={t('formationTurnAria.bindKey')}
                      value={inst.bindKey}
                      onChange={(e) =>
                        commitPlan((p) =>
                          updateInstructionById(p, path.turnIndex, inst.id, (cur) =>
                            cur.type === 'selectBind' ? { ...cur, bindKey: e.target.value } : cur,
                          ),
                        )
                      }
                    />
                    <span>candidate:</span>
                    <MemberRefSelect
                      ariaLabel="bindCandidate"
                      value={inst.candidates?.[0] ?? null}
                      options={memberOptions}
                      allowEmpty
                      onChange={(cand) =>
                        commitPlan((p) =>
                          updateInstructionById(p, path.turnIndex, inst.id, (cur) => {
                            if (cur.type !== 'selectBind') return cur;
                            const next = structuredClone(cur);
                            if (cand) next.candidates = [cand];
                            else delete next.candidates;
                            return next;
                          }),
                        )
                      }
                    />
                  </div>
                )}

                {inst.type === 'pickCards' && (
                  <div className="formation-cond-row">
                    {([0, 1, 2] as const).map((slotIdx) => {
                      const req: CardSlotRequirement = inst.slots[slotIdx];
                      return (
                        <div key={slotIdx} className="formation-cond-row">
                          <strong>#{slotIdx + 1}</strong>
                          <select
                            aria-label={`pick-${slotIdx}-kind`}
                            value={req.kind}
                            onChange={(e) =>
                              commitPlan((p) =>
                                updateInstructionById(p, path.turnIndex, inst.id, (cur) =>
                                  cur.type === 'pickCards'
                                    ? {
                                        ...cur,
                                        slots: updateCardSlotRequirement(cur.slots, slotIdx, {
                                          kind: e.target.value as 'np' | 'face' | 'auto',
                                        }),
                                      }
                                    : cur,
                                ),
                              )
                            }
                          >
                            <option value="face">face</option>
                            <option value="np">np</option>
                            <option value="auto">auto</option>
                          </select>
                          {req.kind !== 'auto' && (
                            <MemberRefSelect
                              ariaLabel={`pick-${slotIdx}-member`}
                              value={req.member}
                              options={memberOptions}
                              allowEmpty
                              onChange={(member) =>
                                commitPlan((p) =>
                                  updateInstructionById(p, path.turnIndex, inst.id, (cur) =>
                                    cur.type === 'pickCards'
                                      ? {
                                          ...cur,
                                          slots: updateCardSlotRequirement(cur.slots, slotIdx, {
                                            member: member ?? undefined,
                                          }),
                                        }
                                      : cur,
                                  ),
                                )
                              }
                            />
                          )}
                          {req.kind === 'face' && (
                            <select
                              aria-label={`pick-${slotIdx}-color`}
                              value={
                                req.excludeColor
                                  ? `not:${req.excludeColor}`
                                  : req.colors?.[0] ?? ''
                              }
                              onChange={(e) => {
                                const val = e.target.value;
                                commitPlan((p) =>
                                  updateInstructionById(p, path.turnIndex, inst.id, (cur) => {
                                    if (cur.type !== 'pickCards') return cur;
                                    const nextSlots = structuredClone(cur.slots);
                                    delete nextSlots[slotIdx].colors;
                                    delete nextSlots[slotIdx].excludeColor;
                                    if (val.startsWith('not:')) {
                                      nextSlots[slotIdx].excludeColor = val.slice(4) as 'buster' | 'arts' | 'quick';
                                    } else if (val === 'buster' || val === 'arts' || val === 'quick') {
                                      nextSlots[slotIdx].colors = [val];
                                    }
                                    return { ...cur, slots: nextSlots };
                                  }),
                                );
                              }}
                            >
                              <option value="">any color</option>
                              <option value="buster">buster</option>
                              <option value="arts">arts</option>
                              <option value="quick">quick</option>
                              <option value="not:quick">non-quick</option>
                              <option value="not:arts">non-arts</option>
                              <option value="not:buster">non-buster</option>
                            </select>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {inst.type === 'assertOrPause' && (
                  <div className="formation-cond-row">
                    <input
                      type="text"
                      aria-label={t('formationTurnAria.assertReason')}
                      value={inst.reason}
                      onChange={(e) =>
                        commitPlan((p) =>
                          updateInstructionById(p, path.turnIndex, inst.id, (cur) =>
                            cur.type === 'assertOrPause' ? { ...cur, reason: e.target.value } : cur,
                          ),
                        )
                      }
                    />
                    <select
                      aria-label={t('formationTurnAria.assertAction')}
                      value={inst.action}
                      onChange={(e) =>
                        commitPlan((p) =>
                          updateInstructionById(p, path.turnIndex, inst.id, (cur) =>
                            cur.type === 'assertOrPause'
                              ? { ...cur, action: e.target.value as 'pause' | 'stop_task' }
                              : cur,
                          ),
                        )
                      }
                    >
                      <option value="pause">{t('formationTurnAria.assertActionPause')}</option>
                      <option value="stop_task">{t('formationTurnAria.assertActionStop')}</option>
                    </select>
                  </div>
                )}

                {inst.type === 'shuffle' && (
                  <div className="formation-cond-row">
                    <select
                      aria-label={t('formationTurnAria.shuffleSource')}
                      value={inst.skillSource}
                      onChange={(e) =>
                        commitPlan((p) =>
                          updateInstructionById(p, path.turnIndex, inst.id, (cur) =>
                            cur.type === 'shuffle'
                              ? { ...cur, skillSource: e.target.value as 'master' | 'servant' }
                              : cur,
                          ),
                        )
                      }
                    >
                      <option value="master">{t('formationTurnAria.shuffleSourceMaster')}</option>
                      <option value="servant">{t('formationTurnAria.shuffleSourceServant')}</option>
                    </select>
                    <select
                      aria-label={t('formationTurnAria.shuffleSkillSlot')}
                      value={inst.skillSlot}
                      onChange={(e) =>
                        commitPlan((p) =>
                          updateInstructionById(p, path.turnIndex, inst.id, (cur) =>
                            cur.type === 'shuffle'
                              ? { ...cur, skillSlot: Number(e.target.value) as 1 | 2 | 3 }
                              : cur,
                          ),
                        )
                      }
                    >
                      <option value={1}>S1</option>
                      <option value={2}>S2</option>
                      <option value={3}>S3</option>
                    </select>
                  </div>
                )}

                {inst.type === 'callGroup' && (
                  <div className="formation-cond-row">
                    <input
                      type="text"
                      aria-label={t('formationTurnAria.callGroupId')}
                      value={inst.groupId}
                      onChange={(e) =>
                        commitPlan((p) =>
                          updateInstructionById(p, path.turnIndex, inst.id, (cur) =>
                            cur.type === 'callGroup' ? { ...cur, groupId: e.target.value } : cur,
                          ),
                        )
                      }
                    />
                    <select
                      aria-label={t('formationTurnAria.callGroupFrequency')}
                      value={inst.frequency ?? 'always'}
                      onChange={(e) =>
                        commitPlan((p) =>
                          updateInstructionById(p, path.turnIndex, inst.id, (cur) =>
                            cur.type === 'callGroup'
                              ? { ...cur, frequency: e.target.value as 'always' | 'once_per_battle' | 'once_per_wave' }
                              : cur,
                          ),
                        )
                      }
                    >
                      <option value="always">{t('formationTurnAria.freqAlways')}</option>
                      <option value="once_per_battle">{t('formationTurnAria.freqOncePerBattle')}</option>
                      <option value="once_per_wave">{t('formationTurnAria.freqOncePerWave')}</option>
                    </select>
                  </div>
                )}

                {inst.type === 'branch' && (
                  <>
                    <div className="formation-cond-row">
                      <span>{t('formation.workspace.turns.onUnknownPolicy')}:</span>
                      <select
                        aria-label={t('formation.workspace.turns.onUnknownPolicy')}
                        value={inst.onUnknown?.policy ?? 'pause'}
                        onChange={(e) =>
                          commitPlan((p) =>
                            updateBranchOnUnknown(
                              p,
                              path.turnIndex,
                              inst.id,
                              e.target.value as UnknownBranchHandler['policy'],
                            ),
                          )
                        }
                      >
                        <option value="pause">{t('formation.workspace.turns.unknownPolicies.pause')}</option>
                        <option value="reread_then_pause">
                          {t('formation.workspace.turns.unknownPolicies.reread_then_pause')}
                        </option>
                        <option value="fallback">{t('formation.workspace.turns.unknownPolicies.fallback')}</option>
                      </select>
                      {inst.onUnknown?.policy === 'reread_then_pause' && (
                        <input
                          type="number"
                          min={1}
                          max={10}
                          style={{ width: 64 }}
                          aria-label={t('formation.workspace.turns.maxRereads')}
                          value={inst.onUnknown.maxRereads ?? 2}
                          onChange={(e) =>
                            commitPlan((p) =>
                              updateBranchOnUnknown(
                                p,
                                path.turnIndex,
                                inst.id,
                                'reread_then_pause',
                                Math.max(1, Number(e.target.value) || 1),
                              ),
                            )
                          }
                        />
                      )}
                      <button
                        type="button"
                        onClick={() => commitPlan((p) => addBranchCase(p, path.turnIndex, inst.id))}
                      >
                        + {t('formation.workspace.turns.addCase')}
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          commitPlan((p) =>
                            toggleBranchElse(p, path.turnIndex, inst.id, !inst.elseActions),
                          )
                        }
                      >
                        {inst.elseActions
                          ? t('formation.workspace.turns.removeElse')
                          : t('formation.workspace.turns.toggleElse')}
                      </button>
                    </div>

                    {inst.cases.map((branchCase, caseIdx) => (
                      <div key={branchCase.id} className="formation-cond-arm">
                        <div className="formation-cond-row">
                          <strong>{caseIdx === 0 ? 'if' : 'else-if'}</strong>
                          <input
                            type="text"
                            aria-label={t('formation.workspace.turns.branchLabel')}
                            value={branchCase.label ?? ''}
                            placeholder={branchCase.id}
                            onChange={(e) =>
                              commitPlan((p) =>
                                updateBranchCase(p, path.turnIndex, inst.id, branchCase.id, (c) => ({
                                  ...c,
                                  label: e.target.value,
                                })),
                              )
                            }
                          />
                          <button
                            type="button"
                            aria-label={t('formation.workspace.turns.moveUp')}
                            disabled={caseIdx === 0}
                            onClick={() =>
                              commitPlan((p) =>
                                moveBranchCase(p, path.turnIndex, inst.id, caseIdx, caseIdx - 1),
                              )
                            }
                          >
                            ↑
                          </button>
                          <button
                            type="button"
                            aria-label={t('formation.workspace.turns.moveDown')}
                            disabled={caseIdx === inst.cases.length - 1}
                            onClick={() =>
                              commitPlan((p) =>
                                moveBranchCase(p, path.turnIndex, inst.id, caseIdx, caseIdx + 1),
                              )
                            }
                          >
                            ↓
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              commitPlan((p) => removeBranchCase(p, path.turnIndex, inst.id, branchCase.id))
                            }
                          >
                            {t('formation.workspace.turns.deleteStep')}
                          </button>
                        </div>
                        <AtomicConditionEditor
                          condition={branchCase.condition}
                          memberOptions={memberOptions}
                          t={t}
                          onChange={(nextCondition) =>
                            commitPlan((p) =>
                              updateBranchCase(p, path.turnIndex, inst.id, branchCase.id, (c) => ({
                                ...c,
                                condition: nextCondition,
                              })),
                            )
                          }
                        />
                        {renderInstructionList(branchCase.actions, {
                          turnIndex: path.turnIndex,
                          segments: [...path.segments, { kind: 'case', instId: inst.id, caseId: branchCase.id }],
                        })}
                      </div>
                    ))}

                    {inst.elseActions && (
                      <div className="formation-cond-arm formation-cond-arm-else">
                        <strong>{t('formation.workspace.turns.elseBranch')}</strong>
                        {renderInstructionList(inst.elseActions, {
                          turnIndex: path.turnIndex,
                          segments: [...path.segments, { kind: 'else', instId: inst.id }],
                        })}
                      </div>
                    )}

                    {inst.onUnknown?.policy === 'fallback' && (
                      <div className="formation-cond-arm formation-cond-arm-unknown">
                        <strong>{t('formation.workspace.turns.onUnknownBranch')}</strong>
                        {renderInstructionList(inst.onUnknown.actions ?? [], {
                          turnIndex: path.turnIndex,
                          segments: [...path.segments, { kind: 'onUnknown', instId: inst.id }],
                        })}
                      </div>
                    )}
                  </>
                )}
              </li>
            );
          })}
        </ul>
        <AddInstructionBar
          t={t}
          onAdd={(type) =>
            commitPlan((p) => insertInstructionAtPath(p, path, createDefaultInstruction(type)))
          }
        />
      </>
    );
  };

  return (
    <div className="formation-workspace-tab">
      <section className="formation-panel">
        <h2>{t('formation.workspace.turns.title')}</h2>
        {skillCommand ? (
          <p className="formation-muted">
            {t('formation.workspace.turns.skillCmdLabel', { cmd: skillCommand })}
          </p>
        ) : (
          <p className="formation-muted">{t('formation.workspace.turns.skillCmdEmpty')}</p>
        )}
        {report.skillPlanError && (
          <p role="alert" className="formation-warning">
            {report.skillPlanError}
          </p>
        )}
        {report.rosterTimeline && report.rosterTimeline.steps.length > 0 && (
          <>
            <p className="formation-muted">
              {t('formation.workspace.turns.timelineSteps', {
                count: report.rosterTimeline.steps.length,
              })}
            </p>
            {report.rosterTimeline.conflicts.length > 0 && (
              <p role="alert" className="formation-warning">
                {t('formation.workspace.turns.conflictCount', {
                  count: report.rosterTimeline.conflicts.length,
                })}
              </p>
            )}
            <ol className="formation-timeline-list">
              {report.rosterTimeline.steps.map((step) => (
                <li
                  key={step.key}
                  className={
                    step.conflicts.length > 0
                      ? 'formation-timeline-step formation-cond-error'
                      : 'formation-timeline-step'
                  }
                >
                  <strong>
                    W{step.address.wave + 1} T{step.address.turn + 1} #{step.address.actionIndex + 1}
                  </strong>{' '}
                  {step.actor?.svtId && entries[`servant:${step.actor.svtId}`]?.icon && (
                    <FgoAssetImage
                      src={entries[`servant:${step.actor.svtId}`]?.icon}
                      className="fgo-mini-avatar"
                    />
                  )}
                  <code>{step.action.type}</code>{' '}
                  {step.action.type === 'servantSkill' && (
                    <span>
                      {t('formation.workspace.turns.stepActor', {
                        actor: memberLabel(
                          step.actor?.instanceId,
                          step.actor?.svtId,
                          step.actor?.isSupport,
                        ),
                      })}
                    </span>
                  )}
                  {step.action.type === 'orderChange' && (
                    <span>
                      {t('formation.workspace.turns.stepSwap', {
                        front: step.action.starting,
                        sub: step.action.sub,
                      })}
                    </span>
                  )}
                  {step.action.type === 'attack' && step.npActors.length > 0 && (
                    <span>
                      {t('formation.workspace.turns.stepNp', {
                        actors: step.npActors
                          .map((m) => memberLabel(m?.instanceId, m?.svtId, m?.isSupport))
                          .join(', '),
                      })}
                    </span>
                  )}
                  {step.conflicts.length > 0 && (
                    <span className="formation-badge">
                      {step.conflicts.map((c) => c.code).join(', ')}
                    </span>
                  )}
                </li>
              ))}
            </ol>
          </>
        )}
      </section>

      <section className="formation-panel">
        <div className="formation-tools">
          <h3>{t('formation.workspace.turns.conditionalTitle')}</h3>
          {conditionalState.kind === 'absent' && (
            <button
              type="button"
              onClick={() =>
                onCommit((draft) => {
                  draft.partyEditor.conditionalBattle = createEmptyConditionalPlan();
                })
              }
            >
              {t('formation.workspace.turns.createConditional')}
            </button>
          )}
          {readyPlan && (
            <button type="button" onClick={() => commitPlan((p) => addConditionalTurn(p))}>
              + {t('formation.workspace.turns.addTurn')}
            </button>
          )}
          <button
            type="button"
            onClick={() =>
              onCommit((draft) => {
                const medusaFormation = buildMedusaSaberFormation();
                const medusaEditor = buildMedusaSaberPartyEditorConfig();
                Object.assign(draft.formation, medusaFormation);
                Object.assign(draft.partyEditor, medusaEditor);
              })
            }
          >
            {t('formation.workspace.turns.loadMedusaFixture')}
          </button>
          {partyEditor.conditionalBattle != null && (
            <button
              type="button"
              onClick={() =>
                onCommit((draft) => {
                  draft.partyEditor.conditionalBattle = null;
                })
              }
            >
              {t('formation.workspace.turns.clearConditional')}
            </button>
          )}
        </div>

        {conditionalState.kind === 'absent' && (
          <p className="formation-muted">{t('formation.workspace.turns.conditionalNone')}</p>
        )}
        {(conditionalState.kind === 'unsupported' || conditionalState.kind === 'invalid') && (
          <p role="alert" className="formation-warning">
            {t('formation.workspace.turns.conditionalUnsupported')}
          </p>
        )}

        {readyPlan && (
          <div>
            <p className="formation-muted">
              {t('formation.workspace.turns.conditionalSummary', {
                turns: readyPlan.turns.length,
                issues: conditionalIssues.length,
              })}
            </p>
            {readyPlan.turns.map((turn, turnIdx) => (
              <div key={turn.id} className="formation-cond-turn">
                <div className="formation-cond-row">
                  <span>{t('formation.workspace.turns.waveLabel')}</span>
                  <input
                    type="number"
                    min={1}
                    max={9}
                    style={{ width: 56 }}
                    aria-label={`${t('formation.workspace.turns.waveLabel')} ${turnIdx + 1}`}
                    value={turn.wave}
                    onChange={(e) =>
                      commitPlan((p) =>
                        updateConditionalTurn(p, turnIdx, { wave: Math.max(1, Number(e.target.value) || 1) }),
                      )
                    }
                  />
                  <span>{t('formation.workspace.turns.turnLabel')}</span>
                  <input
                    type="number"
                    min={1}
                    max={99}
                    style={{ width: 56 }}
                    aria-label={`${t('formation.workspace.turns.turnLabel')} ${turnIdx + 1}`}
                    value={turn.turn}
                    onChange={(e) =>
                      commitPlan((p) =>
                        updateConditionalTurn(p, turnIdx, { turn: Math.max(1, Number(e.target.value) || 1) }),
                      )
                    }
                  />
                  <input
                    type="text"
                    aria-label={t('formation.workspace.turns.turnIdLabel')}
                    value={turn.id}
                    onChange={(e) =>
                      commitPlan((p) => updateConditionalTurn(p, turnIdx, { id: e.target.value }))
                    }
                  />
                  <button
                    type="button"
                    disabled={turnIdx === 0}
                    onClick={() => commitPlan((p) => moveConditionalTurn(p, turnIdx, turnIdx - 1))}
                  >
                    {t('formation.workspace.turns.moveUp')}
                  </button>
                  <button
                    type="button"
                    disabled={turnIdx === readyPlan.turns.length - 1}
                    onClick={() => commitPlan((p) => moveConditionalTurn(p, turnIdx, turnIdx + 1))}
                  >
                    {t('formation.workspace.turns.moveDown')}
                  </button>
                  <button
                    type="button"
                    onClick={() => commitPlan((p) => removeConditionalTurn(p, turnIdx))}
                  >
                    {t('formation.workspace.turns.deleteTurn')}
                  </button>
                </div>
                {renderInstructionList(turn.actions, { turnIndex: turnIdx, segments: [] })}
              </div>
            ))}
          </div>
        )}
      </section>

      {readyPlan && readyPlan.turns.length > 0 && (
        <section className="formation-panel" aria-label={t('formation.workspace.turns.handTester.title')}>
          <h3>{t('formation.workspace.turns.handTester.title')}</h3>
          <p className="formation-muted">{t('formation.workspace.turns.handTester.description')}</p>
          <div className="formation-cond-row">
            <label className="formation-inline-check">
              {t('formation.workspace.turns.handTester.selectTurn')}
              <select
                aria-label={t('formation.workspace.turns.handTester.selectTurn')}
                value={handConfig.turnIndex}
                onChange={(e) => {
                  const idx = Number(e.target.value);
                  const chosenTurn = readyPlan.turns[idx];
                  setHandConfig((prev) => ({
                    ...prev,
                    turnIndex: idx,
                    wave: chosenTurn?.wave ?? 1,
                    turn: chosenTurn?.turn ?? 1,
                  }));
                }}
              >
                {readyPlan.turns.map((turn, idx) => (
                  <option key={turn.id} value={idx}>
                    W{turn.wave} T{turn.turn} · {turn.id}
                  </option>
                ))}
              </select>
            </label>
            <label className="formation-inline-check">
              {t('formation.workspace.turns.handTester.postSwapMode')}
              <select
                aria-label={t('formation.workspace.turns.handTester.postSwapMode')}
                value={handConfig.postSwapDeckMode}
                onChange={(e) =>
                  setHandConfig((prev) => ({
                    ...prev,
                    postSwapDeckMode: e.target.value as HandTesterConfig['postSwapDeckMode'],
                  }))
                }
              >
                <option value="keep_colors">
                  {t('formation.workspace.turns.handTester.postSwapModes.keep_colors')}
                </option>
                <option value="medusa_3q1a1b">
                  {t('formation.workspace.turns.handTester.postSwapModes.medusa_3q1a1b')}
                </option>
              </select>
            </label>
            <button
              type="button"
              onClick={() =>
                setHandConfig((prev) => ({
                  ...prev,
                  cards: createMedusaPresetHand('nero', 2),
                  postSwapDeckMode: 'keep_colors',
                }))
              }
            >
              {t('formation.workspace.turns.handTester.presetNero2')}
            </button>
            <button
              type="button"
              onClick={() =>
                setHandConfig((prev) => ({
                  ...prev,
                  cards: createMedusaPresetHand('yamanami', 1),
                  postSwapDeckMode: 'keep_colors',
                }))
              }
            >
              {t('formation.workspace.turns.handTester.presetYamanami1')}
            </button>
            <button
              type="button"
              onClick={() =>
                setHandConfig((prev) => ({
                  ...prev,
                  cards: createMedusaPresetHand('lanling', 0),
                  postSwapDeckMode: 'keep_colors',
                }))
              }
            >
              {t('formation.workspace.turns.handTester.presetLanling0')}
            </button>
          </div>

          <div className="formation-hand-grid">
            {handConfig.cards.map((card, cardIdx) => {
              const ownerMember = allTesterMembers.find((m) => m.instanceId === card.ownerInstanceId);
              const ownerEntry = ownerMember?.svtId ? entries[`servant:${ownerMember.svtId}`] : undefined;
              return (
              <div key={cardIdx} className="formation-hand-card">
                <div className="fgo-hand-card-preview" data-color={card.color}>
                  <FgoAssetImage
                    src={ownerEntry?.commandIcons?.[0]}
                    fallbackSrc={ownerEntry?.icon}
                    className="fgo-mini-avatar"
                  />
                  <strong>{t('formation.workspace.turns.handTester.cardSlot', { number: cardIdx + 1 })}</strong>
                </div>
                <select
                  aria-label={`hand-card-${cardIdx + 1}-owner`}
                  value={card.ownerInstanceId ?? ''}
                  onChange={(e) => {
                    const owner = e.target.value || null;
                    setHandConfig((prev) => {
                      const nextCards = prev.cards.map((c, i) =>
                        i === cardIdx ? { ...c, ownerInstanceId: owner } : c,
                      );
                      return { ...prev, cards: nextCards };
                    });
                  }}
                >
                  <option value="">{t('formation.workspace.turns.handTester.ownerUnknown')}</option>
                  {allTesterMembers.map((m) => (
                    <option key={m.instanceId} value={m.instanceId}>
                      {memberLabel(m.instanceId, m.svtId, m.isSupport)}
                    </option>
                  ))}
                </select>
                <select
                  aria-label={`hand-card-${cardIdx + 1}-color`}
                  value={card.color}
                  onChange={(e) => {
                    const color = e.target.value as CardColor;
                    setHandConfig((prev) => {
                      const nextCards = prev.cards.map((c, i) =>
                        i === cardIdx ? { ...c, color } : c,
                      );
                      return { ...prev, cards: nextCards };
                    });
                  }}
                >
                  <option value="buster">Buster</option>
                  <option value="arts">Arts</option>
                  <option value="quick">Quick</option>
                  <option value="unknown">Unknown</option>
                </select>
                <select
                  aria-label={`hand-card-${cardIdx + 1}-usable`}
                  value={card.usable === null ? 'unknown' : String(card.usable)}
                  onChange={(e) => {
                    const usable =
                      e.target.value === 'unknown' ? null : e.target.value === 'true';
                    setHandConfig((prev) => {
                      const nextCards = prev.cards.map((c, i) =>
                        i === cardIdx ? { ...c, usable } : c,
                      );
                      return { ...prev, cards: nextCards };
                    });
                  }}
                >
                  <option value="true">{t('formation.workspace.turns.handTester.usable')}</option>
                  <option value="false">{t('formation.workspace.turns.handTester.unusable')}</option>
                  <option value="unknown">{t('formation.workspace.turns.handTester.unknownState')}</option>
                </select>
              </div>
              );
            })}
          </div>

          <div className="formation-cond-row" style={{ marginTop: 8 }}>
            <strong>{t('formation.workspace.turns.handTester.npReady')}:</strong>
            {allTesterMembers.map((m) => (
              <label key={m.instanceId} className="formation-inline-check">
                <input
                  type="checkbox"
                  checked={handConfig.npUsable[m.instanceId] ?? true}
                  onChange={(e) =>
                    setHandConfig((prev) => ({
                      ...prev,
                      npUsable: { ...prev.npUsable, [m.instanceId]: e.target.checked },
                    }))
                  }
                />
                {memberLabel(m.instanceId, m.svtId, m.isSupport)}
              </label>
            ))}
          </div>

          {handTestResult?.evaluation && (
            <div className="formation-hand-result" role="status">
              <strong>
                {t('formation.workspace.turns.handTester.resultStatus', {
                  status: t(
                    `formation.workspace.turns.handTester.statuses.${handTestResult.evaluation.status}`,
                  ),
                })}
              </strong>
              {handTestResult.evaluation.pauseReason && (
                <p className="formation-warning">
                  {t('formation.workspace.turns.handTester.pauseReason', {
                    reason: handTestResult.evaluation.pauseReason,
                  })}
                </p>
              )}
              <div>
                <strong>{t('formation.workspace.turns.handTester.branchHits')}</strong>{' '}
                {handTestResult.branchHits.length === 0
                  ? t('formation.workspace.turns.handTester.noBranchHits')
                  : handTestResult.branchHits.map((h) => `${h.branchId} → ${h.caseId}`).join(' | ')}
              </div>
              <div>
                <strong>{t('formation.workspace.turns.handTester.postSwapFrontline')}</strong>{' '}
                {handTestResult.postSwapFrontline
                  .map((m, idx) => `#${idx + 1}: ${memberLabel(m?.instanceId, m?.svtId, m?.isSupport)}`)
                  .join(' · ')}
              </div>
              {handTestResult.outputSlot !== null && (
                <div>
                  {t('formation.workspace.turns.handTester.outputSlot', {
                    slot: handTestResult.outputSlot,
                    member: memberLabel(
                      handTestResult.outputMember?.instanceId,
                      handTestResult.outputMember?.svtId,
                      handTestResult.outputMember?.isSupport,
                    ),
                  })}
                </div>
              )}
              <div>
                <strong>{t('formation.workspace.turns.handTester.pickedOrder')}</strong>
                {handTestResult.pickedCards ? (
                  <div className="formation-hand-picks">
                    {handTestResult.pickedCards.map((pick, idx) => (
                      <span key={idx} className="formation-hand-pick-chip">
                        {idx + 1}.{' '}
                        {pick.kind === 'np'
                          ? `NP #${pick.frontSlot + 1} (${memberLabel(
                              pick.member.instanceId,
                              pick.member.svtId,
                              pick.member.isSupport,
                            )})`
                          : pick.kind === 'face'
                            ? `Card #${pick.position + 1} [${pick.card.color}] (${pick.card.ownerInstanceId ?? '?'})`
                            : 'Auto'}
                      </span>
                    ))}
                  </div>
                ) : (
                  <span> {t('formation.workspace.turns.handTester.noPicks')}</span>
                )}
              </div>
              <details>
                <summary>
                  {t('formation.workspace.turns.handTester.executedSteps', {
                    count: handTestResult.evaluation.executedSteps.length,
                  })}
                </summary>
                <ol className="formation-diff-list">
                  {handTestResult.evaluation.executedSteps.map((st, idx) => (
                    <li key={`${st.instructionId}-${idx}`}>
                      <code>{st.type}</code> · {st.instructionId}
                      {st.detail ? ` ${JSON.stringify(st.detail)}` : ''}
                    </li>
                  ))}
                </ol>
              </details>
            </div>
          )}

          {/* Phase 3 M3: Real Headless Laplace Kernel Conditional Execution */}
          <div className="formation-hand-result" data-testid="conditional-kernel-sim-panel">
            <div className="formation-cond-row">
              <strong>{t('laplace.cond.kernelSimTitle')}</strong>
              <button
                type="button"
                data-testid="run-conditional-kernel-btn"
                disabled={kernelSimBusy}
                onClick={() => void runCurrentHandOnKernel()}
              >
                {kernelSimBusy ? t('laplace.cond.running') : t('laplace.cond.runBranchSim')}
              </button>
              <button
                type="button"
                data-testid="run-medusa-kernel-suite-btn"
                disabled={kernelSimBusy}
                onClick={() => void runMedusaSuiteOnKernel()}
              >
                {t('laplace.cond.runMedusaAll')}
              </button>
            </div>
            {kernelSimError && (
              <p role="alert" className="formation-warning">
                {kernelSimError}
              </p>
            )}
            {kernelSimResult && (
              <div className="formation-cond-node" role="status" data-testid="conditional-kernel-result">
                <div>
                  {t('laplace.cond.branchResult', {
                    branch: Object.values(kernelSimResult.branchHits).join(' → ') || 'default',
                    damage: `${kernelSimResult.lowDamage.toLocaleString()} / ${kernelSimResult.avgDamage.toLocaleString()} / ${kernelSimResult.highDamage.toLocaleString()}`,
                    np: kernelSimResult.npGain.toFixed(2),
                    cards: kernelSimResult.pickedCards
                      .map((p) => (p.kind === 'np' ? `NP#${p.frontSlot + 1}` : p.kind === 'face' ? p.card.color : 'auto'))
                      .join(' + '),
                  })}
                </div>
                <div className="formation-muted">
                  Overkill Hits: {kernelSimResult.overkillHits} · Stars +{kernelSimResult.starsGain} ·{' '}
                  {kernelSimResult.allyNpAfter.map((a) => `${a.name}: ${a.npPercent.toFixed(2)}%`).join(' | ')}
                </div>
              </div>
            )}
            {medusaKernelReports && medusaKernelReports.length > 0 && (
              <ul className="formation-diff-list" data-testid="medusa-kernel-suite-results">
                {medusaKernelReports.map((rep) => (
                  <li key={rep.scenarioId}>
                    <strong>{rep.label}</strong>:{' '}
                    {Object.values(rep.result.branchHits).join(' → ')} · DMG{' '}
                    {rep.result.lowDamage.toLocaleString()} (0.9x) · NP +{rep.result.npGain.toFixed(2)}%
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
