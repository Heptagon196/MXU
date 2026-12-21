import type { ChaldeaRegion } from '../chaldeaConfig';
import type { Formation } from '../formation';
import type { ProfileAccountSnapshot } from '../ai/accountSnapshot';

/** Locked Worker v2 protocol operations matching tools/laplace_headless/laplace_worker_main.dart verbatim. */
export type WorkerV2Op =
  | 'initKernel'
  | 'createSession'
  | 'step'
  | 'undo'
  | 'rewind'
  | 'replayShareData'
  | 'exportShareData'
  | 'runBatch'
  | 'disposeSession';

export type AtlasResourceKind =
  | 'svt'
  | 'ce'
  | 'skill'
  | 'td'
  | 'func'
  | 'ai'
  | 'commonRelease'
  | 'questPhase';

export interface WorkerV2Request<TPayload = Record<string, unknown>> {
  id: string;
  op: WorkerV2Op;
  payload: TPayload;
}

export interface WorkerV2Error {
  code: string;
  message: string;
  details?: unknown;
}

export type WorkerV2Response<TResult = Record<string, unknown>> =
  | { id: string; ok: true; result: TResult }
  | { id: string; ok: false; error: WorkerV2Error };

export interface HostFetchResourcePayload {
  region: string;
  kind: AtlasResourceKind;
  id: number | string;
  phase?: number;
  enemyHash?: string;
}

export interface HostFetchResourceRequest {
  id: string;
  op: 'host.fetchResource';
  payload: HostFetchResourcePayload;
}

export type HostFetchResourceResponse =
  | { id: string; ok: true; result: unknown }
  | { id: string; ok: false; error: { code: string; message: string } };

export interface BattleBuffItem {
  id?: number;
  name: string;
  icon?: string | null;
  detail?: string;
  value?: string | number | null;
  turns?: number | null;
  times?: number | null;
  unremovable?: boolean;
  isDebuff?: boolean;
}

export interface BattleTraitItem {
  id: number;
  name: string;
}

export interface BattleSkillSlot {
  id: number;
  name: string;
  icon?: string | null;
  cd: number;
  baseCd?: number;
  available: boolean;
  targetMode?: 'none' | 'ally' | 'enemy' | 'choice2' | 'choice3' | 'order_change' | 'unknown';
  choiceOptions?: string[];
  detail?: string;
}

export interface BattleNpInfo {
  id?: number;
  name?: string;
  cardType: number; // 1 Arts, 2 Buster, 3 Quick
  available: boolean;
  sealed?: boolean;
  npType?: string;
}

export interface BattleEnemyUnit {
  slot: number; // 0..5
  svtId: number;
  name: string;
  icon?: string | null;
  classId: number;
  classIcon?: string | null;
  lv: number;
  hp: number;
  maxHp: number;
  hpBars: number;
  currentBar: number;
  charge: number;
  maxCharge: number;
  traits: BattleTraitItem[];
  buffs: BattleBuffItem[];
  targeted: boolean;
  alive?: boolean;
}

export interface BattleAllyUnit {
  instanceId: string;
  slot?: number;
  svtId: number;
  name: string;
  icon?: string | null;
  classId: number;
  classIcon?: string | null;
  lv?: number;
  hp: number;
  maxHp: number;
  /** Exact NP in 0.01% units (10000 = 100.00%, 9942 = 99.42%). */
  np: number;
  skills: BattleSkillSlot[];
  npInfo: BattleNpInfo;
  buffs: BattleBuffItem[];
  traits?: BattleTraitItem[];
  targeted: boolean;
  isSupport: boolean;
  isStoryNpc?: boolean;
}

export interface BattleMysticCodeState {
  id: number;
  name: string;
  level?: number;
  icon?: string | null;
  skills: Array<
    BattleSkillSlot & {
      isOrderChange?: boolean;
    }
  >;
}

export interface BattleCardOption {
  actor: number; // 0..2 frontline index
  cardIndex: number | 'np'; // 0..4 face card index or 'np'
  cardType: number; // 1 Arts, 2 Buster, 3 Quick
  available: boolean;
  critRate?: number;
  commandCodeIcon?: string | null;
  expectedDamageRange?: [number, number] | null;
}

export interface BattleRecorderEntry {
  stepIndex: number;
  kind: string;
  label: string;
  detail?: string;
  cards?: Array<{
    actor: number;
    cardIndex: number | 'np';
    cardType: number;
    critical: boolean;
  }>;
  lowDamage?: number;
  avgDamage?: number;
  highDamage?: number;
  overkillHits?: number;
  npGain?: number; // percentage e.g. 49.5
  starsGain?: number;
  triggeredEvents?: string[];
}

export interface BattleRecorderGroup {
  wave: number;
  turn: number;
  entries: BattleRecorderEntry[];
}

/** Unified BattleSnapshot shared across Vertical Laplace, Horizontal Stage, Conditional Driver, and AI tools. */
export interface BattleSnapshot {
  sessionId?: string;
  snapshotId?: string;
  dataVersion?: number;
  questId?: number;
  questName?: string;
  phase?: number;
  isLaplaceSharable?: boolean;
  wave: number;
  totalWaves: number;
  turn: number;
  enemyRemaining: number;
  enemyCounts?: number[];
  stars: number;
  commandSpells: number;
  finished: boolean;
  won: boolean;
  failed: boolean;
  fieldTraits: BattleTraitItem[];
  fieldBuffs: BattleBuffItem[];
  enemies: Array<BattleEnemyUnit | null>;
  frontline: Array<BattleAllyUnit | null>;
  backline: Array<BattleAllyUnit | null>;
  mysticCode: BattleMysticCodeState;
  cards: BattleCardOption[];
  recorder: BattleRecorderGroup[];
  uploadEligible: boolean;
  ineligibleReasons: string[];
  trace?: BattleTraceEntry[];
  logs?: Array<{ type: string; message: string }>;
}

export interface BattleTraceEntry {
  stepIndex: number;
  wave: number;
  turn: number;
  afterWave: number;
  afterTurn: number;
  action: BattleStepAction;
}

export type BattleStepAction =
  | {
      kind: 'skill';
      actor: number; // 0..2
      skill: number; // 0..2
      ally?: number; // 0..2
      enemy?: number; // 0..5
      targets?: number[];
      choice?: number | string;
    }
  | {
      kind: 'masterSkill';
      skill: number; // 0..2
      ally?: number; // 0..2
      enemy?: number; // 0..5
    }
  | {
      kind: 'orderChange';
      starting: number; // 0..2
      backup: number; // 0..2
    }
  | {
      kind: 'target';
      enemy?: number; // 0..5
      ally?: number; // 0..2
    }
  | {
      kind: 'attack';
      cards: Array<{
        actor: number;
        card: number | 'np';
        critical: boolean;
      }>;
      enemy?: number;
    }
  | {
      kind: 'commandSpell';
      effect: 'np' | 'hp' | 'revive';
      ally: number; // 0..2
    }
  | {
      kind: 'customSkill';
      skillId: number;
      level?: number;
      target?: number;
      label?: string;
    }
  | {
      kind: 'resetCd';
      actor?: number;
      skill?: number;
    }
  | {
      kind: 'setEnv';
      random?: number;
      threshold?: number;
      simulateAi?: boolean;
      simulateEnemy?: boolean;
      autoTarget?: boolean;
      disableEvent?: boolean;
    };

export interface BattleEnvironmentConfig {
  random: number; // 900 | 1000 | 1100
  threshold: number;
  simulateAi: boolean;
  simulateEnemy: boolean;
  autoTarget: boolean;
  disableEvent: boolean;
  commandSpells: number;
  enemyRateUpIds?: number[];
  pointBuffIds?: number[];
}

export interface BattleQuestRef {
  questId: number;
  phase: number;
  enemyHash?: string | null;
  questName?: string;
}

export interface BattleInputBundle {
  inputFingerprint: string;
  dataVersion: number | string;
  region: string;
  questPhase: Record<string, unknown>;
  servants: Record<string, unknown>;
  craftEssences: Record<string, unknown>;
  commandCodes: Record<string, unknown>;
  mysticCodes: Record<string, unknown>;
  baseSkills: Record<string, unknown>;
  baseTds: Record<string, unknown>;
  baseFunctions: Record<string, unknown>;
  classBoards: Record<string, unknown>;
  grandGraphs: Record<string, unknown>;
  mappingData: Record<string, unknown>;
  constData: Record<string, unknown>;
  missingResources: string[];
}

export interface ExportShareDataResult {
  dataV2: string;
  deepLinkUri: string;
  json: Record<string, unknown>;
  uploadEligible: boolean;
  ineligibleReasons: string[];
}

export interface ReplayShareDataResult {
  sessionId: string;
  snapshot: BattleSnapshot;
  replayLogs: string[];
  warnings: string[];
  convertedPlan?: Record<string, unknown> | null;
}

export interface BatchScenario {
  id: string;
  rngMode: 'low' | 'avg' | 'high' | number;
  handsByTurn?: Array<Array<{ actor: number; cardIndex: number; cardType: number }>>;
}

export interface RunBatchResult {
  passCount: number;
  totalCount: number;
  failClusters: Array<{
    reason: string;
    count: number;
    sampleScenarioIds: string[];
  }>;
  minimalSeeds: string[];
}

// ============================================================
// Online Team Search Contracts (chaldea_teams.rs)
// ============================================================

export type TeamSearchMode = 'quest' | 'teamId' | 'author' | 'ranking' | 'mine' | 'voted';

export interface TeamSearchQuery {
  mode: TeamSearchMode;
  region?: ChaldeaRegion;
  questId?: number;
  phase?: number;
  enemyHash?: string | null;
  teamIdOrShare?: string;
  author?: string;
  offset?: number;
  limit?: number;
  accountSnapshot?: ProfileAccountSnapshot | null;
}

export interface DecodedTeamSlotSummary {
  slot?: number; // 0..5
  position?: number; // 0..5 (Rust DTO name)
  svtId: number | null;
  svtName?: string;
  svtIcon?: string | null;
  lv?: number | null;
  npLevel?: number | null;
  npLv?: number | null; // Rust DTO name
  skills?: [number | null, number | null, number | null];
  skillLvs?: number[]; // Rust DTO name
  ceId?: number | null;
  ceName?: string;
  ceIcon?: string | null;
  ceMlb?: boolean | null;
  ceLv?: number | null;
  isSupport?: boolean;
  isGrand?: boolean;
}

export interface TeamBoxDeficit {
  slot?: number;
  kind:
    | 'missing_servant'
    | 'np_level'
    | 'low_np'
    | 'low_level'
    | 'low_skill'
    | 'low_append'
    | 'skill_level'
    | 'missing_ce'
    | 'ce_not_mlb'
    | 'class_board'
    | 'missing_class_board'
    | 'missing_grand_board'
    | 'mystic_code'
    | 'missing_mc';
  label?: string;
  message?: string; // Rust DTO name
  targetId?: number;
  svtId?: number;
  ceId?: number;
  required?: number | string;
  owned?: number | string;
}

export interface DecodedTeamSummary {
  id: number | string;
  questId: number;
  phase: number;
  questName?: string;
  enemyHash?: string | null;
  author?: string;
  username?: string | null; // Rust DTO name
  userId?: number | string;
  createdAt?: string | number;
  up: number;
  down: number;
  mine?: boolean | number;
  voted?: boolean;
  mysticCodeId: number | null;
  mysticCodeName?: string;
  mysticCodeLevel?: number;
  turnCount: number;
  hasOrderChange: boolean;
  hasCrit: boolean;
  hasFaceCards?: boolean;
  boxDoable?: boolean;
  slots: DecodedTeamSlotSummary[];
  dataV2: string;
  notes?: string;
  similarQuest?: boolean;
  boxDeficits: TeamBoxDeficit[];
  shareData?: Record<string, unknown>;
  decodedShareJson?: Record<string, unknown>;
}

export interface TeamSearchResponse {
  offset: number;
  limit: number;
  total: number;
  cached: boolean;
  offline: boolean;
  similarQuestIds?: number[];
  teams: DecodedTeamSummary[];
}

export interface TeamUploadPayload {
  teamId?: number | string;
  questId: number;
  phase: number;
  enemyHash?: string | null;
  dataV2: string;
  uploadEligible: boolean;
  ineligibleReasons?: string[];
  notes?: string;
}

export interface TeamUploadResult {
  teamId: number | string;
  updated?: boolean;
}

// ============================================================
// Chaldea Account Sync Contracts (chaldea_account.rs)
// ============================================================

export interface ChaldeaAccountStatus {
  loggedIn: boolean;
  sessionExpired?: boolean;
  username?: string | null;
  userId?: number | string | null;
  email?: string | null;
  apiMirrorCn?: boolean;
  server?: 'cn' | 'global';
  expired?: boolean;
  lastSyncedAt?: string | null;
  lastBackupId?: number | null;
  hasBaseline?: boolean;
  baselineProfileIds?: string[];
}

export interface ChaldeaBackupMeta {
  id: string | number;
  createdAt: string | number;
  os?: string | null;
  appVer?: string | null;
  sizeBytes?: number | null;
  note?: string;
}

export interface ChaldeaPulledUserDataSummary {
  backupId?: string | number | null;
  source?: string;
  schemaVersion: number;
  baselinePath?: string;
  baselineSavedPath?: string | null;
  selectedUserIndex?: number;
  users: Array<{
    index?: number;
    id?: string;
    userKey?: string;
    name: string;
    region?: string;
    server?: string;
    servantCount: number;
    ceCount: number;
    itemCount: number;
    boardNodeCount?: number;
    classBoardCount?: number;
  }>;
  selectedUserKey?: string;
  snapshot?: Record<string, unknown>;
  partialPatch?: Record<string, unknown>;
  summary?: {
    items: number;
    servants: number;
    craftEssences: number;
    mysticCodes: number;
    classBoards: number;
    grandBoards: number;
  };
  mappedSnapshot?: {
    inventory: Array<{ itemId: string; name: string; quantity: number }>;
    servants: Array<{
      instanceId: string;
      servantId: number;
      name: string;
      level: number;
      ascension?: number;
      npLevel: number;
      skills: [number, number, number];
      appendSkills: [number, number, number, number, number];
      fouAtk?: number;
      fouHp?: number;
      bondLv?: number;
    }>;
    craftEssences: Array<{
      instanceId: string;
      ceId: number;
      name: string;
      level: number;
      mlb: boolean;
      count: number;
    }>;
    mysticCodes: Array<{
      mcId: number;
      name: string;
      level: number;
    }>;
    classBoards: Record<string, string[]>;
    grandClassBoards: Record<string, string[]>;
  };
  proprietaryKeysPreserved?: string[];
}

export interface ChaldeaPatchDiffEntry {
  category?: 'material' | 'servant' | 'ce' | 'mystic_code' | 'class_board' | 'grand_board';
  domain?: string; // Rust DTO name
  key: string;
  field?: string; // Rust DTO name
  label?: string;
  before: unknown;
  after: unknown;
}

export interface ChaldeaPatchPreview {
  supported?: boolean;
  baselineVersion?: number;
  schemaVersion?: number; // Rust DTO name
  unsupportedReason?: string;
  userKey?: string;
  userIndex?: number; // Rust DTO name
  userName?: string;
  materialUpdates?: number;
  servantUpdates?: number;
  ceUpdates?: number;
  mysticCodeUpdates?: number;
  boardNodeUpdates?: number;
  summary?: {
    itemsUpdated: number;
    servantsUpdated: number;
    cesUpdated: number;
    mysticCodesUpdated: number;
    boardsUpdated: number;
    totalChanges: number;
    preservedKeyCount: number;
  };
  preservedProprietaryKeys?: string[];
  preservedKeys?: string[]; // Rust DTO name
  entries?: ChaldeaPatchDiffEntry[];
  changes?: ChaldeaPatchDiffEntry[]; // Rust DTO name
  warnings?: string[];
}

export interface ChaldeaPushBackupResult {
  backupId: string | number;
  os?: string;
  osLabel?: string;
  createdAt: string;
  baseBackupId?: number | null;
  changesCount?: number;
  preservedKeyCount?: number;
}

export interface ChaldeaExportLocalResult {
  filename?: string;
  path?: string; // Rust DTO name
  outputPath?: string;
  jsonContent?: string;
  changesCount?: number;
  preservedKeyCount?: number;
}

export type BattleEditorViewMode = 'stage' | 'laplace' | 'classic';

export interface BuildBattleBundleArgs {
  region: string;
  formation: Formation;
  questRef: BattleQuestRef;
  customQuestPhase?: Record<string, unknown>;
}
