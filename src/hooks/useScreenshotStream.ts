import { useEffect } from 'react';
import { maaService } from '@/services/maaService';
import { generateId } from '@/stores/helpers';
import { loggers } from '@/utils/logger';
import {
  isPageVisible,
  subscribeHostVisibilityChange,
  type VisibilityDocumentLike,
} from '@/utils/visibilityPolling';

// The backend expires subscribers after 30s, even at a 30s frame interval.
const RENEW_INTERVAL_MS = 10_000;

export interface ScreenshotTimerHost {
  setTimeout: (handler: () => void, timeout: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (id: ReturnType<typeof setTimeout>) => void;
  now?: () => number;
}

const defaultTimerHost: ScreenshotTimerHost = {
  setTimeout: (handler, timeout) => setTimeout(handler, timeout),
  clearTimeout: (id) => clearTimeout(id),
  now: () => Date.now(),
};

export interface VisibilityAwareSubscriptionOptions {
  instanceId: string;
  intervalMs: number;
  subscribe: (instanceId: string, subscriberId: string, intervalMs: number) => Promise<void>;
  unsubscribe: (instanceId: string, subscriberId: string) => Promise<void>;
  createSubscriberId?: () => string;
  onSubscribeError?: (error: unknown) => void;
  renewIntervalMs?: number;
  doc?: VisibilityDocumentLike;
  timers?: ScreenshotTimerHost;
}

/**
 * Manages a screenshot subscription lease gated on `document.visibilityState === 'visible'`.
 * Unsubscribes immediately on `visibilitychange -> hidden` and re-subscribes on `visible`.
 */
export function startVisibilityAwareScreenshotSubscription(
  options: VisibilityAwareSubscriptionOptions,
): () => void {
  const {
    instanceId,
    intervalMs,
    subscribe,
    unsubscribe,
    createSubscriberId = generateId,
    onSubscribeError,
    renewIntervalMs = RENEW_INTERVAL_MS,
    timers = defaultTimerHost,
  } = options;
  const doc: VisibilityDocumentLike | undefined =
    options.doc ?? (typeof document !== 'undefined' ? document : undefined);

  let disposed = false;
  let currentSession: {
    active: boolean;
    subscriberId: string;
    timer: ReturnType<typeof setTimeout> | undefined;
    pending: Promise<void>;
  } | null = null;

  const stopSession = () => {
    const session = currentSession;
    if (!session) return;
    currentSession = null;
    session.active = false;
    if (session.timer !== undefined) {
      timers.clearTimeout(session.timer);
      session.timer = undefined;
    }
    void session.pending
      .then(() => unsubscribe(instanceId, session.subscriberId))
      .catch(() => {});
  };

  const startSession = () => {
    if (disposed || currentSession || !isPageVisible(doc)) return;
    // A late unsubscribe from a previous connection or another window must
    // release only its own lease. Renewal reuses this ID.
    const subscriberId = createSubscriberId();
    const session = {
      active: true,
      subscriberId,
      timer: undefined as ReturnType<typeof setTimeout> | undefined,
      pending: Promise.resolve(),
    };
    currentSession = session;

    const renew = () => {
      if (disposed || !session.active) return;
      if (!isPageVisible(doc)) {
        stopSession();
        return;
      }
      session.pending = subscribe(instanceId, subscriberId, intervalMs).catch((error) => {
        onSubscribeError?.(error);
      });
      void session.pending.then(() => {
        if (!disposed && session.active && isPageVisible(doc)) {
          session.timer = timers.setTimeout(renew, renewIntervalMs);
        }
      });
    };

    renew();
  };

  const handleVisibilityChange = () => {
    if (disposed) return;
    if (isPageVisible(doc)) {
      startSession();
    } else {
      stopSession();
    }
  };

  doc?.addEventListener('visibilitychange', handleVisibilityChange);
  const unsubscribeHostVisibility =
    options.doc === undefined || (typeof document !== 'undefined' && doc === document)
      ? subscribeHostVisibilityChange(handleVisibilityChange)
      : null;
  if (isPageVisible(doc)) {
    startSession();
  }

  return () => {
    if (disposed) return;
    disposed = true;
    doc?.removeEventListener('visibilitychange', handleVisibilityChange);
    unsubscribeHostVisibility?.();
    stopSession();
  };
}

export interface VisibilityAwareFrameLoopOptions {
  intervalMs: number;
  captureFrame: () => Promise<Blob | null>;
  onFrame: (frame: Blob) => void;
  onError?: (error: unknown, consecutiveFailures: number) => void;
  doc?: VisibilityDocumentLike;
  timers?: ScreenshotTimerHost;
}

/**
 * Polls cached screenshots only while `document.visibilityState === 'visible'`.
 * Pauses immediately on `hidden` and resumes immediately on `visible`.
 */
export function startVisibilityAwareScreenshotLoop(
  options: VisibilityAwareFrameLoopOptions,
): () => void {
  const {
    intervalMs,
    captureFrame,
    onFrame,
    onError,
    timers = defaultTimerHost,
  } = options;
  const doc: VisibilityDocumentLike | undefined =
    options.doc ?? (typeof document !== 'undefined' ? document : undefined);
  const now = timers.now ?? (() => Date.now());

  let disposed = false;
  let currentLoop: {
    active: boolean;
    timer: ReturnType<typeof setTimeout> | undefined;
  } | null = null;

  const stopLoop = () => {
    const loop = currentLoop;
    if (!loop) return;
    currentLoop = null;
    loop.active = false;
    if (loop.timer !== undefined) {
      timers.clearTimeout(loop.timer);
      loop.timer = undefined;
    }
  };

  const startLoop = () => {
    if (disposed || currentLoop || !isPageVisible(doc)) return;
    const loop = {
      active: true,
      timer: undefined as ReturnType<typeof setTimeout> | undefined,
    };
    currentLoop = loop;
    let failures = 0;

    const readFrame = async () => {
      if (disposed || !loop.active) return;
      if (!isPageVisible(doc)) {
        stopLoop();
        return;
      }
      const started = now();
      try {
        const frame = await captureFrame();
        if (!disposed && loop.active && isPageVisible(doc) && frame) {
          failures = 0;
          onFrame(frame);
        }
      } catch (error) {
        if (!disposed && loop.active && isPageVisible(doc)) {
          onError?.(error, ++failures);
        }
      }
      if (!disposed && loop.active) {
        if (!isPageVisible(doc)) {
          stopLoop();
          return;
        }
        loop.timer = timers.setTimeout(
          () => {
            void readFrame();
          },
          Math.max(0, intervalMs - (now() - started)),
        );
      }
    };

    void readFrame();
  };

  const handleVisibilityChange = () => {
    if (disposed) return;
    if (isPageVisible(doc)) {
      startLoop();
    } else {
      stopLoop();
    }
  };

  doc?.addEventListener('visibilitychange', handleVisibilityChange);
  const unsubscribeHostVisibility =
    options.doc === undefined || (typeof document !== 'undefined' && doc === document)
      ? subscribeHostVisibilityChange(handleVisibilityChange)
      : null;
  if (isPageVisible(doc)) {
    startLoop();
  }

  return () => {
    if (disposed) return;
    disposed = true;
    doc?.removeEventListener('visibilitychange', handleVisibilityChange);
    unsubscribeHostVisibility?.();
    stopLoop();
  };
}

export function useScreenshotStream(
  instanceId: string,
  enabled: boolean,
  intervalMs: number,
  captureFrame: () => Promise<Blob | null>,
  onFrame: (frame: Blob) => void,
  onError?: (error: unknown, consecutiveFailures: number) => void,
) {
  useEffect(() => {
    if (!instanceId || !enabled) return;
    return startVisibilityAwareScreenshotSubscription({
      instanceId,
      intervalMs,
      subscribe: (id, subscriberId, interval) =>
        maaService.screenshotSubscribe(id, subscriberId, interval),
      unsubscribe: (id, subscriberId) => maaService.screenshotUnsubscribe(id, subscriberId),
      onSubscribeError: (error) => loggers.ui.warn('截图订阅失败:', error),
    });
  }, [instanceId, enabled, intervalMs]);

  useEffect(() => {
    if (!instanceId || !enabled) return;
    return startVisibilityAwareScreenshotLoop({
      intervalMs,
      captureFrame,
      onFrame,
      onError,
    });
  }, [instanceId, enabled, intervalMs, captureFrame, onFrame, onError]);
}
