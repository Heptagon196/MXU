import type { ExtendedSupportCriteria, SupportCeCandidate } from './partyEditorConfig';

/** Explicitly separates catalog UI portraits from runtime support and formation templates. */
export type TemplateAssetKind = 'catalogPortrait' | 'supportTemplate' | 'formationTemplate';

export type CeResourceStatus =
  | 'ready'
  | 'missing_support_template'
  | 'missing_mlb_template'
  | 'missing_all_templates';

export interface LocalCeTemplateStatus {
  ceId: number;
  catalogPortrait: boolean;
  supportTemplate: boolean;
  /** Required when candidate.requireMlb is true. */
  supportMlbTemplate: boolean;
  formationTemplate: boolean;
  repairEntry?: string;
}

export interface LocalServantTemplateStatus {
  svtId: number;
  catalogPortrait: boolean;
  supportTemplate: boolean;
  formationTemplate: boolean;
  repairEntry?: string;
}

export interface LocalTemplateInventory {
  resourceVersion?: string | null;
  repairAction?: string;
  servants: Record<number, LocalServantTemplateStatus>;
  craftEssences: Record<number, LocalCeTemplateStatus>;
}

export interface SelectableCeEvaluation<T extends { id: number }> {
  item: T;
  available: boolean;
  status: CeResourceStatus;
  missingAssets: ('supportTemplate' | 'supportMlbTemplate')[];
  hasCatalogPortraitOnly: boolean;
  hasFormationTemplate: boolean;
  repairEntry: string;
}

export interface MissingSupportResource {
  slot: 'servant' | 'normalCe' | 'extraCe';
  entityId: number;
  status: CeResourceStatus | 'missing_servant_support_template';
  missingAssets: ('supportTemplate' | 'supportMlbTemplate')[];
  requireMlb: boolean;
  hasCatalogPortraitOnly: boolean;
  repairEntry: string;
}

export interface SupportResourceGateReport {
  /** False whenever ANY configured candidate or servant lacks required local templates (never silently runs remaining items). */
  canLaunch: boolean;
  checkedCount: number;
  readyCount: number;
  missingResources: MissingSupportResource[];
  repairAction: string;
  resourceVersion: string | null;
}

const DEFAULT_REPAIR_ACTION = 'repair_automation_resources';

export function evaluateCeTemplateAvailability(
  ceId: number,
  requireMlb: boolean,
  inventory: LocalTemplateInventory,
): {
  available: boolean;
  status: CeResourceStatus;
  missingAssets: ('supportTemplate' | 'supportMlbTemplate')[];
  hasCatalogPortraitOnly: boolean;
  hasFormationTemplate: boolean;
  repairEntry: string;
} {
  const entry = inventory.craftEssences[ceId];
  const repairEntry = entry?.repairEntry ?? inventory.repairAction ?? DEFAULT_REPAIR_ACTION;
  if (!entry) {
    return {
      available: false,
      status: 'missing_all_templates',
      missingAssets: requireMlb ? ['supportTemplate', 'supportMlbTemplate'] : ['supportTemplate'],
      hasCatalogPortraitOnly: false,
      hasFormationTemplate: false,
      repairEntry,
    };
  }

  const missingAssets: ('supportTemplate' | 'supportMlbTemplate')[] = [];
  if (!entry.supportTemplate) missingAssets.push('supportTemplate');
  if (requireMlb && !entry.supportMlbTemplate) missingAssets.push('supportMlbTemplate');

  const status: CeResourceStatus =
    missingAssets.length === 0
      ? 'ready'
      : !entry.supportTemplate && !entry.formationTemplate && !entry.catalogPortrait
        ? 'missing_all_templates'
        : !entry.supportTemplate
          ? 'missing_support_template'
          : 'missing_mlb_template';

  return {
    available: missingAssets.length === 0,
    status,
    missingAssets,
    hasCatalogPortraitOnly: entry.catalogPortrait && !entry.supportTemplate,
    hasFormationTemplate: entry.formationTemplate,
    repairEntry,
  };
}

/**
 * Filters support CE picker entries by local recognition template availability.
 * - By default (`includeUnavailable: false`), only CEs with local `supportTemplate` covering
 *   `requireMlb` are returned (a catalog portrait or formation template alone is NOT sufficient).
 * - With `includeUnavailable: true`, unavailable CEs are returned with explicit status & repair entry.
 */
export function filterSelectableSupportCes<T extends { id: number }>(
  items: T[],
  inventory: LocalTemplateInventory,
  options?: { requireMlb?: boolean; includeUnavailable?: boolean },
): SelectableCeEvaluation<T>[] {
  const requireMlb = options?.requireMlb === true;
  const includeUnavailable = options?.includeUnavailable === true;
  const results: SelectableCeEvaluation<T>[] = [];
  for (const item of items) {
    const evalResult = evaluateCeTemplateAvailability(item.id, requireMlb, inventory);
    if (!evalResult.available && !includeUnavailable) continue;
    results.push({ item, ...evalResult });
  }
  return results;
}

/**
 * Hard launch gate for configured extended support criteria:
 * Checks EVERY configured servant and CE candidate (slot 1 normal + slot 3 extra when grandSupport is true).
 * If ANY candidate is missing required templates, `canLaunch` is false — never silently drops it to run remaining candidates.
 */
export function checkSupportCandidateResources(
  criteria: ExtendedSupportCriteria,
  inventory: LocalTemplateInventory,
): SupportResourceGateReport {
  const repairAction = inventory.repairAction ?? DEFAULT_REPAIR_ACTION;
  const missingResources: MissingSupportResource[] = [];
  let checkedCount = 0;

  if (criteria.servantId !== null) {
    checkedCount++;
    const svtEntry = inventory.servants[criteria.servantId];
    if (!svtEntry || !svtEntry.supportTemplate) {
      missingResources.push({
        slot: 'servant',
        entityId: criteria.servantId,
        status: 'missing_servant_support_template',
        missingAssets: ['supportTemplate'],
        requireMlb: false,
        hasCatalogPortraitOnly: Boolean(svtEntry?.catalogPortrait && !svtEntry.supportTemplate),
        repairEntry: svtEntry?.repairEntry ?? repairAction,
      });
    }
  }

  const checkCeList = (slot: 'normalCe' | 'extraCe', candidates: SupportCeCandidate[]) => {
    for (const candidate of candidates) {
      checkedCount++;
      const res = evaluateCeTemplateAvailability(candidate.ceId, candidate.requireMlb, inventory);
      if (!res.available) {
        missingResources.push({
          slot,
          entityId: candidate.ceId,
          status: res.status,
          missingAssets: res.missingAssets,
          requireMlb: candidate.requireMlb,
          hasCatalogPortraitOnly: res.hasCatalogPortraitOnly,
          repairEntry: res.repairEntry,
        });
      }
    }
  };

  checkCeList('normalCe', criteria.normalCeCandidates);
  if (criteria.grandSupport) {
    checkCeList('extraCe', criteria.extraCeCandidates);
  }

  return {
    canLaunch: missingResources.length === 0,
    checkedCount,
    readyCount: checkedCount - missingResources.length,
    missingResources,
    repairAction,
    resourceVersion: inventory.resourceVersion ?? null,
  };
}
