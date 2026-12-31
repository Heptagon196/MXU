import type { AccountMemoryStore } from './accountMemory';
import type { AccountSnapshotStore } from './accountSnapshot';
import type { ArtifactStore } from './artifactStore';
import type { HostToolRegistry, StructuredToolOutput } from './toolRegistry';
import type { ArtifactRef, ProfileScope } from './types';
import type { AccountSnapshotData } from './verifyBattleTools';
import { tai } from './aiLocaleText';

/**
 * Converts a live ProfileAccountSnapshot into the structured AccountSnapshotData
 * format consumed by battle verification, matching, and optimization tools.
 */
export function buildAccountSnapshotData(
  store: AccountSnapshotStore,
  scope: ProfileScope,
): AccountSnapshotData {
  const snap = store.getOrCreate(scope);
  const classBoardSquares: AccountSnapshotData['classBoardSquares'] = {};
  for (const [k, b] of Object.entries(snap.classBoards)) {
    classBoardSquares[k] = b.nodes;
  }
  const grandClassBoardSquares: AccountSnapshotData['grandClassBoardSquares'] = {};
  for (const [k, b] of Object.entries(snap.grandClassBoards)) {
    grandClassBoardSquares[k] = b.nodes;
  }
  return {
    profileId: snap.profileId,
    region: snap.region,
    snapshotVersion: snap.version,
    servants: Object.values(snap.servants).map((s) => ({
      instanceId: s.instanceId,
      servantId: s.servantId,
      name: s.name,
      level: s.level ?? 1,
      npLevel: s.npLevel ?? 1,
      ...(s.bondLevel !== undefined ? { bondLevel: s.bondLevel } : {}),
      skills: s.skills,
      appendSkills: s.appendSkills,
      skillUpgrades: s.skillUpgrades,
      npUpgraded: s.npUpgraded,
    })),
    craftEssences: Object.values(snap.craftEssences).map((c) => ({
      ceId: c.ceId,
      name: c.name,
      mlb: c.mlb === true,
      count: c.count,
      level: c.level ?? undefined,
    })),
    classBoardSquares,
    grandClassBoardSquares,
  };
}

/**
 * Ensures an up-to-date `AccountSnapshot` artifact exists in ArtifactStore for the
 * active profile/region, reusing the latest non-stale artifact when snapshotVersion matches.
 */
export function ensureAccountSnapshotArtifact(
  store: AccountSnapshotStore,
  artifacts: ArtifactStore,
  scope: ProfileScope,
  source: string,
): ArtifactRef {
  const data = buildAccountSnapshotData(store, scope);
  const latest = artifacts.latestByType<AccountSnapshotData>(scope, 'AccountSnapshot');
  if (
    latest &&
    !latest.stale &&
    latest.data.snapshotVersion === data.snapshotVersion &&
    latest.data.servants.length === data.servants.length &&
    latest.data.craftEssences.length === data.craftEssences.length
  ) {
    return latest;
  }
  return artifacts.put<AccountSnapshotData>({
    type: 'AccountSnapshot',
    scope,
    summary: `账号快照 v${data.snapshotVersion}（从者 ${data.servants.length}，礼装 ${data.craftEssences.length}）`,
    source,
    data,
  });
}

/**
 * Registers all AI-2 host tools:
 * - memory.read, memory.propose, constraints.resolve
 * - account.coverage, roster.search, inventory.items, equipment.search, boards.inspect, scan.propose
 */
export function registerAccountAndMemoryTools(
  registry: HostToolRegistry,
  deps: {
    memoryStore: AccountMemoryStore;
    snapshotStore: AccountSnapshotStore;
  },
): void {
  registry.register({
    name: 'memory.read',
    label: tai('ai.tools.acct.memoryReadLabel', '读取账户长期记忆'),
    description: 'Read active hard limits and long-term preferences for the bound profile/region.',
    effect: 'local_read',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        includePending: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    execute: (params, ctx): StructuredToolOutput => {
      const entries = deps.memoryStore.list(ctx.scope, {
        includePaused: false,
        includePending: Boolean(params.includePending),
      });
      return {
        status: 'ok',
        summary: tai('ai.tools.acct.memoryReadSummary', '读取到 {{count}} 条有效账户记忆', {
          count: entries.length,
        }),
        data: {
          profileId: ctx.scope.profileId,
          region: ctx.scope.region,
          entries: entries.map((e) => ({
            id: e.id,
            category: e.category,
            key: e.key,
            value: e.value,
            source: e.source,
            expiresAt: e.expiresAt,
          })),
        },
      };
    },
  });

  registry.register({
    name: 'memory.propose',
    label: tai('ai.tools.acct.memoryProposeLabel', '提议保存长期偏好'),
    description: 'Create a pending_suggestion memory entry awaiting explicit player confirmation.',
    effect: 'draft_write',
    allowedScopes: ['chat'],
    serial: true,
    parameters: {
      type: 'object',
      properties: {
        key: { type: 'string' },
        value: { type: 'string' },
        reason: { type: 'string' },
      },
      required: ['key', 'value'],
      additionalProperties: false,
    },
    execute: (params, ctx): StructuredToolOutput => {
      const suggestion = deps.memoryStore.proposeSuggestion({
        scope: ctx.scope,
        key: String(params.key),
        value: String(params.value),
        reason: params.reason ? String(params.reason) : undefined,
      });
      return {
        status: 'ok',
        summary: tai(
          'ai.tools.acct.memoryProposeSummary',
          '已生成待确认记忆建议：{{key}}={{value}}（需玩家确认后生效）',
          { key: suggestion.key, value: suggestion.value },
        ),
        data: suggestion,
      };
    },
  });

  registry.register({
    name: 'constraints.resolve',
    label: tai('ai.tools.acct.constraintsLabel', '整理目标与约束清单'),
    description: 'Combine player goal, hard limits, preferences, and one-off exceptions into a Constraints artifact.',
    effect: 'local_compute',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        goal: { type: 'string' },
        requestedOverrides: {
          type: 'array',
          items: {
            type: 'object',
            properties: { key: { type: 'string' }, value: { type: 'string' } },
          },
        },
      },
      required: ['goal'],
      additionalProperties: false,
    },
    execute: (params, ctx): StructuredToolOutput => {
      const resolved = deps.memoryStore.resolveConstraints({
        scope: ctx.scope,
        goal: String(params.goal),
        requestedOverrides: Array.isArray(params.requestedOverrides)
          ? (params.requestedOverrides as Array<{ key: string; value: string }>)
          : [],
      });
      const ref = ctx.artifacts.put({
        type: 'Constraints',
        scope: ctx.scope,
        summary: tai('ai.tools.acct.constraintsArtifact', '目标约束：{{goal}}（冲突 {{conflicts}}）', {
          goal: resolved.goal,
          conflicts: resolved.conflicts.length,
        }),
        data: resolved,
        source: 'constraints.resolve',
      });
      return {
        status: resolved.conflicts.length > 0 ? 'incomplete' : 'ok',
        summary:
          resolved.conflicts.length > 0
            ? tai('ai.tools.acct.constraintsConflicts', '发现 {{count}} 项与硬限制冲突，需玩家确认', {
                count: resolved.conflicts.length,
              })
            : tai('ai.tools.acct.constraintsDone', '已整理约束清单（{{refId}}）', {
                refId: ref.refId,
              }),
        data: resolved,
        artifactRef: ref.refId,
      };
    },
  });

  registry.register({
    name: 'account.coverage',
    label: tai('ai.tools.acct.coverageLabel', '检查账号快照覆盖与缺项'),
    description: 'Inspect coverage status (confirmed, confirmed_zero, unknown, stale, unscanned) and unresolved review items for current profile.',
    effect: 'local_read',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        requiredItemIds: { type: 'array', items: { type: 'string' } },
        requiredServantIds: { type: 'array', items: { type: 'number' } },
      },
      additionalProperties: false,
    },
    execute: (params, ctx): StructuredToolOutput => {
      const snap = deps.snapshotStore.getOrCreate(ctx.scope);
      const missingFields: string[] = [];
      for (const itemId of (params.requiredItemIds as string[] | undefined) ?? []) {
        const rec = snap.inventory[itemId];
        if (!rec || rec.coverage === 'unknown' || rec.coverage === 'unscanned') {
          missingFields.push(`inventory:${itemId}`);
        }
      }
      for (const svtId of (params.requiredServantIds as number[] | undefined) ?? []) {
        const copies = Object.values(snap.servants).filter((s) => s.servantId === svtId);
        if (copies.length === 0) {
          missingFields.push(`servant:${svtId}:ownership_or_maxed_hidden`);
        }
      }
      const pendingReviews = snap.reviewQueue.filter((r) => !r.resolved);
      const snapRef = ensureAccountSnapshotArtifact(
        deps.snapshotStore,
        ctx.artifacts,
        ctx.scope,
        'account.coverage',
      );
      return {
        status: missingFields.length > 0 || pendingReviews.length > 0 ? 'incomplete' : 'ok',
        summary: tai(
          'ai.tools.acct.coverageSummary',
          '快照 v{{version}}：缺项 {{missing}}，待人工复核 {{pending}}',
          {
            version: snap.version,
            missing: missingFields.length,
            pending: pendingReviews.length,
          },
        ),
        data: {
          snapshotRef: snapRef.refId,
          version: snap.version,
          updatedAt: snap.updatedAt,
          coverageByDomain: snap.coverageByDomain,
          pendingReviewCount: pendingReviews.length,
          servantCopyCount: Object.keys(snap.servants).length,
          inventoryItemCount: Object.keys(snap.inventory).length,
        },
        artifactRef: snapRef.refId,
        missingFields,
      };
    },
  });

  registry.register({
    name: 'roster.search',
    label: tai('ai.tools.acct.rosterLabel', '查询已持有从者副本'),
    description: 'Search owned servant instances without merging duplicate copies.',
    effect: 'local_read',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        servantId: { type: 'number' },
        nameQuery: { type: 'string' },
        limit: { type: 'number' },
      },
      additionalProperties: false,
    },
    execute: (params, ctx): StructuredToolOutput => {
      const snap = deps.snapshotStore.getOrCreate(ctx.scope);
      const limit = Math.min(50, Math.max(1, Number(params.limit ?? 20)));
      const q = params.nameQuery ? String(params.nameQuery).toLowerCase() : '';
      const matched = Object.values(snap.servants)
        .filter((s) => {
          if (params.servantId !== undefined && s.servantId !== Number(params.servantId)) return false;
          if (q && !s.name.toLowerCase().includes(q)) return false;
          return true;
        })
        .slice(0, limit);
      const snapRef = ensureAccountSnapshotArtifact(
        deps.snapshotStore,
        ctx.artifacts,
        ctx.scope,
        'roster.search',
      );
      return {
        status: 'ok',
        summary: tai('ai.tools.acct.rosterSummary', '匹配到 {{count}} 份从者副本', {
          count: matched.length,
        }),
        data: {
          snapshotRef: snapRef.refId,
          snapshotVersion: snap.version,
          copies: matched,
        },
        artifactRef: snapRef.refId,
      };
    },
  });

  registry.register({
    name: 'inventory.items',
    label: tai('ai.tools.acct.inventoryLabel', '查询素材与资源持有量'),
    description: 'Query inventory quantities and coverage status for specific item IDs.',
    effect: 'local_read',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        itemIds: { type: 'array', items: { type: 'string' } },
      },
      required: ['itemIds'],
      additionalProperties: false,
    },
    execute: (params, ctx): StructuredToolOutput => {
      const snap = deps.snapshotStore.getOrCreate(ctx.scope);
      const itemIds = (params.itemIds as string[]) ?? [];
      const items = itemIds.map((id) => {
        const rec = snap.inventory[id];
        return (
          rec ?? {
            itemId: id,
            name: id,
            category: 'material' as const,
            quantity: null,
            coverage: 'unscanned' as const,
          }
        );
      });
      const unknownIds = items.filter((i) => i.quantity === null).map((i) => i.itemId);
      const snapRef = ensureAccountSnapshotArtifact(
        deps.snapshotStore,
        ctx.artifacts,
        ctx.scope,
        'inventory.items',
      );
      return {
        status: unknownIds.length > 0 ? 'incomplete' : 'ok',
        summary: tai('ai.tools.acct.inventorySummary', '已查询 {{total}} 项素材（未知 {{unknown}} 项）', {
          total: items.length,
          unknown: unknownIds.length,
        }),
        data: { snapshotRef: snapRef.refId, snapshotVersion: snap.version, items },
        artifactRef: snapRef.refId,
        missingFields: unknownIds.map((id) => `inventory:${id}`),
      };
    },
  });

  registry.register({
    name: 'equipment.search',
    label: tai('ai.tools.acct.equipLabel', '查询礼装与御主装备'),
    description: 'Search owned craft essence instances (preserving MLB and counts) and mystic codes.',
    effect: 'local_read',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        ceId: { type: 'number' },
        requireMlb: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    execute: (params, ctx): StructuredToolOutput => {
      const snap = deps.snapshotStore.getOrCreate(ctx.scope);
      const ces = Object.values(snap.craftEssences).filter((ce) => {
        if (params.ceId !== undefined && ce.ceId !== Number(params.ceId)) return false;
        if (params.requireMlb && ce.mlb !== true) return false;
        return true;
      });
      const snapRef = ensureAccountSnapshotArtifact(
        deps.snapshotStore,
        ctx.artifacts,
        ctx.scope,
        'equipment.search',
      );
      return {
        status: 'ok',
        summary: tai(
          'ai.tools.acct.equipSummary',
          '匹配到 {{ces}} 组礼装与 {{mcs}} 件御主装备',
          { ces: ces.length, mcs: Object.keys(snap.mysticCodes).length },
        ),
        data: {
          snapshotRef: snapRef.refId,
          snapshotVersion: snap.version,
          craftEssences: ces,
          mysticCodes: Object.values(snap.mysticCodes),
        },
        artifactRef: snapRef.refId,
      };
    },
  });

  registry.register({
    name: 'boards.inspect',
    label: tai('ai.tools.acct.boardsLabel', '查看职阶星图与冠位星图节点'),
    description: 'Inspect actual unlocked/enhanced/unknown nodes on class boards and grand class boards.',
    effect: 'local_read',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        boardKind: { type: 'string', enum: ['class', 'grand'] },
        boardKey: { type: 'string' },
      },
      required: ['boardKind', 'boardKey'],
      additionalProperties: false,
    },
    execute: (params, ctx): StructuredToolOutput => {
      const snap = deps.snapshotStore.getOrCreate(ctx.scope);
      const snapRef = ensureAccountSnapshotArtifact(
        deps.snapshotStore,
        ctx.artifacts,
        ctx.scope,
        'boards.inspect',
      );
      const kind = params.boardKind === 'grand' ? 'grand' : 'class';
      const key = String(params.boardKey);
      const board = kind === 'grand' ? snap.grandClassBoards[key] : snap.classBoards[key];
      if (!board) {
        return {
          status: 'incomplete',
          summary: tai('ai.tools.acct.boardsUnscanned', '尚未扫描 {{kind}} 星图 {{key}}', { kind, key }),
          data: { snapshotRef: snapRef.refId },
          artifactRef: snapRef.refId,
          missingFields: [`board:${kind}:${key}`],
        };
      }
      const enhanced = board.nodes.filter((n) => n.status === 'enhanced');
      const unknown = board.nodes.filter((n) => n.status === 'unknown');
      return {
        status: unknown.length > 0 ? 'incomplete' : 'ok',
        summary: tai(
          'ai.tools.acct.boardsSummary',
          '{{kind}}:{{key}} 已强化 {{enhanced}} 节点，未知 {{unknown}} 节点（可见总分 {{score}}）',
          {
            kind,
            key,
            enhanced: enhanced.length,
            unknown: unknown.length,
            score: board.visibleTotalScore ?? tai('ai.tools.acct.unknownValue', '未知'),
          },
        ),
        data: { ...board, snapshotRef: snapRef.refId },
        artifactRef: snapRef.refId,
        missingFields: unknown.map((n) => `board_node:${kind}:${key}:${n.nodeId}`),
      };
    },
  });

  registry.register({
    name: 'scan.propose',
    label: tai('ai.tools.acct.scanProposeLabel', '生成最少补扫请求卡'),
    description:
      'Return a read-only scan request card listing minimal pages to scan. Never initiates game interaction automatically.',
    effect: 'local_compute',
    allowedScopes: ['chat'],
    parameters: {
      type: 'object',
      properties: {
        missingFields: { type: 'array', items: { type: 'string' } },
      },
      required: ['missingFields'],
      additionalProperties: false,
    },
    execute: (params, ctx): StructuredToolOutput => {
      const fields = (params.missingFields as string[]) ?? [];
      const pages = new Set<string>();
      for (const rawField of fields) {
        const f = String(rawField ?? '').trim();
        if (!f) continue;
        const lower = f.toLowerCase();

        if (
          lower.startsWith('inventory:') ||
          lower === 'inventory' ||
          lower === 'materials' ||
          lower === 'material' ||
          lower === 'items' ||
          lower === 'item' ||
          lower === 'qp' ||
          /(素材|道具|库存|庫存|材料|持有道具|所持|アイテム|재료)/i.test(f)
        ) {
          pages.add(tai('ai.tools.acct.pageInventory', '素材持有列表'));
        }

        if (
          lower.startsWith('servant:') ||
          lower === 'servant' ||
          lower === 'servants' ||
          lower === 'servants_detail' ||
          lower === 'servants_skill_list' ||
          lower === 'servant_roster' ||
          lower === 'roster' ||
          /(从者|從者|灵基|靈基|练度|練度|技能|サーヴァント|서번트)/i.test(f)
        ) {
          pages.add(
            tai(
              'ai.tools.acct.pageServantSkills',
              '强化 → 技能强化 → 从者列表（缺项交叉核对从者一览）',
            ),
          );
        }

        const isGrandBoard =
          lower.startsWith('board_node:grand') ||
          lower.startsWith('board:grand') ||
          lower === 'grand_boards' ||
          lower === 'grand_board' ||
          lower === 'grand_class_boards' ||
          lower === 'grand_class_board' ||
          /(冠位星图|冠位星圖|冠位|grand\s*score|グランドスコア|그랜드\s*스코어)/i.test(f);
        if (isGrandBoard) {
          pages.add(tai('ai.tools.acct.pageGrandBoard', '冠位星图'));
        }

        const strippedGrandLower = lower.replace(
          /board_node:grand[^\s,、]*|board:grand[^\s,、]*|grand_class_boards?|grand_boards?|grand\s*score|冠位星图|冠位星圖|冠位/gi,
          '',
        );
        if (
          strippedGrandLower.startsWith('board') ||
          /\b(?:class_boards?|class_board|boards?)\b/.test(strippedGrandLower) ||
          /(职阶星图|職階星圖|星图|星圖|class\s*score|クラススコア|클래스\s*스코어)/i.test(
            strippedGrandLower,
          )
        ) {
          pages.add(tai('ai.tools.acct.pageClassBoard', '职阶星图'));
        }

        if (
          lower.startsWith('ce:') ||
          lower === 'ce' ||
          lower === 'craft_essences' ||
          lower === 'craft_essence' ||
          lower === 'equipment' ||
          /(礼装|禮裝|概念礼装|概念禮裝|개념예장)/i.test(f)
        ) {
          pages.add(tai('ai.tools.acct.pageCeList', '礼装一览'));
        }
      }
      if (pages.size === 0) pages.add(tai('ai.tools.acct.pageInventory', '素材持有列表'));
      return {
        status: 'ok',
        summary: tai('ai.tools.acct.scanProposeSummary', '已生成补扫请求卡（需玩家手动启动）：{{pages}}', {
          pages: [...pages].join('、'),
        }),
        data: {
          cardType: 'scan_request_card',
          profileId: ctx.scope.profileId,
          region: ctx.scope.region,
          readOnly: true,
          autoStarted: false,
          pages: [...pages],
          estimatedActions: pages.size * 6,
        },
      };
    },
  });
}
