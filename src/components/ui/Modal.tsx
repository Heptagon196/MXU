import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEventHandler,
  type PointerEvent as ReactPointerEvent,
  type PointerEventHandler,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import clsx from 'clsx';
import i18next from 'i18next';
import { X } from 'lucide-react';

export interface ModalStackEntry {
  id: symbol;
  zIndex: number;
  order: number;
  containerRef: RefObject<HTMLElement | null>;
  previouslyFocused: HTMLElement | null;
}

export interface ModalStackSnapshotEntry {
  id: symbol;
  zIndex: number;
  order: number;
}

export interface ModalStackRegistry {
  register(
    id: symbol,
    zIndex: number,
    containerRef: RefObject<HTMLElement | null>,
    previouslyFocused: HTMLElement | null,
  ): { isTopMost: boolean };
  updateZIndex(id: symbol, zIndex: number): void;
  unregister(id: symbol): {
    wasTop: boolean;
    entry: ModalStackEntry | null;
    nextTop: ModalStackEntry | null;
  };
  isTopMost(id: symbol | null | undefined): boolean;
  getTopMost(): ModalStackEntry | null;
  snapshot(): ModalStackSnapshotEntry[];
}

function compareModalEntries(a: ModalStackEntry, b: ModalStackEntry): number {
  if (a.zIndex !== b.zIndex) return a.zIndex - b.zIndex;
  return a.order - b.order;
}

/** 创建支持 z-index 视觉层级与注册顺序双维度排序的模态栈注册表。 */
export function createModalStackRegistry(): ModalStackRegistry {
  const entries: ModalStackEntry[] = [];
  let nextOrder = 0;

  const getTopMost = (): ModalStackEntry | null => {
    if (entries.length === 0) return null;
    let top = entries[0];
    for (let i = 1; i < entries.length; i++) {
      if (compareModalEntries(entries[i], top) > 0) {
        top = entries[i];
      }
    }
    return top;
  };

  const isTopMost = (id: symbol | null | undefined): boolean => {
    if (!id) return false;
    return getTopMost()?.id === id;
  };

  return {
    register(id, zIndex, containerRef, previouslyFocused) {
      const existingIndex = entries.findIndex((entry) => entry.id === id);
      if (existingIndex >= 0) {
        entries.splice(existingIndex, 1);
      }
      entries.push({
        id,
        zIndex,
        order: ++nextOrder,
        containerRef,
        previouslyFocused,
      });
      return { isTopMost: isTopMost(id) };
    },
    updateZIndex(id, zIndex) {
      const entry = entries.find((item) => item.id === id);
      if (entry) {
        entry.zIndex = zIndex;
      }
    },
    unregister(id) {
      const wasTop = isTopMost(id);
      const index = entries.findIndex((entry) => entry.id === id);
      const entry = index >= 0 ? entries.splice(index, 1)[0] : null;
      return {
        wasTop,
        entry,
        nextTop: getTopMost(),
      };
    },
    isTopMost,
    getTopMost,
    snapshot() {
      return [...entries]
        .sort(compareModalEntries)
        .map(({ id, zIndex, order }) => ({ id, zIndex, order }));
    },
  };
}

const defaultModalRegistry = createModalStackRegistry();

/** 从 Tailwind zIndexClass（如 `z-40`、`z-50`、`z-[150]`、`z-[1450]`）解析数值层级。 */
export function parseModalZIndex(zIndexClass?: string, fallback = 50): number {
  if (!zIndexClass) return fallback;
  const tokens = zIndexClass.trim().split(/\s+/).filter(Boolean);
  let matchedUnprefixed: number | null = null;
  let matchedPrefixed: number | null = null;

  for (const token of tokens) {
    const lastColon = token.lastIndexOf(':');
    const isPrefixed = lastColon >= 0;
    const raw = isPrefixed ? token.slice(lastColon + 1) : token;
    const clean = raw.startsWith('!') ? raw.slice(1) : raw;

    let parsed: number | null = null;
    const arbitrary = /^(-?)z-\[\s*(-?\d+)\s*\]$/.exec(clean);
    if (arbitrary) {
      const value = Number.parseInt(arbitrary[2], 10);
      if (Number.isFinite(value)) {
        parsed = arbitrary[1] === '-' ? -value : value;
      }
    } else {
      const standard = /^(-?)z-(\d+)$/.exec(clean);
      if (standard) {
        const value = Number.parseInt(standard[2], 10);
        if (Number.isFinite(value)) {
          parsed = standard[1] === '-' ? -value : value;
        }
      }
    }

    if (parsed !== null) {
      if (isPrefixed) {
        matchedPrefixed = parsed;
      } else {
        matchedUnprefixed = parsed;
      }
    }
  }

  return matchedUnprefixed ?? matchedPrefixed ?? fallback;
}

/** 判断指定模态框 ID 当前是否处于全局分层模态栈的最顶层（按 zIndex 优先、注册顺序次之）。 */
export function isTopMostModal(id: symbol | null | undefined): boolean {
  return defaultModalRegistry.isTopMost(id);
}

/** 返回当前全局分层模态栈顶层的模态框 ID（无活跃模态框时返回 null）。 */
export function getTopMostModalId(): symbol | null {
  return defaultModalRegistry.getTopMost()?.id ?? null;
}

/** 返回当前全局模态栈由底至顶的只读快照。 */
export function getModalStackSnapshot(): ReadonlyArray<ModalStackSnapshotEntry> {
  return defaultModalRegistry.snapshot();
}

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

export interface ModalFocusTrapOptions {
  active?: boolean;
  containerRef: RefObject<HTMLElement | null>;
  initialFocusRef?: RefObject<HTMLElement | null>;
  onEscape: () => void;
  /** 显式数值层级（优先于 zIndexClass）；例如 ConfigSubpage 传 150，NavigationDrawer 传 40。 */
  zIndex?: number;
  /** 可选 Tailwind zIndex 类名（如 `z-50`、`z-[1450]`），未传 zIndex 时自动解析。 */
  zIndexClass?: string;
}

export interface ModalFocusTrapHandle {
  modalId: symbol;
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (element) =>
      element.getAttribute('aria-hidden') !== 'true' &&
      !element.closest('[inert]') &&
      element.getClientRects().length > 0,
  );
}

function focusFallbackInContainer(container: HTMLElement | null): void {
  if (!container) return;
  const firstFocusable = getFocusableElements(container)[0];
  if (firstFocusable) {
    firstFocusable.focus();
    return;
  }
  if (container.hasAttribute('tabindex')) {
    container.focus();
  }
}

/**
 * 为模态框提供基于视觉层级（z-index + order）的 Escape 关闭、Tab 循环、初始焦点与安全焦点恢复。
 * 返回稳定的 `{ modalId }`，可供 `isTopMostModal(modalId)` 协调右键关闭、遮罩点击与手势行为。
 */
export function useModalFocusTrap({
  active = true,
  containerRef,
  initialFocusRef,
  onEscape,
  zIndex,
  zIndexClass,
}: ModalFocusTrapOptions): ModalFocusTrapHandle {
  const modalIdRef = useRef<symbol | null>(null);
  if (!modalIdRef.current) {
    modalIdRef.current = Symbol('mxu-modal');
  }
  const modalId = modalIdRef.current;

  const resolvedZIndex =
    typeof zIndex === 'number' && Number.isFinite(zIndex)
      ? zIndex
      : parseModalZIndex(zIndexClass, 50);

  const onEscapeRef = useRef(onEscape);
  const zIndexRef = useRef(resolvedZIndex);
  zIndexRef.current = resolvedZIndex;

  useEffect(() => {
    onEscapeRef.current = onEscape;
  }, [onEscape]);

  useEffect(() => {
    if (!active) return;
    defaultModalRegistry.updateZIndex(modalId, resolvedZIndex);
  }, [active, modalId, resolvedZIndex]);

  useEffect(() => {
    if (!active) return;

    const previouslyFocused = document.activeElement as HTMLElement | null;
    const { isTopMost } = defaultModalRegistry.register(
      modalId,
      zIndexRef.current,
      containerRef,
      previouslyFocused,
    );

    if (isTopMost) {
      const container = containerRef.current;
      const initialFocus = initialFocusRef?.current;
      if (initialFocus) {
        initialFocus.focus();
      } else {
        focusFallbackInContainer(container);
      }
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (!defaultModalRegistry.isTopMost(modalId)) return;

      if (event.key === 'Escape') {
        if (event.defaultPrevented || event.isComposing || event.repeat) return;
        event.preventDefault();
        onEscapeRef.current();
        return;
      }

      if (event.key !== 'Tab') return;

      const currentContainer = containerRef.current;
      if (!currentContainer) return;

      const focusableElements = getFocusableElements(currentContainer);
      if (focusableElements.length === 0) {
        event.preventDefault();
        return;
      }

      const first = focusableElements[0];
      const last = focusableElements[focusableElements.length - 1];
      const focused = document.activeElement as HTMLElement | null;

      if (event.shiftKey) {
        if (!focused || focused === first || !currentContainer.contains(focused)) {
          event.preventDefault();
          last.focus();
        }
      } else if (!focused || focused === last || !currentContainer.contains(focused)) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      const { wasTop, nextTop } = defaultModalRegistry.unregister(modalId);
      if (!wasTop) return;

      if (nextTop) {
        const nextContainer = nextTop.containerRef.current;
        if (!nextContainer) return;
        if (previouslyFocused?.isConnected && nextContainer.contains(previouslyFocused)) {
          previouslyFocused.focus();
          return;
        }
        const activeEl = document.activeElement as HTMLElement | null;
        if (!activeEl || !nextContainer.contains(activeEl)) {
          focusFallbackInContainer(nextContainer);
        }
        return;
      }

      if (previouslyFocused?.isConnected) {
        previouslyFocused.focus();
      }
    };
  }, [active, containerRef, initialFocusRef, modalId]);

  return { modalId };
}

/** 将模态框脱离局部 transform、overflow 和 stacking context。 */
export function ModalPortal({ children }: { children: ReactNode }) {
  if (typeof document === 'undefined') return null;
  return createPortal(children, document.body);
}

const BACKDROP_CLICK_MAX_DRAG_PX = 24;

export interface BackdropPointerCloseOptions {
  enabled: boolean;
  onClose: () => void;
  modalId?: symbol;
}

export interface BackdropPointerHandlers {
  onPointerDown: PointerEventHandler<HTMLElement>;
  onPointerUp: PointerEventHandler<HTMLElement>;
  onPointerCancel: PointerEventHandler<HTMLElement>;
}

/**
 * 仅在主指针主按键于遮罩本身完成按下并抬起（且未大幅拖动、非右键、当前模态位于顶层）时触发关闭。
 */
export function useBackdropPointerClose({
  enabled,
  onClose,
  modalId,
}: BackdropPointerCloseOptions): BackdropPointerHandlers {
  const activePointerRef = useRef<{ pointerId: number; startX: number; startY: number } | null>(
    null,
  );
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!enabled) {
      activePointerRef.current = null;
    }
  }, [enabled]);

  const onPointerDown = useCallback<PointerEventHandler<HTMLElement>>(
    (event) => {
      activePointerRef.current = null;
      if (!enabled) return;
      if (!event.isPrimary || event.button !== 0) return;
      if (event.target !== event.currentTarget) return;
      if (modalId && !isTopMostModal(modalId)) return;
      activePointerRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
      };
    },
    [enabled, modalId],
  );

  const onPointerUp = useCallback<PointerEventHandler<HTMLElement>>(
    (event) => {
      const pending = activePointerRef.current;
      activePointerRef.current = null;
      if (!enabled || !pending) return;
      if (pending.pointerId !== event.pointerId) return;
      if (event.button !== 0) return;
      if (event.target !== event.currentTarget) return;
      if (modalId && !isTopMostModal(modalId)) return;
      const distance = Math.hypot(event.clientX - pending.startX, event.clientY - pending.startY);
      if (distance > BACKDROP_CLICK_MAX_DRAG_PX) return;
      onCloseRef.current();
    },
    [enabled, modalId],
  );

  const onPointerCancel = useCallback<PointerEventHandler<HTMLElement>>(() => {
    activePointerRef.current = null;
  }, []);

  return { onPointerDown, onPointerUp, onPointerCancel };
}

export const SHEET_SWIPE_DISMISS_DISTANCE_PX = 80;
export const SHEET_SWIPE_DISMISS_MIN_FLICK_DISTANCE_PX = 32;
export const SHEET_SWIPE_DISMISS_VELOCITY_PX_PER_MS = 0.55;
const SHEET_SWIPE_ACTIVATION_PX = 6;
const SHEET_SNAP_BACK_MS = 200;

/** 根据下滑位移与下滑速度判定底部抽屉是否应当关闭。 */
export function shouldDismissSheetSwipe(distancePx: number, velocityPxPerMs: number): boolean {
  if (distancePx >= SHEET_SWIPE_DISMISS_DISTANCE_PX) return true;
  return (
    distancePx >= SHEET_SWIPE_DISMISS_MIN_FLICK_DISTANCE_PX &&
    velocityPxPerMs >= SHEET_SWIPE_DISMISS_VELOCITY_PX_PER_MS
  );
}

const SHEET_DRAG_REGION_SELECTOR = [
  '[data-modal-mobile-handle="true"]',
  '[data-modal-header="true"]',
  '.fga-config-dialog-handle',
  '.fga-config-subpage-header',
  'header',
].join(', ');

const SHEET_INTERACTIVE_SELECTOR = [
  'button',
  'a[href]',
  'input',
  'select',
  'textarea',
  '[role="button"]',
  '[data-no-sheet-drag="true"]',
].join(', ');

const SHEET_SCROLLABLE_BODY_SELECTOR = [
  '[data-modal-body="true"]',
  '.fga-config-subpage-content',
  '.overflow-y-auto',
].join(', ');

function isSheetBodyScrolled(panel: HTMLElement, target: HTMLElement): boolean {
  let cursor: HTMLElement | null = target;
  while (cursor && cursor !== panel) {
    if (cursor.scrollTop > 0) return true;
    cursor = cursor.parentElement;
  }
  const scrollContainers = panel.querySelectorAll<HTMLElement>(SHEET_SCROLLABLE_BODY_SELECTOR);
  for (const el of scrollContainers) {
    if (el.scrollTop > 0) return true;
  }
  return false;
}

export interface SheetSwipeToDismissOptions {
  enabled: boolean;
  panelRef: RefObject<HTMLElement | null>;
  onDismiss: () => void;
  modalId?: symbol;
  /** 仅当视口宽度 <= maxViewportWidth（默认 639px，对应 < sm）时启用底部抽屉下滑关闭。 */
  maxViewportWidth?: number;
}

export interface SheetSwipeToDismissResult {
  dragOffsetY: number;
  isDragging: boolean;
  isSnappingBack: boolean;
  onHandlePointerDown: PointerEventHandler<HTMLElement>;
  panelStyle: CSSProperties | undefined;
}

/**
 * 为移动端底部抽屉（`mobileVariant="sheet"` 及 `ConfigSubpage compact`）提供真实下滑关闭手势：
 * 遵循 `enabled`（即 `closeOnBackdrop`）与 `scrollTop <= 0`，位移 >= 80px 或快速下滑时关闭，否则弹性回弹。
 */
export function useSheetSwipeToDismiss({
  enabled,
  panelRef,
  onDismiss,
  modalId,
  maxViewportWidth = 639,
}: SheetSwipeToDismissOptions): SheetSwipeToDismissResult {
  const [dragOffsetY, setDragOffsetY] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const [isSnappingBack, setIsSnappingBack] = useState(false);

  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  const snapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cleanupListenersRef = useRef<(() => void) | null>(null);

  const clearSnapTimer = useCallback(() => {
    if (snapTimerRef.current !== null) {
      clearTimeout(snapTimerRef.current);
      snapTimerRef.current = null;
    }
  }, []);

  const cancelActiveSession = useCallback(() => {
    cleanupListenersRef.current?.();
    cleanupListenersRef.current = null;
  }, []);

  useEffect(() => {
    if (!enabled) {
      cancelActiveSession();
      clearSnapTimer();
      setIsDragging(false);
      setIsSnappingBack(false);
      setDragOffsetY(0);
    }
  }, [enabled, cancelActiveSession, clearSnapTimer]);

  useEffect(() => {
    return () => {
      cancelActiveSession();
      clearSnapTimer();
    };
  }, [cancelActiveSession, clearSnapTimer]);

  const onHandlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (!enabled) return;
      if (!event.isPrimary || event.button !== 0) return;
      if (modalId && !isTopMostModal(modalId)) return;
      if (typeof window !== 'undefined' && window.innerWidth > maxViewportWidth) return;

      const panel = panelRef.current;
      const target = event.target as HTMLElement | null;
      if (!panel || !target) return;

      if (!target.closest(SHEET_DRAG_REGION_SELECTOR)) return;
      if (target.closest(SHEET_INTERACTIVE_SELECTOR)) return;
      if (isSheetBodyScrolled(panel, target)) return;

      cancelActiveSession();
      clearSnapTimer();
      setIsSnappingBack(false);

      const startTime = event.timeStamp > 0 ? event.timeStamp : Date.now();
      const session = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        startTime,
        prevY: event.clientY,
        prevTime: startTime,
        lastY: event.clientY,
        lastTime: startTime,
        dragging: false,
      };

      const finishSnapBack = () => {
        setIsDragging(false);
        setIsSnappingBack(true);
        setDragOffsetY(0);
        clearSnapTimer();
        snapTimerRef.current = setTimeout(() => {
          snapTimerRef.current = null;
          setIsSnappingBack(false);
        }, SHEET_SNAP_BACK_MS + 20);
      };

      const detach = () => {
        window.removeEventListener('pointermove', handleMove);
        window.removeEventListener('pointerup', handleUp);
        window.removeEventListener('pointercancel', handleCancel);
        if (cleanupListenersRef.current === detach) {
          cleanupListenersRef.current = null;
        }
      };

      const handleMove = (moveEvent: PointerEvent) => {
        if (moveEvent.pointerId !== session.pointerId) return;
        const dx = moveEvent.clientX - session.startX;
        const dy = moveEvent.clientY - session.startY;

        if (!session.dragging) {
          if (dy < -SHEET_SWIPE_ACTIVATION_PX || Math.abs(dx) > Math.max(12, Math.abs(dy))) {
            detach();
            return;
          }
          if (dy >= SHEET_SWIPE_ACTIVATION_PX && dy >= Math.abs(dx)) {
            session.dragging = true;
            setIsDragging(true);
          } else {
            return;
          }
        }

        const now = moveEvent.timeStamp > 0 ? moveEvent.timeStamp : Date.now();
        if (now - session.lastTime >= 16) {
          session.prevY = session.lastY;
          session.prevTime = session.lastTime;
        }
        session.lastY = moveEvent.clientY;
        session.lastTime = now;

        const clampedOffset = Math.max(0, dy);
        setDragOffsetY(clampedOffset);
      };

      const handleUp = (upEvent: PointerEvent) => {
        if (upEvent.pointerId !== session.pointerId) return;
        detach();
        if (!session.dragging) return;

        const now = upEvent.timeStamp > 0 ? upEvent.timeStamp : Date.now();
        const totalDistance = Math.max(0, upEvent.clientY - session.startY);
        const totalDt = Math.max(1, now - session.startTime);
        const recentDistance = Math.max(0, upEvent.clientY - session.prevY);
        const recentDt = Math.max(1, now - session.prevTime);
        const velocity = Math.max(totalDistance / totalDt, recentDistance / recentDt);

        if (shouldDismissSheetSwipe(totalDistance, velocity)) {
          setIsDragging(false);
          setIsSnappingBack(false);
          setDragOffsetY(0);
          onDismissRef.current();
        } else {
          finishSnapBack();
        }
      };

      const handleCancel = (cancelEvent: PointerEvent) => {
        if (cancelEvent.pointerId !== session.pointerId) return;
        detach();
        if (session.dragging) {
          finishSnapBack();
        }
      };

      cleanupListenersRef.current = detach;
      window.addEventListener('pointermove', handleMove);
      window.addEventListener('pointerup', handleUp);
      window.addEventListener('pointercancel', handleCancel);
    },
    [enabled, modalId, maxViewportWidth, panelRef, cancelActiveSession, clearSnapTimer],
  );

  const panelStyle: CSSProperties | undefined = isDragging
    ? {
        transform: `translate3d(0, ${dragOffsetY}px, 0)`,
        transition: 'none',
        willChange: 'transform',
      }
    : isSnappingBack
      ? {
          transform: 'translate3d(0, 0, 0)',
          transition: `transform ${SHEET_SNAP_BACK_MS}ms cubic-bezier(0.22, 1, 0.36, 1)`,
        }
      : undefined;

  return {
    dragOffsetY,
    isDragging,
    isSnappingBack,
    onHandlePointerDown,
    panelStyle,
  };
}

// --- 语义化样式属性与精确 token 分类器（取代脆弱正则防覆盖） ---

export type ModalSurface = 'secondary' | 'primary';
export type ModalSize =
  | 'sm'
  | 'md'
  | 'lg'
  | 'xl'
  | '2xl'
  | '3xl'
  | '4xl'
  | '5xl'
  | '6xl'
  | 'full';
export type ModalHeaderDensity = 'default' | 'compact';
export type ModalBodyPadding = 'default' | 'compact' | 'none';
export type ModalBodyScroll = 'y' | 'none';
export type ModalFooterAlign = 'end' | 'between' | 'start' | 'stretch';
export type ModalFooterSurface = 'tertiary' | 'secondary' | 'primary';

const MODAL_SIZE_CLASS: Record<ModalSize, string> = {
  sm: 'max-w-sm',
  md: 'max-w-md',
  lg: 'max-w-lg',
  xl: 'max-w-xl',
  '2xl': 'max-w-2xl',
  '3xl': 'max-w-3xl',
  '4xl': 'max-w-4xl',
  '5xl': 'max-w-5xl',
  '6xl': 'max-w-6xl',
  full: 'max-w-full',
};

const MODAL_SURFACE_CLASS: Record<ModalSurface, string> = {
  secondary: 'bg-bg-secondary',
  primary: 'bg-bg-primary',
};

const MODAL_HEADER_SURFACE_CLASS: Record<ModalSurface, string> = {
  secondary: 'bg-bg-secondary/95',
  primary: 'bg-bg-primary/95',
};

const MODAL_FOOTER_SURFACE_CLASS: Record<ModalFooterSurface, string> = {
  tertiary: 'bg-bg-tertiary/40',
  secondary: 'bg-bg-secondary/95',
  primary: 'bg-bg-primary',
};

const NON_COLOR_BG_UTILITIES = new Set([
  'bg-none',
  'bg-auto',
  'bg-cover',
  'bg-contain',
  'bg-fixed',
  'bg-local',
  'bg-scroll',
  'bg-center',
  'bg-top',
  'bg-bottom',
  'bg-left',
  'bg-right',
  'bg-left-top',
  'bg-left-bottom',
  'bg-right-top',
  'bg-right-bottom',
  'bg-repeat',
  'bg-no-repeat',
  'bg-repeat-x',
  'bg-repeat-y',
  'bg-repeat-round',
  'bg-repeat-space',
]);

const NON_COLOR_BG_PREFIXES = [
  'bg-gradient-',
  'bg-linear-',
  'bg-radial-',
  'bg-conic-',
  'bg-clip-',
  'bg-origin-',
  'bg-blend-',
  'bg-position-',
  'bg-size-',
];

const NON_COLOR_BORDER_UTILITIES = new Set([
  'border-0',
  'border-2',
  'border-4',
  'border-8',
  'border-t',
  'border-r',
  'border-b',
  'border-l',
  'border-x',
  'border-y',
  'border-s',
  'border-e',
  'border-solid',
  'border-dashed',
  'border-dotted',
  'border-double',
  'border-hidden',
  'border-none',
  'border-collapse',
  'border-separate',
]);

const NON_COLOR_BORDER_PREFIXES = [
  'border-t-',
  'border-r-',
  'border-b-',
  'border-l-',
  'border-x-',
  'border-y-',
  'border-s-',
  'border-e-',
  'border-spacing',
];

function splitClassTokens(className?: string): { base: string[]; sm: string[] } {
  const base: string[] = [];
  const sm: string[] = [];
  if (!className) return { base, sm };
  for (const raw of className.trim().split(/\s+/)) {
    if (!raw) continue;
    const token = raw.startsWith('!') ? raw.slice(1) : raw;
    if (!token.includes(':')) {
      base.push(token);
    } else if (token.startsWith('sm:') && !token.slice(3).includes(':')) {
      sm.push(token.slice(3));
    }
  }
  return { base, sm };
}

function isBgColorToken(token: string): boolean {
  if (!token.startsWith('bg-')) return false;
  if (NON_COLOR_BG_UTILITIES.has(token)) return false;
  return !NON_COLOR_BG_PREFIXES.some((prefix) => token.startsWith(prefix));
}

function isBorderColorToken(token: string): boolean {
  if (!token.startsWith('border-')) return false;
  if (NON_COLOR_BORDER_UTILITIES.has(token)) return false;
  return !NON_COLOR_BORDER_PREFIXES.some((prefix) => token.startsWith(prefix));
}

function isOverflowYToken(token: string): boolean {
  return (
    token === 'overflow-auto' ||
    token === 'overflow-hidden' ||
    token === 'overflow-clip' ||
    token === 'overflow-visible' ||
    token === 'overflow-scroll' ||
    token.startsWith('overflow-y-')
  );
}

function hasPaddingX(tokens: string[]): boolean {
  return tokens.some((token) => token.startsWith('p-') || token.startsWith('px-'));
}

function hasPaddingY(tokens: string[]): boolean {
  return tokens.some((token) => token.startsWith('p-') || token.startsWith('py-'));
}

function hasPaddingBottom(tokens: string[]): boolean {
  return tokens.some(
    (token) => token.startsWith('p-') || token.startsWith('py-') || token.startsWith('pb-'),
  );
}

export interface ModalDialogProps {
  open: boolean;
  onClose: () => void;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  ariaDescribedBy?: string;
  role?: 'dialog' | 'alertdialog';
  zIndexClass?: string;
  /** 可选显式数值层级；未提供时自动由 zIndexClass 解析。 */
  zIndex?: number;
  /** 语义表面底色（推荐优先使用，替代在 panelClassName 中覆盖 bg-*）。 */
  surface?: ModalSurface;
  /** 语义宽度预设（推荐优先使用，替代在 panelClassName 中手写 max-w-*）。 */
  size?: ModalSize;
  backdropClassName?: string;
  backdropId?: string;
  backdropTestId?: string;
  panelClassName?: string;
  panelTabIndex?: number;
  onPanelContextMenu?: MouseEventHandler<HTMLDivElement>;
  closeOnBackdrop?: boolean;
  closeOnEscape?: boolean;
  onEscape?: () => void;
  mobileVariant?: 'center' | 'sheet';
  showMobileHandle?: boolean;
  initialFocusRef?: RefObject<HTMLElement | null>;
  panelRef?: RefObject<HTMLDivElement | null>;
  id?: string;
  'data-testid'?: string;
  children: ReactNode;
}

export interface ModalDialogClassOptions {
  mobileVariant?: 'center' | 'sheet';
  surface?: ModalSurface;
  size?: ModalSize;
  zIndexClass?: string;
  backdropClassName?: string;
  panelClassName?: string;
}

/** 计算 ModalDialog 遮罩与面板类名，优先采用显式语义属性，并精确兼容旧 className 覆盖。 */
export function buildModalDialogClasses({
  mobileVariant = 'center',
  surface,
  size,
  zIndexClass = 'z-50',
  backdropClassName,
  panelClassName,
}: ModalDialogClassOptions) {
  const isSheet = mobileVariant === 'sheet';
  const backdropTokens = splitClassTokens(backdropClassName);
  const panelTokens = splitClassTokens(panelClassName);

  const hasCustomBackdropAlign = backdropTokens.base.some((t) => t.startsWith('items-'));
  const hasCustomSmBackdropAlign = backdropTokens.sm.some((t) => t.startsWith('items-'));
  const hasCustomBackdropPx = hasPaddingX(backdropTokens.base);
  const hasCustomBackdropPy = hasPaddingY(backdropTokens.base);
  const hasCustomSmBackdropPx = hasPaddingX(backdropTokens.sm);
  const hasCustomSmBackdropPy = hasPaddingY(backdropTokens.sm);
  const hasCustomBackdropBg = backdropTokens.base.some(isBgColorToken);

  const hasCustomPanelBg = panelTokens.base.some(isBgColorToken);
  const hasCustomPanelMaxWidth = panelTokens.base.some((t) => t.startsWith('max-w-'));
  const hasCustomRadius = panelTokens.base.some((t) => t === 'rounded' || t.startsWith('rounded-'));
  const hasCustomSmRadius = panelTokens.sm.some((t) => t === 'rounded' || t.startsWith('rounded-'));
  const hasCustomMaxHeight = panelTokens.base.some((t) => t.startsWith('max-h-'));
  const hasCustomSmMaxHeight = panelTokens.sm.some((t) => t.startsWith('max-h-'));
  const hasCustomBottomPadding = hasPaddingBottom(panelTokens.base);
  const hasCustomSmBottomPadding = hasPaddingBottom(panelTokens.sm);
  const hasCustomBorderColor = panelTokens.base.some(isBorderColorToken);

  const defaultBackdropPadding = (() => {
    if (isSheet) {
      return [
        !hasCustomBackdropPx && !hasCustomBackdropPy
          ? 'p-0'
          : [!hasCustomBackdropPx && 'px-0', !hasCustomBackdropPy && 'py-0'],
        !hasCustomSmBackdropPx && !hasCustomSmBackdropPy
          ? 'sm:p-4'
          : [!hasCustomSmBackdropPx && 'sm:px-4', !hasCustomSmBackdropPy && 'sm:py-4'],
      ];
    }
    return !hasCustomBackdropPx && !hasCustomBackdropPy
      ? 'p-4'
      : [!hasCustomBackdropPx && 'px-4', !hasCustomBackdropPy && 'py-4'];
  })();

  const resolvedSurfaceClass = surface
    ? MODAL_SURFACE_CLASS[surface]
    : !hasCustomPanelBg
      ? MODAL_SURFACE_CLASS.secondary
      : undefined;

  const resolvedSizeClass = size && !hasCustomPanelMaxWidth ? MODAL_SIZE_CLASS[size] : undefined;

  return {
    backdropClass: clsx(
      'fixed inset-0 flex justify-center backdrop-blur-xs',
      !hasCustomBackdropAlign && (isSheet ? 'items-end' : 'items-center'),
      isSheet && !hasCustomSmBackdropAlign && 'sm:items-center',
      defaultBackdropPadding,
      !hasCustomBackdropBg && 'bg-black/50',
      zIndexClass,
      backdropClassName,
    ),
    panelClass: clsx(
      'mxu-overlay-surface flex w-full flex-col overflow-hidden border shadow-2xl',
      resolvedSurfaceClass,
      resolvedSizeClass,
      !hasCustomMaxHeight && (isSheet ? 'max-h-[90dvh]' : 'max-h-[85vh]'),
      isSheet && !hasCustomSmMaxHeight && 'sm:max-h-[85vh]',
      !hasCustomRadius && (isSheet ? 'rounded-t-2xl' : 'rounded-2xl'),
      isSheet && !hasCustomSmRadius && 'sm:rounded-2xl',
      isSheet && !hasCustomBottomPadding && 'pb-[env(safe-area-inset-bottom)]',
      isSheet && !hasCustomSmBottomPadding && 'sm:pb-0',
      isSheet && 'border-b-0 sm:border-b',
      !hasCustomBorderColor && 'border-border',
      panelClassName,
    ),
  };
}

/** 通用标准模态框：内置 ModalPortal、分层焦点陷阱、完整指针遮罩关闭、移动端真实下滑关闭手势与语义化布局属性。 */
export function ModalDialog({
  open,
  onClose,
  ariaLabel,
  ariaLabelledBy,
  ariaDescribedBy,
  role = 'dialog',
  zIndexClass = 'z-50',
  zIndex,
  surface,
  size,
  backdropClassName,
  backdropId,
  backdropTestId,
  panelClassName,
  panelTabIndex,
  onPanelContextMenu,
  closeOnBackdrop = true,
  closeOnEscape = true,
  onEscape,
  mobileVariant = 'center',
  showMobileHandle,
  initialFocusRef,
  panelRef: externalPanelRef,
  id,
  'data-testid': dataTestId,
  children,
}: ModalDialogProps) {
  const internalPanelRef = useRef<HTMLDivElement>(null);
  const resolvedPanelRef = externalPanelRef ?? internalPanelRef;
  const resolvedZIndex =
    typeof zIndex === 'number' && Number.isFinite(zIndex)
      ? zIndex
      : parseModalZIndex(zIndexClass, 50);

  const { modalId } = useModalFocusTrap({
    active: open,
    containerRef: resolvedPanelRef,
    initialFocusRef,
    zIndex: resolvedZIndex,
    onEscape: () => {
      if (!closeOnEscape) return;
      if (onEscape) {
        onEscape();
      } else {
        onClose();
      }
    },
  });

  const backdropPointer = useBackdropPointerClose({
    enabled: open && closeOnBackdrop,
    onClose,
    modalId,
  });

  const isSheet = mobileVariant === 'sheet';
  const sheetSwipe = useSheetSwipeToDismiss({
    enabled: open && isSheet && closeOnBackdrop,
    panelRef: resolvedPanelRef,
    onDismiss: onClose,
    modalId,
  });

  if (!open) return null;

  const shouldShowMobileHandle = showMobileHandle ?? isSheet;
  const { backdropClass, panelClass } = buildModalDialogClasses({
    mobileVariant,
    surface,
    size,
    zIndexClass,
    backdropClassName,
    panelClassName,
  });

  return (
    <ModalPortal>
      <div
        id={backdropId}
        data-testid={backdropTestId}
        data-modal-z-index={resolvedZIndex}
        className={backdropClass}
        onPointerDown={backdropPointer.onPointerDown}
        onPointerUp={backdropPointer.onPointerUp}
        onPointerCancel={backdropPointer.onPointerCancel}
      >
        <div
          ref={resolvedPanelRef}
          id={id}
          data-testid={dataTestId}
          data-mobile-variant={mobileVariant}
          data-modal-z-index={resolvedZIndex}
          data-sheet-dragging={sheetSwipe.isDragging ? 'true' : undefined}
          tabIndex={panelTabIndex}
          role={role}
          aria-modal="true"
          aria-label={ariaLabel}
          aria-labelledby={ariaLabelledBy}
          aria-describedby={ariaDescribedBy}
          className={panelClass}
          style={sheetSwipe.panelStyle}
          onPointerDown={sheetSwipe.onHandlePointerDown}
          onContextMenu={onPanelContextMenu}
        >
          {shouldShowMobileHandle && (
            <div
              aria-hidden="true"
              data-modal-mobile-handle="true"
              className={clsx(
                'flex shrink-0 touch-none select-none justify-center bg-bg-secondary/95 pt-2 pb-1 sm:hidden',
                isSheet && closeOnBackdrop && 'cursor-grab active:cursor-grabbing',
              )}
            >
              <span className="h-1 w-10 rounded-full bg-border-strong/70" />
            </div>
          )}
          {children}
        </div>
      </div>
    </ModalPortal>
  );
}

export interface ModalHeaderProps {
  title: ReactNode;
  subtitle?: ReactNode;
  icon?: ReactNode;
  iconClassName?: string;
  badge?: ReactNode;
  titleId?: string;
  density?: ModalHeaderDensity;
  surface?: ModalSurface;
  onClose?: () => void;
  closeLabel?: string;
  closeTitle?: string;
  closeTestId?: string;
  closeDisabled?: boolean;
  closeButtonRef?: RefObject<HTMLButtonElement | null>;
  rightSlot?: ReactNode;
  className?: string;
}

/** 统一模态框头部：标题、副标题、图标底托、徽章、右侧插槽、密度档位与标准关闭按钮。 */
export function ModalHeader({
  title,
  subtitle,
  icon,
  iconClassName,
  badge,
  titleId,
  density,
  surface,
  onClose,
  closeLabel,
  closeTitle,
  closeTestId,
  closeDisabled = false,
  closeButtonRef,
  rightSlot,
  className,
}: ModalHeaderProps) {
  const resolvedCloseLabel =
    closeLabel ?? (i18next.isInitialized ? i18next.t('common.close') : 'Close');
  const tokens = splitClassTokens(className);
  const hasCustomBg = tokens.base.some(isBgColorToken);
  const hasCustomPx = hasPaddingX(tokens.base);
  const hasCustomPy = hasPaddingY(tokens.base);
  const hasCustomSmPx = hasPaddingX(tokens.sm);

  const effectiveDensity = density ?? 'default';
  const paddingClasses =
    density !== undefined
      ? effectiveDensity === 'compact'
        ? 'px-3 py-2.5 sm:px-4'
        : 'px-4 py-3 sm:px-5'
      : clsx(
          !hasCustomPx && 'px-4',
          !hasCustomPy && 'py-3',
          !hasCustomSmPx && 'sm:px-5',
        );

  const surfaceClass = surface
    ? MODAL_HEADER_SURFACE_CLASS[surface]
    : !hasCustomBg
      ? MODAL_HEADER_SURFACE_CLASS.secondary
      : undefined;

  return (
    <div
      data-modal-header="true"
      className={clsx(
        'flex shrink-0 items-center justify-between gap-3 border-b border-border',
        paddingClasses,
        surfaceClass,
        className,
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2.5">
        {icon && (
          <div
            aria-hidden="true"
            className={clsx(
              'flex h-8 w-8 shrink-0 items-center justify-center rounded-xl',
              iconClassName ?? 'bg-accent/12 text-accent',
            )}
          >
            {icon}
          </div>
        )}
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h2 id={titleId} className="min-w-0 break-words text-sm font-semibold text-text-primary">
              {title}
            </h2>
            {badge}
          </div>
          {subtitle && (
            <div className="mt-0.5 break-words text-xs text-text-secondary">{subtitle}</div>
          )}
        </div>
      </div>
      {(rightSlot || onClose) && (
        <div className="flex shrink-0 items-center gap-2">
          {rightSlot}
          {onClose && (
            <button
              ref={closeButtonRef}
              type="button"
              data-testid={closeTestId}
              disabled={closeDisabled}
              onClick={onClose}
              aria-label={resolvedCloseLabel}
              title={closeTitle}
              className="inline-flex min-h-[40px] min-w-[40px] shrink-0 items-center justify-center rounded-xl border border-border/80 bg-bg-primary/80 text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-50 sm:h-9 sm:min-h-[36px] sm:w-9 sm:min-w-[36px]"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export interface ModalBodyProps {
  children: ReactNode;
  padding?: ModalBodyPadding;
  scroll?: ModalBodyScroll;
  surface?: 'default' | ModalSurface;
  className?: string;
}

/** 统一模态框主体滚动区。 */
export function ModalBody({
  children,
  padding,
  scroll,
  surface,
  className,
}: ModalBodyProps) {
  const tokens = splitClassTokens(className);
  const hasCustomOverflowY = tokens.base.some(isOverflowYToken);
  const hasCustomPx = hasPaddingX(tokens.base);
  const hasCustomPy = hasPaddingY(tokens.base);
  const hasCustomSmPx = hasPaddingX(tokens.sm);
  const hasCustomBg = tokens.base.some(isBgColorToken);

  const scrollClass =
    scroll !== undefined
      ? scroll === 'y'
        ? 'overflow-y-auto'
        : 'overflow-hidden'
      : !hasCustomOverflowY
        ? 'overflow-y-auto'
        : undefined;

  const paddingClasses =
    padding !== undefined
      ? padding === 'none'
        ? undefined
        : padding === 'compact'
          ? 'px-3 sm:px-4 py-3'
          : 'px-4 sm:px-5 py-4'
      : clsx(
          !hasCustomPx && 'px-4',
          !hasCustomPx && !hasCustomSmPx && 'sm:px-5',
          !hasCustomPy && 'py-4',
        );

  const surfaceClass =
    surface && surface !== 'default'
      ? MODAL_SURFACE_CLASS[surface]
      : undefined;

  return (
    <div
      data-modal-body="true"
      className={clsx(
        'min-h-0 flex-1',
        scrollClass,
        paddingClasses,
        !hasCustomBg && surfaceClass,
        className,
      )}
    >
      {children}
    </div>
  );
}

export interface ModalFooterProps {
  children: ReactNode;
  align?: ModalFooterAlign;
  wrap?: boolean;
  density?: ModalHeaderDensity;
  surface?: ModalFooterSurface;
  className?: string;
}

/** 统一模态框底部操作栏。 */
export function ModalFooter({
  children,
  align,
  wrap = false,
  density,
  surface,
  className,
}: ModalFooterProps) {
  const tokens = splitClassTokens(className);
  const hasCustomBg = tokens.base.some(isBgColorToken);
  const hasCustomAlign = tokens.base.some((t) => t.startsWith('items-'));
  const hasCustomJustify = tokens.base.some((t) => t.startsWith('justify-'));
  const hasCustomPx = hasPaddingX(tokens.base);
  const hasCustomPy = hasPaddingY(tokens.base);
  const hasCustomSmPx = hasPaddingX(tokens.sm);

  const paddingClasses =
    density !== undefined
      ? density === 'compact'
        ? 'px-3 py-2.5 sm:px-4'
        : 'px-4 py-3 sm:px-5'
      : clsx(!hasCustomPx && 'px-4', !hasCustomPy && 'py-3', !hasCustomPx && !hasCustomSmPx && 'sm:px-5');

  const alignClasses =
    align !== undefined
      ? align === 'between'
        ? 'items-center justify-between'
        : align === 'start'
          ? 'items-center justify-start'
          : align === 'stretch'
            ? 'flex-col items-stretch justify-start'
            : 'items-center justify-end'
      : clsx(!hasCustomAlign && 'items-center', !hasCustomJustify && 'justify-end');

  const surfaceClass = surface
    ? MODAL_FOOTER_SURFACE_CLASS[surface]
    : !hasCustomBg
      ? MODAL_FOOTER_SURFACE_CLASS.tertiary
      : undefined;

  return (
    <div
      className={clsx(
        'flex shrink-0 gap-2 border-t border-border',
        paddingClasses,
        wrap && 'flex-wrap',
        alignClasses,
        surfaceClass,
        className,
      )}
    >
      {children}
    </div>
  );
}
