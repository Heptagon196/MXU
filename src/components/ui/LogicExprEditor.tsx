import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import {
  AlertCircle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  CircleX,
  Delete,
  Plus,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react';
import { ModalPortal } from './Modal';
import {
  buildLogicVisualGroups,
  getLogicSymbolAvailability,
  insertLogicSymbolAt,
  moveLogicToken,
  parseLogicTokens,
  removeLogicTokenAt,
  toggleLogicSymbolAt,
  type LogicExprToken,
  type LogicParseErrorCode,
  type LogicParseResult,
  type LogicSymbolDef,
  type LogicTokenTone,
  type LogicVisualGroupNode,
  type LogicVisualParenGroup,
  type LogicVisualUnaryAttach,
} from './logicExpression';

export interface LogicExprEditorLabels {
  formulaAriaLabel?: string;
  placeholder?: string;
  addOperand?: string;
  collapse?: string;
  expand?: string;
  moveCursorLeft?: string;
  moveCursorRight?: string;
  backspace?: string;
  clear?: string;
  removeToken?: (label: string) => string;
  toggleSymbolHint?: (currentLabel: string, targetLabel: string) => string;
  dragSymbolHint?: string;
  symbolSyntaxWarnHint?: string;
  dragToDelete?: string;
  showTokenDeleteLabel?: string;
  showTokenDeleteHint?: string;
  formatError?: (code: LogicParseErrorCode) => string;
}

export interface LogicExprEditorTestIds {
  formulaBox?: string;
  keypad?: string;
  addOperand?: string;
  dragGhost?: string;
  getSymbolTestId?: (symbol: LogicSymbolDef) => string;
}

export interface LogicExprEditorProps<T = unknown> {
  tokens: readonly LogicExprToken<T>[];
  cursor: number;
  symbols: readonly LogicSymbolDef[];
  parseResult?: LogicParseResult<T>;
  onTokensChange: (nextTokens: LogicExprToken<T>[], nextCursor: number) => void;
  onCursorChange: (nextCursor: number) => void;
  onAddOperand?: () => void;
  onClear?: () => void;
  leadingActions?: ReactNode;
  autoJoinSymbolKey?: string | null;
  collapsible?: boolean;
  expanded?: boolean;
  onToggleExpanded?: () => void;
  defaultExpanded?: boolean;
  showTokenDelete?: boolean;
  defaultShowTokenDelete?: boolean;
  onShowTokenDeleteChange?: (show: boolean) => void;
  allowToggleTokenDelete?: boolean;
  renderOperand?: (token: Extract<LogicExprToken<T>, { kind: 'operand' }>) => ReactNode;
  labels?: LogicExprEditorLabels;
  testIds?: LogicExprEditorTestIds;
  compact?: boolean;
  className?: string;
}

const DRAG_THRESHOLD_PX = 6;
const FORMULA_HIT_MARGIN_PX = 20;
const DRAG_PREVIEW_TOKEN_ID = '__logic-drag-preview__';

interface SnapshottedTokenRect {
  idx: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
  midX: number;
  midY: number;
  height: number;
}

interface DragSnapshot {
  boxRect: DOMRect;
  tokenRects: SnapshottedTokenRect[];
  tokenCount: number;
}

type PendingDrag<T> =
  | {
      kind: 'symbol';
      symbolKey: string;
      pointerId: number;
      startX: number;
      startY: number;
    }
  | {
      kind: 'token';
      fromIndex: number;
      token: LogicExprToken<T>;
      pointerId: number;
      startX: number;
      startY: number;
    };

type ActiveDragState<T> =
  | {
      kind: 'symbol';
      symbolKey: string;
      clientX: number;
      clientY: number;
      isOverFormula: boolean;
      dropIndex: number;
    }
  | {
      kind: 'token';
      fromIndex: number;
      token: LogicExprToken<T>;
      clientX: number;
      clientY: number;
      isOverFormula: boolean;
      dropIndex: number;
    };

interface PreviewTokenSpec {
  isOperand: boolean;
  label: string;
  tone: LogicTokenTone;
  mono: boolean;
}

interface DisplayTokenEntry<T> {
  token: LogicExprToken<T>;
  origIdx: number | null;
  previewMode: 'insert' | 'reorder' | null;
}

interface UnaryAttachToneClasses {
  cap: string;
  body: string;
  plate: string;
}

function getVisualNodeStartIndex<T>(node: LogicVisualGroupNode<T>): number {
  if (node.kind === 'token') return node.index;
  if (node.kind === 'paren_group') return node.openIndex;
  return node.unaryTokens[0].index;
}

function unaryAttachToneClasses(tone: LogicTokenTone): UnaryAttachToneClasses {
  if (tone === 'warning') {
    return {
      cap: 'border-warning/40 bg-warning/14 text-warning',
      body: 'border-warning/40 bg-warning/6',
      plate: 'border-warning/40 bg-warning/6',
    };
  }
  if (tone === 'accent') {
    return {
      cap: 'border-accent/40 bg-accent/14 text-accent',
      body: 'border-accent/40 bg-accent/6',
      plate: 'border-accent/40 bg-accent/6',
    };
  }
  if (tone === 'neutral') {
    return {
      cap: 'border-border-strong bg-bg-tertiary text-text-primary',
      body: 'border-border-strong bg-bg-secondary',
      plate: 'border-border-strong/75 bg-bg-tertiary/75',
    };
  }
  return {
    cap: 'border-error/40 bg-error/14 text-error',
    body: 'border-error/40 bg-error/6',
    plate: 'border-error/40 bg-error/6',
  };
}

function defaultFormatError(code: LogicParseErrorCode): string {
  switch (code) {
    case 'empty_parens':
      return 'Empty parentheses';
    case 'unclosed_paren':
      return 'Unclosed parenthesis';
    case 'unexpected_rparen':
      return 'Unexpected closing parenthesis';
    case 'missing_operand':
      return 'Missing operand';
    case 'unknown_symbol':
      return 'Unknown symbol';
    case 'unexpected_token':
    default:
      return 'Incomplete expression';
  }
}

function captureDragSnapshot(
  formulaBox: HTMLDivElement | null,
  tokenCount: number,
): DragSnapshot | null {
  if (!formulaBox) return null;
  const boxRect = formulaBox.getBoundingClientRect();
  const tokenEls = formulaBox.querySelectorAll<HTMLElement>('[data-formula-token-idx]');
  const tokenRects: SnapshottedTokenRect[] = [];
  tokenEls.forEach((el) => {
    const idx = Number(el.dataset.formulaTokenIdx);
    if (!Number.isFinite(idx)) return;
    const rect = el.getBoundingClientRect();
    tokenRects.push({
      idx,
      left: rect.left,
      right: rect.right,
      top: rect.top,
      bottom: rect.bottom,
      midX: rect.left + rect.width / 2,
      midY: rect.top + rect.height / 2,
      height: rect.height,
    });
  });
  tokenRects.sort((a, b) => a.idx - b.idx);
  return { boxRect, tokenRects, tokenCount };
}

function computeDropTarget(
  snapshot: DragSnapshot | null,
  clientX: number,
  clientY: number,
): { isOverFormula: boolean; dropIndex: number } {
  if (!snapshot) return { isOverFormula: false, dropIndex: 0 };
  const { boxRect, tokenRects, tokenCount } = snapshot;

  const isOverFormula =
    clientX >= boxRect.left - FORMULA_HIT_MARGIN_PX &&
    clientX <= boxRect.right + FORMULA_HIT_MARGIN_PX &&
    clientY >= boxRect.top - FORMULA_HIT_MARGIN_PX &&
    clientY <= boxRect.bottom + FORMULA_HIT_MARGIN_PX;

  if (!isOverFormula) {
    return { isOverFormula: false, dropIndex: tokenCount };
  }

  if (tokenRects.length === 0) {
    return { isOverFormula: true, dropIndex: 0 };
  }

  const rows: Array<{
    items: SnapshottedTokenRect[];
    top: number;
    bottom: number;
    midY: number;
  }> = [];

  for (const rect of tokenRects) {
    const lastRow = rows[rows.length - 1];
    if (!lastRow) {
      rows.push({
        items: [rect],
        top: rect.top,
        bottom: rect.bottom,
        midY: rect.midY,
      });
      continue;
    }
    const refHeight = Math.max(lastRow.bottom - lastRow.top, rect.height, 16);
    if (Math.abs(rect.midY - lastRow.midY) <= refHeight * 0.55) {
      lastRow.items.push(rect);
      lastRow.top = Math.min(lastRow.top, rect.top);
      lastRow.bottom = Math.max(lastRow.bottom, rect.bottom);
      lastRow.midY = (lastRow.top + lastRow.bottom) / 2;
    } else {
      rows.push({
        items: [rect],
        top: rect.top,
        bottom: rect.bottom,
        midY: rect.midY,
      });
    }
  }

  if (rows.length > 1) {
    if (clientY < boxRect.top) {
      return { isOverFormula: true, dropIndex: 0 };
    }
    if (clientY > boxRect.bottom) {
      return { isOverFormula: true, dropIndex: tokenCount };
    }
  }

  let targetRow = rows[0];
  let minDist = Math.abs(clientY - rows[0].midY);
  for (let i = 1; i < rows.length; i += 1) {
    const dist = Math.abs(clientY - rows[i].midY);
    if (dist < minDist) {
      minDist = dist;
      targetRow = rows[i];
    }
  }

  for (const rect of targetRow.items) {
    if (clientX < rect.midX) {
      return { isOverFormula: true, dropIndex: rect.idx };
    }
  }

  const lastInRow = targetRow.items[targetRow.items.length - 1];
  return {
    isOverFormula: true,
    dropIndex: Math.min(tokenCount, lastInRow.idx + 1),
  };
}

function resolveTone(def: LogicSymbolDef | undefined): LogicTokenTone {
  if (def?.tone) return def.tone;
  if (def?.kind === 'unary') return 'error';
  if (def?.kind === 'binary') return 'accent';
  return 'neutral';
}

function isParenSymbol(def: LogicSymbolDef | undefined): boolean {
  return def?.kind === 'lparen' || def?.kind === 'rparen';
}

function keypadToneClass(tone: LogicTokenTone, mono: boolean): string {
  const monoClass = mono ? 'font-mono' : '';
  if (tone === 'accent') {
    return `border-accent/35 bg-accent/10 text-accent hover:bg-accent/18 ${monoClass}`.trim();
  }
  if (tone === 'warning') {
    return `border-warning/35 bg-warning/10 text-warning hover:bg-warning/18 ${monoClass}`.trim();
  }
  if (tone === 'error') {
    return `border-error/35 bg-error/10 text-error hover:bg-error/18 ${monoClass}`.trim();
  }
  return `border-border-strong bg-bg-primary text-text-primary hover:bg-bg-hover ${monoClass}`.trim();
}

function symbolChipToneClass(tone: LogicTokenTone, mono: boolean): string {
  const monoClass = mono ? 'font-mono font-bold' : 'font-semibold';
  if (tone === 'accent') {
    return `border-accent/35 bg-accent/12 text-accent ${monoClass}`;
  }
  if (tone === 'warning') {
    return `border-warning/35 bg-warning/12 text-warning ${monoClass}`;
  }
  if (tone === 'error') {
    return `border-error/35 bg-error/12 text-error ${monoClass}`;
  }
  return `border-border-strong bg-bg-tertiary text-text-primary ${monoClass}`;
}

function symbolRemoveBtnClass(tone: LogicTokenTone): string {
  if (tone === 'error') {
    return 'opacity-75 hover:bg-error/15 hover:opacity-100';
  }
  if (tone === 'neutral') {
    return 'text-text-muted hover:bg-bg-hover hover:text-text-primary';
  }
  return 'opacity-75 hover:bg-bg-hover hover:opacity-100';
}

function previewChipColorClass(spec: PreviewTokenSpec): string {
  if (spec.isOperand) {
    return 'rounded-lg border-accent/60 bg-bg-secondary px-2 py-1 text-xs font-medium text-text-primary sm:text-sm';
  }
  const monoClass = spec.mono ? 'font-mono font-bold' : 'font-semibold';
  if (spec.tone === 'accent') {
    return `rounded-md border-accent/60 bg-accent/12 px-2 py-1 text-xs text-accent ${monoClass}`;
  }
  if (spec.tone === 'warning') {
    return `rounded-md border-warning/60 bg-warning/12 px-2 py-1 text-xs text-warning ${monoClass}`;
  }
  if (spec.tone === 'error') {
    return `rounded-md border-error/60 bg-error/12 px-2 py-1 text-xs text-error ${monoClass}`;
  }
  return `rounded-md border-border-strong bg-bg-tertiary px-2 py-1 text-xs text-text-primary ${monoClass}`;
}

function CursorCaret({ position }: { position: number }) {
  return (
    <span
      data-testid="formula-cursor"
      data-cursor-pos={position}
      aria-hidden="true"
      className="inline-block h-5 w-[2px] shrink-0 animate-pulse rounded-full bg-accent motion-reduce:animate-none"
    />
  );
}

function InsertionSlot({
  index,
  active,
  interactive,
  compact = false,
  onSelect,
}: {
  index: number;
  active: boolean;
  interactive: boolean;
  compact?: boolean;
  onSelect: (pos: number) => void;
}) {
  return (
    <span
      data-testid={`formula-slot-${index}`}
      onClick={(e) => {
        e.stopPropagation();
        if (interactive) onSelect(index);
      }}
      className={`inline-flex shrink-0 items-center justify-center rounded-sm transition-colors ${
        compact ? 'h-6 min-w-[6px]' : 'h-7 min-w-[8px]'
      } ${interactive ? 'cursor-text hover:bg-accent/15' : 'pointer-events-none'}`}
    >
      {active && <CursorCaret position={index} />}
    </span>
  );
}

function EdgeSlot({
  index,
  side,
  compact = false,
  plateAnchor = false,
  active,
  interactive,
  onSelect,
}: {
  index: number;
  side: 'left' | 'right';
  compact?: boolean;
  plateAnchor?: boolean;
  active: boolean;
  interactive: boolean;
  onSelect: (pos: number) => void;
}) {
  const anchorClass = plateAnchor
    ? side === 'left'
      ? 'self-start mt-1.5 h-7'
      : 'self-end mb-1.5 h-7'
    : 'self-center h-7';
  const posClass =
    side === 'left'
      ? compact
        ? '-left-[5px] w-[5px]'
        : '-left-[6px] w-[6px]'
      : compact
        ? 'left-0 w-[5px]'
        : 'left-0 w-[6px]';

  return (
    <span className={`relative inline-flex w-0 shrink-0 ${anchorClass}`}>
      <span
        data-testid={`formula-slot-${index}`}
        onClick={(e) => {
          e.stopPropagation();
          if (interactive) onSelect(index);
        }}
        className={`absolute inset-y-0 z-10 inline-flex items-center justify-center rounded-sm transition-colors ${posClass} ${
          interactive ? 'cursor-text hover:bg-accent/15' : 'pointer-events-none'
        }`}
      >
        {active && <CursorCaret position={index} />}
      </span>
    </span>
  );
}

function SeamSlot({
  index,
  active,
  interactive,
  alignTop = false,
  onSelect,
}: {
  index: number;
  active: boolean;
  interactive: boolean;
  alignTop?: boolean;
  onSelect: (pos: number) => void;
}) {
  return (
    <span
      data-testid={`formula-slot-${index}`}
      onClick={(e) => {
        e.stopPropagation();
        if (interactive) onSelect(index);
      }}
      className={`relative z-10 inline-flex w-0 shrink-0 items-center justify-center self-stretch ${
        interactive ? 'cursor-text' : 'pointer-events-none'
      }`}
    >
      {active && (
        <span
          className={`pointer-events-none absolute left-1/2 flex -translate-x-1/2 items-center ${
            alignTop ? 'top-2' : 'inset-y-0.5'
          }`}
        >
          <CursorCaret position={index} />
        </span>
      )}
    </span>
  );
}

export function LogicExprEditor<T = unknown>({
  tokens,
  cursor,
  symbols,
  parseResult: externalParseResult,
  onTokensChange,
  onCursorChange,
  onAddOperand,
  onClear,
  leadingActions,
  autoJoinSymbolKey,
  collapsible = true,
  expanded,
  onToggleExpanded,
  defaultExpanded = true,
  showTokenDelete,
  defaultShowTokenDelete = false,
  onShowTokenDeleteChange,
  allowToggleTokenDelete = true,
  renderOperand,
  labels,
  testIds,
  compact = false,
  className,
}: LogicExprEditorProps<T>) {
  const [internalExpanded, setInternalExpanded] = useState(defaultExpanded);
  const [internalShowDelete, setInternalShowDelete] = useState(defaultShowTokenDelete ?? false);
  const [dragState, setDragState] = useState<ActiveDragState<T> | null>(null);

  const formulaBoxRef = useRef<HTMLDivElement | null>(null);
  const pendingDragRef = useRef<PendingDrag<T> | null>(null);
  const activeDragRef = useRef<ActiveDragState<T> | null>(null);
  const snapshotRef = useRef<DragSnapshot | null>(null);
  const suppressClickRef = useRef(false);
  const suppressTimerRef = useRef<number | null>(null);
  const windowListenersCleanupRef = useRef<(() => void) | null>(null);
  const prevBodyUserSelectRef = useRef<string | null>(null);

  const isExpanded = collapsible ? (expanded ?? internalExpanded) : true;
  const effectiveShowDelete = showTokenDelete ?? internalShowDelete;
  const safeCursor = Math.max(0, Math.min(cursor, tokens.length));

  const symbolMap = useMemo(() => {
    const map = new Map<string, LogicSymbolDef>();
    for (const sym of symbols) {
      map.set(sym.key, sym);
    }
    return map;
  }, [symbols]);

  const internalParseResult = useMemo(
    () => (externalParseResult ? null : parseLogicTokens(tokens, symbols)),
    [externalParseResult, tokens, symbols],
  );
  const parseResult = externalParseResult ?? internalParseResult!;

  const availability = useMemo(
    () => getLogicSymbolAvailability(tokens, safeCursor, symbols),
    [tokens, safeCursor, symbols],
  );

  // Keep latest props in refs so window pointer listeners never read stale state
  const tokensRef = useRef(tokens);
  const safeCursorRef = useRef(safeCursor);
  const symbolsRef = useRef(symbols);
  const onTokensChangeRef = useRef(onTokensChange);
  useEffect(() => {
    tokensRef.current = tokens;
    safeCursorRef.current = safeCursor;
    symbolsRef.current = symbols;
    onTokensChangeRef.current = onTokensChange;
  }, [tokens, safeCursor, symbols, onTokensChange]);

  const toggleExpanded = () => {
    if (!collapsible) return;
    if (onToggleExpanded) {
      onToggleExpanded();
    } else {
      setInternalExpanded((v) => !v);
    }
  };

  const handleToggleShowDelete = () => {
    const next = !effectiveShowDelete;
    if (showTokenDelete === undefined) {
      setInternalShowDelete(next);
    }
    onShowTokenDeleteChange?.(next);
  };

  const symbolKeyToPreviewSpec = (symbolKey: string): PreviewTokenSpec => {
    const def = symbolMap.get(symbolKey);
    return {
      isOperand: false,
      label: def?.label ?? symbolKey,
      tone: resolveTone(def),
      mono: isParenSymbol(def),
    };
  };

  const tokenToPreviewSpec = (tok: LogicExprToken<T>): PreviewTokenSpec => {
    if (tok.kind === 'operand') {
      return {
        isOperand: true,
        label: tok.label,
        tone: 'neutral',
        mono: false,
      };
    }
    return symbolKeyToPreviewSpec(tok.symbolKey);
  };

  const errorMessage = useMemo(() => {
    if (parseResult.ok || !parseResult.errorCode) return null;
    return labels?.formatError
      ? labels.formatError(parseResult.errorCode)
      : defaultFormatError(parseResult.errorCode);
  }, [parseResult, labels]);

  const scheduleClickSuppressionReset = () => {
    if (suppressTimerRef.current !== null) {
      window.clearTimeout(suppressTimerRef.current);
    }
    suppressTimerRef.current = window.setTimeout(() => {
      suppressClickRef.current = false;
      suppressTimerRef.current = null;
    }, 0);
  };

  const restoreBodyUserSelect = () => {
    if (prevBodyUserSelectRef.current !== null && typeof document !== 'undefined') {
      document.body.style.userSelect = prevBodyUserSelectRef.current;
      prevBodyUserSelectRef.current = null;
    }
  };

  const clearDragSession = (wasActiveDrag: boolean) => {
    windowListenersCleanupRef.current?.();
    windowListenersCleanupRef.current = null;
    restoreBodyUserSelect();
    pendingDragRef.current = null;
    activeDragRef.current = null;
    snapshotRef.current = null;
    setDragState(null);
    if (wasActiveDrag) {
      suppressClickRef.current = true;
      scheduleClickSuppressionReset();
    }
  };

  useEffect(() => {
    return () => {
      windowListenersCleanupRef.current?.();
      windowListenersCleanupRef.current = null;
      restoreBodyUserSelect();
      if (suppressTimerRef.current !== null) {
        window.clearTimeout(suppressTimerRef.current);
        suppressTimerRef.current = null;
      }
    };
  }, []);

  const beginPointerTracking = (pending: PendingDrag<T>) => {
    windowListenersCleanupRef.current?.();
    windowListenersCleanupRef.current = null;
    pendingDragRef.current = pending;
    activeDragRef.current = null;
    snapshotRef.current = null;

    const handlePointerMove = (ev: PointerEvent) => {
      const curPending = pendingDragRef.current;
      if (!curPending || ev.pointerId !== curPending.pointerId) return;

      const curActive = activeDragRef.current;
      if (!curActive) {
        const dist = Math.hypot(ev.clientX - curPending.startX, ev.clientY - curPending.startY);
        if (dist < DRAG_THRESHOLD_PX) return;

        // Snapshot formula box & token rects BEFORE live preview shifts layout
        snapshotRef.current = captureDragSnapshot(formulaBoxRef.current, tokensRef.current.length);
        suppressClickRef.current = true;
        if (typeof document !== 'undefined' && prevBodyUserSelectRef.current === null) {
          prevBodyUserSelectRef.current = document.body.style.userSelect;
          document.body.style.userSelect = 'none';
        }

        const { isOverFormula, dropIndex } = computeDropTarget(
          snapshotRef.current,
          ev.clientX,
          ev.clientY,
        );

        const nextActive: ActiveDragState<T> =
          curPending.kind === 'symbol'
            ? {
                kind: 'symbol',
                symbolKey: curPending.symbolKey,
                clientX: ev.clientX,
                clientY: ev.clientY,
                isOverFormula,
                dropIndex,
              }
            : {
                kind: 'token',
                fromIndex: curPending.fromIndex,
                token: curPending.token,
                clientX: ev.clientX,
                clientY: ev.clientY,
                isOverFormula,
                dropIndex,
              };

        activeDragRef.current = nextActive;
        setDragState(nextActive);
        return;
      }

      const { isOverFormula, dropIndex } = computeDropTarget(
        snapshotRef.current,
        ev.clientX,
        ev.clientY,
      );

      const nextActive: ActiveDragState<T> = {
        ...curActive,
        clientX: ev.clientX,
        clientY: ev.clientY,
        isOverFormula,
        dropIndex,
      };
      activeDragRef.current = nextActive;
      setDragState(nextActive);
    };

    const handlePointerUp = (ev: PointerEvent) => {
      const curPending = pendingDragRef.current;
      if (!curPending || ev.pointerId !== curPending.pointerId) return;

      const curActive = activeDragRef.current;
      if (curActive) {
        const latestTokens = tokensRef.current;
        const latestCursor = safeCursorRef.current;
        const latestSymbols = symbolsRef.current;
        const { isOverFormula, dropIndex } = computeDropTarget(
          snapshotRef.current,
          ev.clientX,
          ev.clientY,
        );

        if (curActive.kind === 'symbol') {
          if (isOverFormula) {
            const res = insertLogicSymbolAt(latestTokens, curActive.symbolKey, {
              cursor: dropIndex,
              symbols: latestSymbols,
              smartAutoJoin: false,
            });
            onTokensChangeRef.current(res.tokens, res.cursor);
          }
        } else {
          if (isOverFormula) {
            const res = moveLogicToken(latestTokens, curActive.fromIndex, dropIndex);
            onTokensChangeRef.current(res.tokens, res.cursor);
          } else {
            const nextTokens = removeLogicTokenAt(latestTokens, curActive.fromIndex);
            const nextCursor =
              curActive.fromIndex < latestCursor
                ? Math.max(0, latestCursor - 1)
                : Math.min(latestCursor, nextTokens.length);
            onTokensChangeRef.current(nextTokens, nextCursor);
          }
        }
        clearDragSession(true);
      } else {
        clearDragSession(false);
      }
    };

    const handlePointerCancel = (ev: PointerEvent) => {
      const curPending = pendingDragRef.current;
      if (!curPending || ev.pointerId !== curPending.pointerId) return;
      clearDragSession(Boolean(activeDragRef.current));
    };

    const handleWindowKeyDown = (ev: globalThis.KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        clearDragSession(Boolean(activeDragRef.current));
      }
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerCancel);
    window.addEventListener('keydown', handleWindowKeyDown);

    windowListenersCleanupRef.current = () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerCancel);
      window.removeEventListener('keydown', handleWindowKeyDown);
    };
  };

  const handleSymbolPointerDown = (
    e: ReactPointerEvent<HTMLButtonElement>,
    symbolKey: string,
  ) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    beginPointerTracking({
      kind: 'symbol',
      symbolKey,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
    });
  };

  const handleTokenPointerDown = (
    e: ReactPointerEvent<HTMLSpanElement>,
    idx: number,
    token: LogicExprToken<T>,
  ) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.stopPropagation();
    beginPointerTracking({
      kind: 'token',
      fromIndex: idx,
      token,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
    });
  };

  const handleRemoveAt = (idx: number) => {
    const nextTokens = removeLogicTokenAt(tokens, idx);
    const nextCursor =
      idx < safeCursor ? Math.max(0, safeCursor - 1) : Math.min(safeCursor, nextTokens.length);
    onTokensChange(nextTokens, nextCursor);
  };

  const handleSymbolClick = (symbolKey: string, isAvailable: boolean) => {
    if (suppressClickRef.current) return;
    const res = insertLogicSymbolAt(tokens, symbolKey, {
      cursor: safeCursor,
      symbols,
      smartAutoJoin: isAvailable,
      autoJoinSymbolKey,
    });
    onTokensChange(res.tokens, res.cursor);
  };

  const handleBackspace = () => {
    if (tokens.length === 0 || safeCursor === 0) return;
    const nextTokens = removeLogicTokenAt(tokens, safeCursor - 1);
    onTokensChange(nextTokens, safeCursor - 1);
  };

  const handleClear = () => {
    if (onClear) {
      onClear();
    } else {
      onTokensChange([], 0);
    }
  };

  const handleFormulaKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      onCursorChange(Math.max(0, safeCursor - 1));
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      onCursorChange(Math.min(tokens.length, safeCursor + 1));
    } else if (e.key === 'Home') {
      e.preventDefault();
      onCursorChange(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      onCursorChange(tokens.length);
    } else if (e.key === 'Backspace') {
      if (safeCursor > 0) {
        e.preventDefault();
        handleBackspace();
      }
    } else if (e.key === 'Delete') {
      if (safeCursor < tokens.length) {
        e.preventDefault();
        const nextTokens = removeLogicTokenAt(tokens, safeCursor);
        onTokensChange(nextTokens, Math.min(safeCursor, nextTokens.length));
      }
    }
  };

  const formulaAriaLabel = labels?.formulaAriaLabel ?? 'Logic expression editor';
  const placeholderText = labels?.placeholder ?? 'Add items or drag symbols to build an expression';
  const addOperandText = labels?.addOperand ?? 'Add';
  const collapseText = labels?.collapse ?? 'Collapse';
  const expandText = labels?.expand ?? 'Expand';
  const moveLeftText = labels?.moveCursorLeft ?? 'Move cursor left';
  const moveRightText = labels?.moveCursorRight ?? 'Move cursor right';
  const backspaceText = labels?.backspace ?? 'Backspace';
  const clearText = labels?.clear ?? 'Clear';
  const dragSymbolHint = labels?.dragSymbolHint ?? 'Click or drag into formula bar';
  const symbolSyntaxWarnHint =
    labels?.symbolSyntaxWarnHint ??
    'Inserting here causes a syntax error (still clickable or draggable)';
  const dragToDeleteText = labels?.dragToDelete ?? 'Release to delete';
  const showTokenDeleteLabel = labels?.showTokenDeleteLabel ?? '显示删除';
  const showTokenDeleteHint =
    labels?.showTokenDeleteHint ?? '切换是否在每个块后显示删除按钮';
  const formatRemoveLabel = (lbl: string) =>
    labels?.removeToken ? labels.removeToken(lbl) : `Remove ${lbl}`;
  const formatToggleHint = (cur: string, target: string) =>
    labels?.toggleSymbolHint ? labels.toggleSymbolHint(cur, target) : `Click to switch ${cur} / ${target}`;

  const symbolBtnBase =
    'inline-flex min-h-10 min-w-[40px] touch-none select-none cursor-grab items-center justify-center rounded-lg border px-2.5 text-xs font-semibold transition-colors active:cursor-grabbing focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent sm:min-h-8 sm:min-w-[36px]';

  const softWarnClass = 'opacity-45 border-dashed hover:opacity-75';

  const actionBtnBase =
    'inline-flex min-h-10 items-center justify-center gap-1 rounded-lg border border-border bg-bg-primary px-2.5 text-xs font-medium text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-35 sm:min-h-8';

  const isDragging = dragState !== null;
  const isDeletePreview = dragState?.kind === 'token' && !dragState.isOverFormula;
  const isInsertOrReorderOverFormula = Boolean(dragState && dragState.isOverFormula);

  const formulaBorderClass = isInsertOrReorderOverFormula
    ? 'border-accent/60 bg-accent/5'
    : isDeletePreview
      ? 'border-error/45'
      : !parseResult.ok
        ? 'border-error/50'
        : 'border-border';

  const displayEntries = useMemo<DisplayTokenEntry<T>[]>(() => {
    if (dragState?.kind === 'token') {
      const remaining: DisplayTokenEntry<T>[] = tokens
        .map((token, origIdx) => ({ token, origIdx, previewMode: null }))
        .filter((item) => item.origIdx !== dragState.fromIndex);

      if (!dragState.isOverFormula) {
        return remaining;
      }

      const targetIdx = Math.max(
        0,
        Math.min(
          remaining.length,
          dragState.dropIndex > dragState.fromIndex
            ? dragState.dropIndex - 1
            : dragState.dropIndex,
        ),
      );
      return [
        ...remaining.slice(0, targetIdx),
        { token: dragState.token, origIdx: null, previewMode: 'reorder' },
        ...remaining.slice(targetIdx),
      ];
    }

    const baseEntries: DisplayTokenEntry<T>[] = tokens.map((token, origIdx) => ({
      token,
      origIdx,
      previewMode: null,
    }));

    if (dragState?.kind === 'symbol' && dragState.isOverFormula) {
      const insertAt = Math.max(0, Math.min(dragState.dropIndex, baseEntries.length));
      const previewToken: LogicExprToken<T> = {
        id: DRAG_PREVIEW_TOKEN_ID,
        kind: 'symbol',
        symbolKey: dragState.symbolKey,
      };
      return [
        ...baseEntries.slice(0, insertAt),
        { token: previewToken, origIdx: null, previewMode: 'insert' },
        ...baseEntries.slice(insertAt),
      ];
    }

    return baseEntries;
  }, [tokens, dragState]);

  const visualGroups = useMemo(
    () =>
      buildLogicVisualGroups(
        displayEntries.map((entry) => entry.token),
        symbols,
      ),
    [displayEntries, symbols],
  );

  const renderStandaloneToken = (token: LogicExprToken<T>, displayIdx: number) => {
    const entry = displayEntries[displayIdx];
    const previewMode = entry?.previewMode ?? null;
    const origIdx = entry?.origIdx ?? null;

    if (token.kind === 'operand') {
      if (previewMode) {
        return (
          <span
            data-drag-preview={previewMode}
            data-testid="formula-drag-preview"
            aria-hidden="true"
            className="pointer-events-none inline-flex max-w-full min-w-0 select-none items-center rounded-lg border border-dashed border-accent/60 bg-bg-secondary px-2 py-1 text-xs font-medium text-text-primary opacity-75 ring-2 ring-accent/35 sm:text-sm"
          >
            <span className="truncate">{token.label}</span>
          </span>
        );
      }

      const tokenIdx = origIdx ?? displayIdx;
      return (
        <span
          data-testid={`formula-token-${tokenIdx}`}
          data-formula-token-idx={tokenIdx}
          onPointerDown={(e) => handleTokenPointerDown(e, tokenIdx, token)}
          onClick={(e) => {
            e.stopPropagation();
            if (suppressClickRef.current) return;
            onCursorChange(tokenIdx + 1);
          }}
          className={`inline-flex max-w-full min-w-0 touch-none select-none cursor-grab items-center gap-1 rounded-lg border border-border bg-bg-secondary py-1 text-xs font-medium text-text-primary active:cursor-grabbing sm:text-sm ${
            effectiveShowDelete ? 'pl-2 pr-1' : 'px-2'
          }`}
        >
          {renderOperand ? (
            renderOperand(token)
          ) : (
            <span className="min-w-0 break-words">{token.label}</span>
          )}
          {effectiveShowDelete && (
            <button
              type="button"
              aria-label={formatRemoveLabel(token.label)}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                handleRemoveAt(tokenIdx);
              }}
              className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-text-muted transition hover:bg-error/10 hover:text-error focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </span>
      );
    }

    const def = symbolMap.get(token.symbolKey);
    const label = def?.label ?? token.symbolKey;
    const unmatchedParen = isParenSymbol(def);
    const tone: LogicTokenTone = unmatchedParen ? 'error' : resolveTone(def);
    const mono = unmatchedParen;

    if (previewMode) {
      const previewClass = unmatchedParen
        ? 'rounded-md border-error/60 bg-error/10 px-2 py-1 font-mono text-xs font-bold text-error'
        : previewChipColorClass({
            isOperand: false,
            label,
            tone,
            mono,
          });
      return (
        <span
          data-drag-preview={previewMode}
          data-testid="formula-drag-preview"
          aria-hidden="true"
          className={`pointer-events-none inline-flex max-w-full select-none items-center border border-dashed opacity-75 ring-2 ring-accent/35 ${previewClass}`}
        >
          <span className="truncate">{label}</span>
        </span>
      );
    }

    const tokenIdx = origIdx ?? displayIdx;
    const toggleTargetDef = def?.toggleTo ? symbolMap.get(def.toggleTo) : undefined;
    const canToggle = Boolean(toggleTargetDef);
    const toneClass = unmatchedParen
      ? 'border-error/40 bg-error/10 text-error font-mono font-bold'
      : symbolChipToneClass(tone, mono);

    return (
      <span
        data-testid={`formula-token-${tokenIdx}`}
        data-formula-token-idx={tokenIdx}
        onPointerDown={(e) => handleTokenPointerDown(e, tokenIdx, token)}
        onClick={(e) => {
          e.stopPropagation();
          if (suppressClickRef.current) return;
          if (canToggle) {
            onTokensChange(toggleLogicSymbolAt(tokens, tokenIdx, symbols), tokenIdx + 1);
          } else {
            onCursorChange(tokenIdx + 1);
          }
        }}
        className={`inline-flex touch-none select-none cursor-grab items-center gap-0.5 rounded-md border py-1 text-xs active:cursor-grabbing ${
          effectiveShowDelete
            ? canToggle
              ? 'pl-1.5 pr-1'
              : 'pl-2 pr-1'
            : canToggle
              ? 'px-1.5'
              : 'px-2'
        } ${toneClass}`}
      >
        {canToggle && toggleTargetDef ? (
          <button
            type="button"
            title={formatToggleHint(label, toggleTargetDef.label)}
            onClick={(e) => {
              e.stopPropagation();
              if (suppressClickRef.current) return;
              onTokensChange(toggleLogicSymbolAt(tokens, tokenIdx, symbols), tokenIdx + 1);
            }}
            className="cursor-pointer rounded px-0.5 transition hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            {label}
          </button>
        ) : (
          <span>{label}</span>
        )}
        {effectiveShowDelete && (
          <button
            type="button"
            aria-label={formatRemoveLabel(label)}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              handleRemoveAt(tokenIdx);
            }}
            className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${symbolRemoveBtnClass(tone)}`}
          >
            <X className="h-3 w-3" />
          </button>
        )}
      </span>
    );
  };

  const renderParenCap = (
    token: Extract<LogicExprToken<T>, { kind: 'symbol' }>,
    displayIdx: number,
  ) => {
    const entry = displayEntries[displayIdx];
    const previewMode = entry?.previewMode ?? null;
    const origIdx = entry?.origIdx ?? null;
    const def = symbolMap.get(token.symbolKey);
    const label = def?.label ?? token.symbolKey;

    if (previewMode) {
      return (
        <span
          data-drag-preview={previewMode}
          data-testid="formula-drag-preview"
          aria-hidden="true"
          className="pointer-events-none inline-flex select-none items-center rounded-md border border-dashed border-accent/60 bg-accent/12 px-1.5 py-0.5 font-mono text-xs font-bold text-accent opacity-75 ring-2 ring-accent/35"
        >
          <span>{label}</span>
        </span>
      );
    }

    const tokenIdx = origIdx ?? displayIdx;
    return (
      <span
        data-testid={`formula-token-${tokenIdx}`}
        data-formula-token-idx={tokenIdx}
        onPointerDown={(e) => handleTokenPointerDown(e, tokenIdx, token)}
        onClick={(e) => {
          e.stopPropagation();
          if (suppressClickRef.current) return;
          onCursorChange(tokenIdx + 1);
        }}
        className="inline-flex touch-none select-none cursor-grab items-center gap-0.5 rounded-md px-1 py-0.5 font-mono text-xs font-bold text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary active:cursor-grabbing"
      >
        <span>{label}</span>
        {effectiveShowDelete && (
          <button
            type="button"
            aria-label={formatRemoveLabel(label)}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              handleRemoveAt(tokenIdx);
            }}
            className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-text-muted transition hover:bg-error/10 hover:text-error focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <X className="h-3 w-3" />
          </button>
        )}
      </span>
    );
  };

  const renderNodeSequence = (
    nodes: readonly LogicVisualGroupNode<T>[],
    endSlotIndex: number,
    compactSlots: boolean,
  ): ReactNode => {
    if (nodes.length === 0) {
      return (
        <InsertionSlot
          index={endSlotIndex}
          active={isExpanded && !isDragging && safeCursor === endSlotIndex}
          interactive={!isDragging}
          compact={compactSlots}
          onSelect={onCursorChange}
        />
      );
    }

    return (
      <>
        {nodes.map((node, nodePos) => {
          const startIdx = getVisualNodeStartIndex(node);
          const isLast = nodePos === nodes.length - 1;
          const isPlateLike =
            node.kind === 'paren_group' ||
            (node.kind === 'unary_attach' && node.target.kind === 'paren_group');
          const nodeKey =
            node.kind === 'token'
              ? node.token.id
              : node.kind === 'paren_group'
                ? `pg-${node.openToken.id}-${node.closeToken.id}`
                : `ua-${node.unaryTokens[0].token.id}`;
          return (
            <span key={nodeKey} className="inline-flex max-w-full min-w-0 items-center">
              <EdgeSlot
                index={startIdx}
                side="left"
                compact={compactSlots}
                plateAnchor={isPlateLike}
                active={isExpanded && !isDragging && safeCursor === startIdx}
                interactive={!isDragging}
                onSelect={onCursorChange}
              />
              {renderVisualNode(node)}
              {isLast && (
                <EdgeSlot
                  index={endSlotIndex}
                  side="right"
                  compact={compactSlots}
                  plateAnchor={isPlateLike}
                  active={isExpanded && !isDragging && safeCursor === endSlotIndex}
                  interactive={!isDragging}
                  onSelect={onCursorChange}
                />
              )}
            </span>
          );
        })}
      </>
    );
  };

  const renderParenGroup = (
    node: LogicVisualParenGroup<T>,
    attachedTone?: UnaryAttachToneClasses,
  ): ReactNode => {
    const isPreviewPlate = Boolean(
      displayEntries[node.openIndex]?.previewMode ||
        displayEntries[node.closeIndex]?.previewMode,
    );
    const surfaceClass = attachedTone
      ? `flex-auto rounded-l-none rounded-r-xl ${attachedTone.plate}`
      : node.depth % 2 === 0
        ? 'rounded-xl border-border-strong/65 bg-bg-tertiary/75'
        : 'rounded-xl border-border-strong/80 bg-bg-primary/85';

    return (
      <span
        data-paren-plate="true"
        data-paren-depth={node.depth}
        className={`inline-flex max-w-full min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 border px-1.5 py-1 transition-colors ${surfaceClass} ${
          isPreviewPlate ? 'border-dashed' : ''
        }`}
      >
        {renderParenCap(node.openToken, node.openIndex)}
        {renderNodeSequence(node.children, node.closeIndex, true)}
        {renderParenCap(node.closeToken, node.closeIndex)}
      </span>
    );
  };

  const renderUnaryAttach = (node: LogicVisualUnaryAttach<T>): ReactNode => {
    const isGroupTarget = node.target.kind === 'paren_group';
    const lastUnary = node.unaryTokens[node.unaryTokens.length - 1];
    const lastUnaryTone = resolveTone(symbolMap.get(lastUnary.token.symbolKey));
    const targetAttachTone = unaryAttachToneClasses(lastUnaryTone);

    return (
      <span
        data-unary-attach="true"
        className="inline-flex max-w-full min-w-0 items-stretch gap-0"
      >
        {node.unaryTokens.map((unaryItem, uPos) => {
          const entry = displayEntries[unaryItem.index];
          const previewMode = entry?.previewMode ?? null;
          const origIdx = entry?.origIdx ?? null;
          const def = symbolMap.get(unaryItem.token.symbolKey);
          const label = def?.label ?? unaryItem.token.symbolKey;
          const tone = resolveTone(def);
          const toneClasses = unaryAttachToneClasses(tone);
          const radiusClass =
            uPos === 0
              ? isGroupTarget
                ? 'rounded-l-xl rounded-r-none'
                : 'rounded-l-lg rounded-r-none'
              : 'rounded-none';
          const alignPadClass = isGroupTarget
            ? 'items-start px-2 pt-2.5 pb-2'
            : 'items-center px-1.5 py-1';
          const seamIndex = unaryItem.index + 1;

          const toggleTargetDef = def?.toggleTo ? symbolMap.get(def.toggleTo) : undefined;
          const canToggle = Boolean(toggleTargetDef);

          return (
            <span key={unaryItem.token.id} className="contents">
              {previewMode ? (
                <span
                  data-drag-preview={previewMode}
                  data-testid="formula-drag-preview"
                  aria-hidden="true"
                  className={`pointer-events-none inline-flex shrink-0 select-none gap-0.5 border border-r-0 border-dashed text-xs font-semibold opacity-75 ring-2 ring-accent/35 ${radiusClass} ${alignPadClass} ${toneClasses.cap}`}
                >
                  <span>{label}</span>
                </span>
              ) : (
                (() => {
                  const tokenIdx = origIdx ?? unaryItem.index;
                  return (
                    <span
                      data-testid={`formula-token-${tokenIdx}`}
                      data-formula-token-idx={tokenIdx}
                      onPointerDown={(e) => handleTokenPointerDown(e, tokenIdx, unaryItem.token)}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (suppressClickRef.current) return;
                        if (canToggle) {
                          onTokensChange(
                            toggleLogicSymbolAt(tokens, tokenIdx, symbols),
                            tokenIdx + 1,
                          );
                        } else {
                          onCursorChange(tokenIdx + 1);
                        }
                      }}
                      className={`inline-flex shrink-0 touch-none select-none cursor-grab gap-0.5 border border-r-0 text-xs font-semibold active:cursor-grabbing ${radiusClass} ${alignPadClass} ${toneClasses.cap}`}
                    >
                      <span className="inline-flex items-center gap-0.5">
                        {canToggle && toggleTargetDef ? (
                          <button
                            type="button"
                            title={formatToggleHint(label, toggleTargetDef.label)}
                            onClick={(e) => {
                              e.stopPropagation();
                              if (suppressClickRef.current) return;
                              onTokensChange(
                                toggleLogicSymbolAt(tokens, tokenIdx, symbols),
                                tokenIdx + 1,
                              );
                            }}
                            className="cursor-pointer rounded px-0.5 transition hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                          >
                            {label}
                          </button>
                        ) : (
                          <span>{label}</span>
                        )}
                        {effectiveShowDelete && (
                          <button
                            type="button"
                            aria-label={formatRemoveLabel(label)}
                            onPointerDown={(e) => e.stopPropagation()}
                            onClick={(e) => {
                              e.stopPropagation();
                              handleRemoveAt(tokenIdx);
                            }}
                            className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${symbolRemoveBtnClass(tone)}`}
                          >
                            <X className="h-3 w-3" />
                          </button>
                        )}
                      </span>
                    </span>
                  );
                })()
              )}
              <SeamSlot
                index={seamIndex}
                active={isExpanded && !isDragging && safeCursor === seamIndex}
                interactive={!isDragging}
                alignTop={isGroupTarget}
                onSelect={onCursorChange}
              />
            </span>
          );
        })}

        {node.target.kind === 'paren_group'
          ? renderParenGroup(node.target, targetAttachTone)
          : (() => {
              const targetToken = node.target.token;
              const targetDisplayIdx = node.target.index;
              const targetEntry = displayEntries[targetDisplayIdx];
              const targetPreviewMode = targetEntry?.previewMode ?? null;
              const targetOrigIdx = targetEntry?.origIdx ?? null;

              if (targetPreviewMode) {
                return (
                  <span
                    data-drag-preview={targetPreviewMode}
                    data-testid="formula-drag-preview"
                    aria-hidden="true"
                    className={`pointer-events-none inline-flex max-w-full min-w-0 select-none items-center gap-1 rounded-r-lg rounded-l-none border border-dashed px-2 py-1 text-xs font-medium text-text-primary opacity-75 ring-2 ring-accent/35 sm:text-sm ${targetAttachTone.body}`}
                  >
                    <span className="truncate">{targetToken.label}</span>
                  </span>
                );
              }

              const tokenIdx = targetOrigIdx ?? targetDisplayIdx;
              return (
                <span
                  data-testid={`formula-token-${tokenIdx}`}
                  data-formula-token-idx={tokenIdx}
                  onPointerDown={(e) => handleTokenPointerDown(e, tokenIdx, targetToken)}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (suppressClickRef.current) return;
                    onCursorChange(tokenIdx + 1);
                  }}
                  className={`inline-flex max-w-full min-w-0 touch-none select-none cursor-grab items-center gap-1 rounded-r-lg rounded-l-none border py-1 text-xs font-medium text-text-primary active:cursor-grabbing sm:text-sm ${
                    effectiveShowDelete ? 'pl-2 pr-1' : 'px-2'
                  } ${targetAttachTone.body}`}
                >
                  {renderOperand ? (
                    renderOperand(targetToken)
                  ) : (
                    <span className="min-w-0 break-words">{targetToken.label}</span>
                  )}
                  {effectiveShowDelete && (
                    <button
                      type="button"
                      aria-label={formatRemoveLabel(targetToken.label)}
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleRemoveAt(tokenIdx);
                      }}
                      className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-text-muted transition hover:bg-error/10 hover:text-error focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </span>
              );
            })()}
      </span>
    );
  };

  const renderVisualNode = (node: LogicVisualGroupNode<T>): ReactNode => {
    if (node.kind === 'token') {
      return renderStandaloneToken(node.token, node.index);
    }
    if (node.kind === 'paren_group') {
      return renderParenGroup(node);
    }
    return renderUnaryAttach(node);
  };

  const renderFormulaContent = () => {
    if (displayEntries.length === 0) {
      return (
        <div className="flex min-w-0 items-center gap-1.5">
          {isExpanded && !isDragging && <CursorCaret position={0} />}
          <span className="select-none text-xs text-text-muted">{placeholderText}</span>
        </div>
      );
    }

    return renderNodeSequence(visualGroups, displayEntries.length, false);
  };

  const floatingGhostSpec: PreviewTokenSpec | null = dragState
    ? dragState.kind === 'symbol'
      ? symbolKeyToPreviewSpec(dragState.symbolKey)
      : tokenToPreviewSpec(dragState.token)
    : null;

  return (
    <div className={className ? `min-w-0 ${className}` : 'min-w-0'}>
      {/* Row 1: Formula Display & Token Strip */}
      <div
        ref={formulaBoxRef}
        role="group"
        aria-label={formulaAriaLabel}
        tabIndex={0}
        onClick={() => {
          if (suppressClickRef.current) return;
          onCursorChange(tokens.length);
        }}
        onKeyDown={handleFormulaKeyDown}
        data-testid={testIds?.formulaBox ?? 'logic-formula-box'}
        data-formula-box="true"
        className={`flex w-full max-w-full min-w-0 cursor-text items-center gap-2 rounded-xl border bg-bg-primary transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
          compact ? 'min-h-[36px] px-2 py-1.5' : 'min-h-[44px] px-2.5 py-2'
        } ${formulaBorderClass}`}
      >
        <div
          className={`flex max-w-full min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1.5 overflow-x-hidden overflow-y-auto px-1 py-0.5 ${
            compact ? 'max-h-[28vh]' : 'max-h-[34vh] px-1.5'
          }`}
        >
          {renderFormulaContent()}
        </div>

        {/* Right-aligned top action group (token delete toggle + collapse/expand) */}
        {(allowToggleTokenDelete !== false || collapsible) && (
          <div className="flex shrink-0 items-center gap-1.5 self-start">
            {allowToggleTokenDelete !== false && (
              <button
                type="button"
                data-testid="logic-toggle-token-delete"
                aria-pressed={effectiveShowDelete}
                aria-label={showTokenDeleteHint}
                title={showTokenDeleteHint}
                onClick={(e) => {
                  e.stopPropagation();
                  handleToggleShowDelete();
                }}
                className={`inline-flex min-h-8 min-w-8 shrink-0 items-center justify-center gap-1 rounded-lg border px-2 text-xs transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent sm:min-h-7 sm:min-w-0 ${
                  effectiveShowDelete
                    ? 'border-accent/45 bg-accent/12 font-semibold text-accent'
                    : 'border-border bg-bg-secondary/70 font-medium text-text-secondary hover:bg-bg-hover hover:text-text-primary'
                }`}
              >
                <CircleX className="h-3.5 w-3.5 shrink-0" />
                <span className="hidden sm:inline">{showTokenDeleteLabel}</span>
              </button>
            )}

            {collapsible && (
              <button
                type="button"
                aria-expanded={isExpanded}
                aria-label={isExpanded ? collapseText : expandText}
                title={isExpanded ? collapseText : expandText}
                onClick={(e) => {
                  e.stopPropagation();
                  toggleExpanded();
                }}
                className="inline-flex min-h-8 min-w-8 shrink-0 items-center justify-center gap-1 rounded-lg border border-border bg-bg-secondary px-2 text-xs font-medium text-text-secondary transition hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent sm:min-h-7 sm:min-w-0"
              >
                <span className="hidden sm:inline">{isExpanded ? collapseText : expandText}</span>
                {isExpanded ? (
                  <ChevronUp className="h-3.5 w-3.5 shrink-0" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5 shrink-0" />
                )}
              </button>
            )}
          </div>
        )}
      </div>

      {/* Inline syntax error hint (only when invalid) */}
      {errorMessage && (
        <div
          role="alert"
          data-testid="formula-syntax-error"
          className="mt-1.5 flex items-center gap-1 text-xs text-error"
        >
          <AlertCircle className="h-3.5 w-3.5 shrink-0" />
          <span>{errorMessage}</span>
        </div>
      )}

      {/* Row 2: Calculator Keypad */}
      {isExpanded && (
        <div
          data-testid={testIds?.keypad ?? 'logic-calculator-keypad'}
          className="flex flex-wrap items-center gap-1.5 pt-2"
        >
          {onAddOperand && (
            <button
              type="button"
              data-testid={testIds?.addOperand ?? 'keypad-add-operand'}
              onClick={onAddOperand}
              className="accent-action inline-flex min-h-10 items-center gap-1 rounded-lg px-3 text-xs font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent sm:min-h-8"
            >
              <Plus className="h-3.5 w-3.5 shrink-0" />
              <span>{addOperandText}</span>
            </button>
          )}

          {leadingActions}

          {symbols.map((sym) => {
            const isAvailable = Boolean(availability[sym.key]);
            const tone = resolveTone(sym);
            const mono = isParenSymbol(sym);
            const testId = testIds?.getSymbolTestId
              ? testIds.getSymbolTestId(sym)
              : `keypad-symbol-${sym.key}`;
            return (
              <button
                key={sym.key}
                type="button"
                data-testid={testId}
                data-symbol-key={sym.key}
                aria-label={sym.ariaLabel}
                aria-invalid={!isAvailable}
                title={isAvailable ? dragSymbolHint : symbolSyntaxWarnHint}
                onPointerDown={(e) => handleSymbolPointerDown(e, sym.key)}
                onClick={() => handleSymbolClick(sym.key, isAvailable)}
                className={`${symbolBtnBase} ${keypadToneClass(tone, mono)} ${
                  isAvailable ? '' : softWarnClass
                }`}
              >
                {sym.label}
              </button>
            );
          })}

          <div className="flex flex-wrap items-center gap-1.5 sm:ml-auto">
            <button
              type="button"
              data-testid="keypad-cursor-left"
              aria-label={moveLeftText}
              title={moveLeftText}
              disabled={safeCursor <= 0}
              onClick={() => onCursorChange(Math.max(0, safeCursor - 1))}
              className="inline-flex min-h-10 min-w-10 items-center justify-center rounded-lg border border-border bg-bg-primary text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-35 sm:min-h-8 sm:min-w-8"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>

            <button
              type="button"
              data-testid="keypad-cursor-right"
              aria-label={moveRightText}
              title={moveRightText}
              disabled={safeCursor >= tokens.length}
              onClick={() => onCursorChange(Math.min(tokens.length, safeCursor + 1))}
              className="inline-flex min-h-10 min-w-10 items-center justify-center rounded-lg border border-border bg-bg-primary text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-35 sm:min-h-8 sm:min-w-8"
            >
              <ChevronRight className="h-4 w-4" />
            </button>

            <button
              type="button"
              data-testid="keypad-backspace"
              disabled={tokens.length === 0 || safeCursor === 0}
              onClick={handleBackspace}
              className={actionBtnBase}
            >
              <Delete className="h-3.5 w-3.5 shrink-0" />
              <span>{backspaceText}</span>
            </button>

            <button
              type="button"
              data-testid="keypad-clear"
              disabled={tokens.length === 0}
              onClick={handleClear}
              className={actionBtnBase}
            >
              <RotateCcw className="h-3.5 w-3.5 shrink-0" />
              <span>{clearText}</span>
            </button>
          </div>
        </div>
      )}

      {/* Floating Drag Pill (Portal to body, never clipped by overflow) */}
      {dragState && floatingGhostSpec && (
        <ModalPortal>
          <div
            data-drag-ghost={isDeletePreview ? 'delete' : dragState.kind}
            data-testid={testIds?.dragGhost ?? 'logic-drag-ghost'}
            aria-hidden="true"
            style={{
              left: dragState.clientX,
              top: dragState.clientY,
              transform: 'translate(-50%, -50%)',
            }}
            className={`mxu-overlay-surface pointer-events-none fixed z-[1400] rounded-lg bg-bg-secondary shadow-lg ${
              isDeletePreview ? '' : 'ring-2 ring-accent/35'
            }`}
          >
            {isDeletePreview ? (
              <span className="inline-flex items-center gap-1.5 rounded-lg border border-error/60 bg-error/15 px-2.5 py-1 text-xs font-semibold text-error">
                <Trash2 className="h-3.5 w-3.5 shrink-0" />
                <span className="max-w-[160px] truncate">{floatingGhostSpec.label}</span>
                <span className="rounded bg-error/15 px-1.5 py-0.5 text-[10px] font-medium">
                  {dragToDeleteText}
                </span>
              </span>
            ) : (
              <span
                className={`inline-flex max-w-[200px] items-center border ${previewChipColorClass(floatingGhostSpec)}`}
              >
                <span className="truncate">{floatingGhostSpec.label}</span>
              </span>
            )}
          </div>
        </ModalPortal>
      )}
    </div>
  );
}
