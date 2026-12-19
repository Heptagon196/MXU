export type AiRegion = 'CN' | 'JP' | 'NA' | 'TW' | 'KR';

export type AiSessionScope = 'chat' | 'recovery' | 'mcp';

export type ArtifactType =
  | 'Constraints'
  | 'AccountSnapshot'
  | 'QuestRef'
  | 'SourceEvidence'
  | 'BattleDraft'
  | 'ScenarioSet'
  | 'ValidationReport'
  | 'FarmPlan'
  | 'TaskDraft'
  | 'RunEvidence';

export interface AiModelSelection {
  providerId: string;
  model: string;
}

export interface AiProviderConfig {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  models: string[];
  allowAccountSummary: boolean;
  supportsTools: boolean | null;
  supportsVision: boolean | null;
  contextWindowTokens?: number | null;
  hasApiKey: boolean;
  apiKeyHint: string | null;
}

export interface AiHostConfig {
  version: number;
  enabled: boolean;
  providers: AiProviderConfig[];
  plannerModel: AiModelSelection | null;
  executorModel: AiModelSelection | null;
  maxToolRounds: number;
  maxSimulationsPerRequest: number;
  autoCompactionEnabled?: boolean;
  defaultContextWindowTokens?: number;
  enableExternalMcp: boolean;
}

export interface AiRuntimeCapabilities {
  platform: string;
  piCoreVersion: string;
  credentialBackend: string;
  foregroundPiReady: boolean;
  backgroundHeadlessPiReady: boolean;
  backgroundStatusReason: string;
  hostProxyTransport: boolean;
}

export interface AiConnectionTestResult {
  ok: boolean;
  statusCode: number;
  durationMs: number;
  supportsTools: boolean | null;
  modelEcho: string | null;
  errorCode: string | null;
  message: string;
}

export interface AiUsageBucket {
  requests: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  unknownUsageRequests: number;
  totalDurationMs: number;
}

export interface AiUsageAccumulator {
  total: AiUsageBucket;
  byProvider: Record<string, AiUsageBucket>;
}

export interface ProfileScope {
  profileId: string;
  region: AiRegion;
}

export interface ArtifactDependency {
  refId: string;
  version: number;
}

export interface ArtifactRef {
  refId: string;
  type: ArtifactType;
  version: number;
  profileId: string;
  region: AiRegion;
  summary: string;
  createdAt: string;
  updatedAt: string;
  stale: boolean;
  staleReason?: string;
  dependencies: ArtifactDependency[];
}

export interface ArtifactRecord<T = unknown> extends ArtifactRef {
  data: T;
  source: string;
}

export type LongTaskStatus =
  | 'queued'
  | 'running'
  | 'awaiting_confirmation'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface ProgressEvent {
  taskId: string;
  stepId: string;
  attempt: number;
  seq: number;
  timestamp: string;
  skillId?: string;
  stageLabel: string;
  status: LongTaskStatus;
  unit?: string;
  completed?: number;
  total?: number;
  estimatedPosition?: number;
  summary?: string;
  artifactRefs?: string[];
  visualPayload?: Record<string, unknown>;
}

export interface SkillStageState {
  stepId: string;
  skillId: string;
  title: string;
  status: LongTaskStatus;
  summary: string;
  unit?: string;
  completed?: number;
  total?: number;
  estimatedPosition?: number;
  artifactRefs: string[];
  visualPayload?: Record<string, unknown>;
  updatedAt: string;
}

export interface SkillProgressCardModel {
  taskId: string;
  title: string;
  status: LongTaskStatus;
  activeStepId: string | null;
  stages: SkillStageState[];
  finalSummary?: string;
  errorMessage?: string;
  expanded: boolean;
  updatedAt: string;
}

export interface LongTaskCheckpoint {
  taskId: string;
  profileId: string;
  region: AiRegion;
  scope: AiSessionScope;
  inputVersions: Record<string, number>;
  lastStepId: string | null;
  lastSeq: number;
  savedAt: string;
  authorizationExpiresAt?: string;
  stateSnapshot: Record<string, unknown>;
}

export interface LongTaskRecord {
  taskId: string;
  title: string;
  profileId: string;
  region: AiRegion;
  scope: AiSessionScope;
  status: LongTaskStatus;
  currentStep: string;
  modelLabel: string;
  activeSkills: string[];
  dataScopeSummary: string;
  startedAt: string;
  updatedAt: string;
  elapsedMs: number;
  completed?: number;
  total?: number;
  unit?: string;
  stageOutcomes: string[];
  candidateRefs: string[];
  progressCard: SkillProgressCardModel;
  checkpoint?: LongTaskCheckpoint;
}

export interface AiRequestAuditEntry {
  requestId: string;
  providerId: string;
  model: string;
  role: 'planner' | 'executor' | 'single';
  timestamp: string;
  messageCount: number;
  toolNames: string[];
  includedAccountSummary: boolean;
  includedImages: boolean;
  estimatedInputTokens: number;
  promptTokens: number | null;
  completionTokens: number | null;
  durationMs: number;
  status: 'ok' | 'error' | 'cancelled';
  errorMessage?: string;
}

export interface SandboxMetrics {
  minDamage?: number;
  minNpAfterWave?: number[];
  skillClicks?: number;
  turns?: number;
  unverifiedItems: string[];
}

export interface SandboxPatchOperation {
  opId: string;
  path: string;
  label: string;
  category: 'member' | 'skill' | 'card' | 'condition' | 'plan' | 'support';
  before: unknown;
  after: unknown;
  dependsOn?: string[];
}

export interface SandboxCandidate<T = Record<string, unknown>> {
  candidateId: string;
  label: string;
  createdAt: string;
  draft: T;
  operations: SandboxPatchOperation[];
  metrics: SandboxMetrics;
  sourceNote?: string;
}

export interface SandboxHistoryEntry<T = Record<string, unknown>> {
  version: number;
  savedAt: string;
  note: string;
  snapshot: T;
}

export interface SandboxWorkspace<T = Record<string, unknown>> {
  workspaceId: string;
  profileId: string;
  region: AiRegion;
  targetId: string;
  baselineVersion: string;
  baseline: T;
  baselineMetrics: SandboxMetrics;
  candidates: SandboxCandidate<T>[];
  history: SandboxHistoryEntry<T>[];
}

export const DEFAULT_AI_HOST_CONFIG: AiHostConfig = {
  version: 1,
  enabled: false,
  providers: [],
  plannerModel: null,
  executorModel: null,
  maxToolRounds: 12,
  maxSimulationsPerRequest: 320,
  autoCompactionEnabled: true,
  defaultContextWindowTokens: 16384,
  enableExternalMcp: false,
};
