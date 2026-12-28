import { create } from 'zustand';
import {
  fetchWebViewReclaimStatus,
  setWebViewReclaimBlocked,
  type AndroidBridgeRuntime,
} from './androidRuntimeBridge';
import {
  decodeWebViewReclaimStatus,
  type WebViewReclaimStatusViewModel,
} from './androidRuntimeDiagnostics';

export interface WebViewReclaimGuardInput {
  battleDirty: boolean;
  hasRecoveryDraft: boolean;
  assistantStreaming: boolean;
  editorBlockReasons?: readonly string[];
}

export interface WebViewReclaimGuardDecision {
  blocked: boolean;
  reason: string;
}

/**
 * Evaluates whether Android long-farming WebView reclaim must be temporarily blocked to
 * protect unsaved frontend state (dirty battle/formation/settings editors, recovery draft,
 * or active AI response streaming).
 *
 * Returns `blocked: false` as soon as all editors are clean/saved and AI streaming is idle.
 */
export function evaluateWebViewReclaimGuard(
  input: WebViewReclaimGuardInput,
): WebViewReclaimGuardDecision {
  const reasons: string[] = [];
  if (input.battleDirty) reasons.push('battle_editor_dirty');
  if (input.hasRecoveryDraft) reasons.push('battle_recovery_draft');
  if (input.assistantStreaming) reasons.push('ai_streaming');
  if (input.editorBlockReasons) {
    for (const raw of input.editorBlockReasons) {
      const normalized = raw.trim();
      if (normalized && !reasons.includes(normalized)) {
        reasons.push(normalized);
      }
    }
  }
  return {
    blocked: reasons.length > 0,
    reason: reasons.join(','),
  };
}

/**
 * Decides whether startup onboarding / welcome overlays should be suppressed during reload
 * so restoring a reclaimed WebView (or reconnecting to an active battle) never interrupts
 * live run controls.
 */
export function shouldSuppressStartupPrompts(options: {
  anyInstanceRunning: boolean;
  restoredFromReclaim: boolean;
}): boolean {
  return Boolean(options.anyInstanceRunning || options.restoredFromReclaim);
}

/**
 * Decides whether one-shot launch side effects (`autoClearLogsOnLaunch`, `autoRunOnLaunch`)
 * should be skipped because a native battle is already active or the WebView just reloaded
 * after reclaim.
 */
export function shouldSkipAutoLaunchSideEffects(options: {
  anyBackendInstanceRunning: boolean;
  restoredFromReclaim: boolean;
}): boolean {
  return Boolean(options.anyBackendInstanceRunning || options.restoredFromReclaim);
}

export interface WebViewReclaimRestoreState {
  restoredFromReclaim: boolean;
  hydrated: boolean;
  status: WebViewReclaimStatusViewModel | null;
  markHydrated: (restoredFromReclaim: boolean, status?: WebViewReclaimStatusViewModel | null) => void;
  resetForTests: () => void;
}

let inFlightReclaimHydration: Promise<WebViewReclaimStatusViewModel> | null = null;

export const useAndroidWebViewReclaimRestoreStore = create<WebViewReclaimRestoreState>((set) => ({
  restoredFromReclaim: false,
  hydrated: false,
  status: null,
  markHydrated: (restoredFromReclaim, status = null) =>
    set({
      restoredFromReclaim: Boolean(restoredFromReclaim),
      hydrated: true,
      status,
    }),
  resetForTests: () => {
    inFlightReclaimHydration = null;
    set({ restoredFromReclaim: false, hydrated: false, status: null });
  },
}));

/**
 * Deduplicated, single-flight startup hydration of Android WebView reclaim status.
 * Shared by `ProductShell` and `App` so `App`'s `initializeApp()` can safely await
 * `restoredFromReclaim` before deciding `autoClearLogsOnLaunch` / `autoRunOnLaunch`
 * without issuing duplicate IPC calls or racing parent mount effects.
 */
export function hydrateWebViewReclaimStatus(
  runtime?: AndroidBridgeRuntime,
): Promise<WebViewReclaimStatusViewModel> {
  const current = useAndroidWebViewReclaimRestoreStore.getState();
  if (current.hydrated) {
    return Promise.resolve(current.status ?? decodeWebViewReclaimStatus(null));
  }
  if (inFlightReclaimHydration) {
    return inFlightReclaimHydration;
  }

  const run = fetchWebViewReclaimStatus(runtime)
    .then((status) => {
      useAndroidWebViewReclaimRestoreStore
        .getState()
        .markHydrated(status.restoredFromReclaim, status);
      return status;
    })
    .catch(() => {
      const fallback = decodeWebViewReclaimStatus(null);
      useAndroidWebViewReclaimRestoreStore.getState().markHydrated(false, fallback);
      return fallback;
    })
    .finally(() => {
      if (inFlightReclaimHydration === run) {
        inFlightReclaimHydration = null;
      }
    });

  inFlightReclaimHydration = run;
  return run;
}

export interface WebViewReclaimGuardReporterOptions {
  send?: (blocked: boolean, reason: string) => Promise<unknown>;
  runtime?: AndroidBridgeRuntime;
}

/**
 * Single-flight, deduplicating reporter that forwards frontend reclaim-guard transitions to
 * native (`fgaa_android_set_webview_reclaim_blocked`).
 *
 * - Never sends duplicate IPC calls when `(blocked, reason)` has not changed.
 * - If state changes while a previous call is in flight, immediately flushes the latest state
 *   once the in-flight promise settles so native never remains stale.
 * - Swallows transport errors gracefully (e.g. older builds or mocked test environments) and
 *   marks state unsent so the next sync retries cleanly.
 */
export class WebViewReclaimGuardReporter {
  private desired: WebViewReclaimGuardDecision | null = null;
  private sentKey: string | null = null;
  private sending = false;
  private stopped = false;
  private idleWaiters: Array<() => void> = [];
  private readonly sendFn: (blocked: boolean, reason: string) => Promise<unknown>;

  constructor(options: WebViewReclaimGuardReporterOptions = {}) {
    this.sendFn =
      options.send ??
      ((blocked, reason) =>
        setWebViewReclaimBlocked(blocked, reason || undefined, options.runtime));
  }

  private decisionKey(decision: WebViewReclaimGuardDecision): string {
    return `${decision.blocked ? '1' : '0'}:${decision.reason}`;
  }

  sync(decision: WebViewReclaimGuardDecision): void {
    if (this.stopped) return;
    this.desired = decision;
    const key = this.decisionKey(decision);
    if (!this.sending && key !== this.sentKey) {
      void this.drain();
    }
  }

  stop(): void {
    this.stopped = true;
    this.resolveIdleWaiters();
  }

  whenIdle(): Promise<void> {
    if (
      this.stopped ||
      (!this.sending && (!this.desired || this.decisionKey(this.desired) === this.sentKey))
    ) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  private resolveIdleWaiters(): void {
    if (this.idleWaiters.length === 0) return;
    const waiters = this.idleWaiters.splice(0, this.idleWaiters.length);
    for (const resolve of waiters) {
      resolve();
    }
  }

  private async drain(): Promise<void> {
    if (this.sending || this.stopped) return;
    this.sending = true;
    try {
      while (!this.stopped && this.desired) {
        const snapshot = this.desired;
        const snapshotKey = this.decisionKey(snapshot);
        if (snapshotKey === this.sentKey) break;
        try {
          await this.sendFn(snapshot.blocked, snapshot.reason);
          if (this.stopped) return;
          this.sentKey = snapshotKey;
        } catch {
          // Leave sentKey unchanged so a later state change or visibility flush retries cleanly.
          // If a newer state arrived while this call failed, try that newer state once before exiting.
          if (this.desired && this.decisionKey(this.desired) !== snapshotKey) {
            continue;
          }
          break;
        }
      }
    } finally {
      this.sending = false;
      this.resolveIdleWaiters();
    }
  }
}
