import { AccountMemoryStore } from './accountMemory';
import { AccountSnapshotStore } from './accountSnapshot';
import { registerAccountAndMemoryTools } from './accountTools';
import { FgaaAiOrchestrator } from './agentOrchestrator';
import {
  DEFAULT_BATTLE_DATASET,
  registerBattleGenerationAndTuningTools,
  type BattleToolDataset,
} from './battleGenerationAndTuning';
import {
  DailyAutomationManager,
  registerDailyAutomationTools,
} from './dailyAutomationManager';
import { ExternalMcpGateway } from './externalMcpBridge';
import { IncidentRecorder } from './incidentRecorder';
import { LongTermPlanStore } from './longTermPlanner';
import { registerPlannerTools, type PlannerDataset, type SchedulePolicyAdapter } from './plannerTools';
import { SandboxWorkspaceManager } from './sandboxWorkspace';
import {
  registerRecoveryAndTraceTools,
  SmartRecoveryController,
  type RecordingGameController,
} from './smartRecoveryController';
import { registerVerifyBattleTools } from './verifyBattleTools';
import { registerWebTools, type WebToolsHostBridge } from './webTools';

export interface FgaaAiRuntimeBundle {
  orchestrator: FgaaAiOrchestrator;
  memoryStore: AccountMemoryStore;
  snapshotStore: AccountSnapshotStore;
  planStore: LongTermPlanStore;
  dailyManager: DailyAutomationManager;
  incidentRecorder: IncidentRecorder;
  recoveryController: SmartRecoveryController;
  sandboxManager: SandboxWorkspaceManager;
  mcpGateway: ExternalMcpGateway;
}

const NOOP_GAME_CONTROLLER: RecordingGameController = {
  captureCurrentFrame: () => ({
    connectionGeneration: 0,
    displayId: -1,
    orientation: 'landscape',
    gamePackage: '',
    screenLocked: true,
    frameFresh: false,
    gameWindowOnlyConfirmed: false,
    currentPage: 'disconnected',
    targets: [],
    frameSignature: 'none',
  }),
  clickTarget: () => ({ status: 'not_executed', observedPageAfter: 'disconnected' }),
  acquireExclusiveControl: () => false,
  releaseExclusiveControl: () => {},
};

/**
 * Single shared factory assembling all AI-1..AI-7 capabilities onto one Pi orchestrator,
 * one tool registry, one artifact store, and one authorization boundary.
 */
import type { ArtifactStore } from './artifactStore';
import type { LongTaskCenter } from './longTaskCenter';

export function createFgaaAiRuntime(options?: {
  battleDataset?: BattleToolDataset;
  plannerDataset?: PlannerDataset;
  gameController?: RecordingGameController;
  scheduleAdapter?: SchedulePolicyAdapter;
  artifacts?: ArtifactStore;
  taskCenter?: LongTaskCenter;
  planStore?: LongTermPlanStore;
  incidentRecorder?: IncidentRecorder;
  webToolsBridge?: WebToolsHostBridge;
  isWebOnline?: () => boolean;
  includeBingInAuto?: () => boolean;
  isBrowserForegroundAvailable?: () => boolean;
}): FgaaAiRuntimeBundle {
  const orchestrator = new FgaaAiOrchestrator({
    artifacts: options?.artifacts,
    taskCenter: options?.taskCenter,
  });
  const memoryStore = new AccountMemoryStore();
  const snapshotStore = new AccountSnapshotStore();
  const planStore = options?.planStore ?? new LongTermPlanStore();
  const dailyManager = new DailyAutomationManager();
  const incidentRecorder = options?.incidentRecorder ?? new IncidentRecorder();
  const recoveryController = new SmartRecoveryController(
    options?.gameController ?? NOOP_GAME_CONTROLLER,
    incidentRecorder,
  );
  const sandboxManager = new SandboxWorkspaceManager();

  registerVerifyBattleTools(orchestrator.registry);
  registerAccountAndMemoryTools(orchestrator.registry, { memoryStore, snapshotStore });
  registerBattleGenerationAndTuningTools(orchestrator.registry, {
    snapshotStore,
    dataset: options?.battleDataset ?? DEFAULT_BATTLE_DATASET,
  });
  registerPlannerTools(orchestrator.registry, {
    snapshotStore,
    planStore,
    dataset: options?.plannerDataset ?? {
      events: [],
      permanentQuests: [],
      dataVersion: '2026.12',
    },
    scheduleAdapter: options?.scheduleAdapter,
  });
  registerDailyAutomationTools(orchestrator.registry, dailyManager);
  registerRecoveryAndTraceTools(orchestrator.registry, recoveryController);
  registerWebTools(orchestrator.registry, {
    bridge: options?.webToolsBridge,
    isOnline: options?.isWebOnline,
    includeBingInAuto: options?.includeBingInAuto,
    isForegroundAvailable: options?.isBrowserForegroundAvailable,
  });

  const mcpGateway = new ExternalMcpGateway({
    registry: orchestrator.registry,
    catalog: orchestrator.catalog,
    artifacts: orchestrator.artifacts,
  });

  return {
    orchestrator,
    memoryStore,
    snapshotStore,
    planStore,
    dailyManager,
    incidentRecorder,
    recoveryController,
    sandboxManager,
    mcpGateway,
  };
}
