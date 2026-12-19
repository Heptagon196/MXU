import type { CatalogEntry } from './chaldeaCatalog';
import type { Formation, FormationSlot } from './formation';
import type { MemberType } from './partyEditorConfig';

export type CostItemKind = 'servant' | 'craftEssence' | 'bondEquip' | 'rewardEquip';

export type CostUnknownReason =
  | 'missing_catalog_entry'
  | 'missing_cost_and_rarity'
  | 'special_form_unconfirmed'
  | 'special_servant_cost_unconfirmed'
  | 'grand_extra_ce_rule_unconfirmed';

export interface PartyCostUnknownSource {
  slotIndex: number;
  kind: CostItemKind;
  entityId: number;
  reason: CostUnknownReason;
}

export interface PartySlotCostBreakdown {
  slotIndex: number;
  excluded: boolean;
  excludeReason: 'support_slot' | null;
  servantId: number | null;
  servantCost: number | null;
  ceId: number | null;
  ceCost: number | null;
  subtotal: number;
  unknownSources: PartyCostUnknownSource[];
}

export type PartyCostStatus =
  | 'ok'
  | 'over_limit'
  | 'incomplete'
  | 'incomplete_over_limit';

export interface PartyCostWarning {
  code: 'over_limit' | 'incomplete' | 'incomplete_over_limit';
  overflowAmount: number;
  unknownCount: number;
  /** Drafts over COST limit or with unknown sources remain saveable. */
  canSaveDraft: true;
}

export interface PartyCostSummary {
  knownTotal: number;
  limit: number | null;
  overLimit: boolean;
  overflowAmount: number;
  remaining: number | null;
  hasUnknown: boolean;
  status: PartyCostStatus;
  warning: PartyCostWarning | null;
  excludedSupportSlot: number;
  breakdown: PartySlotCostBreakdown[];
  unknownSources: PartyCostUnknownSource[];
}

export type PartyCatalogLookup = Record<string, CatalogEntry>;

const STANDARD_SERVANT_COST_BY_RARITY: Record<number, number> = {
  1: 3,
  2: 4,
  3: 7,
  4: 12,
  5: 16,
};

const STANDARD_CE_COST_BY_RARITY: Record<number, number> = {
  1: 1,
  2: 3,
  3: 5,
  4: 9,
  5: 12,
};

const SHIELDER_CLASS_ID = 8;

const isKnownCost = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function resolveServantCost(
  slotIndex: number,
  slot: FormationSlot,
  catalog: PartyCatalogLookup,
): { cost: number | null; unknown?: PartyCostUnknownSource } {
  if (slot.svtId === null) return { cost: null };

  // Special transformed form: check transformed entry first; never silently fall back to base or 0.
  if (slot.transformId != null && slot.transformId > 0) {
    const transformed = catalog[`servant:${slot.transformId}`];
    if (!transformed) {
      return {
        cost: null,
        unknown: {
          slotIndex,
          kind: 'servant',
          entityId: slot.transformId,
          reason: 'special_form_unconfirmed',
        },
      };
    }
    if (isKnownCost(transformed.cost)) return { cost: transformed.cost };
    return {
      cost: null,
      unknown: {
        slotIndex,
        kind: 'servant',
        entityId: slot.transformId,
        reason: 'special_form_unconfirmed',
      },
    };
  }

  const entry = catalog[`servant:${slot.svtId}`];
  if (!entry) {
    return {
      cost: null,
      unknown: {
        slotIndex,
        kind: 'servant',
        entityId: slot.svtId,
        reason: 'missing_catalog_entry',
      },
    };
  }
  if (isKnownCost(entry.cost)) return { cost: entry.cost };

  // Shielder (Mash) and rarity-0 servants (Angra Mainyu) have special costs that cannot be guessed from rarity alone.
  if (entry.classId === SHIELDER_CLASS_ID || entry.rarity === 0) {
    return {
      cost: null,
      unknown: {
        slotIndex,
        kind: 'servant',
        entityId: slot.svtId,
        reason: 'special_servant_cost_unconfirmed',
      },
    };
  }

  if (entry.rarity !== undefined && Object.prototype.hasOwnProperty.call(STANDARD_SERVANT_COST_BY_RARITY, entry.rarity)) {
    return { cost: STANDARD_SERVANT_COST_BY_RARITY[entry.rarity] };
  }
  return {
    cost: null,
    unknown: {
      slotIndex,
      kind: 'servant',
      entityId: slot.svtId,
      reason: 'missing_cost_and_rarity',
    },
  };
}

function resolveCraftEssenceCost(
  slotIndex: number,
  ceId: number | null,
  catalog: PartyCatalogLookup,
): { cost: number | null; unknown?: PartyCostUnknownSource } {
  if (ceId === null) return { cost: null };
  const entry = catalog[`craftEssence:${ceId}`];
  if (!entry) {
    return {
      cost: null,
      unknown: {
        slotIndex,
        kind: 'craftEssence',
        entityId: ceId,
        reason: 'missing_catalog_entry',
      },
    };
  }
  if (isKnownCost(entry.cost)) return { cost: entry.cost };
  if (entry.rarity !== undefined && Object.prototype.hasOwnProperty.call(STANDARD_CE_COST_BY_RARITY, entry.rarity)) {
    return { cost: STANDARD_CE_COST_BY_RARITY[entry.rarity] };
  }
  return {
    cost: null,
    unknown: {
      slotIndex,
      kind: 'craftEssence',
      entityId: ceId,
      reason: 'missing_cost_and_rarity',
    },
  };
}

/**
 * Calculates known party COST from Chaldea catalog data.
 * - Excludes the support slot completely (servant + all CEs).
 * - Never treats missing catalog data, unconfirmed special forms, or unconfirmed grand CE rules as 0.
 * - Flags over-limit drafts with warning metadata while always permitting draft saving.
 */
export function calculatePartyCost(
  formation: Formation,
  catalog: PartyCatalogLookup,
  costLimit: number | null = null,
  slotMemberTypes?: MemberType[],
): PartyCostSummary {
  const validLimit =
    costLimit !== null && Number.isSafeInteger(costLimit) && costLimit >= 0 ? costLimit : null;
  const breakdown: PartySlotCostBreakdown[] = [];
  const unknownSources: PartyCostUnknownSource[] = [];
  let knownTotal = 0;

  for (let slotIndex = 0; slotIndex < formation.slots.length; slotIndex++) {
    const slot = formation.slots[slotIndex];
    const memberType =
      slotMemberTypes?.[slotIndex] ??
      (slotIndex === formation.supportSlot ? 'player_support' : 'own');
    const isSupport = slotIndex === formation.supportSlot || memberType !== 'own';

    if (isSupport) {
      breakdown.push({
        slotIndex,
        excluded: true,
        excludeReason: 'support_slot',
        servantId: slot.svtId,
        servantCost: null,
        ceId: slot.ceId,
        ceCost: null,
        subtotal: 0,
        unknownSources: [],
      });
      continue;
    }

    const slotUnknowns: PartyCostUnknownSource[] = [];
    const servant = resolveServantCost(slotIndex, slot, catalog);
    if (servant.unknown) slotUnknowns.push(servant.unknown);

    const ce = resolveCraftEssenceCost(slotIndex, slot.ceId, catalog);
    if (ce.unknown) slotUnknowns.push(ce.unknown);

    // Grand servant extra CEs depend on grand/quest rules; do not silently count them as 0.
    if (slot.grandSvt === true) {
      if (slot.bondEquip?.id) {
        slotUnknowns.push({
          slotIndex,
          kind: 'bondEquip',
          entityId: slot.bondEquip.id,
          reason: 'grand_extra_ce_rule_unconfirmed',
        });
      }
      if (slot.rewardEquip?.id) {
        slotUnknowns.push({
          slotIndex,
          kind: 'rewardEquip',
          entityId: slot.rewardEquip.id,
          reason: 'grand_extra_ce_rule_unconfirmed',
        });
      }
    }

    const subtotal = (servant.cost ?? 0) + (ce.cost ?? 0);
    knownTotal += subtotal;
    unknownSources.push(...slotUnknowns);
    breakdown.push({
      slotIndex,
      excluded: false,
      excludeReason: null,
      servantId: slot.svtId,
      servantCost: servant.cost,
      ceId: slot.ceId,
      ceCost: ce.cost,
      subtotal,
      unknownSources: slotUnknowns,
    });
  }

  const overLimit = validLimit !== null && knownTotal > validLimit;
  const overflowAmount = overLimit && validLimit !== null ? knownTotal - validLimit : 0;
  const remaining = validLimit !== null ? validLimit - knownTotal : null;
  const hasUnknown = unknownSources.length > 0;
  const status: PartyCostStatus =
    overLimit && hasUnknown
      ? 'incomplete_over_limit'
      : overLimit
        ? 'over_limit'
        : hasUnknown
          ? 'incomplete'
          : 'ok';

  const warning: PartyCostWarning | null =
    status === 'ok'
      ? null
      : {
          code: status,
          overflowAmount,
          unknownCount: unknownSources.length,
          canSaveDraft: true,
        };

  return {
    knownTotal,
    limit: validLimit,
    overLimit,
    overflowAmount,
    remaining,
    hasUnknown,
    status,
    warning,
    excludedSupportSlot: formation.supportSlot,
    breakdown,
    unknownSources,
  };
}
