import {
  sharedTelemetryStore,
  type TelemetryStore,
} from '../telemetry/telemetryStore';
import type { SupportLiquidityProfile } from '../telemetry/types';
import { AccountMemoryStore } from './accountMemory';
import { AccountSnapshotStore } from './accountSnapshot';
import { registerAccountAndMemoryTools } from './accountTools';
import { FgaaAiOrchestrator } from './agentOrchestrator';
import type { AiPersistenceAdapter } from './aiPersistence';
import {
  DEFAULT_BATTLE_DATASET,
  registerBattleGenerationAndTuningTools,
  type BattleToolDataset,
} from './battleGenerationAndTuning';
import type { ChaldeaDataProvider } from './chaldeaDataAdapter';
import {
  DailyAutomationManager,
  registerDailyAutomationTools,
} from './dailyAutomationManager';
import { registerNavigationAuthoringTools } from './navigationAuthoringTools';
import { ExternalMcpGateway } from './externalMcpBridge';
import { IncidentRecorder } from './incidentRecorder';
import {
  HostInteractionManager,
  registerInteractionTools,
  type DeviceCapabilityContext,
} from './interactionTools';
import { LongTermPlanStore } from './longTermPlanner';
import {
  registerPlannerTools,
  type PlannerDataset,
  type PlannerDatasetProvider,
  type SchedulePolicyAdapter,
} from './plannerTools';
import { SandboxWorkspaceManager } from './sandboxWorkspace';
import {
  registerRecoveryAndTraceTools,
  SmartRecoveryController,
  type RecordingGameController,
} from './smartRecoveryController';
import { ResumableJobScheduler } from './taskScheduler';
import type { ProfileScope } from './types';
import { registerVerifyBattleTools } from './verifyBattleTools';
import { registerWebTools, type WebToolsHostBridge } from './webTools';
import { registerWikiFilterTools, type WikiIndexProvider } from './wikiFilterTools';

export interface FgaaAiRuntimeBundle {
  orchestrator: FgaaAiOrchestrator;
  memoryStore: AccountMemoryStore;
  snapshotStore: AccountSnapshotStore;
  planStore: LongTermPlanStore;
  dailyManager: DailyAutomationManager;
  incidentRecorder: IncidentRecorder;
  recoveryController: SmartRecoveryController;
  sandboxManager: SandboxWorkspaceManager;
  interactionManager: HostInteractionManager;
  scheduler: ResumableJobScheduler;
  mcpGateway: ExternalMcpGateway;
  discoveryIntegrity: ReturnType<FgaaAiOrchestrator['registry']['validateDiscoveryIntegrity']>;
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
  plannerDatasetProvider?: PlannerDatasetProvider;
  chaldeaProvider?: ChaldeaDataProvider;
  wikiIndexProvider?: WikiIndexProvider;
  allowTestDatasetFallback?: boolean;
  gameController?: RecordingGameController;
  scheduleAdapter?: SchedulePolicyAdapter;
  artifacts?: ArtifactStore;
  taskCenter?: LongTaskCenter;
  planStore?: LongTermPlanStore;
  sandboxManager?: SandboxWorkspaceManager;
  incidentRecorder?: IncidentRecorder;
  interactionManager?: HostInteractionManager;
  persistence?: AiPersistenceAdapter | null;
  getDeviceCapabilities?: (scope: ProfileScope) => DeviceCapabilityContext;
  webToolsBridge?: WebToolsHostBridge;
  isWebOnline?: () => boolean;
  includeBingInAuto?: () => boolean;
  isBrowserForegroundAvailable?: () => boolean;
  telemetryStore?: Pick<TelemetryStore, 'getRuns' | 'getLiquidityProfile'>;
  liquidityProfileProvider?: () => SupportLiquidityProfile | null;
}): FgaaAiRuntimeBundle {
  const orchestrator = new FgaaAiOrchestrator({
    artifacts: options?.artifacts,
    taskCenter: options?.taskCenter,
  });
  if (options?.persistence) {
    orchestrator.taskCenter.attachPersistence(options.persistence);
  }
  const memoryStore = new AccountMemoryStore();
  const snapshotStore = new AccountSnapshotStore();
  const planStore = options?.planStore ?? new LongTermPlanStore();
  const telemetryStore = options?.telemetryStore ?? sharedTelemetryStore;
  const dailyManager = new DailyAutomationManager({ telemetryStore });
  dailyManager.registerMappedRoutes();
  if (options?.plannerDataset) {
    for (const region of ['CN', 'JP', 'NA', 'TW', 'KR'] as const) {
      dailyManager.registerRoutesFromPlannerDataset(options.plannerDataset, region);
    }
  }
  const incidentRecorder = options?.incidentRecorder ?? new IncidentRecorder();
  const recoveryController = new SmartRecoveryController(
    options?.gameController ?? NOOP_GAME_CONTROLLER,
    incidentRecorder,
  );
  const sandboxManager = options?.sandboxManager ?? new SandboxWorkspaceManager();
  const interactionManager =
    options?.interactionManager ??
    new HostInteractionManager({ persistence: options?.persistence ?? null });
  const scheduler = new ResumableJobScheduler(orchestrator.taskCenter);

  registerVerifyBattleTools(orchestrator.registry, { snapshotStore });
  registerAccountAndMemoryTools(orchestrator.registry, { memoryStore, snapshotStore });
  registerInteractionTools(orchestrator.registry, {
    interactionManager,
    getDeviceCapabilities: options?.getDeviceCapabilities,
  });
  registerBattleGenerationAndTuningTools(orchestrator.registry, {
    snapshotStore,
    dataset: options?.battleDataset ?? DEFAULT_BATTLE_DATASET,
    chaldeaProvider: options?.chaldeaProvider,
    allowTestDatasetFallback: options?.allowTestDatasetFallback,
  });
  registerWikiFilterTools(orchestrator.registry, {
    wikiIndexProvider: options?.wikiIndexProvider,
    snapshotStore,
  });
  registerPlannerTools(orchestrator.registry, {
    snapshotStore,
    planStore,
    dataset: options?.plannerDataset ?? {
      events: [],
      permanentQuests: [],
      dataVersion: '2026.12',
    },
    plannerDatasetProvider: options?.plannerDatasetProvider,
    scheduleAdapter: options?.scheduleAdapter,
    chaldeaProvider: options?.chaldeaProvider,
    telemetryStore,
    liquidityProfileProvider: options?.liquidityProfileProvider,
  });
  registerDailyAutomationTools(orchestrator.registry, dailyManager);
  registerNavigationAuthoringTools(orchestrator.registry);
  registerRecoveryAndTraceTools(orchestrator.registry, recoveryController);
  registerWebTools(orchestrator.registry, {
    bridge: options?.webToolsBridge,
    isOnline: options?.isWebOnline,
    includeBingInAuto: options?.includeBingInAuto,
    isForegroundAvailable: options?.isBrowserForegroundAvailable,
  });

  const defaultChatGranted = orchestrator.registry.deriveDefaultGrantedTools('chat');
  const discoveryIntegrity = orchestrator.registry.validateDiscoveryIntegrity({
    skills: orchestrator.catalog.listAllPackages(),
    grantedTools: defaultChatGranted,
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
    interactionManager,
    scheduler,
    mcpGateway,
    discoveryIntegrity,
  };
}
