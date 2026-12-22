import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildLogicVisualGroups,
  createDefaultBooleanSymbols,
  createLogicTokenId,
  evaluateLogicAst,
  getLogicSymbolAvailability,
  insertLogicSymbolAt,
  insertOperandsIntoLogicTokens,
  moveLogicToken,
  parseLogicTokens,
  removeLogicTokenAt,
  toggleLogicSymbolAt,
  type LogicExprToken,
  type LogicSymbolDef,
  type LogicVisualGroupNode,
} from '../../src/components/ui/logicExpression.ts';

function opTok(symbolKey: string): LogicExprToken<string> {
  return { id: createLogicTokenId(), kind: 'symbol', symbolKey };
}

function valTok(value: string): LogicExprToken<string> {
  return { id: createLogicTokenId(), kind: 'operand', label: value, value };
}

test('logicExpression: default boolean symbols parse and evaluate with standard precedence', () => {
  const symbols = createDefaultBooleanSymbols({
    and: '且',
    or: '或',
    not: '非',
    lparen: '(',
    rparen: ')',
  });
  assert.deepEqual(
    symbols.map((s) => s.key),
    ['and', 'or', 'not', 'lparen', 'rparen'],
  );

  // Empty -> ok: true, ast: null, evaluates to true
  const empty = parseLogicTokens([], symbols);
  assert.deepEqual(empty, { ok: true, ast: null });
  assert.equal(evaluateLogicAst(empty.ast, () => false), true);

  // A OR B AND NOT C === A OR (B AND (NOT C))
  const tokens: LogicExprToken<string>[] = [
    valTok('A'),
    opTok('or'),
    valTok('B'),
    opTok('and'),
    opTok('not'),
    valTok('C'),
  ];
  const parsed = parseLogicTokens(tokens, symbols);
  assert.equal(parsed.ok, true);
  assert.ok(parsed.ast !== null);
  assert.equal(parsed.ast.kind, 'binary');
  assert.equal(parsed.ast.symbolKey, 'or');

  const evalWith = (truths: string[]) =>
    evaluateLogicAst(parsed.ast, (v) => truths.includes(v));
  assert.equal(evalWith(['A']), true);
  assert.equal(evalWith(['B']), true);
  assert.equal(evalWith(['B', 'C']), false);
  assert.equal(evalWith(['A', 'B', 'C']), true);
  assert.equal(evalWith([]), false);
});

test('logicExpression: subset symbols without NOT or parens work cleanly and reject unknown symbols', () => {
  const subsetSymbols: LogicSymbolDef[] = [
    { key: 'and', label: 'AND', kind: 'binary', precedence: 20, tone: 'accent', toggleTo: 'or' },
    { key: 'or', label: 'OR', kind: 'binary', precedence: 10, tone: 'warning', toggleTo: 'and' },
  ];

  // Valid A OR B AND C
  const valid = parseLogicTokens(
    [valTok('A'), opTok('or'), valTok('B'), opTok('and'), valTok('C')],
    subsetSymbols,
  );
  assert.equal(valid.ok, true);
  assert.equal(
    evaluateLogicAst(valid.ast, (v) => v === 'B' || v === 'C'),
    true,
  );
  assert.equal(
    evaluateLogicAst(valid.ast, (v) => v === 'B'),
    false,
  );

  // Availability only contains keys from subsetSymbols
  assert.deepEqual(getLogicSymbolAvailability([], 0, subsetSymbols), {
    and: false,
    or: false,
  });
  assert.deepEqual(getLogicSymbolAvailability([valTok('A')], 1, subsetSymbols), {
    and: true,
    or: true,
  });

  // Unknown symbol ('not' or 'lparen') returns unknown_symbol error cleanly without throwing
  const unknownPrefix = parseLogicTokens([opTok('not'), valTok('A')], subsetSymbols);
  assert.equal(unknownPrefix.ok, false);
  assert.equal(unknownPrefix.errorCode, 'unknown_symbol');
  assert.equal(unknownPrefix.errorIndex, 0);

  const unknownInfix = parseLogicTokens([valTok('A'), opTok('xor'), valTok('B')], subsetSymbols);
  assert.equal(unknownInfix.ok, false);
  assert.equal(unknownInfix.errorCode, 'unknown_symbol');
  assert.equal(unknownInfix.errorIndex, 1);
});

test('logicExpression: custom XOR precedence, custom binary/unary evaluators, and custom bracket pairs [ ]', () => {
  const customSymbols: LogicSymbolDef[] = [
    { key: 'or', label: 'OR', kind: 'binary', precedence: 10, tone: 'warning', toggleTo: 'xor' },
    { key: 'xor', label: 'XOR', kind: 'binary', precedence: 15, tone: 'accent', toggleTo: 'and' },
    { key: 'and', label: 'AND', kind: 'binary', precedence: 20, tone: 'accent', toggleTo: 'or' },
    { key: 'implies', label: '->', kind: 'binary', precedence: 5, tone: 'neutral' },
    { key: 'not', label: '!', kind: 'unary', precedence: 30, tone: 'error' },
    { key: 'lbracket', label: '[', kind: 'lparen', tone: 'neutral', pairKey: 'rbracket' },
    { key: 'rbracket', label: ']', kind: 'rparen', tone: 'neutral', pairKey: 'lbracket' },
    { key: 'lparen', label: '(', kind: 'lparen', tone: 'neutral', pairKey: 'rparen' },
    { key: 'rparen', label: ')', kind: 'rparen', tone: 'neutral', pairKey: 'lparen' },
  ];

  // Precedence: or (10) < xor (15) < and (20)
  // A OR B XOR C AND D === A OR (B XOR (C AND D))
  const precTokens = [
    valTok('A'),
    opTok('or'),
    valTok('B'),
    opTok('xor'),
    valTok('C'),
    opTok('and'),
    valTok('D'),
  ];
  const precParsed = parseLogicTokens(precTokens, customSymbols);
  assert.equal(precParsed.ok, true);
  assert.equal(precParsed.ast?.kind, 'binary');
  assert.equal(precParsed.ast?.symbolKey, 'or');
  // A=false, B=true, C=true, D=true => false OR (true XOR (true AND true)) = false OR false = false
  assert.equal(
    evaluateLogicAst(precParsed.ast, (v) => v !== 'A'),
    false,
  );
  // A=false, B=true, C=true, D=false => false OR (true XOR false) = true
  assert.equal(
    evaluateLogicAst(precParsed.ast, (v) => v === 'B' || v === 'C'),
    true,
  );

  // Custom evaluator for 'implies' (a -> b === !a || b) and custom unary override
  const implParsed = parseLogicTokens(
    [opTok('lbracket'), valTok('A'), opTok('xor'), valTok('B'), opTok('rbracket'), opTok('implies'), valTok('C')],
    customSymbols,
  );
  assert.equal(implParsed.ok, true);
  const customEval = {
    binary: { implies: (a: boolean, b: boolean) => !a || b },
  };
  // (true XOR false) -> false === true -> false === false
  assert.equal(evaluateLogicAst(implParsed.ast, (v) => v === 'A', customEval), false);
  // (true XOR true) -> false === false -> false === true
  assert.equal(
    evaluateLogicAst(implParsed.ast, (v) => v === 'A' || v === 'B', customEval),
    true,
  );

  // Custom bracket pairing: [ A ] is valid, [ A ) is mismatched unexpected_rparen, [ ] is empty_parens
  assert.equal(
    parseLogicTokens([opTok('lbracket'), valTok('A'), opTok('rbracket')], customSymbols).ok,
    true,
  );
  const mismatched = parseLogicTokens(
    [opTok('lbracket'), valTok('A'), opTok('rparen')],
    customSymbols,
  );
  assert.equal(mismatched.ok, false);
  assert.equal(mismatched.errorCode, 'unexpected_rparen');
  assert.equal(mismatched.errorIndex, 2);

  const mismatchedEmpty = parseLogicTokens(
    [opTok('lbracket'), opTok('rparen')],
    customSymbols,
  );
  assert.equal(mismatchedEmpty.ok, false);
  assert.equal(mismatchedEmpty.errorCode, 'unexpected_rparen');
  assert.equal(mismatchedEmpty.errorIndex, 1);

  const emptyBrackets = parseLogicTokens(
    [opTok('lbracket'), opTok('rbracket')],
    customSymbols,
  );
  assert.equal(emptyBrackets.ok, false);
  assert.equal(emptyBrackets.errorCode, 'empty_parens');
  assert.equal(emptyBrackets.errorIndex, 0);

  // Nested mixed pairs: ( [ A ] ) -> availability respects innermost open bracket
  const nestedOpen = [opTok('lparen'), opTok('lbracket'), valTok('A')];
  const nestedAvail = getLogicSymbolAvailability(nestedOpen, nestedOpen.length, customSymbols);
  assert.equal(nestedAvail.rbracket, true);
  assert.equal(nestedAvail.rparen, false);
});

test('logicExpression: insertLogicSymbolAt (smart vs raw), insertOperandsIntoLogicTokens, toggleLogicSymbolAt, removeLogicTokenAt, moveLogicToken', () => {
  const symbols = createDefaultBooleanSymbols();

  // insertOperandsIntoLogicTokens auto-joins with default first binary ('and')
  let state = insertOperandsIntoLogicTokens<string>([], [
    { label: 'A', value: 'A' },
    { label: 'B', value: 'B' },
  ], { symbols });
  assert.equal(state.cursor, 3);
  assert.deepEqual(
    state.tokens.map((t) => (t.kind === 'operand' ? t.value : t.symbolKey)),
    ['A', 'and', 'B'],
  );

  // Smart insert '(' after operand auto-inserts autoJoinSymbolKey ('and')
  const smartLP = insertLogicSymbolAt(state.tokens, 'lparen', {
    cursor: state.cursor,
    symbols,
    smartAutoJoin: true,
  });
  assert.equal(smartLP.cursor, 5);
  assert.deepEqual(
    smartLP.tokens.map((t) => (t.kind === 'operand' ? t.value : t.symbolKey)),
    ['A', 'and', 'B', 'and', 'lparen'],
  );

  // Smart insert binary after binary replaces previous binary in-place
  const smartAnd = insertLogicSymbolAt(state.tokens, 'and', {
    cursor: state.cursor,
    symbols,
    smartAutoJoin: true,
  });
  const smartOr = insertLogicSymbolAt(smartAnd.tokens, 'or', {
    cursor: smartAnd.cursor,
    symbols,
    smartAutoJoin: true,
  });
  assert.equal(smartOr.cursor, smartAnd.cursor);
  assert.deepEqual(
    smartOr.tokens.map((t) => (t.kind === 'operand' ? t.value : t.symbolKey)),
    ['A', 'and', 'B', 'or'],
  );

  // Raw insert (smartAutoJoin: false) inserts exact single symbol with NO auto-join and NO op replacement
  const rawOrAfterOr = insertLogicSymbolAt(smartOr.tokens, 'or', {
    cursor: smartOr.cursor,
    symbols,
    smartAutoJoin: false,
  });
  assert.equal(rawOrAfterOr.cursor, smartOr.cursor + 1);
  assert.deepEqual(
    rawOrAfterOr.tokens.map((t) => (t.kind === 'operand' ? t.value : t.symbolKey)),
    ['A', 'and', 'B', 'or', 'or'],
  );
  assert.equal(parseLogicTokens(rawOrAfterOr.tokens, symbols).errorCode, 'missing_operand');

  const rawLPAfterOperand = insertLogicSymbolAt(state.tokens, 'lparen', {
    cursor: state.cursor,
    symbols,
    smartAutoJoin: false,
  });
  assert.deepEqual(
    rawLPAfterOperand.tokens.map((t) => (t.kind === 'operand' ? t.value : t.symbolKey)),
    ['A', 'and', 'B', 'lparen'],
  );
  assert.equal(parseLogicTokens(rawLPAfterOperand.tokens, symbols).errorCode, 'unexpected_token');

  // Smart autoJoinSymbolKey: null disables auto-join before unary/lparen
  const smartNoAutoJoin = insertLogicSymbolAt(state.tokens, 'not', {
    cursor: state.cursor,
    symbols,
    smartAutoJoin: true,
    autoJoinSymbolKey: null,
  });
  assert.deepEqual(
    smartNoAutoJoin.tokens.map((t) => (t.kind === 'operand' ? t.value : t.symbolKey)),
    ['A', 'and', 'B', 'not'],
  );

  // toggleLogicSymbolAt flips 'and' -> 'or' -> 'and' and ignores non-toggleable symbols/operands
  const toggled1 = toggleLogicSymbolAt(state.tokens, 1, symbols);
  assert.deepEqual(
    toggled1.map((t) => (t.kind === 'operand' ? t.value : t.symbolKey)),
    ['A', 'or', 'B'],
  );
  assert.deepEqual(
    toggleLogicSymbolAt(state.tokens, 0, symbols).map((t) =>
      t.kind === 'operand' ? t.value : t.symbolKey,
    ),
    ['A', 'and', 'B'],
  );

  // toggleLogicSymbolAt ignores toggleTo if target symbol is not in `symbols`
  const andOnly: LogicSymbolDef[] = [
    { key: 'and', label: 'AND', kind: 'binary', precedence: 20, toggleTo: 'or' },
  ];
  assert.deepEqual(
    toggleLogicSymbolAt(state.tokens, 1, andOnly).map((t) =>
      t.kind === 'operand' ? t.value : t.symbolKey,
    ),
    ['A', 'and', 'B'],
  );

  // removeLogicTokenAt removes immutably
  const removed = removeLogicTokenAt(state.tokens, 1);
  assert.deepEqual(
    removed.map((t) => (t.kind === 'operand' ? t.value : t.symbolKey)),
    ['A', 'B'],
  );
  assert.equal(state.tokens.length, 3);

  // moveLogicToken forward, backward, boundaries, no-op, out-of-bounds
  const movedFwd = moveLogicToken(state.tokens, 0, 3);
  assert.deepEqual(
    movedFwd.tokens.map((t) => (t.kind === 'operand' ? t.value : t.symbolKey)),
    ['and', 'B', 'A'],
  );
  assert.equal(movedFwd.cursor, 3);

  const movedBwd = moveLogicToken(state.tokens, 2, 0);
  assert.deepEqual(
    movedBwd.tokens.map((t) => (t.kind === 'operand' ? t.value : t.symbolKey)),
    ['B', 'A', 'and'],
  );
  assert.equal(movedBwd.cursor, 1);

  const movedNoop = moveLogicToken(state.tokens, 1, 2);
  assert.deepEqual(
    movedNoop.tokens.map((t) => (t.kind === 'operand' ? t.value : t.symbolKey)),
    ['A', 'and', 'B'],
  );
  assert.equal(movedNoop.cursor, 2);

  const movedOob = moveLogicToken(state.tokens, 99, 0);
  assert.deepEqual(movedOob.tokens, state.tokens);
  assert.equal(movedOob.cursor, 3);
});

test('logicExpression: exhaustive fuzzing (lengths 1..4) never throws on default or custom multi-bracket symbols', () => {
  const symbols: LogicSymbolDef[] = [
    ...createDefaultBooleanSymbols(),
    { key: 'xor', label: 'XOR', kind: 'binary', precedence: 15 },
    { key: 'lbracket', label: '[', kind: 'lparen', pairKey: 'rbracket' },
    { key: 'rbracket', label: ']', kind: 'rparen', pairKey: 'lbracket' },
  ];
  const palette: LogicExprToken<string>[] = [
    valTok('A'),
    opTok('and'),
    opTok('xor'),
    opTok('not'),
    opTok('lparen'),
    opTok('rparen'),
    opTok('lbracket'),
    opTok('rbracket'),
    opTok('mystery'),
  ];
  const validCodes = new Set([
    'empty_parens',
    'unclosed_paren',
    'unexpected_rparen',
    'missing_operand',
    'unexpected_token',
    'unknown_symbol',
  ]);

  const checkSeq = (seq: LogicExprToken<string>[]) => {
    const res = parseLogicTokens(seq, symbols);
    if (res.ok) {
      assert.ok(res.ast !== null);
      assert.equal(res.errorCode, undefined);
      assert.equal(typeof evaluateLogicAst(res.ast, (v) => v === 'A'), 'boolean');
    } else {
      assert.equal(res.ast, null);
      assert.ok(res.errorCode !== undefined && validCodes.has(res.errorCode));
      assert.ok(
        typeof res.errorIndex === 'number' &&
          Number.isInteger(res.errorIndex) &&
          res.errorIndex >= 0 &&
          res.errorIndex < seq.length,
        `Invalid errorIndex ${res.errorIndex} for length ${seq.length}`,
      );
    }
  };

  // Exhaustive lengths 1..3 over 9-token palette (9 + 81 + 729 = 819)
  const dfs = (cur: LogicExprToken<string>[], targetLen: number) => {
    if (cur.length === targetLen) {
      checkSeq(cur);
      return;
    }
    for (const tok of palette) {
      cur.push(tok);
      dfs(cur, targetLen);
      cur.pop();
    }
  };
  for (let len = 1; len <= 3; len += 1) {
    dfs([], len);
  }

  // Exhaustive length 4 over 6-token subset (1296 sequences)
  const corePalette = palette.slice(0, 6);
  const dfsCore = (cur: LogicExprToken<string>[], targetLen: number) => {
    if (cur.length === targetLen) {
      checkSeq(cur);
      return;
    }
    for (const tok of corePalette) {
      cur.push(tok);
      dfsCore(cur, targetLen);
      cur.pop();
    }
  };
  dfsCore([], 4);
});

function flattenVisualIndices<T>(nodes: readonly LogicVisualGroupNode<T>[]): number[] {
  const out: number[] = [];
  for (const node of nodes) {
    if (node.kind === 'token') {
      out.push(node.index);
    } else if (node.kind === 'paren_group') {
      out.push(node.openIndex);
      out.push(...flattenVisualIndices(node.children));
      out.push(node.closeIndex);
    } else {
      for (const u of node.unaryTokens) {
        out.push(u.index);
      }
      if (node.target.kind === 'token') {
        out.push(node.target.index);
      } else {
        out.push(...flattenVisualIndices([node.target]));
      }
    }
  }
  return out;
}

test('buildLogicVisualGroups: matched single, nested, empty parens and custom [ ] pairs', () => {
  const symbols: LogicSymbolDef[] = [
    ...createDefaultBooleanSymbols({ and: '且', or: '或', not: '非', lparen: '(', rparen: ')' }),
    { key: 'lbracket', label: '[', kind: 'lparen', tone: 'neutral', pairKey: 'rbracket' },
    { key: 'rbracket', label: ']', kind: 'rparen', tone: 'neutral', pairKey: 'lbracket' },
  ];

  // Empty tokens -> []
  assert.deepEqual(buildLogicVisualGroups([], symbols), []);

  // Single matched paren group: ( 龙 或 魔性 )
  const singleTokens = [opTok('lparen'), valTok('龙'), opTok('or'), valTok('魔性'), opTok('rparen')];
  const singleGroups = buildLogicVisualGroups(singleTokens, symbols);
  assert.equal(singleGroups.length, 1);
  assert.equal(singleGroups[0].kind, 'paren_group');
  if (singleGroups[0].kind === 'paren_group') {
    assert.equal(singleGroups[0].depth, 0);
    assert.equal(singleGroups[0].openIndex, 0);
    assert.equal(singleGroups[0].closeIndex, 4);
    assert.equal(singleGroups[0].openToken, singleTokens[0]);
    assert.equal(singleGroups[0].closeToken, singleTokens[4]);
    assert.equal(singleGroups[0].children.length, 3);
    assert.deepEqual(
      singleGroups[0].children.map((c) => (c.kind === 'token' ? c.index : -1)),
      [1, 2, 3],
    );
  }

  // Empty matched parens: ( )
  const emptyParenGroups = buildLogicVisualGroups([opTok('lparen'), opTok('rparen')], symbols);
  assert.equal(emptyParenGroups.length, 1);
  assert.equal(emptyParenGroups[0].kind, 'paren_group');
  if (emptyParenGroups[0].kind === 'paren_group') {
    assert.equal(emptyParenGroups[0].depth, 0);
    assert.equal(emptyParenGroups[0].openIndex, 0);
    assert.equal(emptyParenGroups[0].closeIndex, 1);
    assert.deepEqual(emptyParenGroups[0].children, []);
  }

  // Nested parens with custom [ ] inside ( ): ( 神性 且 [ 龙 或 魔性 ] )
  const nestedTokens = [
    opTok('lparen'),
    valTok('神性'),
    opTok('and'),
    opTok('lbracket'),
    valTok('龙'),
    opTok('or'),
    valTok('魔性'),
    opTok('rbracket'),
    opTok('rparen'),
  ];
  const nestedGroups = buildLogicVisualGroups(nestedTokens, symbols);
  assert.equal(nestedGroups.length, 1);
  assert.equal(nestedGroups[0].kind, 'paren_group');
  if (nestedGroups[0].kind === 'paren_group') {
    assert.equal(nestedGroups[0].depth, 0);
    assert.equal(nestedGroups[0].openIndex, 0);
    assert.equal(nestedGroups[0].closeIndex, 8);
    assert.equal(nestedGroups[0].children.length, 3);
    const inner = nestedGroups[0].children[2];
    assert.equal(inner.kind, 'paren_group');
    if (inner.kind === 'paren_group') {
      assert.equal(inner.depth, 1);
      assert.equal(inner.openIndex, 3);
      assert.equal(inner.closeIndex, 7);
      assert.equal(inner.openToken.symbolKey, 'lbracket');
      assert.equal(inner.closeToken.symbolKey, 'rbracket');
      assert.deepEqual(
        inner.children.map((c) => (c.kind === 'token' ? c.index : -1)),
        [4, 5, 6],
      );
    }
  }
  assert.deepEqual(flattenVisualIndices(nestedGroups), [0, 1, 2, 3, 4, 5, 6, 7, 8]);

  // Mismatched custom brackets [ A ) do NOT pair
  const mismatched = buildLogicVisualGroups(
    [opTok('lbracket'), valTok('A'), opTok('rparen')],
    symbols,
  );
  assert.deepEqual(
    mismatched.map((n) => n.kind),
    ['token', 'token', 'token'],
  );
});

test('buildLogicVisualGroups: unmatched ( and stray ) remain plain token leaves', () => {
  const symbols = createDefaultBooleanSymbols({
    and: '且',
    or: '或',
    not: '非',
    lparen: '(',
    rparen: ')',
  });

  // Unmatched outer '(' with matched inner '( A )': ( ( A )
  const unclosedOuter = buildLogicVisualGroups(
    [opTok('lparen'), opTok('lparen'), valTok('A'), opTok('rparen')],
    symbols,
  );
  assert.equal(unclosedOuter.length, 2);
  assert.equal(unclosedOuter[0].kind, 'token');
  if (unclosedOuter[0].kind === 'token') {
    assert.equal(unclosedOuter[0].index, 0);
  }
  assert.equal(unclosedOuter[1].kind, 'paren_group');
  if (unclosedOuter[1].kind === 'paren_group') {
    assert.equal(unclosedOuter[1].depth, 0);
    assert.equal(unclosedOuter[1].openIndex, 1);
    assert.equal(unclosedOuter[1].closeIndex, 3);
  }

  // Stray ')' before and after matched group: ) ( A ) )
  const strayClosers = buildLogicVisualGroups(
    [opTok('rparen'), opTok('lparen'), valTok('A'), opTok('rparen'), opTok('rparen')],
    symbols,
  );
  assert.deepEqual(
    strayClosers.map((n) => n.kind),
    ['token', 'paren_group', 'token'],
  );
  assert.deepEqual(flattenVisualIndices(strayClosers), [0, 1, 2, 3, 4]);

  // Only unmatched parens: ) (
  const reverseParens = buildLogicVisualGroups([opTok('rparen'), opTok('lparen')], symbols);
  assert.deepEqual(
    reverseParens.map((n) => n.kind),
    ['token', 'token'],
  );
});

test('buildLogicVisualGroups: unary attachments (single, chained, paren_group, nested, custom, and dangling)', () => {
  const symbols: LogicSymbolDef[] = [
    ...createDefaultBooleanSymbols({ and: '且', or: '或', not: '非', lparen: '(', rparen: ')' }),
    { key: 'tilde', label: '~', kind: 'unary', precedence: 30, tone: 'error' },
  ];

  // Single unary attached to operand: 非 怪猫
  const singleUnary = buildLogicVisualGroups([opTok('not'), valTok('怪猫')], symbols);
  assert.equal(singleUnary.length, 1);
  assert.equal(singleUnary[0].kind, 'unary_attach');
  if (singleUnary[0].kind === 'unary_attach') {
    assert.deepEqual(
      singleUnary[0].unaryTokens.map((u) => [u.token.symbolKey, u.index]),
      [['not', 0]],
    );
    assert.equal(singleUnary[0].target.kind, 'token');
    if (singleUnary[0].target.kind === 'token') {
      assert.equal(singleUnary[0].target.token.value, '怪猫');
      assert.equal(singleUnary[0].target.index, 1);
    }
  }

  // Chained unary attached to operand: 非 非 怪猫 & mixed custom unary ~ 非 怪猫
  const chainedUnary = buildLogicVisualGroups(
    [opTok('not'), opTok('not'), valTok('怪猫')],
    symbols,
  );
  assert.equal(chainedUnary.length, 1);
  assert.equal(chainedUnary[0].kind, 'unary_attach');
  if (chainedUnary[0].kind === 'unary_attach') {
    assert.deepEqual(
      chainedUnary[0].unaryTokens.map((u) => [u.token.symbolKey, u.index]),
      [
        ['not', 0],
        ['not', 1],
      ],
    );
    assert.equal(chainedUnary[0].target.kind, 'token');
    if (chainedUnary[0].target.kind === 'token') {
      assert.equal(chainedUnary[0].target.index, 2);
    }
  }

  const customChained = buildLogicVisualGroups(
    [opTok('tilde'), opTok('not'), valTok('怪猫')],
    symbols,
  );
  assert.equal(customChained.length, 1);
  assert.equal(customChained[0].kind, 'unary_attach');
  if (customChained[0].kind === 'unary_attach') {
    assert.deepEqual(
      customChained[0].unaryTokens.map((u) => [u.token.symbolKey, u.index]),
      [
        ['tilde', 0],
        ['not', 1],
      ],
    );
  }

  // Unary attached to matched paren_group: 非 ( 龙 或 魔性 )
  const unaryParen = buildLogicVisualGroups(
    [opTok('not'), opTok('lparen'), valTok('龙'), opTok('or'), valTok('魔性'), opTok('rparen')],
    symbols,
  );
  assert.equal(unaryParen.length, 1);
  assert.equal(unaryParen[0].kind, 'unary_attach');
  if (unaryParen[0].kind === 'unary_attach') {
    assert.deepEqual(
      unaryParen[0].unaryTokens.map((u) => u.index),
      [0],
    );
    assert.equal(unaryParen[0].target.kind, 'paren_group');
    if (unaryParen[0].target.kind === 'paren_group') {
      assert.equal(unaryParen[0].target.depth, 0);
      assert.equal(unaryParen[0].target.openIndex, 1);
      assert.equal(unaryParen[0].target.closeIndex, 5);
      assert.equal(unaryParen[0].target.children.length, 3);
    }
  }
  assert.deepEqual(flattenVisualIndices(unaryParen), [0, 1, 2, 3, 4, 5]);

  // Nested expression: 神性 且 ( 龙 或 非 魔性 ) 且 非 怪猫
  const complexTokens = [
    valTok('神性'), // 0
    opTok('and'), // 1
    opTok('lparen'), // 2
    valTok('龙'), // 3
    opTok('or'), // 4
    opTok('not'), // 5
    valTok('魔性'), // 6
    opTok('rparen'), // 7
    opTok('and'), // 8
    opTok('not'), // 9
    valTok('怪猫'), // 10
  ];
  const complexGroups = buildLogicVisualGroups(complexTokens, symbols);
  assert.deepEqual(
    complexGroups.map((n) => n.kind),
    ['token', 'token', 'paren_group', 'token', 'unary_attach'],
  );
  const parenNode = complexGroups[2];
  assert.equal(parenNode.kind, 'paren_group');
  if (parenNode.kind === 'paren_group') {
    assert.equal(parenNode.depth, 0);
    assert.deepEqual(
      parenNode.children.map((c) => c.kind),
      ['token', 'token', 'unary_attach'],
    );
    const innerUnary = parenNode.children[2];
    if (innerUnary.kind === 'unary_attach') {
      assert.deepEqual(
        innerUnary.unaryTokens.map((u) => u.index),
        [5],
      );
      assert.equal(innerUnary.target.kind, 'token');
      if (innerUnary.target.kind === 'token') {
        assert.equal(innerUnary.target.index, 6);
        assert.equal(innerUnary.target.token.value, '魔性');
      }
    }
  }
  const trailingUnary = complexGroups[4];
  if (trailingUnary.kind === 'unary_attach') {
    assert.deepEqual(
      trailingUnary.unaryTokens.map((u) => u.index),
      [9],
    );
    assert.equal(trailingUnary.target.kind, 'token');
    if (trailingUnary.target.kind === 'token') {
      assert.equal(trailingUnary.target.index, 10);
      assert.equal(trailingUnary.target.token.value, '怪猫');
    }
  }
  assert.deepEqual(flattenVisualIndices(complexGroups), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

  // Dangling unary tokens remain plain 'token' leaves:
  // 1) trailing 非
  const danglingEnd = buildLogicVisualGroups([opTok('not')], symbols);
  assert.deepEqual(
    danglingEnd.map((n) => n.kind),
    ['token'],
  );

  // 2) 非 ( (unmatched open paren)
  const danglingBeforeUnmatchedLP = buildLogicVisualGroups(
    [opTok('not'), opTok('lparen')],
    symbols,
  );
  assert.deepEqual(
    danglingBeforeUnmatchedLP.map((n) => n.kind),
    ['token', 'token'],
  );

  // 3) 非 非 且 怪猫 (unary run before binary op)
  const danglingBeforeBinary = buildLogicVisualGroups(
    [opTok('not'), opTok('not'), opTok('and'), valTok('怪猫')],
    symbols,
  );
  assert.deepEqual(
    danglingBeforeBinary.map((n) => n.kind),
    ['token', 'token', 'token', 'token'],
  );

  // 4) ( 非 ) (unary right before closing paren of a matched group)
  const danglingInsideParen = buildLogicVisualGroups(
    [opTok('lparen'), opTok('not'), opTok('rparen')],
    symbols,
  );
  assert.equal(danglingInsideParen.length, 1);
  assert.equal(danglingInsideParen[0].kind, 'paren_group');
  if (danglingInsideParen[0].kind === 'paren_group') {
    assert.deepEqual(
      danglingInsideParen[0].children.map((c) => c.kind),
      ['token'],
    );
  }
});

test('buildLogicVisualGroups: invariant - flattened token indices always equal [0..tokens.length-1]', () => {
  const symbols: LogicSymbolDef[] = [
    ...createDefaultBooleanSymbols({ and: '且', or: '或', not: '非', lparen: '(', rparen: ')' }),
    { key: 'lbracket', label: '[', kind: 'lparen', pairKey: 'rbracket' },
    { key: 'rbracket', label: ']', kind: 'rparen', pairKey: 'lbracket' },
  ];

  const cases: LogicExprToken<string>[][] = [
    [],
    [valTok('A')],
    [opTok('not'), valTok('A')],
    [opTok('not'), opTok('not'), opTok('lparen'), valTok('A'), opTok('or'), opTok('not'), valTok('B'), opTok('rparen')],
    [opTok('lparen'), opTok('lbracket'), valTok('A'), opTok('rparen'), opTok('rbracket')],
    [opTok('rparen'), opTok('not'), opTok('lparen'), opTok('lparen'), valTok('A'), opTok('rparen'), opTok('not')],
    [
      opTok('not'),
      opTok('lparen'),
      opTok('not'),
      opTok('lbracket'),
      valTok('A'),
      opTok('and'),
      opTok('not'),
      valTok('B'),
      opTok('rbracket'),
      opTok('rparen'),
    ],
    [opTok('mystery'), opTok('not'), opTok('mystery')],
  ];

  for (const tokens of cases) {
    const groups = buildLogicVisualGroups(tokens, symbols);
    assert.deepEqual(
      flattenVisualIndices(groups),
      tokens.map((_, idx) => idx),
    );
  }

  // Exhaustive invariant check for all length 1..4 sequences over core palette (including custom brackets & unknown)
  const palette: LogicExprToken<string>[] = [
    valTok('A'),
    opTok('and'),
    opTok('not'),
    opTok('lparen'),
    opTok('rparen'),
    opTok('lbracket'),
    opTok('rbracket'),
  ];
  const dfs = (cur: LogicExprToken<string>[], targetLen: number) => {
    if (cur.length === targetLen) {
      const groups = buildLogicVisualGroups(cur, symbols);
      assert.deepEqual(
        flattenVisualIndices(groups),
        cur.map((_, idx) => idx),
      );
      return;
    }
    for (const tok of palette) {
      cur.push(tok);
      dfs(cur, targetLen);
      cur.pop();
    }
  };
  for (let len = 1; len <= 4; len += 1) {
    dfs([], len);
  }
});
