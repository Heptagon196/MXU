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
  formatTraitExprFormula,
  normalizeToRootGroup,
  removeNodeAtPath,
  toggleGroupOpAtPath,
  toggleNegateAtPath,
  wrapNodeInBracket,
} from '../../src/fgaa/chaldea/wikiTraitExpr.ts';
import type {
  SkillEffectRow,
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
