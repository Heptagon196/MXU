import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';
import {
  addBracketGroupAtPath,
  addTermAtPath,
  collectExprTraitIds,
  evaluateTraitExpr,
  exprToTokens,
  formatTraitExprFormula,
  getTokenInsertAvailability,
  insertRawSymbolAt,
  insertSymbolIntoTokens,
  insertTraitsIntoTokens,
  moveToken,
  normalizeToRootGroup,
  parseTokensToExpr,
  removeNodeAtPath,
  removeTokenAt,
  toggleGroupOpAtPath,
  toggleNegateAtPath,
  toggleOpTokenAt,
  wrapNodeInBracket,
  type TraitExprToken,
} from '../../src/fgaa/chaldea/wikiTraitExpr.ts';
import type {
  SkillEffectRow,
  TraitExprGroup,
  TraitExprNode,
  WikiTraitLink,
} from '../../src/fgaa/chaldea/chaldeaDataStore.ts';

if (typeof (globalThis as { localStorage?: unknown }).localStorage === 'undefined') {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, String(v));
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
      clear: () => {
        store.clear();
      },
    },
  });
}

let server: ViteDevServer;
let WikiDetailViews: typeof import('../../src/fgaa/chaldea/WikiDetailViews.tsx');

before(async () => {
  server = await createServer({
    server: { middlewareMode: true, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: 'custom',
  });
  WikiDetailViews = (await server.ssrLoadModule(
    '/src/fgaa/chaldea/WikiDetailViews.tsx',
  )) as typeof import('../../src/fgaa/chaldea/WikiDetailViews.tsx');
});

after(async () => {
  await server?.close();
});

test('wikiTraitExpr: evaluates single positive and negated terms', () => {
  const pos: TraitExprNode = { kind: 'term', traitId: 2002, name: '龙' };
  const neg: TraitExprNode = { kind: 'term', traitId: 117, name: 'Foreigner', negated: true };

  assert.equal(evaluateTraitExpr(pos, new Set([2001, 2002])), true);
  assert.equal(evaluateTraitExpr(pos, new Set([2001])), false);
  assert.equal(evaluateTraitExpr(neg, new Set([100, 2001])), true);
  assert.equal(evaluateTraitExpr(neg, new Set([117, 2001])), false);
});

test('wikiTraitExpr: evaluates AND, OR, (OR) AND NOT, 2D (A AND B) OR (C AND D), and negated brackets', () => {
  // (猛兽 或 魔兽型) 且 非 怪猫
  const orAndNot: TraitExprNode = {
    kind: 'group',
    op: 'and',
    children: [
      {
        kind: 'group',
        op: 'or',
        children: [
          { kind: 'term', traitId: 2005, name: '猛兽' },
          { kind: 'term', traitId: 2632, name: '魔兽型' },
        ],
      },
      { kind: 'term', traitId: 2805, name: '怪猫', negated: true },
    ],
  };
  assert.equal(formatTraitExprFormula(orAndNot), '(猛兽 或 魔兽型) 且 非 怪猫');
  assert.equal(evaluateTraitExpr(orAndNot, new Set([2005])), true);
  assert.equal(evaluateTraitExpr(orAndNot, new Set([2632])), true);
  assert.equal(evaluateTraitExpr(orAndNot, new Set([2005, 2805])), false);
  assert.equal(evaluateTraitExpr(orAndNot, new Set([2002])), false);

  // (神性 且 龙) 或 (魔性 且 猛兽)
  const twoD: TraitExprNode = {
    kind: 'group',
    op: 'or',
    children: [
      {
        kind: 'group',
        op: 'and',
        children: [
          { kind: 'term', traitId: 2000, name: '神性' },
          { kind: 'term', traitId: 2002, name: '龙' },
        ],
      },
      {
        kind: 'group',
        op: 'and',
        children: [
          { kind: 'term', traitId: 2019, name: '魔性' },
          { kind: 'term', traitId: 2005, name: '猛兽' },
        ],
      },
    ],
  };
  assert.equal(formatTraitExprFormula(twoD), '(神性 且 龙) 或 (魔性 且 猛兽)');
  assert.equal(evaluateTraitExpr(twoD, new Set([2000, 2002])), true);
  assert.equal(evaluateTraitExpr(twoD, new Set([2019, 2005])), true);
  assert.equal(evaluateTraitExpr(twoD, new Set([2000, 2019])), false);

  // 非(神性 且 龙)
  const negatedGroup: TraitExprNode = {
    kind: 'group',
    op: 'and',
    negated: true,
    children: [
      { kind: 'term', traitId: 2000, name: '神性' },
      { kind: 'term', traitId: 2002, name: '龙' },
    ],
  };
  assert.equal(formatTraitExprFormula(negatedGroup), '非(神性 且 龙)');
  assert.equal(evaluateTraitExpr(negatedGroup, new Set([2000, 2002])), false);
  assert.equal(evaluateTraitExpr(negatedGroup, new Set([2000])), true);
  assert.equal(evaluateTraitExpr(negatedGroup, new Set([])), true);
});

test('wikiTraitExpr: visual expression editor mutations (brackets, AND/OR, NOT, remove)', () => {
  let root = normalizeToRootGroup(null);
  assert.equal(evaluateTraitExpr(root, new Set([])), true);

  root = addTermAtPath(root, [], 2000, '神性');
  root = addTermAtPath(root, [], 2002, '龙');
  assert.equal(formatTraitExprFormula(root), '神性 且 龙');

  // Wrap '龙' into a bracket -> defaults to OR inside AND
  root = wrapNodeInBracket(root, [1]);
  root = addTermAtPath(root, [1], 2019, '魔性');
  assert.equal(formatTraitExprFormula(root), '神性 且 (龙 或 魔性)');
  assert.equal(evaluateTraitExpr(root, new Set([2000, 2019])), true);
  assert.equal(evaluateTraitExpr(root, new Set([2019])), false);

  // Toggle negate on '魔性'
  root = toggleNegateAtPath(root, [1, 1]);
  assert.equal(formatTraitExprFormula(root), '神性 且 (龙 或 非 魔性)');

  // Toggle root AND -> OR and add an empty bracket group (neutral)
  root = toggleGroupOpAtPath(root, []);
  root = addBracketGroupAtPath(root, []);
  assert.equal(formatTraitExprFormula(root), '神性 或 (龙 或 非 魔性)');

  // Remove the empty bracket group
  root = removeNodeAtPath(root, [2]);
  assert.equal(root.children.length, 2);
  assert.deepEqual(collectExprTraitIds(root).sort((a, b) => a - b), [2000, 2002, 2019]);
});

test('EffectValueTable: trait-backed pills & inline labels render as underlined buttons; non-trait tags stay plain spans', () => {
  const dragonLink: WikiTraitLink = {
    slot: 'label',
    text: '〔龙〕',
    title: '龙',
    expr: { kind: 'term', traitId: 2002, name: '龙' },
  };
  const comboLink: WikiTraitLink = {
    slot: 'condition',
    text: '对〔神性·龙〕特攻',
    title: '神性·龙',
    expr: {
      kind: 'group',
      op: 'and',
      children: [
        { kind: 'term', traitId: 2000, name: '神性' },
        { kind: 'term', traitId: 2002, name: '龙' },
      ],
    },
  };
  const effects: SkillEffectRow[] = [
    {
      label: '对〔龙〕特攻',
      target: '自身',
      values: ['50%', '60%', '70%'],
      isOc: false,
      duration: '3回合',
      rate: '赋予率80%',
      condition: '前置效果成功时 · 场地〔水边〕',
      stateModifiers: ['不可解除'],
      traitLinks: [dragonLink],
    },
    {
      label: '特攻倍率',
      target: '敌方全体',
      values: ['150%', '200%'],
      isOc: true,
      condition: '对〔神性·龙〕特攻',
      traitLinks: [comboLink],
    },
  ];

  const html = renderToStaticMarkup(
    React.createElement(WikiDetailViews.EffectValueTable, {
      effects,
      mode: 'skill',
      onTraitClick: () => {},
    }),
  );

  // Clickable label trait `〔龙〕` and condition pill `对〔神性·龙〕特攻` are buttons with dotted underline
  assert.match(
    html,
    /<button[^>]*data-trait-clickable="true"[^>]*underline decoration-dotted[^>]*>〔龙〕<\/button>/,
  );
  assert.match(
    html,
    /<button[^>]*data-trait-clickable="true"[^>]*underline decoration-dotted[^>]*>对〔神性·龙〕特攻<\/button>/,
  );

  // Non-trait badges MUST NOT be clickable buttons or underlined
  assert.ok(html.includes('>3回合</span>'));
  assert.ok(html.includes('>赋予率80%</span>'));
  assert.ok(html.includes('>不可解除</span>'));
  assert.ok(html.includes('>前置效果成功时</span>'));
  assert.ok(html.includes('>场地〔水边〕</span>'));
  assert.doesNotMatch(html, /<button[^>]*>3回合<\/button>/);
  assert.doesNotMatch(html, /<button[^>]*>不可解除<\/button>/);
  assert.doesNotMatch(html, /<button[^>]*>前置效果成功时<\/button>/);
  assert.doesNotMatch(html, /<button[^>]*>场地〔水边〕<\/button>/);
});

function assertExprSemanticallyEqual(
  exprA: TraitExprNode | null | undefined,
  exprB: TraitExprNode | null | undefined,
  universe: number[],
): void {
  const total = 1 << universe.length;
  for (let mask = 0; mask < total; mask += 1) {
    const traitSet = new Set<number>();
    for (let i = 0; i < universe.length; i += 1) {
      if ((mask & (1 << i)) !== 0) traitSet.add(universe[i]);
    }
    assert.equal(
      evaluateTraitExpr(exprA, traitSet),
      evaluateTraitExpr(exprB, traitSet),
      `Mismatch for trait set [${Array.from(traitSet).join(',')}]`,
    );
  }
}

function stripTokenIds(tokens: readonly TraitExprToken[]): Array<Record<string, unknown>> {
  return tokens.map(({ id: _id, ...rest }) => rest);
}

test('wikiTraitExpr: exprToTokens + parseTokensToExpr round-trip equivalence across all boolean forms', () => {
  // 1. Empty / null / nested empty groups
  assert.deepEqual(exprToTokens(null), []);
  const emptyParsed = parseTokensToExpr([]);
  assert.equal(emptyParsed.ok, true);
  assert.deepEqual(emptyParsed.expr, { kind: 'group', op: 'and', negated: false, children: [] });
  assertExprSemanticallyEqual(null, emptyParsed.expr, [1, 2]);

  const emptyGroup: TraitExprGroup = {
    kind: 'group',
    op: 'and',
    negated: false,
    children: [{ kind: 'group', op: 'or', negated: false, children: [] }],
  };
  assert.deepEqual(exprToTokens(emptyGroup), []);

  // 2. Single positive and single negated term
  const singlePos: TraitExprNode = { kind: 'term', traitId: 2000, name: '神性' };
  const singlePosTokens = exprToTokens(singlePos);
  assert.deepEqual(stripTokenIds(singlePosTokens), [
    { kind: 'term', traitId: 2000, name: '神性' },
  ]);
  const singlePosParsed = parseTokensToExpr(singlePosTokens);
  assert.equal(singlePosParsed.ok, true);
  assertExprSemanticallyEqual(singlePos, singlePosParsed.expr, [2000, 2002]);

  const singleNeg: TraitExprNode = { kind: 'term', traitId: 2805, name: '怪猫', negated: true };
  const singleNegTokens = exprToTokens(singleNeg);
  assert.deepEqual(stripTokenIds(singleNegTokens), [
    { kind: 'not' },
    { kind: 'term', traitId: 2805, name: '怪猫' },
  ]);
  const singleNegParsed = parseTokensToExpr(singleNegTokens);
  assert.equal(singleNegParsed.ok, true);
  assertExprSemanticallyEqual(singleNeg, singleNegParsed.expr, [2000, 2805]);

  // 3. Pure AND and pure OR
  const pureAnd: TraitExprGroup = {
    kind: 'group',
    op: 'and',
    children: [
      { kind: 'term', traitId: 2000, name: '神性' },
      { kind: 'term', traitId: 2002, name: '龙' },
    ],
  };
  const pureAndTokens = exprToTokens(pureAnd);
  assert.deepEqual(stripTokenIds(pureAndTokens), [
    { kind: 'term', traitId: 2000, name: '神性' },
    { kind: 'op', op: 'and' },
    { kind: 'term', traitId: 2002, name: '龙' },
  ]);
  assertExprSemanticallyEqual(pureAnd, parseTokensToExpr(pureAndTokens).expr, [2000, 2002]);

  const pureOr: TraitExprGroup = {
    kind: 'group',
    op: 'or',
    children: [
      { kind: 'term', traitId: 100, name: '剑' },
      { kind: 'term', traitId: 101, name: '弓' },
      { kind: 'term', traitId: 102, name: '枪' },
    ],
  };
  const pureOrTokens = exprToTokens(pureOr);
  assert.deepEqual(stripTokenIds(pureOrTokens), [
    { kind: 'term', traitId: 100, name: '剑' },
    { kind: 'op', op: 'or' },
    { kind: 'term', traitId: 101, name: '弓' },
    { kind: 'op', op: 'or' },
    { kind: 'term', traitId: 102, name: '枪' },
  ]);
  assertExprSemanticallyEqual(pureOr, parseTokensToExpr(pureOrTokens).expr, [100, 101, 102]);

  // 4. Mixed AND/OR explicitly parenthesizes nested group with different op
  const mixedOrOfAnd: TraitExprGroup = {
    kind: 'group',
    op: 'or',
    children: [
      {
        kind: 'group',
        op: 'and',
        children: [
          { kind: 'term', traitId: 2000, name: '神性' },
          { kind: 'term', traitId: 2002, name: '龙' },
        ],
      },
      {
        kind: 'group',
        op: 'and',
        children: [
          { kind: 'term', traitId: 2019, name: '魔性' },
          { kind: 'term', traitId: 2005, name: '猛兽' },
        ],
      },
    ],
  };
  const mixedTokens = exprToTokens(mixedOrOfAnd);
  assert.deepEqual(stripTokenIds(mixedTokens), [
    { kind: 'lparen' },
    { kind: 'term', traitId: 2000, name: '神性' },
    { kind: 'op', op: 'and' },
    { kind: 'term', traitId: 2002, name: '龙' },
    { kind: 'rparen' },
    { kind: 'op', op: 'or' },
    { kind: 'lparen' },
    { kind: 'term', traitId: 2019, name: '魔性' },
    { kind: 'op', op: 'and' },
    { kind: 'term', traitId: 2005, name: '猛兽' },
    { kind: 'rparen' },
  ]);
  const mixedParsed = parseTokensToExpr(mixedTokens);
  assert.equal(mixedParsed.ok, true);
  assertExprSemanticallyEqual(mixedOrOfAnd, mixedParsed.expr, [2000, 2002, 2019, 2005]);

  // 5. Negated groups: NOT(A OR B) and NOT(A AND B)
  const notOr: TraitExprGroup = {
    kind: 'group',
    op: 'or',
    negated: true,
    children: [
      { kind: 'term', traitId: 2805, name: '怪猫' },
      { kind: 'term', traitId: 2019, name: '魔性' },
    ],
  };
  const notOrTokens = exprToTokens(notOr);
  assert.deepEqual(stripTokenIds(notOrTokens), [
    { kind: 'not' },
    { kind: 'lparen' },
    { kind: 'term', traitId: 2805, name: '怪猫' },
    { kind: 'op', op: 'or' },
    { kind: 'term', traitId: 2019, name: '魔性' },
    { kind: 'rparen' },
  ]);
  assertExprSemanticallyEqual(notOr, parseTokensToExpr(notOrTokens).expr, [2805, 2019, 2000]);

  const notAnd: TraitExprGroup = {
    kind: 'group',
    op: 'and',
    negated: true,
    children: [
      { kind: 'term', traitId: 2000, name: '神性' },
      { kind: 'term', traitId: 2002, name: '龙' },
    ],
  };
  const notAndTokens = exprToTokens(notAnd);
  assert.deepEqual(stripTokenIds(notAndTokens), [
    { kind: 'not' },
    { kind: 'lparen' },
    { kind: 'term', traitId: 2000, name: '神性' },
    { kind: 'op', op: 'and' },
    { kind: 'term', traitId: 2002, name: '龙' },
    { kind: 'rparen' },
  ]);
  assertExprSemanticallyEqual(notAnd, parseTokensToExpr(notAndTokens).expr, [2000, 2002]);

  // 6. Negated single-child group with positive term collapses to [not, term]
  const negSingleGroup: TraitExprGroup = {
    kind: 'group',
    op: 'and',
    negated: true,
    children: [{ kind: 'term', traitId: 2805, name: '怪猫' }],
  };
  assert.deepEqual(stripTokenIds(exprToTokens(negSingleGroup)), [
    { kind: 'not' },
    { kind: 'term', traitId: 2805, name: '怪猫' },
  ]);
  assertExprSemanticallyEqual(negSingleGroup, parseTokensToExpr(exprToTokens(negSingleGroup)).expr, [2805, 2000]);

  // 7. Nested expression: 神性 且 (龙 或 非 魔性) 且 非 怪猫
  const nested: TraitExprGroup = {
    kind: 'group',
    op: 'and',
    negated: false,
    children: [
      { kind: 'term', traitId: 2000, name: '神性' },
      {
        kind: 'group',
        op: 'or',
        negated: false,
        children: [
          { kind: 'term', traitId: 2002, name: '龙' },
          { kind: 'term', traitId: 2019, name: '魔性', negated: true },
        ],
      },
      { kind: 'term', traitId: 2805, name: '怪猫', negated: true },
    ],
  };
  const nestedTokens = exprToTokens(nested);
  assert.deepEqual(stripTokenIds(nestedTokens), [
    { kind: 'term', traitId: 2000, name: '神性' },
    { kind: 'op', op: 'and' },
    { kind: 'lparen' },
    { kind: 'term', traitId: 2002, name: '龙' },
    { kind: 'op', op: 'or' },
    { kind: 'not' },
    { kind: 'term', traitId: 2019, name: '魔性' },
    { kind: 'rparen' },
    { kind: 'op', op: 'and' },
    { kind: 'not' },
    { kind: 'term', traitId: 2805, name: '怪猫' },
  ]);
  // Unique sequential IDs
  assert.equal(new Set(nestedTokens.map((t) => t.id)).size, nestedTokens.length);
  const nestedParsed = parseTokensToExpr(nestedTokens);
  assert.equal(nestedParsed.ok, true);
  assert.equal(formatTraitExprFormula(nestedParsed.expr), '神性 且 (龙 或 非 魔性) 且 非 怪猫');
  assertExprSemanticallyEqual(nested, nestedParsed.expr, [2000, 2002, 2019, 2805]);

  // 8. Precedence without parens: A OR B AND C === A OR (B AND C), and double NOT cancels
  const precedenceTokens: TraitExprToken[] = [
    { id: 'p1', kind: 'term', traitId: 1, name: 'A' },
    { id: 'p2', kind: 'op', op: 'or' },
    { id: 'p3', kind: 'term', traitId: 2, name: 'B' },
    { id: 'p4', kind: 'op', op: 'and' },
    { id: 'p5', kind: 'not' },
    { id: 'p6', kind: 'not' },
    { id: 'p7', kind: 'term', traitId: 3, name: 'C' },
  ];
  const precParsed = parseTokensToExpr(precedenceTokens);
  assert.equal(precParsed.ok, true);
  const expectedPrec: TraitExprGroup = {
    kind: 'group',
    op: 'or',
    children: [
      { kind: 'term', traitId: 1, name: 'A' },
      {
        kind: 'group',
        op: 'and',
        children: [
          { kind: 'term', traitId: 2, name: 'B' },
          { kind: 'term', traitId: 3, name: 'C' },
        ],
      },
    ],
  };
  assertExprSemanticallyEqual(expectedPrec, precParsed.expr, [1, 2, 3]);
});

test('wikiTraitExpr: parseTokensToExpr detects all syntax error codes accurately', () => {
  const termA: TraitExprToken = { id: 'a', kind: 'term', traitId: 2000, name: '神性' };
  const termB: TraitExprToken = { id: 'b', kind: 'term', traitId: 2002, name: '龙' };
  const andOp: TraitExprToken = { id: 'and', kind: 'op', op: 'and' };
  const orOp: TraitExprToken = { id: 'or', kind: 'op', op: 'or' };
  const notTok: TraitExprToken = { id: 'not', kind: 'not' };
  const lp: TraitExprToken = { id: 'lp', kind: 'lparen' };
  const rp: TraitExprToken = { id: 'rp', kind: 'rparen' };

  // empty_parens
  assert.equal(parseTokensToExpr([lp, rp]).errorCode, 'empty_parens');
  assert.equal(parseTokensToExpr([termA, andOp, lp, rp]).errorCode, 'empty_parens');

  // unclosed_paren
  assert.equal(parseTokensToExpr([lp]).errorCode, 'unclosed_paren');
  assert.equal(parseTokensToExpr([lp, termA]).errorCode, 'unclosed_paren');
  assert.equal(parseTokensToExpr([termA, andOp, lp, termB]).errorCode, 'unclosed_paren');

  // unexpected_rparen
  assert.equal(parseTokensToExpr([rp]).errorCode, 'unexpected_rparen');
  assert.equal(parseTokensToExpr([termA, rp]).errorCode, 'unexpected_rparen');
  assert.equal(parseTokensToExpr([lp, termA, rp, rp]).errorCode, 'unexpected_rparen');

  // missing_operand
  assert.equal(parseTokensToExpr([andOp]).errorCode, 'missing_operand');
  assert.equal(parseTokensToExpr([andOp, termA]).errorCode, 'missing_operand');
  assert.equal(parseTokensToExpr([termA, andOp]).errorCode, 'missing_operand');
  assert.equal(parseTokensToExpr([termA, andOp, orOp, termB]).errorCode, 'missing_operand');
  assert.equal(parseTokensToExpr([notTok]).errorCode, 'missing_operand');
  assert.equal(parseTokensToExpr([termA, andOp, notTok]).errorCode, 'missing_operand');
  assert.equal(parseTokensToExpr([lp, termA, andOp, rp]).errorCode, 'missing_operand');

  // unexpected_token
  assert.equal(parseTokensToExpr([termA, termB]).errorCode, 'unexpected_token');
  assert.equal(parseTokensToExpr([termA, lp, termB, rp]).errorCode, 'unexpected_token');
  assert.equal(parseTokensToExpr([termA, notTok, termB]).errorCode, 'unexpected_token');
  assert.equal(parseTokensToExpr([lp, termA, termB, rp]).errorCode, 'unexpected_token');

  // Failed results always return ok: false and expr: null
  const err = parseTokensToExpr([lp, termA]);
  assert.equal(err.ok, false);
  assert.equal(err.expr, null);
  assert.equal(err.errorIndex, 0);
});

test('wikiTraitExpr: insertTraitsIntoTokens handles auto-AND, multi-trait join, preset parens, and middle insertion', () => {
  // 1. Empty insert is a no-op
  const noop = insertTraitsIntoTokens([], []);
  assert.deepEqual(noop, { tokens: [], cursor: 0 });

  // 2. Multi-trait insert into empty formula joins with default AND
  const step1 = insertTraitsIntoTokens([], [
    { traitId: 2000, name: '神性' },
    { traitId: 2002, name: '龙' },
  ]);
  assert.equal(step1.cursor, 3);
  assert.deepEqual(stripTokenIds(step1.tokens), [
    { kind: 'term', traitId: 2000, name: '神性' },
    { kind: 'op', op: 'and' },
    { kind: 'term', traitId: 2002, name: '龙' },
  ]);

  // 3. Appending a class preset with joinOp: 'or', wrapInParens: true auto-prepends AND
  const step2 = insertTraitsIntoTokens(
    step1.tokens,
    [
      { traitId: 100, name: '剑' },
      { traitId: 101, name: '弓' },
    ],
    { cursor: step1.cursor, joinOp: 'or', wrapInParens: true },
  );
  assert.equal(step2.cursor, 9);
  assert.deepEqual(stripTokenIds(step2.tokens), [
    { kind: 'term', traitId: 2000, name: '神性' },
    { kind: 'op', op: 'and' },
    { kind: 'term', traitId: 2002, name: '龙' },
    { kind: 'op', op: 'and' },
    { kind: 'lparen' },
    { kind: 'term', traitId: 100, name: '剑' },
    { kind: 'op', op: 'or' },
    { kind: 'term', traitId: 101, name: '弓' },
    { kind: 'rparen' },
  ]);
  assert.equal(parseTokensToExpr(step2.tokens).ok, true);

  // 4. Appending after ')' auto-prepends AND
  const step3 = insertTraitsIntoTokens(step2.tokens, [{ traitId: 2005, name: '猛兽' }], {
    cursor: step2.cursor,
  });
  assert.equal(step3.cursor, 11);
  assert.equal(step3.tokens[9].kind, 'op');
  assert.equal(step3.tokens[10].kind, 'term');
  assert.equal(parseTokensToExpr(step3.tokens).ok, true);

  // 5. Middle insertion at cursor=0 (before existing term) auto-appends AND and keeps valid syntax
  const midStart = insertTraitsIntoTokens(
    step1.tokens,
    [{ traitId: 2019, name: '魔性' }],
    { cursor: 0 },
  );
  assert.equal(midStart.cursor, 1);
  assert.deepEqual(stripTokenIds(midStart.tokens), [
    { kind: 'term', traitId: 2019, name: '魔性' },
    { kind: 'op', op: 'and' },
    { kind: 'term', traitId: 2000, name: '神性' },
    { kind: 'op', op: 'and' },
    { kind: 'term', traitId: 2002, name: '龙' },
  ]);
  assert.equal(parseTokensToExpr(midStart.tokens).ok, true);

  // 6. Middle insertion right after existing op (before next term) does NOT duplicate op, appends trailing AND
  const midAfterOp = insertTraitsIntoTokens(
    step1.tokens,
    [{ traitId: 2019, name: '魔性' }],
    { cursor: 2 },
  );
  assert.equal(midAfterOp.cursor, 3);
  assert.deepEqual(stripTokenIds(midAfterOp.tokens), [
    { kind: 'term', traitId: 2000, name: '神性' },
    { kind: 'op', op: 'and' },
    { kind: 'term', traitId: 2019, name: '魔性' },
    { kind: 'op', op: 'and' },
    { kind: 'term', traitId: 2002, name: '龙' },
  ]);
  assert.equal(parseTokensToExpr(midAfterOp.tokens).ok, true);

  // 7. wrapInParens with only 1 item does not add redundant parens
  const singleWrapped = insertTraitsIntoTokens([], [{ traitId: 100, name: '剑' }], {
    joinOp: 'or',
    wrapInParens: true,
  });
  assert.deepEqual(stripTokenIds(singleWrapped.tokens), [
    { kind: 'term', traitId: 100, name: '剑' },
  ]);
});

test('wikiTraitExpr: insertSymbolIntoTokens, getTokenInsertAvailability, toggleOpTokenAt, and removeTokenAt', () => {
  // Initial empty keypad availability
  assert.deepEqual(getTokenInsertAvailability([]), {
    canAnd: false,
    canOr: false,
    canNot: true,
    canLParen: true,
    canRParen: false,
  });

  // Build 神性 且 (龙 或 非 魔性) 且 非 怪猫 purely via keypad + trait insertions
  let state = insertTraitsIntoTokens([], [{ traitId: 2000, name: '神性' }]);
  assert.deepEqual(getTokenInsertAvailability(state.tokens, state.cursor), {
    canAnd: true,
    canOr: true,
    canNot: true,
    canLParen: true,
    canRParen: false,
  });

  // Clicking '(' right after term auto-inserts 'and'
  state = insertSymbolIntoTokens(state.tokens, 'lparen', state.cursor);
  assert.deepEqual(stripTokenIds(state.tokens), [
    { kind: 'term', traitId: 2000, name: '神性' },
    { kind: 'op', op: 'and' },
    { kind: 'lparen' },
  ]);
  // Cannot close empty parens or insert binary op immediately after '('
  assert.deepEqual(getTokenInsertAvailability(state.tokens, state.cursor), {
    canAnd: false,
    canOr: false,
    canNot: true,
    canLParen: true,
    canRParen: false,
  });
  assert.equal(parseTokensToExpr(state.tokens).errorCode, 'unclosed_paren');

  state = insertTraitsIntoTokens(state.tokens, [{ traitId: 2002, name: '龙' }], {
    cursor: state.cursor,
  });
  // Now ')' IS enabled because openBefore > 0 and prev is term
  assert.equal(getTokenInsertAvailability(state.tokens, state.cursor).canRParen, true);

  // Insert 'and', then replace it in-place with 'or' (no duplicate ops!)
  state = insertSymbolIntoTokens(state.tokens, 'and', state.cursor);
  const opIdx = state.cursor - 1;
  state = insertSymbolIntoTokens(state.tokens, 'or', state.cursor);
  assert.equal(state.cursor - 1, opIdx);
  assert.equal(state.tokens[opIdx].kind, 'op');
  assert.equal((state.tokens[opIdx] as { op: string }).op, 'or');

  // Insert 'not' after 'or' -> no auto-AND, and double 'not' disabled
  state = insertSymbolIntoTokens(state.tokens, 'not', state.cursor);
  assert.deepEqual(getTokenInsertAvailability(state.tokens, state.cursor), {
    canAnd: false,
    canOr: false,
    canNot: false,
    canLParen: true,
    canRParen: false,
  });

  state = insertTraitsIntoTokens(state.tokens, [{ traitId: 2019, name: '魔性' }], {
    cursor: state.cursor,
  });
  state = insertSymbolIntoTokens(state.tokens, 'rparen', state.cursor);
  // After closing ')', openBefore is 0 -> canRParen is false
  assert.equal(getTokenInsertAvailability(state.tokens, state.cursor).canRParen, false);

  // Clicking 'not' right after ')' auto-inserts 'and'
  state = insertSymbolIntoTokens(state.tokens, 'not', state.cursor);
  state = insertTraitsIntoTokens(state.tokens, [{ traitId: 2805, name: '怪猫' }], {
    cursor: state.cursor,
  });

  const parsed = parseTokensToExpr(state.tokens);
  assert.equal(parsed.ok, true);
  assert.equal(formatTraitExprFormula(parsed.expr), '神性 且 (龙 或 非 魔性) 且 非 怪猫');

  // toggleOpTokenAt flips 'or' <-> 'and' immutably and ignores non-op indices
  const toggled = toggleOpTokenAt(state.tokens, opIdx);
  assert.equal((state.tokens[opIdx] as { op: string }).op, 'or');
  assert.equal((toggled[opIdx] as { op: string }).op, 'and');
  assert.deepEqual(toggleOpTokenAt(state.tokens, 0), state.tokens);

  // removeTokenAt removes token immutably
  const removed = removeTokenAt(state.tokens, state.tokens.length - 1);
  assert.equal(removed.length, state.tokens.length - 1);
  assert.equal(parseTokensToExpr(removed).errorCode, 'missing_operand');
});

test('wikiTraitExpr: insertRawSymbolAt inserts exact single symbol without auto-AND or op replacement', () => {
  // 1. Leading 'and' into empty formula -> exact single op, parser reports missing_operand at 0
  const leadAnd = insertRawSymbolAt([], 'and', 0);
  assert.equal(leadAnd.cursor, 1);
  assert.deepEqual(stripTokenIds(leadAnd.tokens), [{ kind: 'op', op: 'and' }]);
  const leadAndParsed = parseTokensToExpr(leadAnd.tokens);
  assert.equal(leadAndParsed.ok, false);
  assert.equal(leadAndParsed.expr, null);
  assert.equal(leadAndParsed.errorCode, 'missing_operand');
  assert.equal(leadAndParsed.errorIndex, 0);

  // 2. Leading 'or' with default index
  const leadOr = insertRawSymbolAt([], 'or');
  assert.equal(leadOr.cursor, 1);
  assert.deepEqual(stripTokenIds(leadOr.tokens), [{ kind: 'op', op: 'or' }]);
  assert.equal(parseTokensToExpr(leadOr.tokens).errorCode, 'missing_operand');

  // 3. Double 'and and' (NO op replacement, unlike insertSymbolIntoTokens)
  const base = insertTraitsIntoTokens([], [{ traitId: 2000, name: '神性' }]);
  const oneAnd = insertRawSymbolAt(base.tokens, 'and');
  const twoAnd = insertRawSymbolAt(oneAnd.tokens, 'and');
  assert.equal(twoAnd.cursor, 3);
  assert.deepEqual(stripTokenIds(twoAnd.tokens), [
    { kind: 'term', traitId: 2000, name: '神性' },
    { kind: 'op', op: 'and' },
    { kind: 'op', op: 'and' },
  ]);
  const twoAndParsed = parseTokensToExpr(twoAnd.tokens);
  assert.equal(twoAndParsed.ok, false);
  assert.equal(twoAndParsed.errorCode, 'missing_operand');
  assert.equal(twoAndParsed.errorIndex, 2);

  // 4. Stray ')' at index 0 before existing term -> unexpected_rparen at 0
  const strayRp = insertRawSymbolAt(base.tokens, 'rparen', 0);
  assert.equal(strayRp.cursor, 1);
  assert.deepEqual(stripTokenIds(strayRp.tokens), [
    { kind: 'rparen' },
    { kind: 'term', traitId: 2000, name: '神性' },
  ]);
  const strayRpParsed = parseTokensToExpr(strayRp.tokens);
  assert.equal(strayRpParsed.ok, false);
  assert.equal(strayRpParsed.errorCode, 'unexpected_rparen');
  assert.equal(strayRpParsed.errorIndex, 0);

  // 5. Raw '(' and 'not' right after a term do NOT auto-insert 'and' -> unexpected_token
  const rawLP = insertRawSymbolAt(base.tokens, 'lparen');
  assert.equal(rawLP.cursor, 2);
  assert.deepEqual(stripTokenIds(rawLP.tokens), [
    { kind: 'term', traitId: 2000, name: '神性' },
    { kind: 'lparen' },
  ]);
  assert.equal(parseTokensToExpr(rawLP.tokens).errorCode, 'unexpected_token');

  const rawNot = insertRawSymbolAt(base.tokens, 'not');
  assert.equal(rawNot.cursor, 2);
  assert.deepEqual(stripTokenIds(rawNot.tokens), [
    { kind: 'term', traitId: 2000, name: '神性' },
    { kind: 'not' },
  ]);
  assert.equal(parseTokensToExpr(rawNot.tokens).errorCode, 'unexpected_token');

  // 6. Middle insertion into A 且 B at index 1 -> A 或 且 B (missing_operand at 2)
  const ab = insertTraitsIntoTokens([], [
    { traitId: 2000, name: '神性' },
    { traitId: 2002, name: '龙' },
  ]);
  const midOr = insertRawSymbolAt(ab.tokens, 'or', 1);
  assert.equal(midOr.cursor, 2);
  assert.deepEqual(stripTokenIds(midOr.tokens), [
    { kind: 'term', traitId: 2000, name: '神性' },
    { kind: 'op', op: 'or' },
    { kind: 'op', op: 'and' },
    { kind: 'term', traitId: 2002, name: '龙' },
  ]);
  const midOrParsed = parseTokensToExpr(midOr.tokens);
  assert.equal(midOrParsed.ok, false);
  assert.equal(midOrParsed.errorCode, 'missing_operand');
  assert.equal(midOrParsed.errorIndex, 2);

  // 7. Out-of-bounds indices clamp cleanly and do not mutate input
  const origLen = ab.tokens.length;
  const clampedNeg = insertRawSymbolAt(ab.tokens, 'not', -5);
  assert.equal(clampedNeg.cursor, 1);
  assert.equal(clampedNeg.tokens[0].kind, 'not');
  assert.equal(parseTokensToExpr(clampedNeg.tokens).ok, true);

  const clampedHigh = insertRawSymbolAt(ab.tokens, 'rparen', 999);
  assert.equal(clampedHigh.cursor, origLen + 1);
  assert.equal(clampedHigh.tokens[origLen].kind, 'rparen');
  assert.equal(parseTokensToExpr(clampedHigh.tokens).errorCode, 'unexpected_rparen');
  assert.equal(ab.tokens.length, origLen);
});

test('wikiTraitExpr: moveToken handles forward, backward, start, end, no-op, and out-of-bounds immutably', () => {
  const tokens: TraitExprToken[] = [
    { id: 't0', kind: 'term', traitId: 2000, name: '神性' },
    { id: 't1', kind: 'op', op: 'and' },
    { id: 't2', kind: 'term', traitId: 2002, name: '龙' },
    { id: 't3', kind: 'op', op: 'or' },
    { id: 't4', kind: 'term', traitId: 2019, name: '魔性' },
  ];
  const ids = (list: readonly TraitExprToken[]) => list.map((t) => t.id);

  // Move forward: index 0 -> gap 3 (finalIndex = 2)
  const fwd = moveToken(tokens, 0, 3);
  assert.deepEqual(ids(fwd.tokens), ['t1', 't2', 't0', 't3', 't4']);
  assert.equal(fwd.cursor, 3);
  // Original array untouched
  assert.deepEqual(ids(tokens), ['t0', 't1', 't2', 't3', 't4']);

  // Move backward: index 4 -> gap 1 (finalIndex = 1)
  const bwd = moveToken(tokens, 4, 1);
  assert.deepEqual(ids(bwd.tokens), ['t0', 't4', 't1', 't2', 't3']);
  assert.equal(bwd.cursor, 2);

  // Move to start (gap 0): index 2 -> gap 0 (finalIndex = 0)
  const toStart = moveToken(tokens, 2, 0);
  assert.deepEqual(ids(toStart.tokens), ['t2', 't0', 't1', 't3', 't4']);
  assert.equal(toStart.cursor, 1);

  // Move to end (gap tokens.length): index 0 -> gap 5 (finalIndex = 4)
  const toEnd = moveToken(tokens, 0, tokens.length);
  assert.deepEqual(ids(toEnd.tokens), ['t1', 't2', 't3', 't4', 't0']);
  assert.equal(toEnd.cursor, 5);

  // No-op same position: gap === fromIndex AND gap === fromIndex + 1
  const noopBefore = moveToken(tokens, 2, 2);
  assert.deepEqual(ids(noopBefore.tokens), ['t0', 't1', 't2', 't3', 't4']);
  assert.equal(noopBefore.cursor, 3);
  assert.notEqual(noopBefore.tokens, tokens);

  const noopAfter = moveToken(tokens, 2, 3);
  assert.deepEqual(ids(noopAfter.tokens), ['t0', 't1', 't2', 't3', 't4']);
  assert.equal(noopAfter.cursor, 3);

  // Guard out-of-bounds safely
  const badFromNeg = moveToken(tokens, -1, 2);
  assert.deepEqual(ids(badFromNeg.tokens), ['t0', 't1', 't2', 't3', 't4']);
  assert.equal(badFromNeg.cursor, tokens.length);

  const badFromHigh = moveToken(tokens, 5, 0);
  assert.deepEqual(ids(badFromHigh.tokens), ['t0', 't1', 't2', 't3', 't4']);
  assert.equal(badFromHigh.cursor, tokens.length);

  const emptyMove = moveToken([], 0, 0);
  assert.deepEqual(emptyMove, { tokens: [], cursor: 0 });

  // Out-of-bounds toIndex clamps to [0, tokens.length]
  const clampedLow = moveToken(tokens, 3, -10);
  assert.deepEqual(ids(clampedLow.tokens), ['t3', 't0', 't1', 't2', 't4']);
  assert.equal(clampedLow.cursor, 1);

  const clampedHigh = moveToken(tokens, 1, 99);
  assert.deepEqual(ids(clampedHigh.tokens), ['t0', 't2', 't3', 't4', 't1']);
  assert.equal(clampedHigh.cursor, 5);
});

test('wikiTraitExpr: parseTokensToExpr never throws on any arbitrary token sequence (exhaustive lengths 1..4)', () => {
  const palette: TraitExprToken[] = [
    { id: 'term', kind: 'term', traitId: 2000, name: '神性' },
    { id: 'and', kind: 'op', op: 'and' },
    { id: 'or', kind: 'op', op: 'or' },
    { id: 'not', kind: 'not' },
    { id: 'lp', kind: 'lparen' },
    { id: 'rp', kind: 'rparen' },
  ];
  const validErrorCodes = new Set([
    'empty_parens',
    'unclosed_paren',
    'unexpected_rparen',
    'missing_operand',
    'unexpected_token',
  ]);
  const sampleTraits = new Set([2000]);

  const checkSeq = (seq: TraitExprToken[]) => {
    const res = parseTokensToExpr(seq);
    if (res.ok) {
      assert.ok(res.expr !== null);
      assert.equal(res.errorCode, undefined);
      assert.equal(typeof evaluateTraitExpr(res.expr, sampleTraits), 'boolean');
    } else {
      assert.equal(res.expr, null);
      assert.ok(res.errorCode !== undefined && validErrorCodes.has(res.errorCode));
      assert.ok(
        typeof res.errorIndex === 'number' &&
          Number.isInteger(res.errorIndex) &&
          res.errorIndex >= 0 &&
          res.errorIndex < seq.length,
        `Invalid errorIndex ${res.errorIndex} for length ${seq.length}`,
      );
    }
  };

  const dfs = (current: TraitExprToken[], targetLen: number) => {
    if (current.length === targetLen) {
      checkSeq(current);
      return;
    }
    for (const tok of palette) {
      current.push(tok);
      dfs(current, targetLen);
      current.pop();
    }
  };

  for (let len = 1; len <= 4; len += 1) {
    dfs([], len);
  }
});
