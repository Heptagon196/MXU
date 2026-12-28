export interface MemoryTrimContext {
  reason: 'hidden' | 'android_trim' | 'battle_running';
  android: boolean;
  battleRunning: boolean;
}

type MemoryTrimHandler = (ctx: MemoryTrimContext) => void;
type ActiveStreamProbe = () => boolean;
type ReclaimGuardListener = () => void;

const trimHandlers = new Set<MemoryTrimHandler>();
const activeStreamProbes = new Set<ActiveStreamProbe>();
const reclaimBlockReasons = new Map<string, string>();
const reclaimGuardListeners = new Set<ReclaimGuardListener>();

export function notifyReclaimGuardChange(): void {
  for (const listener of [...reclaimGuardListeners]) {
    try {
      listener();
    } catch {
      // Ignore listener failures.
    }
  }
}

export function subscribeReclaimGuardChange(listener: ReclaimGuardListener): () => void {
  reclaimGuardListeners.add(listener);
  return () => {
    reclaimGuardListeners.delete(listener);
  };
}

/**
 * Registers or clears a named dirty-editor / unsaved-draft block token for Android WebView reclaim.
 * Always clear (`blocked = false`) on save, discard, or component unmount.
 */
export function setWebViewReclaimBlockToken(
  tokenId: string,
  blocked: boolean,
  reason = tokenId,
): void {
  const prevReason = reclaimBlockReasons.get(tokenId);
  if (blocked) {
    const normalized = reason.trim() || tokenId;
    if (prevReason === normalized) return;
    reclaimBlockReasons.set(tokenId, normalized);
    notifyReclaimGuardChange();
  } else if (reclaimBlockReasons.delete(tokenId)) {
    notifyReclaimGuardChange();
  }
}

export function getActiveWebViewReclaimBlockReasons(): string[] {
  return [...reclaimBlockReasons.values()];
}

export function clearWebViewReclaimBlockTokensForTests(): void {
  reclaimBlockReasons.clear();
}

/**
 * Registers a lazy memory-trim callback without creating eager import edges
 * from ProductShell into heavy feature chunks (e.g. AI stores).
 */
export function registerMemoryTrimHandler(handler: MemoryTrimHandler): () => void {
  trimHandlers.add(handler);
  return () => {
    trimHandlers.delete(handler);
  };
}

/**
 * Registers a probe indicating whether an in-memory AI stream is currently active
 * so background tab trimming and Android WebView reclaim avoid interrupting live streaming UI state.
 */
export function registerActiveAiStreamProbe(probe: ActiveStreamProbe): () => void {
  activeStreamProbes.add(probe);
  notifyReclaimGuardChange();
  return () => {
    activeStreamProbes.delete(probe);
    notifyReclaimGuardChange();
  };
}

export function hasActiveAiStreams(): boolean {
  for (const probe of activeStreamProbes) {
    try {
      if (probe()) return true;
    } catch {
      // Ignore probe failures.
    }
  }
  return false;
}

export function triggerMemoryTrim(ctx: MemoryTrimContext): void {
  for (const handler of [...trimHandlers]) {
    try {
      handler(ctx);
    } catch {
      // Never allow one cache trimmer to prevent other trims from running.
    }
  }
}
