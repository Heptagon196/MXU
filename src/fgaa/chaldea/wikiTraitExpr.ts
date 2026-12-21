import i18n from 'i18next';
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
