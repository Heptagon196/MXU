export interface VisibilityDocumentLike {
  visibilityState?: DocumentVisibilityState | string;
  hidden?: boolean;
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
}

export interface VisibilityWindowLike {
  setInterval: (handler: () => void, timeout: number) => number;
  clearInterval: (id: number) => void;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

export interface VisibilityPollingOptions {
  /** Polling interval in milliseconds while the page is visible. */
  intervalMs: number;
  /** Callback invoked on visible interval ticks, foreground return, and optional mount/focus. */
  onPoll: () => void;
  /**
   * Whether to invoke `onPoll` immediately upon starting when the page is visible.
   * Defaults to `true`.
   */
  runImmediately?: boolean;
  /**
   * Whether to invoke `onPoll` on `window` `focus` events while the page is visible.
   * Defaults to `true`.
   */
  refreshOnFocus?: boolean;
  /**
   * Optional callback invoked when transitioning back to visible (`hidden -> visible`).
   * Defaults to invoking `onPoll`.
   */
  onVisible?: () => void;
  /**
   * Optional callback invoked when transitioning to hidden (`visible -> hidden`).
   * Never invokes `onPoll`.
   */
  onHidden?: () => void;
  /** Injectable document target for testing (defaults to `globalThis.document`). */
  doc?: VisibilityDocumentLike;
  /** Injectable window/timer target for testing (defaults to `globalThis.window`). */
  win?: VisibilityWindowLike;
}

let hostWindowHidden = false;
const hostVisibilityListeners = new Set<() => void>();

/**
 * Updates desktop host-window hidden state (e.g. minimized to Windows system tray where
 * WebView2 `SetIsVisible(false)` does not reliably flip `document.visibilityState`).
 * Also toggles `html.mxu-window-hidden` so CSS animations/transitions pause while hidden.
 */
export function setHostWindowHidden(hidden: boolean): void {
  const next = Boolean(hidden);
  if (typeof document !== 'undefined' && document.documentElement?.classList) {
    document.documentElement.classList.toggle('mxu-window-hidden', next);
  }
  if (hostWindowHidden === next) return;
  hostWindowHidden = next;
  for (const listener of [...hostVisibilityListeners]) {
    listener();
  }
}

export function isHostWindowHidden(): boolean {
  return hostWindowHidden;
}

export function subscribeHostVisibilityChange(listener: () => void): () => void {
  hostVisibilityListeners.add(listener);
  return () => {
    hostVisibilityListeners.delete(listener);
  };
}

/**
 * Returns `true` only when the document is actively visible in the foreground.
 * Checks host-window tray visibility, `document.hidden`, and `document.visibilityState`
 * so minimized desktop trays, backgrounded Android WebViews, and partial test mocks
 * are handled consistently.
 */
export function isPageVisible(
  doc: Pick<VisibilityDocumentLike, 'visibilityState' | 'hidden'> | undefined =
    typeof document !== 'undefined' ? document : undefined,
): boolean {
  const isGlobalDoc =
    doc === undefined || (typeof document !== 'undefined' && doc === document);
  if (isGlobalDoc && hostWindowHidden) return false;
  if (!doc) return true;
  if (doc.hidden === true) return false;
  if (typeof doc.visibilityState === 'string') {
    return doc.visibilityState === 'visible';
  }
  return true;
}

/**
 * Runs a periodic UI status poller only while the page is visible:
 * - Pauses (clears) the interval immediately when the page becomes hidden so
 *   backgrounded WebViews incur zero timer wakeups or IPC polls.
 * - Never triggers an extra poll on `visible -> hidden`.
 * - Immediately triggers a refresh and resumes the interval on `hidden -> visible`
 *   so foreground state recovery stays instant.
 */
export function startVisibilityAwarePolling(options: VisibilityPollingOptions): () => void {
  const {
    intervalMs,
    onPoll,
    runImmediately = true,
    refreshOnFocus = true,
    onVisible,
    onHidden,
  } = options;

  const doc: VisibilityDocumentLike | undefined =
    options.doc ?? (typeof document !== 'undefined' ? document : undefined);
  const win: VisibilityWindowLike | undefined =
    options.win ?? (typeof window !== 'undefined' ? window : undefined);

  let disposed = false;
  let timerId: number | null = null;

  const stopTimer = () => {
    if (timerId !== null) {
      if (win) {
        win.clearInterval(timerId);
      } else {
        clearInterval(timerId as unknown as ReturnType<typeof setInterval>);
      }
      timerId = null;
    }
  };

  const triggerPoll = () => {
    if (disposed || !isPageVisible(doc)) return;
    onPoll();
  };

  const startTimer = () => {
    if (disposed || timerId !== null || intervalMs <= 0 || !isPageVisible(doc)) return;
    const tick = () => {
      if (disposed || !isPageVisible(doc)) {
        stopTimer();
        return;
      }
      onPoll();
    };
    timerId = win
      ? win.setInterval(tick, intervalMs)
      : (setInterval(tick, intervalMs) as unknown as number);
  };

  const handleVisibilityChange = () => {
    if (disposed) return;
    if (!isPageVisible(doc)) {
      stopTimer();
      onHidden?.();
      return;
    }
    if (onVisible) {
      onVisible();
    } else {
      triggerPoll();
    }
    if (!disposed) {
      startTimer();
    }
  };

  const handleFocus = () => {
    if (disposed || !isPageVisible(doc)) return;
    triggerPoll();
    if (!disposed) {
      startTimer();
    }
  };

  doc?.addEventListener('visibilitychange', handleVisibilityChange);
  const unsubscribeHostVisibility =
    options.doc === undefined || (typeof document !== 'undefined' && doc === document)
      ? subscribeHostVisibilityChange(handleVisibilityChange)
      : null;
  if (refreshOnFocus) {
    win?.addEventListener?.('focus', handleFocus);
  }

  if (isPageVisible(doc)) {
    if (runImmediately) {
      onPoll();
    }
    if (!disposed) {
      startTimer();
    }
  }

  return () => {
    if (disposed) return;
    disposed = true;
    stopTimer();
    doc?.removeEventListener('visibilitychange', handleVisibilityChange);
    unsubscribeHostVisibility?.();
    if (refreshOnFocus) {
      win?.removeEventListener?.('focus', handleFocus);
    }
  };
}
