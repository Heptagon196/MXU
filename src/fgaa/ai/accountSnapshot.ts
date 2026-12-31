import type { AiPersistenceAdapter } from './aiPersistence';
import type { ProfileScope } from './types';
import type { ClassBoardNodeState } from './verifyBattleTools';

export type ObservationSource = 'maa_scan' | 'manual_entry' | 'chaldea_import' | 'settlement_reconcile';

export type FieldCoverageState = 'confirmed' | 'confirmed_zero' | 'unknown' | 'stale' | 'unscanned';

export interface ObservationMeta {
  source: ObservationSource;
  scanBatchId?: string;
  observedAt: string;
  confidence: number;
  evidenceRef?: string;
  manuallyCorrected?: boolean;
}

export interface InventoryItemRecord {
  itemId: string;
  name: string;
  category: 'material' | 'qp' | 'skill_gem' | 'piece' | 'lore' | 'costume' | 'coin' | 'event_currency';
  quantity: number | null;
  coverage: FieldCoverageState;
  meta: ObservationMeta;
}

export interface ServantInstanceRecord {
  /** Unique per owned copy so duplicate copies of the same servantId are never merged. */
  instanceId: string;
  servantId: number;
  name: string;
  level: number | null;
  maxLevel?: number | null;
  ascension?: number | null;
  npLevel: number | null;
  bondLevel?: number | null;
  skills: [number | null, number | null, number | null];
  appendSkills: [number | null, number | null, number | null, number | null, number | null];
  skillUpgrades?: Record<number, number>;
  npUpgraded?: boolean;
  fouAtk?: number;
  fouHp?: number;
  locked?: boolean;
  isGrand?: boolean;
  hiddenFromSkillList?: boolean;
  meta: ObservationMeta;
}

export interface CraftEssenceInstanceRecord {
  instanceId: string;
  ceId: number;
  name: string;
  level: number | null;
  maxLevel?: number | null;
  mlb: boolean | null;
  count: number;
  locked?: boolean;
  bondConversion?: boolean;
  meta: ObservationMeta;
}

export interface MysticCodeRecord {
  mcId: number;
  name: string;
  level: number | null;
  meta: ObservationMeta;
}

export interface ClassBoardSnapshot {
  boardKind: 'class' | 'grand';
  boardKey: string;
  grandServantId?: number;
  grandServantLevel?: number | null;
  visibleTotalScore?: number | null;
  unlockedCount?: number | null;
  totalCount?: number | null;
  nodes: ClassBoardNodeState[];
  coverage: FieldCoverageState;
  meta: ObservationMeta;
}

export interface ReviewConflictItem {
  reviewId: string;
  entityType: 'inventory' | 'servant' | 'ce' | 'board' | 'mystic_code';
  entityKey: string;
  field: string;
  reason: 'low_confidence' | 'manual_correction_conflict' | 'sudden_drop' | 'ambiguous_duplicate';
  previousValue: unknown;
  observedValue: unknown;
  confidence: number;
  resolved: boolean;
}

export interface ProfileAccountSnapshot {
  profileId: string;
  region: string;
  version: number;
  updatedAt: string;
  inventory: Record<string, InventoryItemRecord>;
  servants: Record<string, ServantInstanceRecord>;
  craftEssences: Record<string, CraftEssenceInstanceRecord>;
  mysticCodes: Record<number, MysticCodeRecord>;
  classBoards: Record<string, ClassBoardSnapshot>;
  grandClassBoards: Record<string, ClassBoardSnapshot>;
  questUnlocks: Record<string, { unlocked: boolean; enterable: boolean; meta: ObservationMeta }>;
  coverageByDomain: Record<
    'inventory' | 'servants_skill_list' | 'servants_detail' | 'class_boards' | 'grand_boards' | 'craft_essences' | 'mystic_codes',
    { state: FieldCoverageState; lastScannedAt?: string; scannedScreens?: number }
  >;
  reviewQueue: ReviewConflictItem[];
}

export interface FieldAccuracyStats {
  field: string;
  correct: number;
  incorrect: number;
  unrecognized: number;
}

export interface ChaldeaImportDiffPreview {
  profileId: string;
  region: string;
  inventoryChanges: Array<{ itemId: string; before: number | null; after: number }>;
  servantChanges: Array<{ instanceId: string; servantId: number; change: 'add' | 'update' }>;
  boardChanges: Array<{ boardKey: string; boardKind: 'class' | 'grand'; enhancedNodes: number }>;
}

export interface UnclaimedScanBatch {
  batchId: string;
  capturedAt: string;
  deviceHint: string;
  payload: PartialScanPatch;
}

export interface PartialScanPatch {
  scanBatchId: string;
  observedAt: string;
  source: ObservationSource;
  inventory?: InventoryItemRecord[];
  servants?: ServantInstanceRecord[];
  /** When scanning only the Skill Enhancement list, missing servants may simply be Lv10/maxed; never mark absent servants unowned. */
  fromSkillEnhanceListOnly?: boolean;
  craftEssences?: CraftEssenceInstanceRecord[];
  mysticCodes?: MysticCodeRecord[];
  classBoards?: ClassBoardSnapshot[];
  grandClassBoards?: ClassBoardSnapshot[];
}

export class AccountSnapshotStore {
  private readonly snapshots = new Map<string, ProfileAccountSnapshot>();
  private readonly unclaimed = new Map<string, UnclaimedScanBatch>();
  private persistence: AiPersistenceAdapter | null = null;
  private reviewSeq = 0;

  constructor(options?: { persistence?: AiPersistenceAdapter | null }) {
    this.persistence = options?.persistence ?? null;
  }

  attachPersistence(adapter: AiPersistenceAdapter | null): void {
    this.persistence = adapter;
  }

  async hydrateFromPersistence(scope: ProfileScope): Promise<boolean> {
    if (!this.persistence) return false;
    const raw = await this.persistence.loadNamespace(scope, 'snapshot');
    if (!raw) return false;
    try {
      const parsed = JSON.parse(raw) as { version?: number; snapshot?: ProfileAccountSnapshot };
      if (parsed.version !== 1 || !parsed.snapshot) return false;
      if (parsed.snapshot.profileId !== scope.profileId || parsed.snapshot.region !== scope.region) {
        return false;
      }
      this.snapshots.set(this.keyOf(scope), structuredClone(parsed.snapshot));
      return true;
    } catch {
      return false;
    }
  }

  exportForSync(scope: ProfileScope): ProfileAccountSnapshot | null {
    const snap = this.snapshots.get(this.keyOf(scope));
    return snap ? structuredClone(snap) : null;
  }

  applySyncedSnapshot(scope: ProfileScope, snapshot: ProfileAccountSnapshot): void {
    if (snapshot.profileId !== scope.profileId || snapshot.region !== scope.region) {
      throw new Error('SNAPSHOT_SCOPE_MISMATCH');
    }
    this.snapshots.set(this.keyOf(scope), structuredClone(snapshot));
    this.persistScope(scope);
  }

  private persistScope(scope: ProfileScope): void {
    if (!this.persistence) return;
    const snap = this.snapshots.get(this.keyOf(scope));
    if (!snap) return;
    void this.persistence
      .saveNamespace(scope, 'snapshot', JSON.stringify({ version: 1, snapshot: snap }))
      .catch(() => {});
  }

  private keyOf(scope: ProfileScope): string {
    return `${scope.profileId}:${scope.region}`;
  }

  getOrCreate(scope: ProfileScope): ProfileAccountSnapshot {
    const key = this.keyOf(scope);
    let snap = this.snapshots.get(key);
    if (!snap) {
      snap = {
        profileId: scope.profileId,
        region: scope.region,
        version: 1,
        updatedAt: new Date().toISOString(),
        inventory: {},
        servants: {},
        craftEssences: {},
        mysticCodes: {},
        classBoards: {},
        grandClassBoards: {},
        questUnlocks: {},
        coverageByDomain: {
          inventory: { state: 'unscanned' },
          servants_skill_list: { state: 'unscanned' },
          servants_detail: { state: 'unscanned' },
          class_boards: { state: 'unscanned' },
          grand_boards: { state: 'unscanned' },
          craft_essences: { state: 'unscanned' },
          mystic_codes: { state: 'unscanned' },
        },
        reviewQueue: [],
      };
      this.snapshots.set(key, snap);
    }
    return structuredClone(snap);
  }

  /** Hold scan batches whose owning account profile cannot be confirmed yet. */
  stageUnclaimedScan(deviceHint: string, payload: PartialScanPatch): UnclaimedScanBatch {
    const batch: UnclaimedScanBatch = {
      batchId: payload.scanBatchId,
      capturedAt: payload.observedAt,
      deviceHint,
      payload: structuredClone(payload),
    };
    this.unclaimed.set(batch.batchId, batch);
    return structuredClone(batch);
  }

  claimScanBatch(batchId: string, scope: ProfileScope): ProfileAccountSnapshot {
    const batch = this.unclaimed.get(batchId);
    if (!batch) throw new Error(`UNCLAIMED_SCAN_NOT_FOUND: ${batchId}`);
    this.unclaimed.delete(batchId);
    return this.mergePartialScan(scope, batch.payload);
  }

  listUnclaimedScans(): UnclaimedScanBatch[] {
    return [...this.unclaimed.values()].map((b) => structuredClone(b));
  }

  /**
   * Partial merge: only updates covered domains/entries; never wipes untouched data;
   * preserves duplicate servant copies; flags low confidence, manual-edit conflicts, and sudden drops.
   */
  mergePartialScan(scope: ProfileScope, patch: PartialScanPatch): ProfileAccountSnapshot {
    const key = this.keyOf(scope);
    this.getOrCreate(scope);
    const snap = this.snapshots.get(key)!;

    // 1. Inventory merge
    if (patch.inventory && patch.inventory.length > 0) {
      for (const item of patch.inventory) {
        const existing = snap.inventory[item.itemId];
        if (item.meta.confidence < 0.75) {
          this.pushReview(snap, {
            entityType: 'inventory',
            entityKey: item.itemId,
            field: 'quantity',
            reason: 'low_confidence',
            previousValue: existing?.quantity ?? null,
            observedValue: item.quantity,
            confidence: item.meta.confidence,
          });
          continue;
        }
        if (
          existing?.meta.manuallyCorrected &&
          !item.meta.manuallyCorrected &&
          existing.quantity !== item.quantity
        ) {
          this.pushReview(snap, {
            entityType: 'inventory',
            entityKey: item.itemId,
            field: 'quantity',
            reason: 'manual_correction_conflict',
            previousValue: existing.quantity,
            observedValue: item.quantity,
            confidence: item.meta.confidence,
          });
          continue;
        }
        if (
          !item.meta.manuallyCorrected &&
          existing &&
          existing.quantity !== null &&
          item.quantity !== null &&
          existing.quantity >= 50 &&
          item.quantity < existing.quantity * 0.2
        ) {
          this.pushReview(snap, {
            entityType: 'inventory',
            entityKey: item.itemId,
            field: 'quantity',
            reason: 'sudden_drop',
            previousValue: existing.quantity,
            observedValue: item.quantity,
            confidence: item.meta.confidence,
          });
          continue;
        }
        snap.inventory[item.itemId] = structuredClone({
          ...item,
          coverage:
            item.quantity === null
              ? 'unknown'
              : item.quantity === 0
                ? 'confirmed_zero'
                : 'confirmed',
        });
      }
      snap.coverageByDomain.inventory = {
        state: 'confirmed',
        lastScannedAt: patch.observedAt,
      };
    }

    // 2. Servant multi-copy merge (never collapse distinct instanceIds, never delete maxed servants absent from skill list)
    if (patch.servants && patch.servants.length > 0) {
      for (const svt of patch.servants) {
        const existing = snap.servants[svt.instanceId];
        if (svt.meta.confidence < 0.75) {
          this.pushReview(snap, {
            entityType: 'servant',
            entityKey: svt.instanceId,
            field: 'skills',
            reason: 'low_confidence',
            previousValue: existing?.skills ?? null,
            observedValue: svt.skills,
            confidence: svt.meta.confidence,
          });
          continue;
        }
        if (existing?.meta.manuallyCorrected && !svt.meta.manuallyCorrected) {
          const levelConflict =
            svt.level !== null && existing.level !== null && existing.level !== svt.level;
          const skillsConflict = svt.skills.some(
            (v, idx) => v !== null && existing.skills[idx] !== null && existing.skills[idx] !== v,
          );
          const appendConflict = svt.appendSkills.some(
            (v, idx) =>
              v !== null &&
              existing.appendSkills[idx] !== null &&
              existing.appendSkills[idx] !== v,
          );
          const npConflict =
            svt.npLevel !== null && existing.npLevel !== null && existing.npLevel !== svt.npLevel;
          const bondConflict =
            svt.bondLevel != null &&
            existing.bondLevel != null &&
            existing.bondLevel !== svt.bondLevel;
          if (levelConflict || skillsConflict || appendConflict || npConflict || bondConflict) {
            this.pushReview(snap, {
              entityType: 'servant',
              entityKey: svt.instanceId,
              field: 'growth',
              reason: 'manual_correction_conflict',
              previousValue: {
                level: existing.level,
                npLevel: existing.npLevel,
                bondLevel: existing.bondLevel ?? null,
                skills: existing.skills,
                appendSkills: existing.appendSkills,
              },
              observedValue: {
                level: svt.level,
                npLevel: svt.npLevel,
                bondLevel: svt.bondLevel ?? null,
                skills: svt.skills,
                appendSkills: svt.appendSkills,
              },
              confidence: svt.meta.confidence,
            });
            continue;
          }
        }
        const isPlaceholderName = (name?: string | null): boolean =>
          !name || /^(?:servant_tile_|svt_tile_|servant_s\d+_r\d+|svt_\d+$)/i.test(name.trim());
        const mergedSkills: ServantInstanceRecord['skills'] = [
          svt.skills[0] ?? existing?.skills[0] ?? null,
          svt.skills[1] ?? existing?.skills[1] ?? null,
          svt.skills[2] ?? existing?.skills[2] ?? null,
        ];
        const mergedAppendSkills: ServantInstanceRecord['appendSkills'] = [
          svt.appendSkills[0] ?? existing?.appendSkills[0] ?? null,
          svt.appendSkills[1] ?? existing?.appendSkills[1] ?? null,
          svt.appendSkills[2] ?? existing?.appendSkills[2] ?? null,
          svt.appendSkills[3] ?? existing?.appendSkills[3] ?? null,
          svt.appendSkills[4] ?? existing?.appendSkills[4] ?? null,
        ];
        const mergedBond =
          svt.bondLevel !== undefined && svt.bondLevel !== null
            ? svt.bondLevel
            : existing?.bondLevel;
        const mergedMaxLevel =
          svt.maxLevel !== undefined && svt.maxLevel !== null
            ? svt.maxLevel
            : existing?.maxLevel;
        const mergedAscension =
          svt.ascension !== undefined && svt.ascension !== null
            ? svt.ascension
            : existing?.ascension;
        const mergedLocked = svt.locked !== undefined ? svt.locked : existing?.locked;
        const mergedIsGrand = svt.isGrand !== undefined ? svt.isGrand : existing?.isGrand;
        snap.servants[svt.instanceId] = structuredClone({
          ...existing,
          ...svt,
          name: !isPlaceholderName(svt.name) ? svt.name : existing?.name || svt.name,
          // Preserve known fields across multi-pass partial scans (roster / bond / NP / skills / append)
          level: svt.level ?? existing?.level ?? null,
          ...(mergedMaxLevel !== undefined ? { maxLevel: mergedMaxLevel } : {}),
          ...(mergedAscension !== undefined ? { ascension: mergedAscension } : {}),
          npLevel: svt.npLevel ?? existing?.npLevel ?? null,
          ...(mergedBond !== undefined ? { bondLevel: mergedBond } : {}),
          skills: mergedSkills,
          appendSkills: mergedAppendSkills,
          ...(mergedLocked !== undefined ? { locked: mergedLocked } : {}),
          ...(mergedIsGrand !== undefined ? { isGrand: mergedIsGrand } : {}),
          meta: existing?.meta.manuallyCorrected && !svt.meta.manuallyCorrected
            ? { ...svt.meta, manuallyCorrected: true }
            : svt.meta,
        });
      }
      if (patch.fromSkillEnhanceListOnly) {
        snap.coverageByDomain.servants_skill_list = {
          state: 'confirmed',
          lastScannedAt: patch.observedAt,
        };
      } else {
        snap.coverageByDomain.servants_detail = {
          state: 'confirmed',
          lastScannedAt: patch.observedAt,
        };
      }
    }

    // 3. Craft Essences (preserve single-copy instances, counts, and existing known fields)
    if (patch.craftEssences && patch.craftEssences.length > 0) {
      const isPlaceholderCeName = (name?: string | null): boolean =>
        !name || /^(?:ce_tile_|ce_s\d+_r\d+|ce_\d+$)/i.test(name.trim());
      for (const ce of patch.craftEssences) {
        const existing = snap.craftEssences[ce.instanceId];
        if (ce.meta.confidence < 0.75 && !ce.meta.manuallyCorrected) {
          this.pushReview(snap, {
            entityType: 'ce',
            entityKey: ce.instanceId,
            field: 'level',
            reason: 'low_confidence',
            previousValue: existing?.level ?? null,
            observedValue: ce.level,
            confidence: ce.meta.confidence,
          });
          continue;
        }
        const mergedMaxLevel =
          ce.maxLevel !== undefined && ce.maxLevel !== null ? ce.maxLevel : existing?.maxLevel;
        const mergedLocked = ce.locked !== undefined ? ce.locked : existing?.locked;
        snap.craftEssences[ce.instanceId] = structuredClone({
          ...existing,
          ...ce,
          name: !isPlaceholderCeName(ce.name) ? ce.name : existing?.name || ce.name,
          level: ce.level ?? existing?.level ?? null,
          ...(mergedMaxLevel !== undefined ? { maxLevel: mergedMaxLevel } : {}),
          mlb: ce.mlb !== null ? ce.mlb : (existing?.mlb ?? null),
          count: ce.count > 0 ? ce.count : (existing?.count ?? 1),
          ...(mergedLocked !== undefined ? { locked: mergedLocked } : {}),
        });
      }
      snap.coverageByDomain.craft_essences = {
        state: 'confirmed',
        lastScannedAt: patch.observedAt,
      };
    }

    // 4. Mystic Codes
    if (patch.mysticCodes && patch.mysticCodes.length > 0) {
      for (const mc of patch.mysticCodes) {
        snap.mysticCodes[mc.mcId] = structuredClone(mc);
      }
      snap.coverageByDomain.mystic_codes = {
        state: 'confirmed',
        lastScannedAt: patch.observedAt,
      };
    }

    // 5. Class Boards & Grand Class Boards (exact nodes preserved; visibleTotalScore is verification-only)
    if (patch.classBoards && patch.classBoards.length > 0) {
      for (const board of patch.classBoards) {
        snap.classBoards[board.boardKey] = structuredClone(board);
      }
      snap.coverageByDomain.class_boards = {
        state: 'confirmed',
        lastScannedAt: patch.observedAt,
      };
    }
    if (patch.grandClassBoards && patch.grandClassBoards.length > 0) {
      for (const board of patch.grandClassBoards) {
        snap.grandClassBoards[board.boardKey] = structuredClone(board);
      }
      snap.coverageByDomain.grand_boards = {
        state: 'confirmed',
        lastScannedAt: patch.observedAt,
      };
    }

    snap.version += 1;
    snap.updatedAt = patch.observedAt;
    this.persistScope(scope);
    return structuredClone(snap);
  }

  /** Manual user correction overrides automated observations and marks manuallyCorrected=true. */
  applyManualCorrection(params: {
    scope: ProfileScope;
    entityType: 'inventory' | 'servant';
    entityKey: string;
    patch: Record<string, unknown>;
  }): ProfileAccountSnapshot {
    const key = this.keyOf(params.scope);
    this.getOrCreate(params.scope);
    const snap = this.snapshots.get(key)!;
    const now = new Date().toISOString();

    if (params.entityType === 'inventory') {
      const existing = snap.inventory[params.entityKey];
      const qty = typeof params.patch.quantity === 'number' ? params.patch.quantity : null;
      snap.inventory[params.entityKey] = {
        itemId: params.entityKey,
        name: String(params.patch.name ?? existing?.name ?? params.entityKey),
        category: (params.patch.category as InventoryItemRecord['category']) ?? existing?.category ?? 'material',
        quantity: qty,
        coverage: qty === null ? 'unknown' : qty === 0 ? 'confirmed_zero' : 'confirmed',
        meta: {
          source: 'manual_entry',
          observedAt: now,
          confidence: 1,
          manuallyCorrected: true,
        },
      };
    } else if (params.entityType === 'servant') {
      const existing = snap.servants[params.entityKey];
      if (!existing) throw new Error(`SERVANT_INSTANCE_NOT_FOUND: ${params.entityKey}`);
      snap.servants[params.entityKey] = {
        ...existing,
        ...params.patch,
        meta: {
          ...existing.meta,
          source: 'manual_entry',
          observedAt: now,
          confidence: 1,
          manuallyCorrected: true,
        },
      };
    }

    for (const r of snap.reviewQueue) {
      if (r.entityType === params.entityType && r.entityKey === params.entityKey) {
        r.resolved = true;
      }
    }
    snap.version += 1;
    snap.updatedAt = now;
    this.persistScope(params.scope);
    return structuredClone(snap);
  }

  /**
   * Preview diff for importing a Chaldea-compatible profile payload without mutating live snapshot.
   */
  previewChaldeaImport(
    scope: ProfileScope,
    chaldeaProfile: {
      items?: Record<string, number>;
      servants?: Array<{
        instanceId?: string;
        svtId: number;
        name?: string;
        level?: number;
        np?: number;
        skills?: [number, number, number];
        appendSkills?: [number, number, number, number, number];
      }>;
      classBoardSquares?: Record<string, string[]>;
      grandClassBoardSquares?: Record<string, string[]>;
    },
  ): ChaldeaImportDiffPreview {
    const current = this.getOrCreate(scope);
    const inventoryChanges: ChaldeaImportDiffPreview['inventoryChanges'] = [];
    for (const [itemId, qty] of Object.entries(chaldeaProfile.items ?? {})) {
      const before = current.inventory[itemId]?.quantity ?? null;
      if (before !== qty) {
        inventoryChanges.push({ itemId, before, after: qty });
      }
    }
    const servantChanges: ChaldeaImportDiffPreview['servantChanges'] = [];
    for (const [idx, s] of (chaldeaProfile.servants ?? []).entries()) {
      const instanceId = s.instanceId ?? `chaldea_${s.svtId}_${idx + 1}`;
      servantChanges.push({
        instanceId,
        servantId: s.svtId,
        change: current.servants[instanceId] ? 'update' : 'add',
      });
    }
    const boardChanges: ChaldeaImportDiffPreview['boardChanges'] = [];
    for (const [boardKey, nodes] of Object.entries(chaldeaProfile.classBoardSquares ?? {})) {
      boardChanges.push({ boardKey, boardKind: 'class', enhancedNodes: nodes.length });
    }
    for (const [boardKey, nodes] of Object.entries(chaldeaProfile.grandClassBoardSquares ?? {})) {
      boardChanges.push({ boardKey, boardKind: 'grand', enhancedNodes: nodes.length });
    }
    return {
      profileId: scope.profileId,
      region: scope.region,
      inventoryChanges,
      servantChanges,
      boardChanges,
    };
  }

  /**
   * Compute per-field recognition accuracy report (correct, incorrect, unrecognized counts)
   * comparing observed values against ground truth / manual corrections.
   */
  static computeFieldAccuracy(
    observations: Array<{ field: string; observed: unknown; expected: unknown }>,
  ): FieldAccuracyStats[] {
    const byField = new Map<string, FieldAccuracyStats>();
    for (const row of observations) {
      let stats = byField.get(row.field);
      if (!stats) {
        stats = { field: row.field, correct: 0, incorrect: 0, unrecognized: 0 };
        byField.set(row.field, stats);
      }
      if (row.observed === null || row.observed === undefined || row.observed === '?') {
        stats.unrecognized += 1;
      } else if (JSON.stringify(row.observed) === JSON.stringify(row.expected)) {
        stats.correct += 1;
      } else {
        stats.incorrect += 1;
      }
    }
    return [...byField.values()];
  }

  private pushReview(
    snap: ProfileAccountSnapshot,
    item: Omit<ReviewConflictItem, 'reviewId' | 'resolved'>,
  ): void {
    snap.reviewQueue.push({
      ...item,
      reviewId: `rev_${++this.reviewSeq}`,
      resolved: false,
    });
  }
}
