export type BackgroundUpdateProviderId =
  | 'chaldea_data'
  | 'automation_component'
  | 'avatar_vision'
  | 'models_dev'
  | 'ugc_collections'
  | 'ugc_skills'
  | 'wiki_localization'
  | 'navigation_ota';

export type BackgroundUpdateGroup = 'core' | 'extension';

export const BACKGROUND_UPDATE_PROVIDER_IDS: readonly BackgroundUpdateProviderId[] = [
  'chaldea_data',
  'automation_component',
  'avatar_vision',
  'models_dev',
  'ugc_collections',
  'ugc_skills',
  'wiki_localization',
  'navigation_ota',
] as const;

export const BACKGROUND_UPDATE_PROVIDER_GROUPS: Record<
  BackgroundUpdateProviderId,
  BackgroundUpdateGroup
> = {
  chaldea_data: 'core',
  automation_component: 'core',
  avatar_vision: 'core',
  models_dev: 'extension',
  ugc_collections: 'extension',
  ugc_skills: 'extension',
  wiki_localization: 'extension',
  navigation_ota: 'extension',
};

export type BackgroundUpdateItemStatus =
  | 'idle'
  | 'checking'
  | 'up_to_date'
  | 'available'
  | 'awaiting_confirm'
  | 'requires_review'
  | 'downloading'
  | 'completed'
  | 'error';

export type NetworkTransport = 'wifi' | 'cellular' | 'ethernet' | 'desktop' | 'unknown';

export type NetworkStatusSource = 'android_native' | 'desktop' | 'navigator' | 'fallback';

export interface NetworkMeteringInfo {
  online: boolean;
  metered: boolean;
  transport: NetworkTransport;
  source: NetworkStatusSource;
}

export interface BackgroundUpdatePreferences {
  autoDownloadOnUnmetered: boolean;
  confirmOnMetered: boolean;
}

export interface BackgroundUpdateCheckResult {
  hasUpdate: boolean;
  requiresManualReview?: boolean;
  summary?: string | null;
  currentVersion?: string | null;
  availableVersion?: string | null;
  itemCount?: number | null;
  estimatedBytes?: number | null;
  reviewReason?: string | null;
}

export interface BackgroundUpdateApplyResult {
  updated: boolean;
  summary?: string | null;
  currentVersion?: string | null;
  requiresRestart?: boolean;
}

export interface BackgroundUpdateProgressUpdate {
  /** Completion percentage in range [0, 100], or null/undefined if indeterminate. */
  progress?: number | null;
  detail?: string | null;
}

export interface BackgroundUpdateProvider {
  id: BackgroundUpdateProviderId;
  group: BackgroundUpdateGroup;
  /** Minimum interval (ms) between automatic background checks unless forced. */
  cooldownMs: number;
  check(context?: {
    force?: boolean;
    network?: NetworkMeteringInfo;
  }): Promise<BackgroundUpdateCheckResult>;
  apply(
    onProgress: (update: BackgroundUpdateProgressUpdate) => void,
    context?: { network?: NetworkMeteringInfo },
  ): Promise<BackgroundUpdateApplyResult>;
}

export interface BackgroundUpdateItemState {
  id: BackgroundUpdateProviderId;
  group: BackgroundUpdateGroup;
  status: BackgroundUpdateItemStatus;
  progress: number | null;
  progressDetail: string | null;
  summary: string | null;
  currentVersion: string | null;
  availableVersion: string | null;
  itemCount: number | null;
  estimatedBytes: number | null;
  requiresManualReview: boolean;
  reviewReason: string | null;
  requiresRestart?: boolean;
  lastCheckedAt: string | null;
  lastUpdatedAt: string | null;
  errorMessage: string | null;
}

export interface BackgroundUpdateSummary {
  visible: boolean;
  downloadingCount: number;
  averageProgress: number;
  pendingCount: number;
  reviewCount: number;
  errorCount: number;
  completedCount: number;
  totalBadgeCount: number;
  corePendingCount: number;
  extensionPendingCount: number;
  totalEstimatedBytes: number;
}
