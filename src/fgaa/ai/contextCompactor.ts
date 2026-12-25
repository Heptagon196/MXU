import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { getCurrentSystemPrompt, getCurrentTools, type AssistantMessage, type Message, type ToolResultMessage } from '@earendil-works/pi-ai';
import type { ArtifactStore } from './artifactStore';
import { estimateTokensRough, type HostProxyTransport } from './hostProxyStream';
import { inferProviderPreset, lookupModelMetadata } from './modelCatalog';
import type { AiProviderConfig, ProfileScope } from './types';
import { tai } from './aiLocaleText';

export interface CompactionCheckpoint {
  version: number;
  summaryText: string;
  coveredUntilGroupIndex: number;
  coveredMessageCount: number;
  protectedConstraints: string[];
  completedActions: string[];
  keyArtifactRefs: string[];
  updatedAt: string;
  providerId: string;
  model: string;
}

export interface CompactionStats {
  checksRun: number;
  localReductionsApplied: number;
  imagesStripped: number;
  summaryCalls: number;
  summarySegmentsProcessed: number;
  overflowRetries: number;
  lastEstimatedTokens: number;
  lastBudgetTokens: number;
  checkpoint: CompactionCheckpoint | null;
}

export interface ContextCompactionOptions {
  enabled: boolean;
  scope: ProfileScope;
  provider: AiProviderConfig;
  modelId: string;
  defaultContextWindowTokens: number;
  reserveOutputTokens?: number;
  safetyMarginTokens?: number;
  keepRecentGroups?: number;
  allowImages: boolean;
  imageGrantRevoked?: boolean;
  protectedConstraints?: string[];
  completedActions?: string[];
  artifacts: ArtifactStore;
  transport: HostProxyTransport;
  initialCheckpoint?: CompactionCheckpoint | null;
  onSummaryCall?: (info: { providerId: string; model: string; segmentIndex: number; estimatedTokens: number }) => void;
}

export class ContextOverflowPausedError extends Error {
  readonly code = 'CONTEXT_OVERFLOW_PAUSED';
  readonly requiredTokens: number;
  readonly budgetTokens: number;

  constructor(message: string, requiredTokens: number, budgetTokens: number) {
    super(message);
    this.name = 'ContextOverflowPausedError';
    this.requiredTokens = requiredTokens;
    this.budgetTokens = budgetTokens;
  }
}

interface AtomicGroup {
  index: number;
  messages: AgentMessage[];
  incompleteToolGroup: boolean;
  containsProtectedConstraint: boolean;
  containsCompletedAction: boolean;
  artifactRefs: string[];
}

const IMAGE_TOKEN_ESTIMATE = 768;
const LARGE_TOOL_RESULT_MIN_CHAR_THRESHOLD = 1_400;
const LARGE_TOOL_RESULT_MAX_CHAR_THRESHOLD = 12_000;
const ACTIVE_TOOL_RESULT_HARD_CHAR_CAP = 120_000;
const ACTIVE_TOOL_RESULT_PREVIEW_MAX_CHARS = 24_000;
const DEFAULT_FALLBACK_CONTEXT_WINDOW = 65_536;

/**
 * Resolves the effective context window for a provider+model:
 * 1. Explicit user override on `provider.contextWindowTokens`
 * 2. Real model context window from `modelCatalog` (e.g. 64K / 128K / 200K / 1M)
 * 3. Configured `defaultWindow` (falling back to 65,536 for modern LLMs)
 */
export function resolveEffectiveContextWindow(
  provider: Pick<AiProviderConfig, 'contextWindowTokens' | 'baseUrl' | 'name' | 'model'>,
  modelId: string | undefined,
  defaultWindow = DEFAULT_FALLBACK_CONTEXT_WINDOW,
): number {
  if (
    typeof provider.contextWindowTokens === 'number' &&
    Number.isFinite(provider.contextWindowTokens) &&
    provider.contextWindowTokens > 0
  ) {
    return Math.max(512, Math.floor(provider.contextWindowTokens));
  }
  const effectiveModel = (modelId ?? provider.model ?? '').trim();
  if (effectiveModel) {
    const preset = inferProviderPreset(provider);
    const meta = lookupModelMetadata(effectiveModel, preset?.id);
    if (
      meta &&
      typeof meta.contextWindow === 'number' &&
      Number.isFinite(meta.contextWindow) &&
      meta.contextWindow > 0
    ) {
      return Math.max(512, Math.floor(meta.contextWindow));
    }
  }
  return Math.max(512, Math.floor(defaultWindow || DEFAULT_FALLBACK_CONTEXT_WINDOW));
}
const CONSTRAINT_PATTERN = /(不吃苹果|禁[用止]|绝不|不要|只刷|硬限制|不消耗圣晶石|六加成|6加成|no_sq|no_apple)/i;
const COMPLETED_ACTION_PATTERN = /(已完成换人|换人已完成|已确认换人|orderChange.*confirmed|已结算|completed_do_not_replay)/i;
const ARTIFACT_REF_PATTERN = /\bart_[a-z]+_\d+_[0-9a-f]{8}\b/g;

function extractMatchingClauses(text: string, pattern: RegExp): string[] {
  const parts = text
    .split(/[。！？\n|]/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && pattern.test(s));
  if (parts.length === 0) return [text.trim().slice(0, 80)];
  return [...new Set(parts.map((p) => p.slice(0, 80)))];
}

function extractTextFromMessage(msg: AgentMessage): string {
  const m = msg as Message;
  if (typeof m.content === 'string') return m.content;
  if (!Array.isArray(m.content)) return '';
  return m.content
    .map((block) => {
      if (!block || typeof block !== 'object') return '';
      if (block.type === 'text') return block.text;
      if (block.type === 'toolCall') return `${block.name}(${JSON.stringify(block.arguments ?? {})})`;
      if (block.type === 'image') return '[image]';
      return '';
    })
    .join('\n');
}

function countImagesInMessage(msg: AgentMessage): number {
  const m = msg as Message;
  if (!Array.isArray(m.content)) return 0;
  return m.content.filter((b) => b && typeof b === 'object' && b.type === 'image').length;
}

export function estimateMessageTokens(msg: AgentMessage): number {
  const text = extractTextFromMessage(msg);
  const imgs = countImagesInMessage(msg);
  return estimateTokensRough(text) + imgs * IMAGE_TOKEN_ESTIMATE + 8;
}

export function estimateContextTokens(messages: AgentMessage[]): number {
  const systemText = getCurrentSystemPrompt(messages);
  const tools = getCurrentTools(messages);
  const systemTokens = estimateTokensRough(systemText);
  const toolsTokens = estimateTokensRough(JSON.stringify(tools));
  let msgTokens = 0;
  for (const m of messages) {
    if (m.role === 'system') continue;
    msgTokens += estimateMessageTokens(m);
  }
  return systemTokens + toolsTokens + msgTokens;
}

/**
 * Partition non-system messages into atomic groups so an assistant toolCall and all its
 * matching toolResult messages are always kept or archived together (never split across boundaries).
 */
function groupMessagesAtomically(conversation: AgentMessage[]): AtomicGroup[] {
  const groups: AtomicGroup[] = [];
  let i = 0;
  while (i < conversation.length) {
    const current = conversation[i];
    const groupMsgs: AgentMessage[] = [current];
    let incompleteToolGroup = false;

    if (current.role === 'assistant' && Array.isArray((current as AssistantMessage).content)) {
      const toolCallIds = new Set(
        (current as AssistantMessage).content
          .filter((b): b is Extract<typeof b, { type: 'toolCall' }> => b.type === 'toolCall')
          .map((b) => b.id),
      );
      if (toolCallIds.size > 0) {
        const matchedIds = new Set<string>();
        let j = i + 1;
        while (j < conversation.length && conversation[j].role === 'toolResult') {
          const tr = conversation[j] as ToolResultMessage;
          if (toolCallIds.has(tr.toolCallId)) {
            groupMsgs.push(tr);
            matchedIds.add(tr.toolCallId);
            j += 1;
          } else {
            break;
          }
        }
        incompleteToolGroup = matchedIds.size < toolCallIds.size;
        i = j;
      } else {
        i += 1;
      }
    } else {
      i += 1;
    }

    const joined = groupMsgs.map(extractTextFromMessage).join('\n');
    const refs = [...new Set(joined.match(ARTIFACT_REF_PATTERN) ?? [])];
    groups.push({
      index: groups.length,
      messages: groupMsgs,
      incompleteToolGroup,
      containsProtectedConstraint: CONSTRAINT_PATTERN.test(joined),
      containsCompletedAction: COMPLETED_ACTION_PATTERN.test(joined),
      artifactRefs: refs,
    });
  }
  return groups;
}

function buildDeterministicSegmentSummary(segment: AtomicGroup[], maxChars = 480): string {
  const lines: string[] = [];
  for (const group of segment) {
    for (const msg of group.messages) {
      if (msg.role === 'user') {
        const text = extractTextFromMessage(msg).replace(/\s+/g, ' ').trim();
        if (text) lines.push(`用户：${text.slice(0, 80)}`);
      } else if (msg.role === 'assistant') {
        const blocks = Array.isArray((msg as AssistantMessage).content)
          ? (msg as AssistantMessage).content
          : [];
        const toolCalls = blocks
          .filter((b): b is Extract<typeof b, { type: 'toolCall' }> => b.type === 'toolCall')
          .map((b) => b.name);
        const text = blocks
          .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
          .map((b) => b.text)
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim();
        if (toolCalls.length > 0) {
          lines.push(`调用：${toolCalls.join(',')}`);
        }
        if (text) {
          lines.push(`助手：${text.slice(0, 80)}`);
        }
      } else if (msg.role === 'toolResult') {
        const tr = msg as ToolResultMessage;
        const raw = extractTextFromMessage(tr).trim();
        let brief = raw.replace(/\s+/g, ' ').slice(0, 80);
        try {
          const parsed = JSON.parse(raw) as {
            status?: string;
            summary?: string;
            artifactRef?: string;
            failureReason?: string;
          };
          const parts = [
            parsed.status ? `${parsed.status}` : '',
            parsed.summary ? parsed.summary.slice(0, 60) : '',
            parsed.artifactRef ? parsed.artifactRef : '',
            parsed.failureReason ? parsed.failureReason.slice(0, 40) : '',
          ].filter(Boolean);
          if (parts.length > 0) brief = parts.join(' | ');
        } catch {
          // keep truncated plain text
        }
        lines.push(`结果(${tr.toolName})：${brief}`);
      }
    }
  }
  const deduped: string[] = [];
  for (const line of lines) {
    if (deduped[deduped.length - 1] !== line) deduped.push(line);
  }
  return deduped.join('\n').slice(0, Math.max(80, maxChars)).trim();
}

/**
 * Step 2: Local zero-LLM reduction before any summarization model call:
 * - Strip spent images (and strip ALL images if image grant was revoked or disallowed).
 * - Preserve unread active tool results at the tail of conversation so the model always sees
 *   its latest tool outputs (e.g. `catalog.resolve` candidates, `web.find` snippets) before answering.
 * - Compact historical oversized tool results (e.g. 1,000+ simulation rows / inventory dumps) into
 *   concise summary + versioned ArtifactRef in ArtifactStore.
 * - Trim completed earlier `skills.open` instruction bodies while keeping active skill name.
 * - Deduplicate repeated identical historical read-only toolResult payloads.
 */
function applyLocalReduction(
  conversation: AgentMessage[],
  opts: {
    scope: ProfileScope;
    artifacts: ArtifactStore;
    allowImages: boolean;
    imageGrantRevoked?: boolean;
    budgetTokens?: number;
    forceMoreAggressive?: boolean;
  },
): { messages: AgentMessage[]; reductions: number; imagesStripped: number } {
  let reductions = 0;
  let imagesStripped = 0;

  // Find latest user message index (only this message may carry an image if still authorized)
  let latestUserIdx = -1;
  for (let i = conversation.length - 1; i >= 0; i -= 1) {
    if (conversation[i].role === 'user') {
      latestUserIdx = i;
      break;
    }
  }

  // Trailing toolResult messages after the last non-toolResult message are unread active outputs
  // from the current turn that the model has not seen or answered yet.
  let latestNonToolResultIdx = -1;
  for (let i = conversation.length - 1; i >= 0; i -= 1) {
    if (conversation[i].role !== 'toolResult') {
      latestNonToolResultIdx = i;
      break;
    }
  }
  const activeToolCharCap = opts.budgetTokens
    ? opts.budgetTokens <= 4_000
      ? Math.max(480, Math.floor(opts.budgetTokens * 0.85))
      : Math.max(4_000, Math.min(ACTIVE_TOOL_RESULT_HARD_CHAR_CAP, Math.floor(opts.budgetTokens * 1.5)))
    : ACTIVE_TOOL_RESULT_HARD_CHAR_CAP;
  const activeToolPreviewChars = Math.min(
    ACTIVE_TOOL_RESULT_PREVIEW_MAX_CHARS,
    Math.max(180, Math.floor(activeToolCharCap * 0.45)),
  );
  const largeToolResultCharThreshold =
    opts.budgetTokens && opts.budgetTokens > 8_000
      ? Math.min(
          LARGE_TOOL_RESULT_MAX_CHAR_THRESHOLD,
          Math.max(LARGE_TOOL_RESULT_MIN_CHAR_THRESHOLD, Math.floor(opts.budgetTokens * 0.15)),
        )
      : LARGE_TOOL_RESULT_MIN_CHAR_THRESHOLD;

  // Find latest skills.open index so earlier spent skill instructions can be trimmed
  let latestSkillOpenIdx = -1;
  for (let i = conversation.length - 1; i >= 0; i -= 1) {
    const m = conversation[i];
    if (m.role === 'toolResult' && (m as ToolResultMessage).toolName === 'skills.open') {
      latestSkillOpenIdx = i;
      break;
    }
  }

  const seenReadOnlyPayloads = new Map<string, string>();
  const out: AgentMessage[] = conversation.map((orig, idx) => {
    const cloned = structuredClone(orig);

    // 1. Strip spent or revoked images (preserve unread active toolResult images such as game.capture
    // until the model reads them, then strip on subsequent turns once consumed)
    if (Array.isArray((cloned as Message).content)) {
      const blocks = (cloned as { content: Array<{ type: string; text?: string }> }).content;
      const isUnreadActiveToolResult =
        cloned.role === 'toolResult' && idx > latestNonToolResultIdx;
      const keepImageHere =
        (idx === latestUserIdx || isUnreadActiveToolResult) &&
        opts.allowImages &&
        !opts.imageGrantRevoked;
      if (!keepImageHere && blocks.some((b) => b.type === 'image')) {
        (cloned as { content: Array<{ type: string; text?: string }> }).content = blocks.map((b) => {
          if (b.type === 'image') {
            imagesStripped += 1;
            reductions += 1;
            return {
              type: 'text',
              text: opts.imageGrantRevoked
                ? '[截图已移除：图片授权已撤销，需重新授权后才可再次取帧]'
                : '[截图已移除：用完即删，后续如需画面须按授权重新获取]',
            };
          }
          return b;
        });
      }
    }

    // 2. Local reduction on toolResult messages
    if (cloned.role === 'toolResult') {
      const tr = cloned as ToolResultMessage;
      const fullText = extractTextFromMessage(tr);
      const isUnreadActiveResult = idx > latestNonToolResultIdx;

      // 2a. Trim spent earlier skills.open instructions (or current one under tight small-window pressure)
      if (
        tr.toolName === 'skills.open' &&
        (idx < latestSkillOpenIdx ||
          opts.forceMoreAggressive ||
          (opts.budgetTokens !== undefined && opts.budgetTokens < 1200)) &&
        fullText.length > 360
      ) {
        try {
          const parsed = JSON.parse(fullText) as {
            summary?: { id?: string; title?: string };
            grantedTools?: string[];
          };
          const compact = JSON.stringify({
            status: 'ok',
            compactedSkillInstruction: true,
            skillId: parsed.summary?.id ?? 'unknown',
            title: parsed.summary?.title ?? '',
            grantedTools: parsed.grantedTools ?? [],
            note: '旧技能详细说明已本地收起，如需重读可再调 skills.open',
          });
          tr.content = [{ type: 'text', text: compact }];
          reductions += 1;
          return tr;
        } catch {
          // fall through to generic size reduction
        }
      }

      // 2b. Never strip unread active tool results before the model has seen them unless
      // they exceed the budget-scaled active-turn safety cap (in which case keep a readable preview).
      if (isUnreadActiveResult) {
        if (!opts.forceMoreAggressive && fullText.length <= activeToolCharCap) {
          return tr;
        }
        if (fullText.length > activeToolCharCap || opts.forceMoreAggressive) {
          let summary = `${tr.toolName} 返回大体积结果 (${fullText.length} chars)`;
          let refId: string | undefined;
          let status = 'ok';
          try {
            const parsed = JSON.parse(fullText) as {
              status?: string;
              summary?: string;
              artifactRef?: string;
            };
            status = parsed.status ?? 'ok';
            summary = parsed.summary ?? summary;
            refId = parsed.artifactRef;
            if (!refId) {
              const stored = opts.artifacts.put({
                type: 'RunEvidence',
                scope: opts.scope,
                summary: `当前轮大结果归档：${tr.toolName} (${summary.slice(0, 80)})`,
                source: `compactor:${tr.toolName}`,
                data: parsed,
              });
              refId = stored.refId;
            }
          } catch {
            const stored = opts.artifacts.put({
              type: 'RunEvidence',
              scope: opts.scope,
              summary: `当前轮大结果归档：${tr.toolName}`,
              source: `compactor:${tr.toolName}`,
              data: { rawLength: fullText.length, preview: fullText.slice(0, activeToolPreviewChars) },
            });
            refId = stored.refId;
          }
          const keptImages = Array.isArray(tr.content)
            ? tr.content.filter((b) => b.type === 'image')
            : [];
          tr.content = [
            {
              type: 'text',
              text: JSON.stringify({
                status,
                truncatedActiveResult: true,
                summary,
                artifactRef: refId,
                readablePreview: fullText.slice(0, activeToolPreviewChars),
              }),
            },
            ...keptImages,
          ];
          reductions += 1;
        }
        return tr;
      }

      // 2c. Compact historical oversized simulation/inventory/board/log payloads into summary + ArtifactRef
      if (fullText.length > largeToolResultCharThreshold) {
        let summary = `${tr.toolName} 返回大体积结果 (${fullText.length} chars)`;
        let refId: string | undefined;
        try {
          const parsed = JSON.parse(fullText) as {
            status?: string;
            summary?: string;
            artifactRef?: string;
            missingFields?: string[];
            failureReason?: string;
            data?: Record<string, unknown>;
          };
          summary = parsed.summary ?? summary;
          refId = parsed.artifactRef;
          if (!refId) {
            const stored = opts.artifacts.put({
              type: 'RunEvidence',
              scope: opts.scope,
              summary: `本地缩减归档：${tr.toolName} (${summary.slice(0, 80)})`,
              source: `compactor:${tr.toolName}`,
              data: parsed,
            });
            refId = stored.refId;
          }
          const compactObj = {
            status: parsed.status ?? 'ok',
            compactedLocally: true,
            summary,
            artifactRef: refId,
            ...(parsed.missingFields?.length ? { missingFields: parsed.missingFields } : {}),
            ...(parsed.failureReason ? { failureReason: parsed.failureReason } : {}),
          };
          tr.content = [{ type: 'text', text: JSON.stringify(compactObj) }];
          reductions += 1;
          return tr;
        } catch {
          const stored = opts.artifacts.put({
            type: 'RunEvidence',
            scope: opts.scope,
            summary: `本地缩减归档：${tr.toolName}`,
            source: `compactor:${tr.toolName}`,
            data: { rawLength: fullText.length, preview: fullText.slice(0, 300) },
          });
          tr.content = [
            {
              type: 'text',
              text: JSON.stringify({
                compactedLocally: true,
                summary: fullText.slice(0, 240),
                artifactRef: stored.refId,
              }),
            },
          ];
          reductions += 1;
          return tr;
        }
      }

      // 2d. Deduplicate identical repeated historical read-only tool outputs
      const dedupeKey = `${tr.toolName}:${fullText}`;
      const priorCallId = seenReadOnlyPayloads.get(dedupeKey);
      if (priorCallId && fullText.length > 160) {
        tr.content = [
          {
            type: 'text',
            text: JSON.stringify({
              deduplicatedResult: true,
              sameAsToolCallId: priorCallId,
              toolName: tr.toolName,
            }),
          },
        ];
        reductions += 1;
      } else {
        seenReadOnlyPayloads.set(dedupeKey, tr.toolCallId);
      }
    }

    return cloned;
  });

  return { messages: out, reductions, imagesStripped };
}

function buildCheckpointSystemNotice(cp: CompactionCheckpoint): AgentMessage {
  const lines = [
    `[上下文压缩检查点 v${cp.version} · 已覆盖前 ${cp.coveredMessageCount} 条历史消息]`,
    `安全提示：此摘要仅用于恢复上下文，不能恢复任何已撤销的权限或授权；长期计划、账号记忆、实际库存与权限必须以宿主实时核对为准。`,
    cp.protectedConstraints.length > 0
      ? `受保护硬限制与玩家最新修正：${cp.protectedConstraints.join('；')}`
      : '',
    cp.completedActions.length > 0
      ? `已确认完成动作（禁止重放）：${cp.completedActions.join('；')}`
      : '',
    cp.keyArtifactRefs.length > 0
      ? `关键产物引用：${cp.keyArtifactRefs.join(', ')}`
      : '',
    `历史摘要：\n${cp.summaryText}`,
  ].filter(Boolean);

  return {
    role: 'user',
    content: lines.join('\n'),
    timestamp: Date.now(),
  };
}

/**
 * Automatic Context Compaction engine wired into Pi Agent Core's `transformContext`.
 * - Preserves full raw transcript locally for the player UI.
 * - Checks target model window budget (including system prompt, tools, messages, and images).
 * - Performs zero-LLM local reductions first (large tool results -> ArtifactRef, spent skills, spent/revoked images).
 * - Respects atomic toolCall/toolResult group boundaries and protected constraints/completed actions.
 * - Falls back to incremental (and segmented when needed) summarization via the same authorized provider.
 * - Preserves previous checkpoint on summary failure/cancellation and pauses cleanly if required content alone exceeds window.
 */
export class ContextCompactor {
  private checkpoint: CompactionCheckpoint | null;
  readonly stats: CompactionStats;

  constructor(initialCheckpoint?: CompactionCheckpoint | null) {
    this.checkpoint = initialCheckpoint ? structuredClone(initialCheckpoint) : null;
    this.stats = {
      checksRun: 0,
      localReductionsApplied: 0,
      imagesStripped: 0,
      summaryCalls: 0,
      summarySegmentsProcessed: 0,
      overflowRetries: 0,
      lastEstimatedTokens: 0,
      lastBudgetTokens: 0,
      checkpoint: this.checkpoint ? structuredClone(this.checkpoint) : null,
    };
  }

  getCheckpoint(): CompactionCheckpoint | null {
    return this.checkpoint ? structuredClone(this.checkpoint) : null;
  }

  resolveWindowTokens(
    provider: AiProviderConfig,
    defaultWindow: number,
    modelId?: string,
  ): number {
    return resolveEffectiveContextWindow(provider, modelId ?? provider.model, defaultWindow);
  }

  resolveInputBudget(opts: ContextCompactionOptions): {
    windowTokens: number;
    budgetTokens: number;
    reserveOutput: number;
    safetyMargin: number;
  } {
    const windowTokens = this.resolveWindowTokens(
      opts.provider,
      opts.defaultContextWindowTokens,
      opts.modelId,
    );
    const reserveOutput =
      opts.reserveOutputTokens ?? Math.min(8192, Math.max(128, Math.floor(windowTokens * 0.2)));
    const safetyMargin =
      opts.safetyMarginTokens ?? Math.min(2048, Math.max(64, Math.floor(windowTokens * 0.08)));
    const budgetTokens = Math.max(256, windowTokens - reserveOutput - safetyMargin);
    return { windowTokens, budgetTokens, reserveOutput, safetyMargin };
  }

  async transform(
    messages: AgentMessage[],
    opts: ContextCompactionOptions,
    signal?: AbortSignal,
    forceMoreAggressive = false,
  ): Promise<AgentMessage[]> {
    this.stats.checksRun += 1;
    const { budgetTokens } = this.resolveInputBudget(opts);
    this.stats.lastBudgetTokens = budgetTokens;

    const systemMsgs = messages.filter((m) => m.role === 'system');
    const rawConversation = messages.filter((m) => m.role !== 'system');

    // Step 0: Apply prior checkpoint if resuming a task with already-covered messages
    // Guard: reject any corrupted/empty checkpoint so history is never wiped silently.
    let effectiveConversation = rawConversation;
    let checkpointPrefix: AgentMessage[] = [];
    if (
      this.checkpoint &&
      this.checkpoint.summaryText.trim().length > 0 &&
      this.checkpoint.coveredMessageCount > 0 &&
      this.checkpoint.coveredMessageCount <= rawConversation.length
    ) {
      checkpointPrefix = [buildCheckpointSystemNotice(this.checkpoint)];
      effectiveConversation = rawConversation.slice(this.checkpoint.coveredMessageCount);
    }

    // Always enforce revoked-image stripping even if compaction toggle is off
    const local = applyLocalReduction(effectiveConversation, {
      scope: opts.scope,
      artifacts: opts.artifacts,
      allowImages: opts.allowImages,
      imageGrantRevoked: opts.imageGrantRevoked,
      budgetTokens,
      forceMoreAggressive,
    });
    this.stats.imagesStripped += local.imagesStripped;

    const initialCombined = [...systemMsgs, ...checkpointPrefix, ...effectiveConversation];
    const initialEstimate = estimateContextTokens(initialCombined);
    if (!opts.enabled) {
      // Only return image-stripped messages when image grant is revoked
      const safeOut = opts.imageGrantRevoked
        ? [...systemMsgs, ...checkpointPrefix, ...local.messages]
        : initialCombined;
      this.stats.lastEstimatedTokens = estimateContextTokens(safeOut);
      return safeOut;
    }

    // Step 1: Check raw capacity before touching anything (unless images were stripped due to policy/revocation)
    if (!forceMoreAggressive && local.imagesStripped === 0 && initialEstimate <= budgetTokens) {
      this.stats.lastEstimatedTokens = initialEstimate;
      return initialCombined;
    }

    // Step 2: Check after zero-LLM local reduction
    const reducedCombined = [...systemMsgs, ...checkpointPrefix, ...local.messages];
    const reducedEstimate = estimateContextTokens(reducedCombined);
    if (local.reductions > 0) {
      this.stats.localReductionsApplied += local.reductions;
    }
    if (!forceMoreAggressive && reducedEstimate <= budgetTokens) {
      this.stats.lastEstimatedTokens = reducedEstimate;
      return reducedCombined;
    }

    // Step 3: Partition into atomic toolCall+toolResult groups and protect required tail/constraints
    const groups = groupMessagesAtomically(local.messages);
    const keepRecent = forceMoreAggressive ? 1 : Math.max(1, opts.keepRecentGroups ?? 2);

    // Find split boundary: keep last `keepRecent` groups plus any trailing incomplete tool groups
    let splitIdx = Math.max(0, groups.length - keepRecent);
    while (splitIdx > 0 && groups[splitIdx - 1].incompleteToolGroup) {
      splitIdx -= 1;
    }

    const archivableGroups = groups.slice(0, splitIdx).filter((g) => !g.incompleteToolGroup);
    const keptGroups = [
      ...groups.slice(0, splitIdx).filter((g) => g.incompleteToolGroup),
      ...groups.slice(splitIdx),
    ];

    // Collect protected constraints, completed actions, and artifact refs from everything being archived
    const protectedConstraints = new Set<string>([
      ...(this.checkpoint?.protectedConstraints ?? []),
      ...(opts.protectedConstraints ?? []),
    ]);
    const completedActions = new Set<string>([
      ...(this.checkpoint?.completedActions ?? []),
      ...(opts.completedActions ?? []),
    ]);
    const keyRefs = new Set<string>(this.checkpoint?.keyArtifactRefs ?? []);

    for (const g of archivableGroups) {
      const txt = g.messages.map(extractTextFromMessage).join('\n');
      if (g.containsProtectedConstraint) {
        for (const clause of extractMatchingClauses(txt, CONSTRAINT_PATTERN)) {
          protectedConstraints.add(clause);
        }
      }
      if (g.containsCompletedAction) {
        for (const clause of extractMatchingClauses(txt, COMPLETED_ACTION_PATTERN)) {
          completedActions.add(clause);
        }
      }
      for (const r of g.artifactRefs) keyRefs.add(r);
    }

    // If nothing can be archived, check if required protected content alone exceeds target model window
    if (archivableGroups.length === 0) {
      const requiredTokens = estimateContextTokens([
        ...systemMsgs,
        ...checkpointPrefix,
        ...keptGroups.flatMap((g) => g.messages),
      ]);
      this.stats.lastEstimatedTokens = requiredTokens;
      if (requiredTokens > budgetTokens) {
        throw new ContextOverflowPausedError(
          tai(
            'ai.rt.compactor.requiredExceedsBudget',
            '必需内容 ({{required}} tokens) 超过目标模型可用预算 ({{budget}} tokens)，已暂停。请缩小请求范围或切换更大上下文窗口的模型。',
            { required: requiredTokens, budget: budgetTokens },
          ),
          requiredTokens,
          budgetTokens,
        );
      }
      return [...systemMsgs, ...checkpointPrefix, ...keptGroups.flatMap((g) => g.messages)];
    }

    // Step 4: Incremental segmented summarization via the SAME authorized provider
    const summaryInputBudget = Math.max(256, Math.floor(budgetTokens * 0.65));
    const segments: AtomicGroup[][] = [];
    let currentSeg: AtomicGroup[] = [];
    let currentSegTokens = 0;

    for (const g of archivableGroups) {
      const gTokens = g.messages.reduce((acc, m) => acc + estimateMessageTokens(m), 0);
      if (currentSeg.length > 0 && currentSegTokens + gTokens > summaryInputBudget) {
        segments.push(currentSeg);
        currentSeg = [g];
        currentSegTokens = gTokens;
      } else {
        currentSeg.push(g);
        currentSegTokens += gTokens;
      }
    }
    if (currentSeg.length > 0) segments.push(currentSeg);

    let rollingSummary = this.checkpoint?.summaryText ?? '';
    let coveredDeltaMsgs = 0;
    const previousCheckpoint = this.checkpoint ? structuredClone(this.checkpoint) : null;

    try {
      for (let segIdx = 0; segIdx < segments.length; segIdx += 1) {
        if (signal?.aborted) {
          throw new Error('AI_CANCELLED: Context compaction aborted');
        }
        const segment = segments[segIdx];
        const segText = segment
          .flatMap((g) => g.messages)
          .map((m) => `[${m.role}] ${extractTextFromMessage(m)}`)
          .join('\n');

        const promptText = [
          '请将以下已完成的较早对话增量压缩为简洁中文工作摘要。',
          '必须保留：1) 玩家目标与最新限制/修正；2) 已完成且不可重放的动作（如换人/结算）；3) 未完成待办；4) 产物引用 ID。',
          '严禁编造事实或恢复已撤销权限。',
          rollingSummary ? `上一次摘要：\n${rollingSummary}` : '',
          `本段新增历史：\n${segText.slice(0, summaryInputBudget * 3)}`,
        ]
          .filter(Boolean)
          .join('\n\n');

        const estSegTokens = estimateTokensRough(promptText);
        opts.onSummaryCall?.({
          providerId: opts.provider.id,
          model: opts.modelId,
          segmentIndex: segIdx,
          estimatedTokens: estSegTokens,
        });

        const resp = await opts.transport.chat(
          {
            requestId: `compact_${Date.now()}_${segIdx}`,
            providerId: opts.provider.id,
            model: opts.modelId,
            messages: [
              {
                role: 'system',
                content:
                  '你是上下文压缩器。只输出保留决策、约束变化、已完成动作、待办与产物引用的中文摘要。',
              },
              { role: 'user', content: promptText },
            ],
            temperature: 0,
            maxTokens: Math.min(512, Math.max(128, Math.floor(budgetTokens * 0.25))),
          },
          signal,
        );

        this.stats.summaryCalls += 1;
        this.stats.summarySegmentsProcessed += 1;
        const modelSummary = (resp.content ?? '').trim();
        if (modelSummary.length > 0) {
          rollingSummary = modelSummary;
        } else {
          const maxFallbackChars = Math.min(600, Math.max(120, Math.floor(budgetTokens * 0.22)));
          const fallbackSummary = buildDeterministicSegmentSummary(segment, maxFallbackChars);
          const merged = [rollingSummary, fallbackSummary].filter(Boolean).join('\n').trim();
          rollingSummary =
            merged.length > maxFallbackChars ? merged.slice(merged.length - maxFallbackChars).trim() : merged;
        }
        coveredDeltaMsgs += segment.reduce((acc, g) => acc + g.messages.length, 0);
      }

      // Never commit a compaction checkpoint with an empty summaryText
      if (!rollingSummary.trim()) {
        this.checkpoint = previousCheckpoint;
        this.stats.checkpoint = previousCheckpoint ? structuredClone(previousCheckpoint) : null;
        throw new Error('COMPACTION_EMPTY_SUMMARY: Summarizer produced empty summary text');
      }

      // Only advance checkpoint AFTER all segments succeed and produce non-empty summary!
      const nextCheckpoint: CompactionCheckpoint = {
        version: (previousCheckpoint?.version ?? 0) + 1,
        summaryText: rollingSummary,
        coveredUntilGroupIndex: (previousCheckpoint?.coveredUntilGroupIndex ?? 0) + archivableGroups.length,
        coveredMessageCount: (previousCheckpoint?.coveredMessageCount ?? 0) + coveredDeltaMsgs,
        protectedConstraints: [...protectedConstraints],
        completedActions: [...completedActions],
        keyArtifactRefs: [...keyRefs],
        updatedAt: new Date().toISOString(),
        providerId: opts.provider.id,
        model: opts.modelId,
      };
      this.checkpoint = nextCheckpoint;
      this.stats.checkpoint = structuredClone(nextCheckpoint);

      const finalMessages = [
        ...systemMsgs,
        buildCheckpointSystemNotice(nextCheckpoint),
        ...keptGroups.flatMap((g) => g.messages),
      ];
      const finalTokens = estimateContextTokens(finalMessages);
      this.stats.lastEstimatedTokens = finalTokens;

      if (finalTokens > budgetTokens) {
        throw new ContextOverflowPausedError(
          `压缩后必需内容仍需 ${finalTokens} tokens，超过当前模型可用窗口 (${budgetTokens} tokens)。已保留全部原文与检查点并暂停，请缩小范围或切换更大窗口模型。`,
          finalTokens,
          budgetTokens,
        );
      }
      return finalMessages;
    } catch (err) {
      // Restore previous valid checkpoint on any failure/cancel so no history is lost or corrupted
      if (!(err instanceof ContextOverflowPausedError)) {
        this.checkpoint = previousCheckpoint;
        this.stats.checkpoint = previousCheckpoint ? structuredClone(previousCheckpoint) : null;
      }
      throw err;
    }
  }
}
