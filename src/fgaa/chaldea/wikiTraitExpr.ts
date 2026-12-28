import i18n from 'i18next';
import {
  createDefaultBooleanSymbols,
  createLogicTokenId,
  getLogicSymbolAvailability,
  insertLogicSymbolAt,
  insertOperandsIntoLogicTokens,
  moveLogicToken,
  parseLogicTokens,
  removeLogicTokenAt,
  toggleLogicSymbolAt,
  type LogicAstNode,
  type LogicExprToken,
} from '../../components/ui/logicExpression.ts';
import type {
  SkillEffectRow,
  TraitExprGroup,
  TraitExprNode,
  TraitExprTerm,
  WikiTraitLink,
} from './chaldeaDataStore';

function twExpr(key: string, defaultValue: string): string {
  if (!i18n.isInitialized) return defaultValue;
  return i18n.t(key, { ns: 'fgaa', defaultValue });
}

/**
 * Normalize any nullable `TraitExprNode` into a root `TraitExprGroup`
 * so the visual logic expression editor can always add/remove/parenthesize nodes uniformly.
 */
export function normalizeToRootGroup(expr: TraitExprNode | null | undefined): TraitExprGroup {
  if (!expr) {
    return { kind: 'group', op: 'and', negated: false, children: [] };
  }
  if (expr.kind === 'group') {
    return cloneTraitExpr(expr) as TraitExprGroup;
  }
  return {
    kind: 'group',
    op: 'and',
    negated: false,
    children: [cloneTraitExpr(expr)],
  };
}

export function cloneTraitExpr(node: TraitExprNode): TraitExprNode {
  if (node.kind === 'term') {
    return {
      kind: 'term',
      traitId: node.traitId,
      name: node.name,
      negated: Boolean(node.negated),
    };
  }
  return {
    kind: 'group',
    op: node.op === 'or' ? 'or' : 'and',
    negated: Boolean(node.negated),
    children: node.children.map(cloneTraitExpr),
  };
}

/**
 * Count total leaf trait terms inside a boolean expression tree.
 */
export function countExprTerms(node: TraitExprNode | null | undefined): number {
  if (!node) return 0;
  if (node.kind === 'term') return 1;
  return node.children.reduce((acc, child) => acc + countExprTerms(child), 0);
}

/**
 * Returns true iff the expression tree contains at least one concrete trait term.
 */
export function hasActiveTraitTerms(node: TraitExprNode | null | undefined): boolean {
  return countExprTerms(node) > 0;
}

/**
 * Collect all unique leaf trait IDs referenced anywhere inside the expression tree.
 */
export function collectExprTraitIds(node: TraitExprNode | null | undefined): number[] {
  const out = new Set<number>();
  const walk = (n: TraitExprNode | null | undefined) => {
    if (!n) return;
    if (n.kind === 'term') {
      out.add(n.traitId);
      return;
    }
    for (const c of n.children) walk(c);
  };
  walk(node);
  return Array.from(out);
}

/**
 * Evaluate a boolean trait expression tree (supporting AND / OR / NOT / arbitrary nested brackets)
 * against an entity's trait ID set.
 * An empty group (with no leaf terms) is neutral and evaluates to `true`.
 */
export function evaluateTraitExpr(
  node: TraitExprNode | null | undefined,
  traitIdSet: ReadonlySet<number>,
): boolean {
  if (!node) return true;
  if (node.kind === 'term') {
    const has = traitIdSet.has(node.traitId);
    return node.negated ? !has : has;
  }
  const activeChildren = node.children.filter((c) => hasActiveTraitTerms(c));
  if (activeChildren.length === 0) return true;
  const raw =
    node.op === 'or'
      ? activeChildren.some((c) => evaluateTraitExpr(c, traitIdSet))
      : activeChildren.every((c) => evaluateTraitExpr(c, traitIdSet));
  return node.negated ? !raw : raw;
}

/**
 * Format a boolean trait expression tree into a concise, unambiguous Chinese formula
 * using `且` (AND), `或` (OR), `非` (NOT), and parentheses `( ... )`.
 */
export function formatTraitExprFormula(
  node: TraitExprNode | null | undefined,
  isRoot = true,
): string {
  if (!node) return '';
  const notOp = twExpr('wiki.traitExpr.notOp', '非');
  const andOp = twExpr('wiki.traitExpr.andOp', '且');
  const orOp = twExpr('wiki.traitExpr.orOp', '或');
  if (node.kind === 'term') {
    return node.negated ? `${notOp} ${node.name}` : node.name;
  }
  const parts = node.children
    .map((c) => formatTraitExprFormula(c, false))
    .filter((s) => s.length > 0);
  if (parts.length === 0) return '';
  const sep = node.op === 'or' ? ` ${orOp} ` : ` ${andOp} `;
  const inner = parts.join(sep);
  if (node.negated) {
    return `${notOp}(${inner})`;
  }
  if (!isRoot && parts.length > 1) {
    return `(${inner})`;
  }
  return inner;
}

function updateNodeAtPath(
  node: TraitExprNode,
  path: number[],
  updater: (target: TraitExprNode) => TraitExprNode | null,
): TraitExprNode | null {
  if (path.length === 0) {
    return updater(node);
  }
  if (node.kind !== 'group') return node;
  const [head, ...rest] = path;
  if (head < 0 || head >= node.children.length) return node;
  const nextChildren: TraitExprNode[] = [];
  for (let i = 0; i < node.children.length; i += 1) {
    if (i === head) {
      const updated = updateNodeAtPath(node.children[i], rest, updater);
      if (updated) nextChildren.push(updated);
    } else {
      nextChildren.push(node.children[i]);
    }
  }
  return { ...node, children: nextChildren };
}

export function addTermAtPath(
  root: TraitExprGroup,
  groupPath: number[],
  traitId: number,
  name: string,
  negated = false,
): TraitExprGroup {
  const next = updateNodeAtPath(root, groupPath, (target) => {
    if (target.kind !== 'group') return target;
    // Avoid adding exact duplicate term inside the same group
    const dup = target.children.some(
      (c) => c.kind === 'term' && c.traitId === traitId && Boolean(c.negated) === negated,
    );
    if (dup) return target;
    const term: TraitExprTerm = { kind: 'term', traitId, name, negated };
    return { ...target, children: [...target.children, term] };
  });
  return (next && next.kind === 'group' ? next : root) as TraitExprGroup;
}

export function addBracketGroupAtPath(
  root: TraitExprGroup,
  groupPath: number[],
  presetChildren: TraitExprNode[] = [],
  overrideOp?: 'and' | 'or',
): TraitExprGroup {
  const next = updateNodeAtPath(root, groupPath, (target) => {
    if (target.kind !== 'group') return target;
    const childOp: 'and' | 'or' = overrideOp ?? (target.op === 'and' ? 'or' : 'and');
    const subGroup: TraitExprGroup = {
      kind: 'group',
      op: childOp,
      negated: false,
      children: presetChildren.map(cloneTraitExpr),
    };
    return { ...target, children: [...target.children, subGroup] };
  });
  return (next && next.kind === 'group' ? next : root) as TraitExprGroup;
}

export function wrapNodeInBracket(root: TraitExprGroup, nodePath: number[]): TraitExprGroup {
  if (nodePath.length === 0) return root;
  const parentPath = nodePath.slice(0, -1);
  let parentOp: 'and' | 'or' = root.op;
  let cur: TraitExprNode = root;
  for (const idx of parentPath) {
    if (cur.kind === 'group' && cur.children[idx]) {
      cur = cur.children[idx];
      if (cur.kind === 'group') parentOp = cur.op;
    }
  }
  const next = updateNodeAtPath(root, nodePath, (target) => ({
    kind: 'group',
    op: parentOp === 'and' ? 'or' : 'and',
    negated: false,
    children: [cloneTraitExpr(target)],
  }));
  return (next && next.kind === 'group' ? next : root) as TraitExprGroup;
}

export function toggleNegateAtPath(root: TraitExprGroup, nodePath: number[]): TraitExprGroup {
  const next = updateNodeAtPath(root, nodePath, (target) => ({
    ...target,
    negated: !target.negated,
  }));
  return (next && next.kind === 'group' ? next : root) as TraitExprGroup;
}

export function toggleGroupOpAtPath(root: TraitExprGroup, groupPath: number[]): TraitExprGroup {
  const next = updateNodeAtPath(root, groupPath, (target) => {
    if (target.kind !== 'group') return target;
    return { ...target, op: target.op === 'and' ? 'or' : 'and' };
  });
  return (next && next.kind === 'group' ? next : root) as TraitExprGroup;
}

export function removeNodeAtPath(root: TraitExprGroup, nodePath: number[]): TraitExprGroup {
  if (nodePath.length === 0) {
    return { kind: 'group', op: root.op, negated: false, children: [] };
  }
  const next = updateNodeAtPath(root, nodePath, () => null);
  return (next && next.kind === 'group' ? next : root) as TraitExprGroup;
}

export interface TraitOperand {
  traitId: number;
  name: string;
}

export type TraitExprToken =
  | { id: string; kind: 'term'; traitId: number; name: string }
  | { id: string; kind: 'op'; op: 'and' | 'or' }
  | { id: string; kind: 'not' }
  | { id: string; kind: 'lparen' }
  | { id: string; kind: 'rparen' };

export type TraitTokenParseErrorCode =
  | 'empty_parens'
  | 'unclosed_paren'
  | 'unexpected_rparen'
  | 'missing_operand'
  | 'unexpected_token';

export interface TraitTokenParseResult {
  ok: boolean;
  expr: TraitExprGroup | null;
  errorCode?: TraitTokenParseErrorCode;
  errorIndex?: number;
}

export interface TokenInsertAvailability {
  canAnd: boolean;
  canOr: boolean;
  canNot: boolean;
  canLParen: boolean;
  canRParen: boolean;
}

const DEFAULT_TRAIT_LOGIC_SYMBOLS = createDefaultBooleanSymbols();

export function traitTokensToLogicTokens(
  tokens: readonly TraitExprToken[],
): LogicExprToken<TraitOperand>[] {
  return tokens.map((tok) => {
    if (tok.kind === 'term') {
      return {
        id: tok.id,
        kind: 'operand',
        label: tok.name,
        value: { traitId: tok.traitId, name: tok.name },
      };
    }
    if (tok.kind === 'op') {
      return { id: tok.id, kind: 'symbol', symbolKey: tok.op };
    }
    return { id: tok.id, kind: 'symbol', symbolKey: tok.kind };
  });
}

export function logicTokensToTraitTokens(
  tokens: readonly LogicExprToken<TraitOperand>[],
): TraitExprToken[] {
  const out: TraitExprToken[] = [];
  for (const tok of tokens) {
    if (tok.kind === 'operand') {
      out.push({
        id: tok.id,
        kind: 'term',
        traitId: tok.value.traitId,
        name: tok.value.name || tok.label,
      });
    } else if (tok.symbolKey === 'and' || tok.symbolKey === 'or') {
      out.push({ id: tok.id, kind: 'op', op: tok.symbolKey });
    } else if (
      tok.symbolKey === 'not' ||
      tok.symbolKey === 'lparen' ||
      tok.symbolKey === 'rparen'
    ) {
      out.push({ id: tok.id, kind: tok.symbolKey });
    }
  }
  return out;
}

function makeTermToken(traitId: number, name: string): TraitExprToken {
  return { id: createLogicTokenId(), kind: 'term', traitId, name };
}

function makeOpToken(op: 'and' | 'or'): TraitExprToken {
  return { id: createLogicTokenId(), kind: 'op', op };
}

function makeNotToken(): TraitExprToken {
  return { id: createLogicTokenId(), kind: 'not' };
}

function makeLParenToken(): TraitExprToken {
  return { id: createLogicTokenId(), kind: 'lparen' };
}

function makeRParenToken(): TraitExprToken {
  return { id: createLogicTokenId(), kind: 'rparen' };
}

function unwrapSingleNonNegatedGroup(node: TraitExprNode): TraitExprNode {
  let cur = node;
  while (cur.kind === 'group' && !cur.negated) {
    const active = cur.children.filter((c) => hasActiveTraitTerms(c));
    if (active.length === 1) {
      cur = active[0];
    } else {
      break;
    }
  }
  return cur;
}

function emitNodeTokens(
  node: TraitExprNode,
  parentOp: 'and' | 'or' | null,
  out: TraitExprToken[],
): void {
  if (!hasActiveTraitTerms(node)) return;

  const unwrapped = unwrapSingleNonNegatedGroup(node);

  if (unwrapped.kind === 'term') {
    if (unwrapped.negated) {
      out.push(makeNotToken());
    }
    out.push(makeTermToken(unwrapped.traitId, unwrapped.name));
    return;
  }

  const active = unwrapped.children.filter((c) => hasActiveTraitTerms(c));
  if (active.length === 0) return;

  if (unwrapped.negated) {
    if (active.length === 1) {
      const only = active[0];
      if (only.kind === 'term' && !only.negated) {
        out.push(makeNotToken(), makeTermToken(only.traitId, only.name));
        return;
      }
      out.push(makeNotToken(), makeLParenToken());
      emitNodeTokens(only, null, out);
      out.push(makeRParenToken());
      return;
    }
    out.push(makeNotToken(), makeLParenToken());
    for (let i = 0; i < active.length; i += 1) {
      if (i > 0) out.push(makeOpToken(unwrapped.op));
      emitNodeTokens(active[i], unwrapped.op, out);
    }
    out.push(makeRParenToken());
    return;
  }

  // Non-negated group with >= 2 active children (single-child non-negated groups were unwrapped above)
  const needsParens = parentOp !== null && unwrapped.op !== parentOp;
  if (needsParens) out.push(makeLParenToken());
  for (let i = 0; i < active.length; i += 1) {
    if (i > 0) out.push(makeOpToken(unwrapped.op));
    emitNodeTokens(active[i], unwrapped.op, out);
  }
  if (needsParens) out.push(makeRParenToken());
}

/**
 * Flatten any `TraitExprNode` into a minimal-parentheses linear token array
 * suitable for the calculator-style token formula editor.
 */
export function exprToTokens(node: TraitExprNode | null | undefined): TraitExprToken[] {
  if (!node || !hasActiveTraitTerms(node)) return [];
  const out: TraitExprToken[] = [];
  emitNodeTokens(node, null, out);
  return out;
}

function logicAstToTraitExprNode(ast: LogicAstNode<TraitOperand>): TraitExprNode {
  if (ast.kind === 'operand') {
    return {
      kind: 'term',
      traitId: ast.value.traitId,
      name: ast.value.name,
      negated: false,
    };
  }
  if (ast.kind === 'unary') {
    const inner = logicAstToTraitExprNode(ast.operand);
    return {
      ...inner,
      negated: !inner.negated,
    };
  }
  const op: 'and' | 'or' = ast.symbolKey === 'or' ? 'or' : 'and';
  const children: TraitExprNode[] = [];
  const collect = (node: LogicAstNode<TraitOperand>) => {
    if (node.kind === 'binary' && node.symbolKey === op) {
      collect(node.left);
      collect(node.right);
    } else {
      children.push(logicAstToTraitExprNode(node));
    }
  };
  collect(ast);
  return {
    kind: 'group',
    op,
    negated: false,
    children,
  };
}

/**
 * Parse linear boolean trait tokens into a `TraitExprGroup` AST with standard precedence
 * (`OR < AND < NOT < atom`), delegating to the generic `logicExpression` parser.
 */
export function parseTokensToExpr(tokens: readonly TraitExprToken[]): TraitTokenParseResult {
  if (tokens.length === 0) {
    return {
      ok: true,
      expr: { kind: 'group', op: 'and', negated: false, children: [] },
    };
  }

  const parsed = parseLogicTokens(
    traitTokensToLogicTokens(tokens),
    DEFAULT_TRAIT_LOGIC_SYMBOLS,
  );
  if (!parsed.ok || !parsed.ast) {
    const errorCode: TraitTokenParseErrorCode =
      parsed.errorCode && parsed.errorCode !== 'unknown_symbol'
        ? parsed.errorCode
        : 'unexpected_token';
    return {
      ok: false,
      expr: null,
      errorCode,
      errorIndex: parsed.errorIndex,
    };
  }

  return {
    ok: true,
    expr: normalizeToRootGroup(logicAstToTraitExprNode(parsed.ast)),
  };
}

/**
 * Compute foolproof keypad availability states at the given insertion `cursor`.
 */
export function getTokenInsertAvailability(
  tokens: readonly TraitExprToken[],
  cursor = tokens.length,
): TokenInsertAvailability {
  const avail = getLogicSymbolAvailability(
    traitTokensToLogicTokens(tokens),
    cursor,
    DEFAULT_TRAIT_LOGIC_SYMBOLS,
  );
  return {
    canAnd: Boolean(avail.and),
    canOr: Boolean(avail.or),
    canNot: Boolean(avail.not),
    canLParen: Boolean(avail.lparen),
    canRParen: Boolean(avail.rparen),
  };
}

/**
 * Insert one or more traits at `cursor`, automatically connecting with `'and'`
 * when adjacent to neighboring operands or prefixes.
 */
export function insertTraitsIntoTokens(
  tokens: readonly TraitExprToken[],
  items: ReadonlyArray<{ traitId: number; name: string }>,
  options?: { cursor?: number; joinOp?: 'and' | 'or'; wrapInParens?: boolean },
): { tokens: TraitExprToken[]; cursor: number } {
  const result = insertOperandsIntoLogicTokens(
    traitTokensToLogicTokens(tokens),
    items.map((item) => ({ label: item.name, value: { traitId: item.traitId, name: item.name } })),
    {
      cursor: options?.cursor,
      joinSymbolKey: options?.joinOp === 'or' ? 'or' : 'and',
      autoJoinSymbolKey: 'and',
      wrapParens: options?.wrapInParens ? ['lparen', 'rparen'] : undefined,
      symbols: DEFAULT_TRAIT_LOGIC_SYMBOLS,
    },
  );
  return {
    tokens: logicTokensToTraitTokens(result.tokens),
    cursor: result.cursor,
  };
}

/**
 * Insert a logical operator or parenthesis symbol at `cursor`, automatically
 * replacing a previous adjacent op or inserting `'and'` before `'not'` / `'('` after an operand.
 */
export function insertSymbolIntoTokens(
  tokens: readonly TraitExprToken[],
  symbol: 'and' | 'or' | 'not' | 'lparen' | 'rparen',
  cursor = tokens.length,
): { tokens: TraitExprToken[]; cursor: number } {
  const result = insertLogicSymbolAt(traitTokensToLogicTokens(tokens), symbol, {
    cursor,
    symbols: DEFAULT_TRAIT_LOGIC_SYMBOLS,
    smartAutoJoin: true,
    autoJoinSymbolKey: 'and',
  });
  return {
    tokens: logicTokensToTraitTokens(result.tokens),
    cursor: result.cursor,
  };
}

/**
 * Insert the exact single symbol token at clamped `index` (default `tokens.length`)
 * with NO auto-inserted `'and'` and NO operator replacement.
 */
export function insertRawSymbolAt(
  tokens: readonly TraitExprToken[],
  symbol: 'and' | 'or' | 'not' | 'lparen' | 'rparen',
  index = tokens.length,
): { tokens: TraitExprToken[]; cursor: number } {
  const result = insertLogicSymbolAt(traitTokensToLogicTokens(tokens), symbol, {
    cursor: index,
    symbols: DEFAULT_TRAIT_LOGIC_SYMBOLS,
    smartAutoJoin: false,
  });
  return {
    tokens: logicTokensToTraitTokens(result.tokens),
    cursor: result.cursor,
  };
}

/**
 * Immutably move the token at `fromIndex` to target gap `toIndex` (`0..tokens.length`
 * in the original array coordinate system), returning `{ tokens, cursor: finalIndex + 1 }`.
 */
export function moveToken(
  tokens: readonly TraitExprToken[],
  fromIndex: number,
  toIndex: number,
): { tokens: TraitExprToken[]; cursor: number } {
  const result = moveLogicToken(traitTokensToLogicTokens(tokens), fromIndex, toIndex);
  return {
    tokens: logicTokensToTraitTokens(result.tokens),
    cursor: result.cursor,
  };
}

/**
 * Flip `'and' <-> 'or'` on an `'op'` token at `index`.
 */
export function toggleOpTokenAt(
  tokens: readonly TraitExprToken[],
  index: number,
): TraitExprToken[] {
  return logicTokensToTraitTokens(
    toggleLogicSymbolAt(
      traitTokensToLogicTokens(tokens),
      index,
      DEFAULT_TRAIT_LOGIC_SYMBOLS,
    ),
  );
}

/**
 * Remove the token at `index` immutably.
 */
export function removeTokenAt(
  tokens: readonly TraitExprToken[],
  index: number,
): TraitExprToken[] {
  return logicTokensToTraitTokens(
    removeLogicTokenAt(traitTokensToLogicTokens(tokens), index),
  );
}

export function findConditionTraitLink(
  row: SkillEffectRow,
  condToken: string,
): WikiTraitLink | undefined {
  if (!row.traitLinks || row.traitLinks.length === 0) return undefined;
  return row.traitLinks.find((l) => l.slot === 'condition' && l.text === condToken);
}

export function splitInlineTraitLink(
  row: SkillEffectRow,
  slot: 'label' | 'value',
  fullText: string,
): { before: string; match: string; after: string; link: WikiTraitLink } | null {
  if (!row.traitLinks || row.traitLinks.length === 0 || !fullText) return null;
  const link = row.traitLinks.find((l) => l.slot === slot && l.text && fullText.includes(l.text));
  if (!link) return null;
  const idx = fullText.indexOf(link.text);
  if (idx < 0) return null;
  return {
    before: fullText.slice(0, idx),
    match: link.text,
    after: fullText.slice(idx + link.text.length),
    link,
  };
}

/**
 * Serialize a boolean `TraitExprNode` into a compact URL-safe trait-ID formula using
 * positive integer IDs, `&` (AND), `|` (OR), `!` (NOT), and parentheses, e.g. `(2002&2000&!1)`.
 * Returns an empty string when the expression contains no valid positive trait terms.
 */
export function serializeTraitExprCompact(
  node: TraitExprNode | null | undefined,
  isRoot = true,
): string {
  if (!node) return '';
  if (node.kind === 'term') {
    if (!Number.isSafeInteger(node.traitId) || node.traitId <= 0) return '';
    return node.negated ? `!${node.traitId}` : String(node.traitId);
  }
  const parts = node.children
    .map((c) => serializeTraitExprCompact(c, false))
    .filter((s) => s.length > 0);
  if (parts.length === 0) return '';
  const sep = node.op === 'or' ? '|' : '&';
  const inner = parts.join(sep);
  if (node.negated) {
    return `!(${inner})`;
  }
  if (!isRoot && parts.length > 1) {
    return `(${inner})`;
  }
  return inner;
}

const COMPACT_EXPR_MAX_LEN = 256;
const COMPACT_EXPR_MAX_TERMS = 24;
const COMPACT_EXPR_MAX_DEPTH = 6;

/**
 * Safely parse a compact trait-ID boolean expression (e.g. `2002&2000&!1`, `!(2008)|(2002&2009)`)
 * back into a normalized `TraitExprGroup`. Rejects malformed, overly long, or non-numeric inputs.
 */
export function parseTraitExprCompact(
  raw: string | null | undefined,
  resolveName?: (traitId: number) => string | undefined,
): TraitExprGroup | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > COMPACT_EXPR_MAX_LEN) return null;
  if (!/^[0-9&|!()\s]+$/.test(trimmed)) return null;

  type LexTok =
    | { kind: 'id'; value: number }
    | { kind: 'and' | 'or' | 'not' | 'lparen' | 'rparen' };

  const lex: LexTok[] = [];
  let i = 0;
  let termCount = 0;
  while (i < trimmed.length) {
    const ch = trimmed[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '&') {
      lex.push({ kind: 'and' });
      i += 1;
      continue;
    }
    if (ch === '|') {
      lex.push({ kind: 'or' });
      i += 1;
      continue;
    }
    if (ch === '!') {
      lex.push({ kind: 'not' });
      i += 1;
      continue;
    }
    if (ch === '(') {
      lex.push({ kind: 'lparen' });
      i += 1;
      continue;
    }
    if (ch === ')') {
      lex.push({ kind: 'rparen' });
      i += 1;
      continue;
    }
    if (ch >= '0' && ch <= '9') {
      let end = i + 1;
      while (end < trimmed.length && trimmed[end] >= '0' && trimmed[end] <= '9') {
        end += 1;
      }
      const id = Number(trimmed.slice(i, end));
      if (!Number.isSafeInteger(id) || id <= 0) return null;
      termCount += 1;
      if (termCount > COMPACT_EXPR_MAX_TERMS) return null;
      lex.push({ kind: 'id', value: id });
      i = end;
      continue;
    }
    return null;
  }
  if (lex.length === 0) return null;

  let pos = 0;
  const peek = (): LexTok | undefined => lex[pos];
  const consume = (): LexTok | undefined => lex[pos++];

  const parseOr = (depth: number): TraitExprNode | null => {
    const first = parseAnd(depth);
    if (!first) return null;
    const items: TraitExprNode[] = [first];
    while (peek()?.kind === 'or') {
      consume();
      const next = parseAnd(depth);
      if (!next) return null;
      items.push(next);
    }
    if (items.length === 1) return items[0];
    return { kind: 'group', op: 'or', negated: false, children: items };
  };

  const parseAnd = (depth: number): TraitExprNode | null => {
    const first = parseUnary(depth);
    if (!first) return null;
    const items: TraitExprNode[] = [first];
    while (peek()?.kind === 'and') {
      consume();
      const next = parseUnary(depth);
      if (!next) return null;
      items.push(next);
    }
    if (items.length === 1) return items[0];
    return { kind: 'group', op: 'and', negated: false, children: items };
  };

  const parseUnary = (depth: number): TraitExprNode | null => {
    let negate = false;
    let notCount = 0;
    while (peek()?.kind === 'not') {
      consume();
      negate = !negate;
      notCount += 1;
      if (notCount > COMPACT_EXPR_MAX_DEPTH) return null;
    }
    const base = parsePrimary(depth);
    if (!base) return null;
    if (!negate) return base;
    return { ...base, negated: !base.negated };
  };

  const parsePrimary = (depth: number): TraitExprNode | null => {
    const tok = peek();
    if (!tok) return null;
    if (tok.kind === 'id') {
      consume();
      const label = resolveName?.(tok.value)?.trim() || `#${tok.value}`;
      return {
        kind: 'term',
        traitId: tok.value,
        name: label,
        negated: false,
      };
    }
    if (tok.kind === 'lparen') {
      if (depth + 1 > COMPACT_EXPR_MAX_DEPTH) return null;
      consume();
      const inner = parseOr(depth + 1);
      if (!inner) return null;
      if (peek()?.kind !== 'rparen') return null;
      consume();
      return inner;
    }
    return null;
  };

  const ast = parseOr(0);
  if (!ast || pos !== lex.length) return null;
  return normalizeToRootGroup(ast);
}

/**
 * Resolve/refresh human-readable trait names on a `TraitExprNode` tree using a lookup callback.
 */
export function hydrateTraitExprNames(
  node: TraitExprNode,
  resolveName: (traitId: number) => string | undefined,
): TraitExprNode {
  if (node.kind === 'term') {
    const resolved = resolveName(node.traitId)?.trim();
    return {
      ...node,
      name: resolved || node.name || `#${node.traitId}`,
    };
  }
  return {
    ...node,
    children: node.children.map((c) => hydrateTraitExprNames(c, resolveName)),
  };
}
