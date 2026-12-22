import { useEffect, useMemo, useRef, useState } from 'react';
import i18next from 'i18next';
import {
  buildFormationRoster,
  resolveSkillPlanTimeline,
  type MemberInstance,
} from './actionRoster';
import type { FgaConfig } from './battleLibrary';
import {
  pickDefaultCatalogChoice,
  queryChaldeaCatalog,
  type CatalogEntry,
  type CatalogKind,
  type CatalogMysticCodeSkill,
  type CatalogSkillChoice,
  type SkillTargetMode,
} from './chaldeaCatalog';
import { readChaldeaConfig } from './chaldeaConfig';
import {
  fetchQuestBattlePreview,
  type QuestBattlePreview,
  type QuestEnemyPreview,
  type SimulationState,
} from './chaldeaSimulation';
import { preloadFgoAssets } from './FgoAssetImage';
import type { Formation, FormationSlot } from './formation';
import {
  readConditionalBattlePlan,
  resolveEffectiveMaxWaves,
} from './conditionalBattle';
import { readPartyEditorConfig, type PartySlotMeta } from './partyEditorConfig';
import type { Action, SkillPlan } from './skillPlan';

export type ClassAffinity = 'advantage' | 'disadvantage' | 'neutral';

/**
 * Standard FGO offensive class affinity matrix (attackerClassId -> defenderClassId).
 * Class IDs follow Atlas / FGO master data:
 * 1 Saber, 2 Archer, 3 Lancer, 4 Rider, 5 Caster, 6 Assassin, 7 Berserker,
 * 8 Shielder, 9 Ruler, 10 AlterEgo, 11 Avenger, 23 MoonCancer, 25 Foreigner, 28 Pretender, 33 Beast.
 */
export function getClassAffinity(attackerClassId: number | null | undefined, defenderClassId: number | null | undefined): ClassAffinity {
  if (!attackerClassId || !defenderClassId) return 'neutral';
  const a = attackerClassId;
  const d = defenderClassId;
  if (a === 8 || d === 8) return 'neutral';
  if (a === 7) return d === 25 ? 'disadvantage' : 'advantage';
  if (d === 7) return a === 25 ? 'advantage' : 'advantage';
  if ((a === 1 && d === 3) || (a === 3 && d === 2) || (a === 2 && d === 1)) return 'advantage';
  if ((a === 1 && d === 2) || (a === 2 && d === 3) || (a === 3 && d === 1)) return 'disadvantage';
  if ((a === 4 && d === 5) || (a === 5 && d === 6) || (a === 6 && d === 4)) return 'advantage';
  if ((a === 4 && d === 6) || (a === 6 && d === 5) || (a === 5 && d === 4)) return 'disadvantage';
  if (a === 9 && (d === 23 || d === 7)) return 'advantage';
  if (a === 9 && d === 11) return 'disadvantage';
  if (a === 11 && d === 9) return 'advantage';
  if (a === 11 && d === 23) return 'disadvantage';
  if (a === 23 && d === 11) return 'advantage';
  if (a === 23 && d === 9) return 'disadvantage';
  if (a === 10 && [4, 5, 6, 25].includes(d)) return 'advantage';
  if (a === 10 && [1, 2, 3, 28].includes(d)) return 'disadvantage';
  if (a === 25 && [7, 25, 28].includes(d)) return 'advantage';
  if (a === 25 && d === 10) return 'disadvantage';
  if (a === 28 && [1, 2, 3, 10].includes(d)) return 'advantage';
  if (a === 28 && [4, 5, 6, 25].includes(d)) return 'disadvantage';
  return 'neutral';
}

export interface BattleSkillVisual {
  slotIndex: number; // 0..2
  code: string; // a..i or j..l
  id: number | null;
  name: string;
  icon: string | null;
  detail: string;
  level: number | null;
  baseCooldown: number | null;
  remainingCooldown: number;
  targetMode: SkillTargetMode | 'unknown';
  needsAlly: boolean;
  isOrderChange: boolean;
  choiceOptions: string[];
}

export interface BattleNpVisual {
  id: number | null;
  name: string;
  ruby: string;
  card: number; // 1 Arts, 2 Buster, 3 Quick, 0 unknown
  npType: string;
}

export interface BattleServantVisual {
  positionIndex: number; // 0..2 for frontline, 3..5 for backline
  instanceId: string;
  initialSlot: number;
  svtId: number | null;
  isSupport: boolean;
  isStoryNpc: boolean;
  name: string;
  lv: number | null;
  rarity: number | null;
  classId: number | null;
  classIcon: string | null;
  faceIcon: string | null;
  statusIcon: string | null;
  commandIcon: string | null;
  narrowFigure: string | null;
  cards: number[]; // e.g. [3, 1, 1, 2, 2]
  hp: number | null;
  maxHp: number | null;
  np: number | null; // 0..30000 (10000 = 100%)
  buffIcons: string[];
  skills: BattleSkillVisual[];
  npInfo: BattleNpVisual | null;
}

export interface BattleEnemyVisual {
  slotIndex: number; // 0..2 (or 0..5)
  targetCode: string; // '1', '2', '3'
  svtId: number | null;
  name: string;
  icon: string | null;
  classId: number | null;
  classIcon: string | null;
  lv: number | null;
  hp: number | null;
  maxHp: number | null;
  charge: number;
  maxCharge: number;
  hpBars: number;
  buffIcons: string[];
  isRare: boolean;
  isPlaceholder: boolean;
}

export interface BattleMysticCodeVisual {
  id: number | null;
  name: string;
  level: number | null;
  masterFace: string | null;
  masterFigure: string | null;
  skills: BattleSkillVisual[];
  orderChangeSkillSlot: number | null; // 0..2 if known
}

export interface BattleStageSnapshot {
  hasFormation: boolean;
  frontline: BattleServantVisual[];
  backline: BattleServantVisual[];
  enemies: BattleEnemyVisual[];
  mysticCode: BattleMysticCodeVisual;
  battleBgUrl: string | null;
  questName: string | null;
  questWaveCount: number | null;
  totalWaves: number;
  commandSpellsRemaining: number;
  stars: number;
  liveSimulationActive: boolean;
}

function pickCooldownForLevel(coolDown: number[] | undefined, level: number | null): number | null {
  if (!coolDown || coolDown.length === 0) return null;
  if (level !== null && level >= 1 && level <= coolDown.length) {
    return coolDown[level - 1] ?? null;
  }
  // If level is unconfirmed, default to Lv10 (last entry) as typical farming CD estimate.
  return coolDown[coolDown.length - 1] ?? coolDown[0] ?? null;
}

function pickSkillChoice(entry: CatalogEntry | undefined, slotNum: number, configuredId: number | null): CatalogSkillChoice | null {
  const choices = (entry?.skillChoices ?? []).filter((c) => c.slot === slotNum);
  if (choices.length === 0) return null;
  if (configuredId !== null) {
    const exact = choices.find((c) => c.id === configuredId);
    if (exact) return exact;
  }
  return pickDefaultCatalogChoice(choices);
}

function pickNpChoice(entry: CatalogEntry | undefined, configuredId: number | null): CatalogSkillChoice | null {
  const choices = entry?.npChoices ?? [];
  if (choices.length === 0) return null;
  if (configuredId !== null) {
    const exact = choices.find((c) => c.id === configuredId);
    if (exact) return exact;
  }
  return pickDefaultCatalogChoice(choices);
}

function pickAscensionUrl(urls: string[] | undefined, limitCount: number | null | undefined, fallback: string | null): string | null {
  if (!urls || urls.length === 0) return fallback;
  if (typeof limitCount === 'number' && limitCount >= 1) {
    const idx = Math.min(Math.max(limitCount - 1, 0), urls.length - 1);
    if (urls[idx]) return urls[idx];
  }
  return urls[urls.length - 1] ?? urls[0] ?? fallback;
}

function resolveMemberSlot(formation: Formation | null, instance: MemberInstance | null): FormationSlot | null {
  if (!formation || !instance) return null;
  return formation.slots[instance.initialSlot] ?? null;
}

/**
 * Replays skill cooldowns and command spell usage up to (wave, turn, cursor).
 * Backline servants pause cooldowns just like in real FGO!
 */
function computeEstimatedCooldowns(
  formation: Formation | null,
  slotMeta: PartySlotMeta[] | undefined,
  plan: SkillPlan,
  wave: number,
  turn: number,
  cursor: number,
  catalogEntries: Record<string, CatalogEntry>,
): {
  servantCooldowns: Map<string, [number, number, number]>;
  masterCooldowns: [number, number, number];
  commandSpellsUsed: number;
} {
  const servantCooldowns = new Map<string, [number, number, number]>();
  const masterCooldowns: [number, number, number] = [0, 0, 0];
  let commandSpellsUsed = 0;

  const roster = formation ? buildFormationRoster(formation, slotMeta) : null;
  const frontIds = roster
    ? roster.frontline.map((m, i) => m?.instanceId ?? `slot-${i + 1}`)
    : ['slot-1', 'slot-2', 'slot-3'];
  const backIds = roster
    ? roster.backline.map((m, i) => m?.instanceId ?? `slot-${i + 4}`)
    : ['slot-4', 'slot-5', 'slot-6'];

  const getCd = (instanceId: string): [number, number, number] => {
    let cd = servantCooldowns.get(instanceId);
    if (!cd) {
      cd = [0, 0, 0];
      servantCooldowns.set(instanceId, cd);
    }
    return cd;
  };

  const lookupBaseCd = (instanceId: string, skillSlot: number): number => {
    if (!formation) return 5;
    const all = roster ? [...roster.frontline, ...roster.backline] : [];
    const member = all.find((m) => m?.instanceId === instanceId);
    const slot = resolveMemberSlot(formation, member ?? null);
    const svtId = slot?.transformId || slot?.svtId;
    const entry = svtId ? catalogEntries[`servant:${svtId}`] : undefined;
    const choice = pickSkillChoice(entry, skillSlot + 1, slot?.skillIds?.[skillSlot] ?? null);
    const lv = slot?.skillLvs?.[skillSlot] ?? null;
    return pickCooldownForLevel(choice?.coolDown, lv) ?? 5;
  };

  const lookupMasterCd = (skillSlot: number): number => {
    const mcId = formation?.mysticCode.id;
    const mc = mcId ? catalogEntries[`mysticCode:${mcId}`] : undefined;
    const skill = mc?.skills?.[skillSlot];
    return pickCooldownForLevel(skill?.coolDown, formation?.mysticCode.level ?? null) ?? 10;
  };

  const decrementTurn = () => {
    // Only frontline servants tick cooldowns each turn.
    for (const id of frontIds) {
      const cd = getCd(id);
      for (let i = 0; i < 3; i++) cd[i] = Math.max(0, cd[i] - 1);
    }
    for (let i = 0; i < 3; i++) masterCooldowns[i] = Math.max(0, masterCooldowns[i] - 1);
  };

  const mcEntry = formation?.mysticCode.id ? catalogEntries[`mysticCode:${formation.mysticCode.id}`] : undefined;
  const ocSkillIdx = mcEntry?.skills?.findIndex((s) => s.isOrderChange) ?? -1;

  for (let w = 0; w <= wave && w < plan.length; w++) {
    const waveTurns = plan[w] ?? [];
    const maxT = w === wave ? Math.min(turn, waveTurns.length - 1) : waveTurns.length - 1;
    for (let tr = 0; tr <= maxT; tr++) {
      if (w > 0 || tr > 0) decrementTurn();
      const acts = waveTurns[tr] ?? [];
      const limit = w === wave && tr === turn ? Math.min(cursor, acts.length) : acts.length;
      for (let i = 0; i < limit; i++) {
        const action = acts[i];
        if (action.type === 'servantSkill') {
          const idx = 'abcdefghi'.indexOf(action.skill);
          if (idx >= 0) {
            const frontPos = Math.floor(idx / 3);
            const skillSlot = idx % 3;
            const id = frontIds[frontPos];
            const cd = getCd(id);
            cd[skillSlot] = lookupBaseCd(id, skillSlot);
          }
        } else if (action.type === 'masterSkill') {
          const idx = 'jkl'.indexOf(action.skill);
          if (idx >= 0) masterCooldowns[idx] = lookupMasterCd(idx);
        } else if (action.type === 'orderChange') {
          const startIdx = Number(action.starting) - 1;
          const subIdx = Number(action.sub) - 1;
          if (startIdx >= 0 && startIdx < 3 && subIdx >= 0 && subIdx < 3) {
            const tmp = frontIds[startIdx];
            frontIds[startIdx] = backIds[subIdx];
            backIds[subIdx] = tmp;
          }
          if (ocSkillIdx >= 0 && ocSkillIdx < 3) {
            masterCooldowns[ocSkillIdx] = lookupMasterCd(ocSkillIdx);
          }
        } else if (action.type === 'commandSpell') {
          commandSpellsUsed += 1;
        }
      }
    }
  }

  return { servantCooldowns, masterCooldowns, commandSpellsUsed };
}

export function computeBattleStageSnapshot({
  configuration,
  plan,
  wave,
  turn,
  cursor,
  catalogEntries,
  questPreview,
  simulationState,
}: {
  configuration?: FgaConfig;
  plan: SkillPlan;
  wave: number;
  turn: number;
  cursor: number;
  catalogEntries: Record<string, CatalogEntry>;
  questPreview: QuestBattlePreview | null;
  simulationState?: SimulationState | null;
}): BattleStageSnapshot {
  const chaldeaState = configuration ? readChaldeaConfig(configuration) : null;
  const formation = chaldeaState?.kind === 'ready' ? chaldeaState.value.formation ?? null : null;
  const partyEditorState = configuration ? readPartyEditorConfig(configuration) : null;
  const slotMeta = partyEditorState?.kind === 'ready' ? partyEditorState.value.slots : undefined;

  const hasFormation = Boolean(formation && formation.slots.some((s) => s.svtId !== null));

  // Derive roster at the exact cursor position using actionRoster timeline.
  const timeline = formation ? resolveSkillPlanTimeline(formation, plan, { slotMeta }) : null;
  let rosterAtCursor = formation ? buildFormationRoster(formation, slotMeta) : null;
  if (timeline) {
    // Find the last step strictly before (wave, turn, cursor).
    let lastBefore = null as (typeof timeline.steps)[number] | null;
    for (const step of timeline.steps) {
      const a = step.address;
      if (a.wave < wave || (a.wave === wave && a.turn < turn) || (a.wave === wave && a.turn === turn && a.actionIndex < cursor)) {
        lastBefore = step;
      } else {
        break;
      }
    }
    rosterAtCursor = lastBefore ? lastBefore.rosterAfter : timeline.initialRoster;
  }

  const estimated = computeEstimatedCooldowns(
    formation,
    slotMeta,
    plan,
    wave,
    turn,
    cursor,
    catalogEntries,
  );

  const buildServantVisual = (
    member: MemberInstance | null,
    positionIndex: number,
    isFront: boolean,
  ): BattleServantVisual => {
    const instanceId = member?.instanceId ?? `slot-${positionIndex + 1}`;
    const slot = resolveMemberSlot(formation, member);
    const activeSvtId = slot?.transformId || slot?.svtId || null;
    const entry = activeSvtId ? catalogEntries[`servant:${activeSvtId}`] : undefined;
    const simAlly = isFront ? simulationState?.allies?.[positionIndex] ?? null : null;
    const estCd = estimated.servantCooldowns.get(instanceId) ?? [0, 0, 0];

    const skills: BattleSkillVisual[] = [0, 1, 2].map((skillIdx) => {
      const code = isFront ? 'abcdefghi'[positionIndex * 3 + skillIdx] : '';
      const choice = pickSkillChoice(entry, skillIdx + 1, slot?.skillIds?.[skillIdx] ?? null);
      const level = slot?.skillLvs?.[skillIdx] ?? null;
      const simCd = simAlly?.skillCooldowns?.[skillIdx];
      return {
        slotIndex: skillIdx,
        code,
        id: choice?.id ?? slot?.skillIds?.[skillIdx] ?? null,
        name: choice?.name ?? '',
        icon: choice?.icon ?? null,
        detail: choice?.detail ?? '',
        level,
        baseCooldown: pickCooldownForLevel(choice?.coolDown, level),
        remainingCooldown: typeof simCd === 'number' ? simCd : estCd[skillIdx],
        targetMode: choice?.targetMode ?? 'unknown',
        needsAlly: choice?.needsAlly ?? false,
        isOrderChange: choice?.targetMode === 'order_change',
        choiceOptions: choice?.choiceOptions ?? [],
      };
    });

    const npChoice = pickNpChoice(entry, slot?.tdId ?? null);
    const npInfo: BattleNpVisual | null = npChoice
      ? {
          id: npChoice.id,
          name: npChoice.name,
          ruby: npChoice.ruby ?? '',
          card: npChoice.card ?? 0,
          npType: npChoice.npType ?? '',
        }
      : null;

    const faceIcon = entry?.icon ?? null;
    return {
      positionIndex,
      instanceId,
      initialSlot: member?.initialSlot ?? positionIndex,
      svtId: activeSvtId,
      isSupport: member?.isSupport ?? (formation ? positionIndex === formation.supportSlot : false),
      isStoryNpc: member?.memberType === 'story_npc',
      name: entry?.name ?? (activeSvtId ? `ID ${activeSvtId}` : ''),
      lv: slot?.lv ?? null,
      rarity: entry?.rarity ?? null,
      classId: entry?.classId ?? null,
      classIcon: entry?.classIcon ?? null,
      faceIcon,
      statusIcon: pickAscensionUrl(entry?.statusIcons, slot?.limitCount, faceIcon),
      commandIcon: pickAscensionUrl(entry?.commandIcons, slot?.limitCount, faceIcon),
      narrowFigure: entry?.narrowFigure ?? faceIcon,
      cards: entry?.cards && entry.cards.length > 0 ? entry.cards : [2, 2, 1, 1, 3],
      hp: simAlly?.hp ?? slot?.fixedHp ?? null,
      maxHp: simAlly?.maxHp ?? slot?.fixedHp ?? null,
      np: simAlly?.np ?? null,
      buffIcons: simAlly?.buffIcons ?? [],
      skills,
      npInfo,
    };
  };

  const frontline = [0, 1, 2].map((i) =>
    buildServantVisual(rosterAtCursor?.frontline[i] ?? null, i, true),
  );
  const backline = [0, 1, 2].map((i) =>
    buildServantVisual(rosterAtCursor?.backline[i] ?? null, i + 3, false),
  );

  const mcId = formation?.mysticCode.id ?? null;
  const mcEntry = mcId ? catalogEntries[`mysticCode:${mcId}`] : undefined;
  const mcSkillsRaw: (CatalogMysticCodeSkill | null)[] = [0, 1, 2].map(
    (i) => mcEntry?.skills?.[i] ?? null,
  );
  const mcSkills: BattleSkillVisual[] = [0, 1, 2].map((i) => {
    const sk = mcSkillsRaw[i];
    const simCd = simulationState?.masterSkillCooldowns?.[i];
    return {
      slotIndex: i,
      code: 'jkl'[i],
      id: sk?.id ?? null,
      name: sk?.name ?? '',
      icon: sk?.icon ?? null,
      detail: sk?.detail ?? '',
      level: formation?.mysticCode.level ?? null,
      baseCooldown: pickCooldownForLevel(sk?.coolDown, formation?.mysticCode.level ?? null),
      remainingCooldown: typeof simCd === 'number' ? simCd : estimated.masterCooldowns[i],
      targetMode: sk?.targetMode ?? 'unknown',
      needsAlly: sk?.needsAlly ?? false,
      isOrderChange: sk?.isOrderChange ?? false,
      choiceOptions: [],
    };
  });
  const orderChangeSkillSlot = mcSkills.findIndex((s) => s.isOrderChange);

  const mysticCode: BattleMysticCodeVisual = {
    id: mcId,
    name: mcEntry?.name ?? '',
    level: formation?.mysticCode.level ?? null,
    masterFace: mcEntry?.masterFace ?? mcEntry?.icon ?? null,
    masterFigure: mcEntry?.masterFigure ?? null,
    skills: mcSkills,
    orderChangeSkillSlot: orderChangeSkillSlot >= 0 ? orderChangeSkillSlot : null,
  };

  const activeWaveIndex = simulationState ? Math.max(0, simulationState.wave - 1) : wave;
  const stagePreview = questPreview?.stages[activeWaveIndex] ?? null;
  const stageEnemies: QuestEnemyPreview[] = stagePreview?.enemies ?? [];

  const enemies: BattleEnemyVisual[] = [0, 1, 2].map((idx) => {
    const previewEnemy = stageEnemies[idx] ?? null;
    const simEnemy = simulationState?.enemies?.[idx] ?? null;
    const present = Boolean(simEnemy || previewEnemy);
    return {
      slotIndex: idx,
      targetCode: String(idx + 1),
      svtId: simEnemy?.id ?? previewEnemy?.svtId ?? null,
      name: previewEnemy?.name ?? (simEnemy ? `ID ${simEnemy.id}` : ''),
      icon: previewEnemy?.icon ?? null,
      classId: simEnemy?.classId ?? previewEnemy?.classId ?? null,
      classIcon: previewEnemy?.classIcon ?? null,
      lv: previewEnemy?.lv ?? null,
      hp: simEnemy?.hp ?? previewEnemy?.hp ?? null,
      maxHp: simEnemy?.maxHp ?? previewEnemy?.hp ?? null,
      charge: simEnemy?.charge ?? 0,
      maxCharge: simEnemy?.maxCharge ?? previewEnemy?.chargeTurn ?? 0,
      hpBars: simEnemy?.hpBars ?? previewEnemy?.hpBars ?? 1,
      buffIcons: simEnemy?.buffIcons ?? [],
      isRare: previewEnemy?.isRare ?? false,
      isPlaceholder: !present,
    };
  });

  const questWaveCount = questPreview?.stages.length ? questPreview.stages.length : null;
  const partyStateForWaves = configuration ? readPartyEditorConfig(configuration) : null;
  const condStateForWaves =
    partyStateForWaves?.kind === 'ready'
      ? readConditionalBattlePlan(partyStateForWaves.value.conditionalBattle)
      : null;
  const planTotalWaves =
    condStateForWaves?.kind === 'ready' ? (condStateForWaves.value.totalWaves ?? null) : null;
  const totalWaves = Math.max(
    resolveEffectiveMaxWaves({ questWaveCount, planTotalWaves }),
    plan.length,
  );
  const commandSpellsRemaining =
    typeof simulationState?.commandSpells === 'number'
      ? simulationState.commandSpells
      : Math.max(0, 3 - estimated.commandSpellsUsed);

  return {
    hasFormation,
    frontline,
    backline,
    enemies,
    mysticCode,
    battleBgUrl: questPreview?.battleBgUrl ?? null,
    questName: questPreview?.questName ?? null,
    questWaveCount,
    totalWaves,
    commandSpellsRemaining,
    stars: simulationState?.stars ?? 0,
    liveSimulationActive: Boolean(simulationState),
  };
}

export interface ActionChipVisual {
  actorIcon: string | null;
  skillIcon: string | null;
  targetIcon: string | null;
  tooltip: string;
}

export function describeActionVisual(
  action: Action,
  snapshot: BattleStageSnapshot,
  fallbackLabel: string,
): ActionChipVisual {
  if (action.type === 'servantSkill') {
    const idx = 'abcdefghi'.indexOf(action.skill);
    const svtIdx = Math.floor(idx / 3);
    const skIdx = idx % 3;
    const svt = snapshot.frontline[svtIdx];
    const sk = svt?.skills[skIdx];
    const firstAlly = action.targets.find((t) => ['1', '2', '3'].includes(t));
    const targetSvt = firstAlly ? snapshot.frontline[Number(firstAlly) - 1] : null;
    return {
      actorIcon: svt?.faceIcon ?? null,
      skillIcon: sk?.icon ?? null,
      targetIcon: targetSvt?.faceIcon ?? null,
      tooltip: [svt?.name, sk?.name, targetSvt ? `→ ${targetSvt.name}` : ''].filter(Boolean).join(' · ') || fallbackLabel,
    };
  }
  const tf = (key: string, defaultValue: string, options?: Record<string, unknown>) =>
    i18next.isInitialized
      ? i18next.t(key, { ns: 'fgaa', defaultValue, ...options })
      : defaultValue;
  if (action.type === 'masterSkill') {
    const idx = 'jkl'.indexOf(action.skill);
    const sk = snapshot.mysticCode.skills[idx];
    const targetSvt = action.target && ['1', '2', '3'].includes(action.target)
      ? snapshot.frontline[Number(action.target) - 1]
      : null;
    const masterFallback = tf('battleStage.masterSkillFallback', 'Master Skill');
    return {
      actorIcon: snapshot.mysticCode.masterFace,
      skillIcon: sk?.icon ?? null,
      targetIcon: targetSvt?.faceIcon ?? null,
      tooltip: [snapshot.mysticCode.name || masterFallback, sk?.name, targetSvt ? `→ ${targetSvt.name}` : ''].filter(Boolean).join(' · ') || fallbackLabel,
    };
  }
  if (action.type === 'orderChange') {
    const frontSvt = snapshot.frontline[Number(action.starting) - 1];
    const backSvt = snapshot.backline[Number(action.sub) - 1];
    const frontLabel =
      frontSvt?.name ||
      tf('battleStage.frontSlot', `Front ${action.starting}`, { slot: action.starting });
    const backLabel =
      backSvt?.name ||
      tf('battleStage.backSlot', `Back ${action.sub}`, { slot: action.sub });
    return {
      actorIcon: frontSvt?.faceIcon ?? null,
      skillIcon: null,
      targetIcon: backSvt?.faceIcon ?? null,
      tooltip: `${frontLabel} ⇄ ${backLabel}`,
    };
  }
  if (action.type === 'enemyTarget') {
    const enemy = snapshot.enemies[Number(action.target) - 1];
    return {
      actorIcon: enemy?.icon ?? null,
      skillIcon: null,
      targetIcon: null,
      tooltip: enemy?.name
        ? tf('battleStage.enemyTargetTooltip', `Target: ${enemy.name}`, { name: enemy.name })
        : fallbackLabel,
    };
  }
  if (action.type === 'commandSpell') {
    const targetSvt = action.target && ['1', '2', '3'].includes(action.target)
      ? snapshot.frontline[Number(action.target) - 1]
      : null;
    return {
      actorIcon: null,
      skillIcon: null,
      targetIcon: targetSvt?.faceIcon ?? null,
      tooltip: targetSvt?.name
        ? tf('battleStage.commandSpellTooltip', `Command Spell → ${targetSvt.name}`, {
            name: targetSvt.name,
          })
        : fallbackLabel,
    };
  }
  return {
    actorIcon: null,
    skillIcon: null,
    targetIcon: null,
    tooltip: fallbackLabel,
  };
}

export function useBattleVisualContext({
  configuration,
  plan,
  wave,
  turn,
  cursor,
  simulationState,
}: {
  configuration?: FgaConfig;
  plan: SkillPlan;
  wave: number;
  turn: number;
  cursor: number;
  simulationState?: SimulationState | null;
}): {
  snapshot: BattleStageSnapshot;
  entries: Record<string, CatalogEntry>;
  questPreview: QuestBattlePreview | null;
  loading: boolean;
} {
  const chaldeaState = useMemo(
    () => (configuration ? readChaldeaConfig(configuration) : null),
    [configuration],
  );
  const chaldea = chaldeaState?.kind === 'ready' ? chaldeaState.value : null;
  const region = chaldea?.region ?? null;
  const formation = chaldea?.formation ?? null;
  const quest = chaldea?.quest ?? null;

  const [entries, setEntries] = useState<Record<string, CatalogEntry>>({});
  const loadedRegionRef = useRef(region);
  const [questPreview, setQuestPreview] = useState<QuestBattlePreview | null>(null);
  const [loading, setLoading] = useState(false);

  const catalogSignature = useMemo(() => {
    if (!region || !formation) return '';
    return JSON.stringify([
      region,
      formation.slots.map((s) => [s.svtId, s.transformId, s.ceId]),
      formation.mysticCode.id,
    ]);
  }, [region, formation]);

  useEffect(() => {
    if (!region || !formation || !catalogSignature) {
      loadedRegionRef.current = region;
      setEntries({});
      return;
    }
    const regionChanged = loadedRegionRef.current !== region;
    if (regionChanged) {
      loadedRegionRef.current = region;
      setEntries({});
    }
    const controller = new AbortController();
    const servantIds = [
      ...new Set(
        formation.slots.flatMap((s) => [s.svtId, s.transformId].filter((id): id is number => Boolean(id))),
      ),
    ];
    const ceIds = [
      ...new Set(formation.slots.map((s) => s.ceId).filter((id): id is number => Boolean(id))),
    ];
    const mcIds = formation.mysticCode.id ? [formation.mysticCode.id] : [];
    const requests: [CatalogKind, number[]][] = [
      ['servant', servantIds],
      ['craftEssence', ceIds],
      ['mysticCode', mcIds],
    ];
    setLoading(true);
    Promise.allSettled(
      requests
        .filter(([, ids]) => ids.length > 0)
        .map(async ([kind, ids]) => {
          const res = await queryChaldeaCatalog({ kind, region, ids, limit: 100 }, controller.signal);
          return [kind, res.entries] as const;
        }),
    )
      .then((results) => {
        if (controller.signal.aborted) return;
        const next: Record<string, CatalogEntry> = {};
        const preload: (string | null | undefined)[] = [];
        for (const r of results) {
          if (r.status !== 'fulfilled') continue;
          const [kind, list] = r.value;
          for (const entry of list) {
            next[`${kind}:${entry.id}`] = entry;
            preload.push(entry.icon, entry.classIcon, entry.narrowFigure, entry.masterFace, entry.equipFace);
            if (entry.statusIcons) preload.push(...entry.statusIcons);
            if (entry.commandIcons) preload.push(...entry.commandIcons);
            if (entry.skillChoices) preload.push(...entry.skillChoices.map((s) => s.icon));
            if (entry.skills) preload.push(...entry.skills.map((s) => s.icon));
          }
        }
        setEntries((prev) => (regionChanged ? next : { ...prev, ...next }));
        preloadFgoAssets(preload);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [catalogSignature, region, formation]);

  const questKey =
    region && quest?.id && quest?.phase
      ? `${region}:${quest.id}:${quest.phase}:${quest.enemyHash ?? ''}`
      : '';

  useEffect(() => {
    if (!questKey || !region || !quest?.id || !quest?.phase) {
      setQuestPreview(null);
      return;
    }
    const controller = new AbortController();
    fetchQuestBattlePreview(
      { region, questId: quest.id, phase: quest.phase, enemyHash: quest.enemyHash },
      controller.signal,
    )
      .then((preview) => {
        if (controller.signal.aborted) return;
        setQuestPreview(preview);
        const preload: (string | null | undefined)[] = [preview.battleBgUrl];
        for (const st of preview.stages) {
          for (const en of st.enemies) preload.push(en.icon, en.classIcon);
        }
        preloadFgoAssets(preload);
      })
      .catch(() => {
        if (!controller.signal.aborted) setQuestPreview(null);
      });
    return () => controller.abort();
  }, [questKey, region, quest?.id, quest?.phase, quest?.enemyHash]);

  const snapshot = useMemo(
    () =>
      computeBattleStageSnapshot({
        configuration,
        plan,
        wave,
        turn,
        cursor,
        catalogEntries: entries,
        questPreview,
        simulationState,
      }),
    [configuration, plan, wave, turn, cursor, entries, questPreview, simulationState],
  );

  return { snapshot, entries, questPreview, loading };
}

export interface TimelineSeparator {
  kind: 'wave' | 'turn';
  label: string;
  number: number;
}

export function getTimelineSeparator(
  waveActions: Action[][],
  waveIndex: number,
  turnIndex: number,
): TimelineSeparator | null {
  if (waveIndex > 0 && turnIndex === 0) {
    return { kind: 'wave', label: '#', number: waveIndex + 1 };
  }
  if (turnIndex > 0 && waveActions[turnIndex - 1]?.some((action) => action.type === 'attack')) {
    const turnNumber =
      1 +
      waveActions
        .slice(0, turnIndex)
        .filter((prev) => prev.some((action) => action.type === 'attack')).length;
    return { kind: 'turn', label: `T${turnNumber}`, number: turnNumber };
  }
  return null;
}
