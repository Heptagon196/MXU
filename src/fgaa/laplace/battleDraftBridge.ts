import type { FgaConfig } from '../battleLibrary';
import { chaldeaConfigKey, type ChaldeaRegion } from '../chaldeaConfig';
import {
  CONDITIONAL_BATTLE_VERSION,
  readConditionalBattlePlan,
  type CardSlotRequirement,
  type ConditionalBattlePlan,
  type ConditionalInstruction,
  type ConditionalTurnBlock,
} from '../conditionalBattle';
import { summarizeConditionalBattle } from '../conditionalBattleSummary';
import type { Formation } from '../formation';
import {
  emptyPartyEditorConfig,
  partyEditorConfigKey,
  readPartyEditorConfig,
} from '../partyEditorConfig';
import { parseCommand, planCommand, type SkillPlan } from '../skillPlan';
import { nextSimulationStep, simulationPlan, type SimulationCard } from '../simulationPlan';
import { convertLegacyStepActionToV2 } from './battleIrDriver';
import { lt } from './laplaceI18n';
import type { BattleQuestRef, BattleSnapshot, BattleStepAction, BattleTraceEntry, DecodedTeamSummary } from './types';

export type FgaaToChaldeaBlockerCode =
  | 'extended_flow_control'
  | 'extended_card_pick'
  | 'extended_conditional_other'
  | 'extended_conditional_invalid';

export interface FgaaToChaldeaConversionCheck {
  /** True ONLY when the FGAA config has zero FGAA-only flow control / card-pick extensions and can convert 100% losslessly to Chaldea. */
  canConvert: boolean;
  blockers: FgaaToChaldeaBlockerCode[];
  branchCount: number;
  mergeCount: number;
  cardPickCount: number;
}

function countMergesInPlan(plan: ConditionalBattlePlan | null): number {
  if (!plan) return 0;
  return plan.turns.reduce((acc, turn) => acc + (turn.merges?.length ?? 0), 0);
}

function planHasOtherExtendedInstructions(plan: ConditionalBattlePlan | null): boolean {
  if (!plan) return false;
  const check = (list: ConditionalInstruction[]): boolean => {
    for (const inst of list) {
      if (
        inst.type === 'waitState' ||
        inst.type === 'waitNextTurn' ||
        inst.type === 'assertOrPause' ||
        inst.type === 'callGroup' ||
        inst.type === 'followUp' ||
        inst.type === 'shuffle'
      ) {
        return true;
      }
      if (inst.type === 'switchTarget' && inst.strategy !== 'slot') {
        return true;
      }
      if (inst.type === 'branch') {
        if (inst.branches.some((b) => check(b.actions))) return true;
        if (inst.onUnknown?.actions && check(inst.onUnknown.actions)) return true;
      }
    }
    return false;
  };
  return plan.turns.some(
    (turn) => check(turn.actions) || (turn.merges ?? []).some((m) => check(m.actions)),
  );
}

/**
 * Checks whether an FGAA battle configuration can convert 100% losslessly to Chaldea vertical mode.
 * Pure linear FGAA configs (without extended flow control or extended card-pick logic) return `canConvert: true`.
 * Any FGAA flow-control branch/converge or extended card-pick rule blocks switching and returns explicit reasons.
 */
export function evaluateFgaaToChaldeaConversion(
  config?: FgaConfig | null,
): FgaaToChaldeaConversionCheck {
  const summary = summarizeConditionalBattle(config);
  const mergeCount = countMergesInPlan(summary.plan);
  const blockers: FgaaToChaldeaBlockerCode[] = [];

  if (summary.state === 'invalid' || summary.state === 'unsupported') {
    blockers.push('extended_conditional_invalid');
  }
  if (summary.hasFlowControl || summary.branchCount > 0 || mergeCount > 0) {
    blockers.push('extended_flow_control');
  }
  if (summary.hasCardPick || summary.totalCardPicks > 0) {
    blockers.push('extended_card_pick');
  }
  if (planHasOtherExtendedInstructions(summary.plan)) {
    blockers.push('extended_conditional_other');
  }

  return {
    canConvert: blockers.length === 0,
    blockers,
    branchCount: summary.branchCount,
    mergeCount,
    cardPickCount: summary.totalCardPicks,
  };
}

function chaldeaCardTypeToColor(cardType?: number): 'buster' | 'arts' | 'quick' | undefined {
  if (cardType === 1) return 'arts';
  if (cardType === 2) return 'buster';
  if (cardType === 3) return 'quick';
  return undefined;
}

/**
 * Synthesizes a lossless FGAA ConditionalBattlePlan from a Chaldea trace whenever any attack
 * specifies exact face cards, crits, or interleaved NPs that plain `autoskill_cmd` cannot encode.
 */
function buildLosslessConditionalPlanFromTrace(
  trace: BattleTraceEntry[],
): ConditionalBattlePlan | null {
  let needsPickCards = false;
  for (const entry of trace) {
    if (entry.action.kind !== 'attack') continue;
    let sawNp = false;
    let sawFaceAfterNp = false;
    for (const card of entry.action.cards) {
      if (card.card === 'np') {
        if (sawFaceAfterNp) needsPickCards = true;
        sawNp = true;
      } else {
        needsPickCards = true;
        if (sawNp) sawFaceAfterNp = true;
      }
      if (card.critical) needsPickCards = true;
    }
  }
  if (!needsPickCards) return null;

  const turnsByKey = new Map<string, ConditionalTurnBlock>();
  let seq = 1;
  const ensureTurn = (wave: number, turn: number): ConditionalTurnBlock => {
    const key = `${wave}:${turn}`;
    const existing = turnsByKey.get(key);
    if (existing) return existing;
    const created: ConditionalTurnBlock = {
      id: `chaldea-turn-w${wave}-t${turn}`,
      wave,
      turn,
      actions: [],
    };
    turnsByKey.set(key, created);
    return created;
  };

  for (const entry of trace) {
    const block = ensureTurn(Math.max(1, entry.wave), Math.max(1, entry.turn));
    const act = entry.action;
    switch (act.kind) {
      case 'target':
        if (act.enemy !== undefined && act.enemy >= 0 && act.enemy <= 2) {
          block.actions.push({
            id: `chaldea-target-${seq++}`,
            type: 'switchTarget',
            strategy: 'slot',
            enemySlot: (act.enemy + 1) as 1 | 2 | 3,
          });
        }
        break;
      case 'skill': {
        if (act.actor >= 0 && act.actor <= 2 && act.skill >= 0 && act.skill <= 2) {
          const slot = (act.actor + 1) as 1 | 2 | 3;
          const skillSlot = (act.skill + 1) as 1 | 2 | 3;
          block.actions.push({
            id: `chaldea-skill-${seq++}`,
            type: 'useSkill',
            actor: { kind: 'frontSlot', slot },
            skillSlot,
            ...(act.ally !== undefined && act.ally >= 0 && act.ally <= 2
              ? { target: { kind: 'frontSlot', slot: (act.ally + 1) as 1 | 2 | 3 } }
              : {}),
            ...(act.choice !== undefined ? { choice: String(act.choice) } : {}),
          });
        }
        break;
      }
      case 'masterSkill': {
        if (act.skill >= 0 && act.skill <= 2) {
          block.actions.push({
            id: `chaldea-mc-${seq++}`,
            type: 'masterSkill',
            skillSlot: (act.skill + 1) as 1 | 2 | 3,
            ...(act.ally !== undefined && act.ally >= 0 && act.ally <= 2
              ? { target: { kind: 'frontSlot', slot: (act.ally + 1) as 1 | 2 | 3 } }
              : {}),
          });
        }
        break;
      }
      case 'orderChange': {
        if (act.starting >= 0 && act.starting <= 2 && act.backup >= 0 && act.backup <= 2) {
          block.actions.push({
            id: `chaldea-swap-${seq++}`,
            type: 'orderChange',
            starting: { kind: 'frontSlot', slot: (act.starting + 1) as 1 | 2 | 3 },
            sub: { kind: 'instance', instanceId: `slot-${act.backup + 4}` },
          });
        }
        break;
      }
      case 'attack': {
        const slots: CardSlotRequirement[] = [];
        let wantsCrit = false;
        for (const c of act.cards.slice(0, 3)) {
          const slot = Math.min(3, Math.max(1, c.actor + 1)) as 1 | 2 | 3;
          if (c.critical) wantsCrit = true;
          if (c.card === 'np') {
            slots.push({ kind: 'np', member: { kind: 'frontSlot', slot } });
          } else {
            const rawCardType = (c as { cardType?: number }).cardType;
            const color = chaldeaCardTypeToColor(rawCardType);
            slots.push({
              kind: 'face',
              member: { kind: 'frontSlot', slot },
              ...(color ? { colors: [color] } : {}),
            });
          }
        }
        while (slots.length < 3) slots.push({ kind: 'auto' });
        block.actions.push({
          id: `chaldea-pick-${seq++}`,
          type: 'pickCards',
          rules: [],
          defaultPick: {
            kind: 'pick',
            pick: {
              slots: [slots[0], slots[1], slots[2]],
              preferences: wantsCrit ? ['crit', 'left_to_right'] : ['left_to_right'],
            },
          },
          ...(entry.afterWave !== undefined && entry.afterWave > entry.wave
            ? { expectedNextWave: true }
            : {}),
        });
        break;
      }
      default:
        break;
    }
  }

  const turns = Array.from(turnsByKey.values()).filter((t) => t.actions.length > 0);
  return turns.length > 0 ? { version: CONDITIONAL_BATTLE_VERSION, turns } : null;
}

/**
 * Replays a linear FGA `autoskill_cmd` into an active Chaldea battle session store step-by-step
 * so switching FGAA -> Chaldea preserves all linear skills, targets, order-change, and NP attacks.
 */
export async function replayLinearFgaCommandIntoSession(params: {
  command: string;
  getSnapshot: () => BattleSnapshot | null;
  step: (action: BattleStepAction) => Promise<BattleSnapshot | null>;
}): Promise<{ stepsReplayed: number; error: string | null }> {
  const trimmed = params.command.trim();
  if (!trimmed) return { stepsReplayed: 0, error: null };
  let plan: ReturnType<typeof simulationPlan>;
  try {
    plan = simulationPlan(trimmed);
  } catch (err) {
    return {
      stepsReplayed: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  let stepsReplayed = 0;
  for (let i = 0; i < plan.length; i++) {
    const snap = params.getSnapshot();
    if (!snap || snap.finished || snap.failed) break;
    let decision = nextSimulationStep(plan, i, {
      wave: snap.wave,
      turn: snap.turn,
      finished: snap.finished,
      failed: snap.failed,
    });
    if (decision.kind === 'cards') {
      const picked: SimulationCard[] = (snap.cards ?? [])
        .filter((c) => c.cardIndex !== 'np' && c.available)
        .slice(0, decision.count)
        .map((c) => ({
          actor: c.actor,
          card: c.cardIndex as number,
          critical: false,
        }));
      decision = nextSimulationStep(
        plan,
        i,
        { wave: snap.wave, turn: snap.turn, finished: snap.finished, failed: snap.failed },
        picked,
      );
    }
    if (decision.kind === 'complete') break;
    if (decision.kind === 'error') {
      return { stepsReplayed, error: decision.code };
    }
    if (decision.kind !== 'step') break;
    const v2Action = convertLegacyStepActionToV2(decision.action as unknown as Record<string, unknown>);
    const nextSnap = await params.step(v2Action);
    stepsReplayed += 1;
    if (!nextSnap || nextSnap.finished || nextSnap.failed) break;
  }
  return { stepsReplayed, error: null };
}

export interface NonEquivalentItem {
  stepIndex: number;
  code: string;
  severity: 'blocking' | 'warning';
  message: string;
}

export interface BattleDraftConversionResult {
  /** Legacy FGA autoskill_cmd if representable (possibly with non-equivalent warnings), else null. */
  autoskillCmd: string | null;
  /** True ONLY when autoskillCmd expresses 100% of simulated trace semantics with zero loss. */
  exactFgaEquivalent: boolean;
  /** Explicit list of every non-equivalent item (face cards, crits, CS, custom skills, conditions, etc.). */
  nonEquivalentItems: NonEquivalentItem[];
  /** Defaults to 'phase3_extended' whenever any non-equivalent item exists (never silent truncation!). */
  recommendedTarget: 'fga_classic' | 'phase3_extended';
  /** Complete non-destructive Phase 3 FGAA config draft ready to save as a new library entry. */
  extendedDraft: FgaConfig;
}

export interface UploadGateResult {
  allowed: boolean;
  reasons: string[];
}

export interface ParsedShareInput {
  kind: 'deep_link' | 'data_v2' | 'legacy_gzip' | 'team_id' | 'unknown';
  raw: string;
  dataV2?: string;
  questId?: number;
  phase?: number;
  teamId?: number;
}

export const CHALDEA_SHARE_LINK_BASE = 'https://link.chaldea.center/laplace/share';

/** Builds official Chaldea App Link URI matching BattleShareData.toUriV2(). */
export function buildChaldeaShareDeepLink(
  dataV2: string,
  questId?: number | null,
  phase?: number | null,
): string {
  const params = new URLSearchParams();
  params.set('data', dataV2);
  if (typeof questId === 'number' && questId > 0) {
    params.set('questId', String(questId));
  }
  if (typeof phase === 'number' && phase > 0) {
    params.set('phase', String(phase));
  }
  return `${CHALDEA_SHARE_LINK_BASE}?${params.toString()}`;
}

/** Parses pasted share URLs (`https://link.chaldea.center/laplace/share?...`), `G...` codes, `H4s...` codes, or numeric Team IDs. */
export function parseShareInput(rawInput: string): ParsedShareInput {
  const raw = rawInput.trim();
  if (!raw) return { kind: 'unknown', raw };

  if (/^https?:\/\//i.test(raw)) {
    try {
      const url = new URL(raw);
      const data = url.searchParams.get('data') ?? undefined;
      const q = Number(url.searchParams.get('questId'));
      const p = Number(url.searchParams.get('phase'));
      const idParam = Number(url.searchParams.get('id') ?? url.searchParams.get('teamId'));
      return {
        kind: 'deep_link',
        raw,
        dataV2: data,
        questId: Number.isSafeInteger(q) && q > 0 ? q : undefined,
        phase: Number.isSafeInteger(p) && p > 0 ? p : undefined,
        teamId: Number.isSafeInteger(idParam) && idParam > 0 ? idParam : undefined,
      };
    } catch {
      return { kind: 'unknown', raw };
    }
  }

  if (/^G[A-Za-z0-9_-]{8,}$/.test(raw)) {
    return { kind: 'data_v2', raw, dataV2: raw };
  }

  if (/^H4s[A-Za-z0-9+/=_-]{8,}$/.test(raw)) {
    return { kind: 'legacy_gzip', raw, dataV2: raw };
  }

  const numericMatch = /^(?:#|team[:\s-]*)?(\d{1,12})$/i.exec(raw);
  if (numericMatch) {
    return { kind: 'team_id', raw, teamId: Number(numericMatch[1]) };
  }

  return { kind: 'unknown', raw };
}

/** Strict community upload gate matching BattleRecorder.determineUploadEligibility + login requirement. */
export function evaluateUploadGate(params: {
  loggedIn: boolean;
  uploadEligible: boolean;
  ineligibleReasons?: string[];
  lang?: string;
}): UploadGateResult {
  const reasons: string[] = [];
  if (!params.loggedIn) {
    reasons.push(lt('upload.loginRequired', undefined, params.lang));
  }
  if (!params.uploadEligible) {
    if (params.ineligibleReasons && params.ineligibleReasons.length > 0) {
      reasons.push(...params.ineligibleReasons);
    } else {
      reasons.push('upload_not_eligible');
    }
  }
  return {
    allowed: params.loggedIn && params.uploadEligible && reasons.length === 0,
    reasons,
  };
}

/**
 * Bidirectional Trace -> FGAA conversion with ZERO silent truncation.
 * Explicitly enumerates face cards, crits, command spells, custom skills, reset CD,
 * enemy slots > 3, interleaved NPs, and conditional branches.
 */
export function convertBattleTraceToDraft(params: {
  trace: BattleTraceEntry[];
  baseConfig?: FgaConfig | null;
  formation?: Formation | null;
  questRef?: BattleQuestRef | null;
  region?: ChaldeaRegion;
  name?: string;
  conditionalBattle?: ConditionalBattlePlan | null;
  shareDataV2?: string | null;
  lang?: string;
}): BattleDraftConversionResult {
  const nonEquivalentItems: NonEquivalentItem[] = [];
  const pushItem = (stepIndex: number, code: string, severity: 'blocking' | 'warning') => {
    if (nonEquivalentItems.some((i) => i.stepIndex === stepIndex && i.code === code)) return;
    nonEquivalentItems.push({
      stepIndex,
      code,
      severity,
      message: lt(`nonEquiv.${code}`, undefined, params.lang),
    });
  };

  const basePartyState = params.baseConfig
    ? readPartyEditorConfig(params.baseConfig)
    : ({ kind: 'absent' } as const);
  const baseConditionalBattle: ConditionalBattlePlan | null = (() => {
    if (basePartyState.kind !== 'ready' || basePartyState.value.conditionalBattle == null) {
      return null;
    }
    const parsed = readConditionalBattlePlan(basePartyState.value.conditionalBattle);
    return parsed.kind === 'ready' ? parsed.value : null;
  })();

  const effectiveConditionalBattle: ConditionalBattlePlan | null =
    params.conditionalBattle !== undefined ? params.conditionalBattle : baseConditionalBattle;

  if (effectiveConditionalBattle && effectiveConditionalBattle.turns.length > 0) {
    pushItem(0, 'conditional_branch', 'warning');
  }

  const plan: SkillPlan = [[[]]];
  let wave = 1;
  let turn = 1;

  for (const [idx, entry] of params.trace.entries()) {
    const stepIndex = entry.stepIndex ?? idx;
    if (entry.wave === wave && entry.turn === turn + 1) {
      plan[wave - 1].push([]);
      turn += 1;
    } else if (entry.wave === wave + 1 && entry.turn === 1) {
      plan.push([[]]);
      wave += 1;
      turn = 1;
    } else if (entry.wave > wave) {
      while (wave < entry.wave) {
        plan.push([[]]);
        wave += 1;
      }
      turn = 1;
    } else if (entry.wave === wave && entry.turn > turn) {
      while (turn < entry.turn) {
        plan[wave - 1].push([]);
        turn += 1;
      }
    }

    const bucket = plan[wave - 1][turn - 1];
    const act = entry.action;

    const pushEnemyIfPresent = (enemy: number | undefined) => {
      if (enemy === undefined) return;
      if (enemy < 0 || enemy > 2) {
        pushItem(stepIndex, 'enemy_outside_fga_slots', 'blocking');
      } else {
        bucket.push({ type: 'enemyTarget', target: String(enemy + 1) });
      }
    };

    switch (act.kind) {
      case 'target':
        if (act.enemy !== undefined) pushEnemyIfPresent(act.enemy);
        break;

      case 'skill': {
        pushEnemyIfPresent(act.enemy);
        const skillChar = 'abcdefghi'[act.actor * 3 + act.skill];
        if (!skillChar) {
          pushItem(stepIndex, 'unsupported_action', 'blocking');
          break;
        }
        const targets: string[] = [];
        if (act.ally !== undefined && act.ally >= 0 && act.ally <= 2) {
          targets.push(String(act.ally + 1));
        } else if (act.choice !== undefined) {
          targets.push(String(act.choice));
        }
        bucket.push({ type: 'servantSkill', skill: skillChar, targets });
        break;
      }

      case 'masterSkill': {
        pushEnemyIfPresent(act.enemy);
        const mcChar = 'jkl'[act.skill];
        if (!mcChar) {
          pushItem(stepIndex, 'unsupported_action', 'blocking');
          break;
        }
        bucket.push({
          type: 'masterSkill',
          skill: mcChar,
          target: act.ally !== undefined && act.ally >= 0 && act.ally <= 2 ? String(act.ally + 1) : null,
        });
        break;
      }

      case 'orderChange':
        if (act.starting >= 0 && act.starting <= 2 && act.backup >= 0 && act.backup <= 2) {
          bucket.push({
            type: 'orderChange',
            starting: String(act.starting + 1),
            sub: String(act.backup + 1),
          });
        } else {
          pushItem(stepIndex, 'unsupported_action', 'blocking');
        }
        break;

      case 'commandSpell':
        pushItem(stepIndex, 'command_spell_availability_not_guaranteed', 'warning');
        if (act.effect === 'np' && act.ally >= 0 && act.ally <= 2) {
          bucket.push({ type: 'commandSpell', skill: 'o', target: String(act.ally + 1) });
        } else {
          pushItem(stepIndex, 'unsupported_action', 'blocking');
        }
        break;

      case 'attack': {
        pushEnemyIfPresent(act.enemy);
        const nps: string[] = [];
        let before = 0;
        let after = 0;
        for (const c of act.cards) {
          if (c.card === 'np') {
            if (after > 0) {
              pushItem(stepIndex, 'interleaved_nps', 'blocking');
            }
            nps.push(String(c.actor + 4));
          } else {
            if (nps.length > 0) after += 1;
            else before += 1;
            pushItem(stepIndex, 'normal_card_identity_not_expressible', 'warning');
          }
          if (c.critical) {
            pushItem(stepIndex, 'critical_not_guaranteed', 'warning');
          }
        }
        if (act.cards.length < 3) {
          pushItem(stepIndex, 'fga_fills_remaining_cards', 'warning');
        }
        bucket.push({
          type: 'attack',
          nps,
          cardsBeforeNP: nps.length > 0 ? before : 0,
        });
        break;
      }

      case 'customSkill':
        pushItem(stepIndex, 'custom_skill', 'blocking');
        break;

      case 'resetCd':
        pushItem(stepIndex, 'reset_cd', 'blocking');
        break;

      case 'setEnv':
        // Pure simulator environment toggle does not emit an FGA command.
        break;

      default:
        pushItem(stepIndex, 'unsupported_action', 'blocking');
        break;
    }
  }

  const hasBlocking = nonEquivalentItems.some((i) => i.severity === 'blocking');
  let autoskillCmd: string | null = null;
  if (!hasBlocking && params.trace.length > 0) {
    try {
      const candidate = planCommand(plan);
      parseCommand(candidate);
      autoskillCmd = candidate;
    } catch {
      autoskillCmd = null;
    }
  }

  const exactFgaEquivalent = Boolean(autoskillCmd) && nonEquivalentItems.length === 0;
  const recommendedTarget: 'fga_classic' | 'phase3_extended' = exactFgaEquivalent
    ? 'fga_classic'
    : 'phase3_extended';

  const baseCopy: FgaConfig = params.baseConfig ? structuredClone(params.baseConfig) : {};
  const draftName =
    params.name ??
    `${String(baseCopy.autoskill_name || params.questRef?.questName || 'Laplace Plan')} (Laplace Draft)`;

  const nextPartyEditor = structuredClone(
    basePartyState.kind === 'ready'
      ? basePartyState.value
      : ((baseCopy[partyEditorConfigKey] as ReturnType<typeof emptyPartyEditorConfig> | undefined) ??
          emptyPartyEditorConfig(params.formation?.supportSlot ?? 2)),
  );
  const synthesizedLosslessPlan =
    params.conditionalBattle === undefined && !effectiveConditionalBattle
      ? buildLosslessConditionalPlanFromTrace(params.trace)
      : null;

  if (params.conditionalBattle !== undefined) {
    nextPartyEditor.conditionalBattle = params.conditionalBattle
      ? structuredClone(params.conditionalBattle)
      : null;
  } else if (effectiveConditionalBattle) {
    nextPartyEditor.conditionalBattle = structuredClone(effectiveConditionalBattle);
  } else if (synthesizedLosslessPlan) {
    nextPartyEditor.conditionalBattle = synthesizedLosslessPlan;
  }
  nextPartyEditor.runtimeUnsupported = !exactFgaEquivalent && !synthesizedLosslessPlan;

  const extendedDraft: FgaConfig = {
    ...baseCopy,
    autoskill_name: draftName,
    autoskill_cmd: autoskillCmd ?? String(baseCopy.autoskill_cmd ?? ''),
    [chaldeaConfigKey]: {
      version: 1,
      region: params.region ?? 'cn',
      ...(params.questRef
        ? {
            quest: {
              id: params.questRef.questId,
              phase: params.questRef.phase,
              ...(params.questRef.enemyHash ? { enemyHash: params.questRef.enemyHash } : {}),
            },
          }
        : {}),
      ...(params.formation ? { formation: structuredClone(params.formation) } : {}),
    },
    [partyEditorConfigKey]: nextPartyEditor,
    fgaa_laplace_meta: {
      version: 1,
      recommendedTarget,
      exactFgaEquivalent,
      nonEquivalentCodes: nonEquivalentItems.map((i) => i.code),
      ...(params.shareDataV2 ? { shareDataV2: params.shareDataV2 } : {}),
      traceSteps: params.trace.length,
    },
  };

  return {
    autoskillCmd,
    exactFgaEquivalent,
    nonEquivalentItems,
    recommendedTarget,
    extendedDraft,
  };
}

/** Converts a decoded online team summary into a non-destructive FGAA draft preview. */
export function buildDraftPreviewFromDecodedTeam(
  team: DecodedTeamSummary,
  options?: { region?: ChaldeaRegion; lang?: string; replayedSnapshot?: BattleSnapshot | null },
): BattleDraftConversionResult {
  const trace: BattleTraceEntry[] = options?.replayedSnapshot?.trace ?? [];
  const items: NonEquivalentItem[] = [];
  if (team.hasCrit) {
    items.push({
      stepIndex: 0,
      code: 'critical_not_guaranteed',
      severity: 'warning',
      message: lt('nonEquiv.critical_not_guaranteed', undefined, options?.lang),
    });
  }

  const baseResult =
    trace.length > 0
      ? convertBattleTraceToDraft({
          trace,
          region: options?.region ?? 'cn',
          questRef: {
            questId: team.questId,
            phase: team.phase,
            enemyHash: team.enemyHash ?? null,
            questName: team.questName,
          },
          name: `${team.questName || `Quest ${team.questId}`} · ${team.author} (${team.turnCount}T)`,
          shareDataV2: team.dataV2,
          lang: options?.lang,
        })
      : {
          autoskillCmd: null,
          exactFgaEquivalent: false,
          nonEquivalentItems: items,
          recommendedTarget: 'phase3_extended' as const,
          extendedDraft: {
            autoskill_name: `${team.questName || `Quest ${team.questId}`} · ${team.author} (${team.turnCount}T)`,
            autoskill_cmd: '',
            autoskill_notes: team.notes || `Imported from Chaldea Team #${team.id} by ${team.author}`,
            [chaldeaConfigKey]: {
              version: 1,
              region: options?.region ?? 'cn',
              quest: {
                id: team.questId,
                phase: team.phase,
                ...(team.enemyHash ? { enemyHash: team.enemyHash } : {}),
              },
            },
            fgaa_laplace_meta: {
              version: 1,
              teamId: String(team.id),
              shareDataV2: team.dataV2,
              hasCrit: team.hasCrit,
              hasOrderChange: team.hasOrderChange,
              turnCount: team.turnCount,
            },
          } satisfies FgaConfig,
        };

  for (const extra of items) {
    if (!baseResult.nonEquivalentItems.some((e) => e.code === extra.code)) {
      baseResult.nonEquivalentItems.push(extra);
    }
  }
  if (baseResult.nonEquivalentItems.length > 0) {
    baseResult.exactFgaEquivalent = false;
    baseResult.recommendedTarget = 'phase3_extended';
  }
  return baseResult;
}

export async function copyShareText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export async function openInChaldeaApp(deepLinkUri: string): Promise<'opened' | 'copied' | 'failed'> {
  try {
    const opener = await import('@tauri-apps/plugin-opener');
    if (typeof opener.openUrl === 'function') {
      await opener.openUrl(deepLinkUri);
      return 'opened';
    }
  } catch {
    // Fallback to browser / clipboard in web or test runtime
  }
  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    try {
      const opened = window.open(deepLinkUri, '_blank', 'noopener,noreferrer');
      if (opened) return 'opened';
    } catch {
      // ignore popup blocks
    }
  }
  return (await copyShareText(deepLinkUri)) ? 'copied' : 'failed';
}
