import type { JsonValue } from './battleLibrary';

type RecordValue = { [key: string]: JsonValue };
export const servantStatRanges = {
  lv: [1, 120], limitCount: [0, 4], tdLv: [1, 5],
  atkFou: [0, 2000], hpFou: [0, 2000], ceLv: [1, 100],
  bondLv: [0, 16],
} as const;
export type ServantStat = keyof typeof servantStatRanges;
export type FormationEquip = RecordValue & { id: number | null; level: number | null; limitBreak: boolean | null };
export type FormationSlot = RecordValue & {
  svtId: number | null;
  ceId: number | null;
  // Null means not confirmed. Explicit zero/false is a confirmed value.
  lv: number | null; limitCount: number | null; tdLv: number | null;
  atkFou: number | null; hpFou: number | null; ceLv: number | null;
  bondLv?: number | null;
  fixedAtk?: number | null;
  fixedHp?: number | null;
  customPassives?: (RecordValue & { id: number; level: number | null })[];
  allowedExtraSkillIds?: number[];
  extraPassiveIds?: number[];
  classBoardSquares?: number[];
  grandClassBoardSquares?: number[];
  classStatistics?: (RecordValue & { classId: number; type: number; typeVal: number })[];
  grandSvt?: boolean;
  grandBondEquipSkillChange?: boolean;
  bondEquip?: FormationEquip | null;
  rewardEquip?: FormationEquip | null;
  // Null is unconfirmed; zero explicitly means no code on that card.
  commandCodeIds?: (number | null)[];
  transformId?: number | null;
  ceLimitBreak: boolean | null;
  skillLvs: (number | null)[];
  skillIds?: (number | null)[];
  tdId?: number | null;
  appendLvs: (number | null)[];
  cardStrengthens: (number | null)[];
};
export type Formation = RecordValue & {
  version: 1;
  supportSlot: number;
  slots: FormationSlot[];
  mysticCode: RecordValue & { id: number | null; level: number | null };
};
const record = (v: unknown): v is RecordValue => !!v && typeof v === 'object' && !Array.isArray(v);
const within = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
const nullableNumber = (v: unknown, min: number, max: number) => v === null || within(v, min, max);
const nullableId = (v: unknown) => nullableNumber(v, 1, Number.MAX_SAFE_INTEGER);
const vector = (v: unknown, size: number, min: number, max: number) =>
  Array.isArray(v) && v.length === size && v.every(n => nullableNumber(n, min, max));

export function emptyFormationSlot(): FormationSlot {
  return {
    svtId: null, ceId: null, lv: null, limitCount: null, tdLv: null,
    atkFou: null, hpFou: null, ceLv: null, ceLimitBreak: null, bondLv: null,
    skillLvs: [null, null, null], skillIds: [null, null, null], tdId: null, appendLvs: [null, null, null, null, null],
    cardStrengthens: [null, null, null, null, null],
    commandCodeIds: [null, null, null, null, null],
    customPassives: [], allowedExtraSkillIds: [], extraPassiveIds: [], classBoardSquares: [], grandClassBoardSquares: [], classStatistics: [],
    transformId: null, fixedAtk: null, fixedHp: null, grandSvt: false, grandBondEquipSkillChange: false, bondEquip: null, rewardEquip: null,
  };
}
export function emptyFormation(): Formation {
  return { version: 1, supportSlot: 2, slots: Array.from({ length: 6 }, emptyFormationSlot), mysticCode: { id: null, level: null } };
}

/** Validates editable shape, not simulation readiness or current catalog membership. */
export function validFormation(value: unknown): value is Formation {
  if (!record(value) || value.version !== 1 || !within(value.supportSlot, 0, 5) ||
      !Array.isArray(value.slots) || value.slots.length !== 6 || !record(value.mysticCode) ||
      !nullableId(value.mysticCode.id) || !nullableNumber(value.mysticCode.level, 1, 10)) return false;
  return value.slots.every(slot => record(slot) && nullableId(slot.svtId) && nullableId(slot.ceId) &&
    Object.entries(servantStatRanges).every(([key, [min, max]]) =>
      key === 'bondLv' && !(key in slot) || nullableNumber(slot[key], min, max)) &&
    (slot.ceLimitBreak === null || typeof slot.ceLimitBreak === 'boolean') &&
    (!('skillIds' in slot) || vector(slot.skillIds, 3, 1, Number.MAX_SAFE_INTEGER)) &&
    ['fixedAtk', 'fixedHp'].every(key => !(key in slot) || nullableNumber(slot[key], 0, 2147483647)) &&
    ['allowedExtraSkillIds', 'extraPassiveIds', 'classBoardSquares', 'grandClassBoardSquares'].every(key => !(key in slot) || (Array.isArray(slot[key]) && slot[key].every(id => within(id,1,Number.MAX_SAFE_INTEGER)) && new Set(slot[key]).size === slot[key].length)) &&
    (!('customPassives' in slot) || (Array.isArray(slot.customPassives) && slot.customPassives.every(skill => record(skill) && within(skill.id,1,Number.MAX_SAFE_INTEGER) && nullableNumber(skill.level,1,2147483647)) && new Set(slot.customPassives.map(skill=>record(skill)?skill.id:null)).size===slot.customPassives.length)) &&
    (!('classStatistics' in slot) || (Array.isArray(slot.classStatistics) && slot.classStatistics.every(stat => record(stat) && within(stat.classId,1,Number.MAX_SAFE_INTEGER) && within(stat.type,1,5) && within(stat.typeVal,0,2147483647)) && new Set(slot.classStatistics.map(stat => record(stat) ? `${stat.classId}:${stat.type}` : null)).size === slot.classStatistics.length)) &&
    ['grandSvt', 'grandBondEquipSkillChange'].every(key => !(key in slot) || typeof slot[key] === 'boolean') &&
    ['bondEquip', 'rewardEquip'].every(key => !(key in slot) || slot[key] === null || (record(slot[key]) && nullableId(slot[key].id) && nullableNumber(slot[key].level, 1, 100) && (slot[key].limitBreak === null || typeof slot[key].limitBreak === 'boolean'))) &&
    (!('tdId' in slot) || nullableId(slot.tdId)) &&
    (!('commandCodeIds' in slot) || vector(slot.commandCodeIds, 5, 0, Number.MAX_SAFE_INTEGER)) &&
    (!('transformId' in slot) || nullableNumber(slot.transformId, 0, Number.MAX_SAFE_INTEGER)) &&
    vector(slot.skillLvs, 3, 1, 10) && vector(slot.appendLvs, 5, 0, 10) &&
    vector(slot.cardStrengthens, 5, 0, 500));
}

/** Move the support identity with its servant, instead of leaving it on an old index. */
export function swapFormationSlots(source: Formation, from: number, to: number): Formation {
  if (!validFormation(source) || !within(from, 0, 5) || !within(to, 0, 5)) throw Error('invalid_formation');
  const next = structuredClone(source);
  [next.slots[from], next.slots[to]] = [next.slots[to], next.slots[from]];
  if (next.supportSlot === from) next.supportSlot = to;
  else if (next.supportSlot === to) next.supportSlot = from;
  return next;
}

/** A new servant must not inherit confirmed growth values from the previous one. */
export function chooseFormationServant(source: FormationSlot, id: number | null): FormationSlot {
  if (!nullableId(id)) throw Error('invalid_servant_id');
  if (source.svtId === id) return structuredClone(source);
  const empty = emptyFormationSlot();
  return { ...structuredClone(source), ...empty, svtId: id,
    ceId: source.ceId, ceLv: source.ceLv, ceLimitBreak: source.ceLimitBreak };
}

export const DEFAULT_SERVANT_LV = 90;
export const DEFAULT_SERVANT_SKILL_LVS: readonly (number | null)[] = [10, 10, 10];
export const DEFAULT_SERVANT_APPEND_LVS: readonly (number | null)[] = [null, 10, null, null, 10];
export const DEFAULT_CE_LV = 20;

export function chooseFormationCe(source: FormationSlot, id: number | null): FormationSlot {
  if (!nullableId(id)) throw Error('invalid_craft_essence_id');
  return source.ceId === id ? structuredClone(source) : { ...structuredClone(source), ceId: id, ceLv: null, ceLimitBreak: null };
}

export interface ServantDefaultVersions {
  skillIds?: readonly (number | null)[];
  tdId?: number | null;
}

/**
 * Interactive servant picker helper: resets stale growth from the previous servant
 * and applies convenient FGO farming defaults (Lv.90, 10/10/10 skills, -/10/-/-/10 append,
 * full ordinary class board when known, and region-default skill/NP versions when known).
 * Selecting null clears the slot.
 */
export function chooseFormationServantWithDefaults(
  source: FormationSlot,
  id: number | null,
  ordinaryClassBoardSquareIds?: readonly number[],
  defaultVersions?: ServantDefaultVersions,
): FormationSlot {
  if (!nullableId(id)) throw Error('invalid_servant_id');
  if (source.svtId === id) return structuredClone(source);
  const next = chooseFormationServant(source, id);
  if (id === null) return next;
  next.lv = DEFAULT_SERVANT_LV;
  next.skillLvs = [...DEFAULT_SERVANT_SKILL_LVS];
  next.appendLvs = [...DEFAULT_SERVANT_APPEND_LVS];
  if (ordinaryClassBoardSquareIds && ordinaryClassBoardSquareIds.length > 0) {
    next.classBoardSquares = [...new Set(ordinaryClassBoardSquareIds)];
  }
  if (defaultVersions?.skillIds && defaultVersions.skillIds.length === 3) {
    next.skillIds = [
      defaultVersions.skillIds[0] ?? null,
      defaultVersions.skillIds[1] ?? null,
      defaultVersions.skillIds[2] ?? null,
    ];
  }
  if (defaultVersions && defaultVersions.tdId !== undefined) {
    next.tdId = defaultVersions.tdId ?? null;
  }
  return next;
}

/**
 * Interactive normal CE picker helper: defaults newly picked Craft Essence to Lv.20.
 */
export function chooseFormationCeWithDefaults(
  source: FormationSlot,
  id: number | null,
): FormationSlot {
  if (!nullableId(id)) throw Error('invalid_craft_essence_id');
  if (source.ceId === id) return structuredClone(source);
  const next = chooseFormationCe(source, id);
  if (id === null) return next;
  next.ceLv = DEFAULT_CE_LV;
  return next;
}

/**
 * Interactive Grand extra CE picker helper (bondEquip / rewardEquip): defaults newly picked CE to Lv.20.
 */
export function chooseExtraEquipWithDefaults(
  current: FormationEquip | null | undefined,
  id: number | null,
): FormationEquip | null {
  if (!nullableId(id)) throw Error('invalid_craft_essence_id');
  if (id === null) return null;
  if (current?.id === id) return structuredClone(current);
  return { id, level: DEFAULT_CE_LV, limitBreak: null };
}
