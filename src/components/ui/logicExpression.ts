export type LogicSymbolKind = 'binary' | 'unary' | 'lparen' | 'rparen';

export type LogicTokenTone = 'accent' | 'warning' | 'error' | 'neutral';

export interface LogicSymbolDef {
  key: string;
  label: string;
  kind: LogicSymbolKind;
  precedence?: number;
  tone?: LogicTokenTone;
  toggleTo?: string;
  pairKey?: string;
  ariaLabel?: string;
}

export type LogicExprToken<T = unknown> =
  | { id: string; kind: 'operand'; label: string; value: T }
  | { id: string; kind: 'symbol'; symbolKey: string };

export type LogicAstNode<T = unknown> =
  | { kind: 'operand'; label: string; value: T }
  | { kind: 'unary'; symbolKey: string; operand: LogicAstNode<T> }
  | { kind: 'binary'; symbolKey: string; left: LogicAstNode<T>; right: LogicAstNode<T> };

export type LogicParseErrorCode =
  | 'empty_parens'
  | 'unclosed_paren'
  | 'unexpected_rparen'
  | 'missing_operand'
  | 'unexpected_token'
  | 'unknown_symbol';

export interface LogicParseResult<T = unknown> {
  ok: boolean;
  ast: LogicAstNode<T> | null;
  errorCode?: LogicParseErrorCode;
  errorIndex?: number;
}

let nextLogicTokenSeq = 0;

/**
 * Generate a unique sequential token ID for logic expression tokens.
 */
export function createLogicTokenId(): string {
  nextLogicTokenSeq += 1;
  return `ltok-${nextLogicTokenSeq}`;
}

/**
 * Create the standard 5-symbol boolean algebra definition set (`and`, `or`, `not`, `(`, `)`).
 */
export function createDefaultBooleanSymbols(labels?: {
  and?: string;
  or?: string;
  not?: string;
  lparen?: string;
  rparen?: string;
}): LogicSymbolDef[] {
  return [
    {
      key: 'and',
      label: labels?.and ?? 'AND',
      kind: 'binary',
      precedence: 20,
      tone: 'accent',
      toggleTo: 'or',
    },
    {
      key: 'or',
      label: labels?.or ?? 'OR',
      kind: 'binary',
      precedence: 10,
      tone: 'warning',
      toggleTo: 'and',
    },
    {
      key: 'not',
      label: labels?.not ?? 'NOT',
      kind: 'unary',
      precedence: 30,
      tone: 'error',
    },
    {
      key: 'lparen',
      label: labels?.lparen ?? '(',
      kind: 'lparen',
      tone: 'neutral',
      pairKey: 'rparen',
    },
    {
      key: 'rparen',
      label: labels?.rparen ?? ')',
      kind: 'rparen',
      tone: 'neutral',
      pairKey: 'lparen',
    },
  ];
}

function buildSymbolMap(symbols: readonly LogicSymbolDef[]): Map<string, LogicSymbolDef> {
  const map = new Map<string, LogicSymbolDef>();
  for (const sym of symbols) {
    map.set(sym.key, sym);
  }
  return map;
}

function isMatchingParenPair(lparen: LogicSymbolDef, rparen: LogicSymbolDef): boolean {
  if (lparen.kind !== 'lparen' || rparen.kind !== 'rparen') return false;
  if (lparen.pairKey !== undefined) {
    return rparen.key === lparen.pairKey;
  }
  if (rparen.pairKey !== undefined) {
    return lparen.key === rparen.pairKey;
  }
  return true;
}

function clampCursor(cursor: number | undefined, length: number): number {
  if (cursor === undefined || !Number.isFinite(cursor)) return length;
  return Math.max(0, Math.min(Math.trunc(cursor), length));
}

function findFirstBinaryKey(symbols: readonly LogicSymbolDef[]): string | null {
  const first = symbols.find((s) => s.kind === 'binary');
  return first ? first.key : null;
}

class LogicParseFailure extends Error {
  readonly errorCode: LogicParseErrorCode;
  readonly errorIndex: number;

  constructor(errorCode: LogicParseErrorCode, errorIndex: number) {
    super(errorCode);
    this.errorCode = errorCode;
    this.errorIndex = errorIndex;
  }
}

/**
 * Generic precedence-climbing parser for linear logic tokens supporting arbitrary
 * custom binary/unary operators, precedences, and parenthesis pairs.
 * Never throws on any token sequence.
 */
export function parseLogicTokens<T>(
  tokens: readonly LogicExprToken<T>[],
  symbols: readonly LogicSymbolDef[],
): LogicParseResult<T> {
  if (tokens.length === 0) {
    return { ok: true, ast: null };
  }

  const symbolMap = buildSymbolMap(symbols);
  let pos = 0;

  const parseExpr = (minPrec: number, afterOp: boolean): LogicAstNode<T> => {
    let left = parsePrefix(afterOp);

    while (pos < tokens.length) {
      const tok = tokens[pos];
      if (tok.kind !== 'symbol') break;
      const def = symbolMap.get(tok.symbolKey);
      if (!def) {
        throw new LogicParseFailure('unknown_symbol', pos);
      }
      if (def.kind !== 'binary') break;
      const prec = def.precedence ?? 10;
      if (prec <= minPrec) break;
      pos += 1;
      const right = parseExpr(prec, true);
      left = {
        kind: 'binary',
        symbolKey: def.key,
        left,
        right,
      };
    }

    return left;
  };

  const parsePrefix = (afterOp: boolean): LogicAstNode<T> => {
    if (pos >= tokens.length) {
      throw new LogicParseFailure('missing_operand', Math.max(0, pos - 1));
    }

    const tok = tokens[pos];
    if (tok.kind === 'operand') {
      pos += 1;
      return {
        kind: 'operand',
        label: tok.label,
        value: tok.value,
      };
    }

    if (tok.kind === 'symbol') {
      const def = symbolMap.get(tok.symbolKey);
      if (!def) {
        throw new LogicParseFailure('unknown_symbol', pos);
      }

      if (def.kind === 'unary') {
        pos += 1;
        const unaryPrec = def.precedence ?? 30;
        const operand = parseExpr(unaryPrec, true);
        return {
          kind: 'unary',
          symbolKey: def.key,
          operand,
        };
      }

      if (def.kind === 'lparen') {
        const openIdx = pos;
        pos += 1;
        if (pos >= tokens.length) {
          throw new LogicParseFailure('unclosed_paren', openIdx);
        }
        const peek = tokens[pos];
        if (peek.kind === 'symbol') {
          const peekDef = symbolMap.get(peek.symbolKey);
          if (!peekDef) {
            throw new LogicParseFailure('unknown_symbol', pos);
          }
          if (peekDef.kind === 'rparen') {
            if (isMatchingParenPair(def, peekDef)) {
              throw new LogicParseFailure('empty_parens', openIdx);
            }
            throw new LogicParseFailure('unexpected_rparen', pos);
          }
        }

        const inner = parseExpr(-Infinity, false);

        if (pos >= tokens.length) {
          throw new LogicParseFailure('unclosed_paren', openIdx);
        }
        const closeTok = tokens[pos];
        if (closeTok.kind === 'symbol') {
          const closeDef = symbolMap.get(closeTok.symbolKey);
          if (!closeDef) {
            throw new LogicParseFailure('unknown_symbol', pos);
          }
          if (closeDef.kind === 'rparen') {
            if (isMatchingParenPair(def, closeDef)) {
              pos += 1;
              return inner;
            }
            throw new LogicParseFailure('unexpected_rparen', pos);
          }
        }
        throw new LogicParseFailure('unexpected_token', pos);
      }

      if (def.kind === 'rparen') {
        if (afterOp) {
          throw new LogicParseFailure('missing_operand', pos);
        }
        throw new LogicParseFailure('unexpected_rparen', pos);
      }

      if (def.kind === 'binary') {
        throw new LogicParseFailure('missing_operand', pos);
      }
    }

    throw new LogicParseFailure('unexpected_token', pos);
  };

  try {
    const ast = parseExpr(-Infinity, false);
    if (pos < tokens.length) {
      const leftover = tokens[pos];
      if (leftover.kind === 'symbol') {
        const leftoverDef = symbolMap.get(leftover.symbolKey);
        if (!leftoverDef) {
          return {
            ok: false,
            ast: null,
            errorCode: 'unknown_symbol',
            errorIndex: pos,
          };
        }
        if (leftoverDef.kind === 'rparen') {
          return {
            ok: false,
            ast: null,
            errorCode: 'unexpected_rparen',
            errorIndex: pos,
          };
        }
      }
      return {
        ok: false,
        ast: null,
        errorCode: 'unexpected_token',
        errorIndex: pos,
      };
    }
    return { ok: true, ast };
  } catch (err) {
    if (err instanceof LogicParseFailure) {
      return {
        ok: false,
        ast: null,
        errorCode: err.errorCode,
        errorIndex: err.errorIndex,
      };
    }
    return {
      ok: false,
      ast: null,
      errorCode: 'unexpected_token',
      errorIndex: Math.max(0, Math.min(pos, tokens.length - 1)),
    };
  }
}

/**
 * Evaluate a parsed `LogicAstNode` with built-in `and`/`or`/`xor`/`not` support
 * plus optional custom binary/unary evaluators.
 * A `null` / `undefined` AST is neutral and evaluates to `true`.
 */
export function evaluateLogicAst<T>(
  ast: LogicAstNode<T> | null | undefined,
  evalOperand: (value: T) => boolean,
  evaluators?: {
    binary?: Record<string, (a: boolean, b: boolean) => boolean>;
    unary?: Record<string, (v: boolean) => boolean>;
  },
): boolean {
  if (!ast) return true;
  if (ast.kind === 'operand') {
    return Boolean(evalOperand(ast.value));
  }
  if (ast.kind === 'unary') {
    const val = evaluateLogicAst(ast.operand, evalOperand, evaluators);
    const custom = evaluators?.unary?.[ast.symbolKey];
    if (custom) return Boolean(custom(val));
    if (ast.symbolKey === 'not') return !val;
    throw new Error(`Unsupported unary logic operator: ${ast.symbolKey}`);
  }

  const custom = evaluators?.binary?.[ast.symbolKey];
  if (custom) {
    const left = evaluateLogicAst(ast.left, evalOperand, evaluators);
    const right = evaluateLogicAst(ast.right, evalOperand, evaluators);
    return Boolean(custom(left, right));
  }
  if (ast.symbolKey === 'and') {
    return (
      evaluateLogicAst(ast.left, evalOperand, evaluators) &&
      evaluateLogicAst(ast.right, evalOperand, evaluators)
    );
  }
  if (ast.symbolKey === 'or') {
    return (
      evaluateLogicAst(ast.left, evalOperand, evaluators) ||
      evaluateLogicAst(ast.right, evalOperand, evaluators)
    );
  }
  if (ast.symbolKey === 'xor') {
    return (
      evaluateLogicAst(ast.left, evalOperand, evaluators) !==
      evaluateLogicAst(ast.right, evalOperand, evaluators)
    );
  }
  throw new Error(`Unsupported binary logic operator: ${ast.symbolKey}`);
}

/**
 * Compute syntactic insertion availability for every symbol in `symbols` at `cursor`.
 */
export function getLogicSymbolAvailability<T>(
  tokens: readonly LogicExprToken<T>[],
  cursor: number,
  symbols: readonly LogicSymbolDef[],
): Record<string, boolean> {
  const symbolMap = buildSymbolMap(symbols);
  const pos = clampCursor(cursor, tokens.length);
  const prev = pos > 0 ? tokens[pos - 1] : null;
  const next = pos < tokens.length ? tokens[pos] : null;

  const prevDef = prev?.kind === 'symbol' ? symbolMap.get(prev.symbolKey) : undefined;
  const nextDef = next?.kind === 'symbol' ? symbolMap.get(next.symbolKey) : undefined;

  const prevIsOperandEnd = prev?.kind === 'operand' || prevDef?.kind === 'rparen';
  const nextBlocksPrefix = nextDef?.kind === 'binary' || nextDef?.kind === 'rparen';
  const nextAllowsClose =
    next === null || nextDef?.kind === 'binary' || nextDef?.kind === 'rparen';

  const openStack: LogicSymbolDef[] = [];
  for (let i = 0; i < pos; i += 1) {
    const tok = tokens[i];
    if (tok.kind !== 'symbol') continue;
    const def = symbolMap.get(tok.symbolKey);
    if (!def) continue;
    if (def.kind === 'lparen') {
      openStack.push(def);
    } else if (def.kind === 'rparen' && openStack.length > 0) {
      if (isMatchingParenPair(openStack[openStack.length - 1], def)) {
        openStack.pop();
      } else {
        for (let k = openStack.length - 1; k >= 0; k -= 1) {
          if (isMatchingParenPair(openStack[k], def)) {
            openStack.splice(k, 1);
            break;
          }
        }
      }
    }
  }

  const topOpen = openStack.length > 0 ? openStack[openStack.length - 1] : null;
  const availability: Record<string, boolean> = {};

  for (const sym of symbols) {
    if (sym.kind === 'binary') {
      availability[sym.key] = prevIsOperandEnd && !nextBlocksPrefix;
    } else if (sym.kind === 'unary') {
      const prevIsSameUnary = prev?.kind === 'symbol' && prev.symbolKey === sym.key;
      availability[sym.key] = !prevIsSameUnary && !nextBlocksPrefix;
    } else if (sym.kind === 'lparen') {
      availability[sym.key] = !nextBlocksPrefix;
    } else {
      availability[sym.key] =
        topOpen !== null &&
        isMatchingParenPair(topOpen, sym) &&
        prevIsOperandEnd &&
        nextAllowsClose;
    }
  }

  return availability;
}

/**
 * Insert one or more operands at `cursor`, optionally auto-joining with neighboring
 * operands/prefixes and wrapping multi-operand batches in parentheses.
 */
export function insertOperandsIntoLogicTokens<T>(
  tokens: readonly LogicExprToken<T>[],
  operands: ReadonlyArray<{ label: string; value: T }>,
  options?: {
    cursor?: number;
    joinSymbolKey?: string;
    autoJoinSymbolKey?: string | null;
    wrapParens?: [string, string];
    symbols?: readonly LogicSymbolDef[];
  },
): { tokens: LogicExprToken<T>[]; cursor: number } {
  const pos = clampCursor(options?.cursor, tokens.length);
  if (operands.length === 0) {
    return { tokens: [...tokens], cursor: pos };
  }

  const resolvedSymbols = options?.symbols ?? createDefaultBooleanSymbols();
  const symbolMap = buildSymbolMap(resolvedSymbols);
  const defaultBinary = findFirstBinaryKey(resolvedSymbols);

  const joinKey = options?.joinSymbolKey ?? defaultBinary;
  const autoJoinKey =
    options?.autoJoinSymbolKey === undefined ? defaultBinary : options.autoJoinSymbolKey;

  const prev = pos > 0 ? tokens[pos - 1] : null;
  const next = pos < tokens.length ? tokens[pos] : null;
  const prevDef = prev?.kind === 'symbol' ? symbolMap.get(prev.symbolKey) : undefined;
  const nextDef = next?.kind === 'symbol' ? symbolMap.get(next.symbolKey) : undefined;

  const prefix: LogicExprToken<T>[] = [];
  if (autoJoinKey && prev && (prev.kind === 'operand' || prevDef?.kind === 'rparen')) {
    prefix.push({ id: createLogicTokenId(), kind: 'symbol', symbolKey: autoJoinKey });
  }

  const core: LogicExprToken<T>[] = [];
  for (let i = 0; i < operands.length; i += 1) {
    if (i > 0 && joinKey) {
      core.push({ id: createLogicTokenId(), kind: 'symbol', symbolKey: joinKey });
    }
    core.push({
      id: createLogicTokenId(),
      kind: 'operand',
      label: operands[i].label,
      value: operands[i].value,
    });
  }

  const segment: LogicExprToken<T>[] =
    options?.wrapParens && operands.length > 1
      ? [
          { id: createLogicTokenId(), kind: 'symbol', symbolKey: options.wrapParens[0] },
          ...core,
          { id: createLogicTokenId(), kind: 'symbol', symbolKey: options.wrapParens[1] },
        ]
      : core;

  const suffix: LogicExprToken<T>[] = [];
  if (
    autoJoinKey &&
    next &&
    (next.kind === 'operand' || nextDef?.kind === 'unary' || nextDef?.kind === 'lparen')
  ) {
    suffix.push({ id: createLogicTokenId(), kind: 'symbol', symbolKey: autoJoinKey });
  }

  const nextTokens = [
    ...tokens.slice(0, pos),
    ...prefix,
    ...segment,
    ...suffix,
    ...tokens.slice(pos),
  ];

  return {
    tokens: nextTokens,
    cursor: pos + prefix.length + segment.length,
  };
}

/**
 * Insert a symbol at `cursor`. When `smartAutoJoin` is true, replaces an immediately
 * preceding binary operator or prepends `autoJoinSymbolKey` before unary/lparen after
 * an operand/rparen. When `smartAutoJoin` is false (raw click or drag-drop), inserts
 * the exact single symbol token with no extra tokens or replacement.
 */
export function insertLogicSymbolAt<T>(
  tokens: readonly LogicExprToken<T>[],
  symbolKey: string,
  options: {
    cursor?: number;
    symbols: readonly LogicSymbolDef[];
    smartAutoJoin?: boolean;
    autoJoinSymbolKey?: string | null;
  },
): { tokens: LogicExprToken<T>[]; cursor: number } {
  const pos = clampCursor(options.cursor, tokens.length);
  const symbolMap = buildSymbolMap(options.symbols);
  const def = symbolMap.get(symbolKey);

  if (!options.smartAutoJoin || !def) {
    const nextTokens = [
      ...tokens.slice(0, pos),
      { id: createLogicTokenId(), kind: 'symbol' as const, symbolKey },
      ...tokens.slice(pos),
    ];
    return { tokens: nextTokens, cursor: pos + 1 };
  }

  const prev = pos > 0 ? tokens[pos - 1] : null;
  const prevDef = prev?.kind === 'symbol' ? symbolMap.get(prev.symbolKey) : undefined;

  if (def.kind === 'binary') {
    if (prev?.kind === 'symbol' && prevDef?.kind === 'binary') {
      const nextTokens = [...tokens];
      nextTokens[pos - 1] = { ...prev, symbolKey };
      return { tokens: nextTokens, cursor: pos };
    }
    const nextTokens = [
      ...tokens.slice(0, pos),
      { id: createLogicTokenId(), kind: 'symbol' as const, symbolKey },
      ...tokens.slice(pos),
    ];
    return { tokens: nextTokens, cursor: pos + 1 };
  }

  if (def.kind === 'unary' || def.kind === 'lparen') {
    const rawAutoJoin =
      options.autoJoinSymbolKey === undefined
        ? findFirstBinaryKey(options.symbols)
        : options.autoJoinSymbolKey;
    const autoJoinKey = rawAutoJoin && symbolMap.has(rawAutoJoin) ? rawAutoJoin : null;

    const inserted: LogicExprToken<T>[] = [];
    if (autoJoinKey && prev && (prev.kind === 'operand' || prevDef?.kind === 'rparen')) {
      inserted.push({ id: createLogicTokenId(), kind: 'symbol', symbolKey: autoJoinKey });
    }
    inserted.push({ id: createLogicTokenId(), kind: 'symbol', symbolKey });

    const nextTokens = [
      ...tokens.slice(0, pos),
      ...inserted,
      ...tokens.slice(pos),
    ];
    return { tokens: nextTokens, cursor: pos + inserted.length };
  }

  const nextTokens = [
    ...tokens.slice(0, pos),
    { id: createLogicTokenId(), kind: 'symbol' as const, symbolKey },
    ...tokens.slice(pos),
  ];
  return { tokens: nextTokens, cursor: pos + 1 };
}

/**
 * Toggle a symbol token at `index` to its `toggleTo` target if defined and present in `symbols`.
 */
export function toggleLogicSymbolAt<T>(
  tokens: readonly LogicExprToken<T>[],
  index: number,
  symbols: readonly LogicSymbolDef[],
): LogicExprToken<T>[] {
  if (index < 0 || index >= tokens.length) return [...tokens];
  const target = tokens[index];
  if (target.kind !== 'symbol') return [...tokens];
  const symbolMap = buildSymbolMap(symbols);
  const def = symbolMap.get(target.symbolKey);
  if (!def?.toggleTo || !symbolMap.has(def.toggleTo)) {
    return [...tokens];
  }
  const next = [...tokens];
  next[index] = {
    ...target,
    symbolKey: def.toggleTo,
  };
  return next;
}

/**
 * Remove the token at `index` immutably.
 */
export function removeLogicTokenAt<T>(
  tokens: readonly LogicExprToken<T>[],
  index: number,
): LogicExprToken<T>[] {
  if (index < 0 || index >= tokens.length) return [...tokens];
  return [...tokens.slice(0, index), ...tokens.slice(index + 1)];
}

/**
 * Immutably move the token at `fromIndex` to target gap `toIndex` (`0..tokens.length`
 * in the original array coordinate system), returning `{ tokens, cursor: finalIndex + 1 }`.
 */
export function moveLogicToken<T>(
  tokens: readonly LogicExprToken<T>[],
  fromIndex: number,
  toIndex: number,
): { tokens: LogicExprToken<T>[]; cursor: number } {
  if (
    !Number.isFinite(fromIndex) ||
    !Number.isFinite(toIndex) ||
    tokens.length === 0
  ) {
    return { tokens: [...tokens], cursor: tokens.length };
  }
  const from = Math.trunc(fromIndex);
  if (from < 0 || from >= tokens.length) {
    return { tokens: [...tokens], cursor: tokens.length };
  }
  const clampedTo = Math.max(0, Math.min(Math.trunc(toIndex), tokens.length));
  const finalIndex = clampedTo > from ? clampedTo - 1 : clampedTo;
  const nextTokens = [...tokens];
  const [moved] = nextTokens.splice(from, 1);
  nextTokens.splice(finalIndex, 0, moved);
  return {
    tokens: nextTokens,
    cursor: finalIndex + 1,
  };
}

export type LogicVisualTokenLeaf<T = unknown> = {
  kind: 'token';
  token: LogicExprToken<T>;
  index: number;
};

export type LogicVisualParenGroup<T = unknown> = {
  kind: 'paren_group';
  openToken: Extract<LogicExprToken<T>, { kind: 'symbol' }>;
  openIndex: number;
  closeToken: Extract<LogicExprToken<T>, { kind: 'symbol' }>;
  closeIndex: number;
  children: LogicVisualGroupNode<T>[];
  depth: number;
};

export type LogicVisualUnaryAttach<T = unknown> = {
  kind: 'unary_attach';
  unaryTokens: Array<{
    token: Extract<LogicExprToken<T>, { kind: 'symbol' }>;
    index: number;
  }>;
  target:
    | { kind: 'token'; token: Extract<LogicExprToken<T>, { kind: 'operand' }>; index: number }
    | LogicVisualParenGroup<T>;
};

export type LogicVisualGroupNode<T = unknown> =
  | LogicVisualTokenLeaf<T>
  | LogicVisualParenGroup<T>
  | LogicVisualUnaryAttach<T>;

/**
 * Build a visual grouping tree for linear logic expression tokens:
 * - Pass 1 pairs matched `lparen` -> `rparen` tokens (respecting `pairKey`) into `paren_group`
 *   nodes with nesting `depth` starting at 0; unmatched parens remain plain `'token'` leaves.
 * - Pass 2 recursively attaches one or more consecutive `unary` tokens to an immediately
 *   following `'operand'` leaf or matched `'paren_group'` into a `'unary_attach'` node;
 *   dangling unary tokens remain plain `'token'` leaves.
 * Every input token appears in the returned tree exactly once in exact left-to-right order
 * with its original 0-based linear index preserved.
 */
export function buildLogicVisualGroups<T>(
  tokens: readonly LogicExprToken<T>[],
  symbols: readonly LogicSymbolDef[],
): LogicVisualGroupNode<T>[] {
  if (tokens.length === 0) return [];

  const symbolMap = buildSymbolMap(symbols);

  // Pass 1: Match lparen -> rparen via stack while keeping matched intervals strictly nested.
  const matchedCloseByOpen = new Map<number, number>();
  const openStack: Array<{ index: number; def: LogicSymbolDef }> = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.kind !== 'symbol') continue;
    const def = symbolMap.get(tok.symbolKey);
    if (!def) continue;

    if (def.kind === 'lparen') {
      openStack.push({ index: i, def });
    } else if (def.kind === 'rparen' && openStack.length > 0) {
      for (let k = openStack.length - 1; k >= 0; k -= 1) {
        if (isMatchingParenPair(openStack[k].def, def)) {
          matchedCloseByOpen.set(openStack[k].index, i);
          // Abandon any unclosed inner opens so matched pairs never cross.
          openStack.length = k;
          break;
        }
      }
    }
  }

  const isUnaryLeaf = (
    node: LogicVisualGroupNode<T>,
  ): node is {
    kind: 'token';
    token: Extract<LogicExprToken<T>, { kind: 'symbol' }>;
    index: number;
  } =>
    node.kind === 'token' &&
    node.token.kind === 'symbol' &&
    symbolMap.get(node.token.symbolKey)?.kind === 'unary';

  // Pass 2: Attach consecutive unary tokens to an immediately following operand or paren_group.
  const attachUnary = (nodes: LogicVisualGroupNode<T>[]): LogicVisualGroupNode<T>[] => {
    const out: LogicVisualGroupNode<T>[] = [];
    let i = 0;
    while (i < nodes.length) {
      if (isUnaryLeaf(nodes[i])) {
        const unaryTokens: Array<{
          token: Extract<LogicExprToken<T>, { kind: 'symbol' }>;
          index: number;
        }> = [];
        let j = i;
        while (j < nodes.length) {
          const cur = nodes[j];
          if (!isUnaryLeaf(cur)) break;
          unaryTokens.push({ token: cur.token, index: cur.index });
          j += 1;
        }

        const next = j < nodes.length ? nodes[j] : undefined;
        if (next && next.kind === 'paren_group') {
          out.push({
            kind: 'unary_attach',
            unaryTokens,
            target: next,
          });
          i = j + 1;
          continue;
        }
        if (next && next.kind === 'token' && next.token.kind === 'operand') {
          out.push({
            kind: 'unary_attach',
            unaryTokens,
            target: {
              kind: 'token',
              token: next.token,
              index: next.index,
            },
          });
          i = j + 1;
          continue;
        }

        for (let u = i; u < j; u += 1) {
          out.push(nodes[u]);
        }
        i = j;
        continue;
      }

      out.push(nodes[i]);
      i += 1;
    }
    return out;
  };

  const buildRange = (start: number, end: number, depth: number): LogicVisualGroupNode<T>[] => {
    const rawNodes: LogicVisualGroupNode<T>[] = [];
    let i = start;
    while (i < end) {
      const closeIndex = matchedCloseByOpen.get(i);
      if (closeIndex !== undefined && closeIndex < end) {
        const openTok = tokens[i];
        const closeTok = tokens[closeIndex];
        if (openTok.kind === 'symbol' && closeTok.kind === 'symbol') {
          rawNodes.push({
            kind: 'paren_group',
            openToken: openTok,
            openIndex: i,
            closeToken: closeTok,
            closeIndex,
            children: buildRange(i + 1, closeIndex, depth + 1),
            depth,
          });
          i = closeIndex + 1;
          continue;
        }
      }

      rawNodes.push({
        kind: 'token',
        token: tokens[i],
        index: i,
      });
      i += 1;
    }

    return attachUnary(rawNodes);
  };

  return buildRange(0, tokens.length, 0);
}
