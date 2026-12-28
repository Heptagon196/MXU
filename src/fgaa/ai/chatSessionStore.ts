import type { AiPersistenceAdapter } from './aiPersistence';
import type { CompactionCheckpoint } from './contextCompactor';
import type { PendingUserInteraction, ProfileScope, SkillProgressCardModel } from './types';
import { tai } from './aiLocaleText';

export interface ChatAttachmentItem {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  /** Data URL or preview URI (for image preview; stripped from recovery if marked temporary). */
  previewUrl?: string;
  /** Optional text excerpt for text/JSON attachments. */
  textContent?: string;
  /** Whether this attachment will be sent to the configured AI model. */
  willSendToModel: boolean;
  uploadStatus: 'ready' | 'failed';
  errorMessage?: string;
}

export interface ChatBranchNode {
  id: string;
  parentId: string | null;
  role: 'user' | 'assistant';
  content: string;
  /** Optional persisted reasoning_content from reasoning models for multi-turn continuity. */
  reasoningContent?: string;
  createdAt: string;
  /** Exact HH:mm:ss timestamp recorded when the user sent this turn. */
  turnTimestamp?: string;
  attachments?: ChatAttachmentItem[];
  runId?: string;
  /** Linked resumable LongTaskCenter jobId (ONLY when a real long job was created). */
  jobId?: string;
  /** Inline progress card snapshot for this turn. */
  progressCard?: SkillProgressCardModel;
  /** Frozen confirmation/interaction summary (old cards show result only, never replay grants). */
  interactionSnapshot?: PendingUserInteraction;
  /** Recorded completed write operation IDs so edit/regenerate never replays completed writes. */
  completedWriteOpIds?: string[];
  modelLabel?: string;
  status?: 'streaming' | 'completed' | 'interrupted' | 'failed' | 'awaiting_user_input';
  errorMessage?: string;
}

export interface ChatSessionRecord {
  sessionId: string;
  profileId: string;
  region: ProfileScope['region'];
  title: string;
  createdAt: string;
  updatedAt: string;
  pinned: boolean;
  archived: boolean;
  draftText: string;
  draftAttachments: ChatAttachmentItem[];
  nodes: Record<string, ChatBranchNode>;
  /** Ordered child node IDs for each parentId (`'__root__'` for top-level user turns). */
  childrenByParent: Record<string, string[]>;
  /** Currently selected child node ID for each parentId. */
  activeChildByParent: Record<string, string>;
  /** Persisted context compaction checkpoint for multi-turn continuity. */
  compactionCheckpoint?: CompactionCheckpoint | null;
}

const ROOT_KEY = '__root__';
const SECRET_REDACTION_PATTERNS = [
  /sk-[A-Za-z0-9_-]{12,}/g,
  /Bearer\s+[A-Za-z0-9._-]{10,}/gi,
  /(api[_-]?key|token|password|secret)\s*[:=]\s*["']?[^\s"',}]+/gi,
];

type SessionStoreListener = () => void;

export function redactSensitiveText(text: string, profileId?: string): string {
  let out = text;
  for (const pat of SECRET_REDACTION_PATTERNS) {
    out = out.replace(pat, '[REDACTED]');
  }
  if (profileId && profileId.length >= 4 && profileId !== 'default') {
    out = out.split(profileId).join('[PROFILE_REDACTED]');
  }
  return out;
}

export const DEFAULT_MAX_IN_MEMORY_SESSIONS = 64;
export const DEFAULT_MAX_PREVIEW_DATA_URL_BYTES = 8 * 1024 * 1024;

/**
 * Host-owned persistent multi-session conversation repository with tree branching,
 * per-profile/region isolation, stream routing isolation, and desensitized export.
 */
export class ChatSessionStore {
  private readonly sessions = new Map<string, ChatSessionRecord>();
  private readonly listeners = new Set<SessionStoreListener>();
  private readonly activeRunRoutes = new Map<string, { sessionId: string; messageId: string }>();
  private readonly maxSessions: number;
  private readonly maxTotalPreviewBytes: number;
  private persistence: AiPersistenceAdapter | null = null;
  private seq = 0;

  constructor(options?: {
    persistence?: AiPersistenceAdapter | null;
    maxSessions?: number;
    maxTotalPreviewBytes?: number;
  }) {
    this.persistence = options?.persistence ?? null;
    this.maxSessions = Math.max(
      1,
      Math.floor(options?.maxSessions ?? DEFAULT_MAX_IN_MEMORY_SESSIONS),
    );
    this.maxTotalPreviewBytes = Math.max(
      0,
      Math.floor(options?.maxTotalPreviewBytes ?? DEFAULT_MAX_PREVIEW_DATA_URL_BYTES),
    );
  }

  get size(): number {
    return this.sessions.size;
  }

  hasActiveStreams(): boolean {
    return this.activeRunRoutes.size > 0;
  }

  attachPersistence(adapter: AiPersistenceAdapter | null): void {
    this.persistence = adapter;
  }

  subscribe(listener: SessionStoreListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async hydrateFromPersistence(scope: ProfileScope): Promise<number> {
    if (!this.persistence) return 0;
    const raw = await this.persistence.loadNamespace(scope, 'sessions');
    if (!raw) return 0;
    let count = 0;
    try {
      const parsed = JSON.parse(raw) as { version?: number; sessions?: ChatSessionRecord[] };
      if (parsed.version !== 1 || !Array.isArray(parsed.sessions)) return 0;
      for (const s of parsed.sessions) {
        if (s.profileId !== scope.profileId || s.region !== scope.region) continue;
        // Mark any session that crashed mid-stream as cleanly interrupted (offers Continue Generating)
        const cloned = structuredClone(s);
        for (const node of Object.values(cloned.nodes)) {
          if (node.status === 'streaming') {
            node.status = 'interrupted';
          }
        }
        if (!this.sessions.has(cloned.sessionId)) {
          this.sessions.set(cloned.sessionId, cloned);
          count += 1;
        }
      }
      if (count > 0) {
        this.evictOverflowSessions(undefined, this.maxSessions);
        this.enforcePreviewBudget({ maxBytes: this.maxTotalPreviewBytes });
        this.emit();
      }
    } catch {
      // Ignore corrupt file
    }
    return count;
  }

  /**
   * Create and persist a session ONLY when the first message is actually sent.
   */
  createSession(params: {
    scope: ProfileScope;
    firstPromptTitle: string;
    sessionId?: string;
  }): ChatSessionRecord {
    const now = new Date().toISOString();
    const sessionId = params.sessionId ?? `sess_${++this.seq}_${Date.now().toString(36)}`;
    const title = params.firstPromptTitle.trim().slice(0, 42) || tai('ai.rt.chat.newSessionTitle', '新对话');
    const record: ChatSessionRecord = {
      sessionId,
      profileId: params.scope.profileId,
      region: params.scope.region,
      title,
      createdAt: now,
      updatedAt: now,
      pinned: false,
      archived: false,
      draftText: '',
      draftAttachments: [],
      nodes: {},
      childrenByParent: {},
      activeChildByParent: {},
      compactionCheckpoint: null,
    };
    this.sessions.delete(sessionId);
    this.sessions.set(sessionId, record);
    this.evictOverflowSessions(sessionId, this.maxSessions);
    this.persistScope(params.scope);
    this.emit();
    return structuredClone(record);
  }

  appendMessage(
    sessionId: string,
    nodeInput: Omit<ChatBranchNode, 'id' | 'createdAt'> & { id?: string; createdAt?: string },
  ): ChatBranchNode {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`SESSION_NOT_FOUND: ${sessionId}`);
    this.touchSession(sessionId, session);
    const now = nodeInput.createdAt ?? new Date().toISOString();
    const id = nodeInput.id ?? `msg_${++this.seq}_${Date.now().toString(36)}`;
    const node: ChatBranchNode = {
      ...structuredClone(nodeInput),
      id,
      createdAt: now,
    };
    session.nodes[id] = node;
    const parentKey = node.parentId ?? ROOT_KEY;
    const siblings = session.childrenByParent[parentKey] ?? [];
    siblings.push(id);
    session.childrenByParent[parentKey] = siblings;
    session.activeChildByParent[parentKey] = id;
    session.updatedAt = now;
    if (node.runId && node.status === 'streaming') {
      this.activeRunRoutes.set(node.runId, { sessionId, messageId: id });
    }
    this.enforcePreviewBudget({
      protectedSessionId: sessionId,
      protectedNodeId: id,
      maxBytes: this.maxTotalPreviewBytes,
    });
    this.persistScope({ profileId: session.profileId, region: session.region });
    this.emit();
    return structuredClone(node);
  }

  /**
   * Edit an existing user message by creating a NEW sibling branch under the same parent.
   * Preserves the original branch and collects completed write op IDs across the session so
   * already-executed write operations are never replayed.
   */
  branchFromUserMessage(
    sessionId: string,
    originalUserMessageId: string,
    newContent: string,
    attachments?: ChatAttachmentItem[],
  ): { newUserNode: ChatBranchNode; completedWriteOpIds: string[] } {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`SESSION_NOT_FOUND: ${sessionId}`);
    const orig = session.nodes[originalUserMessageId];
    if (!orig || orig.role !== 'user') {
      throw new Error(`USER_MESSAGE_NOT_FOUND: ${originalUserMessageId}`);
    }
    const completedWriteOpIds = this.collectCompletedWriteOps(session);
    const newUserNode = this.appendMessage(sessionId, {
      parentId: orig.parentId,
      role: 'user',
      content: newContent,
      attachments: attachments ?? orig.attachments,
      completedWriteOpIds,
    });
    return { newUserNode, completedWriteOpIds };
  }

  /**
   * Prepare a new assistant sibling branch for regeneration under the same user message,
   * preserving the previous assistant branch and returning completed write op IDs not to replay.
   */
  prepareRegenerateBranch(
    sessionId: string,
    assistantMessageId: string,
    runId: string,
  ): { userNode: ChatBranchNode; assistantNode: ChatBranchNode; completedWriteOpIds: string[] } {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`SESSION_NOT_FOUND: ${sessionId}`);
    const existingAssistant = session.nodes[assistantMessageId];
    if (!existingAssistant || existingAssistant.role !== 'assistant' || !existingAssistant.parentId) {
      throw new Error(`ASSISTANT_MESSAGE_NOT_FOUND: ${assistantMessageId}`);
    }
    const userNode = session.nodes[existingAssistant.parentId];
    if (!userNode) throw new Error(`PARENT_USER_NOT_FOUND: ${existingAssistant.parentId}`);
    const completedWriteOpIds = this.collectCompletedWriteOps(session);
    const assistantNode = this.appendMessage(sessionId, {
      parentId: userNode.id,
      role: 'assistant',
      content: '',
      runId,
      status: 'streaming',
      completedWriteOpIds,
    });
    return {
      userNode: structuredClone(userNode),
      assistantNode,
      completedWriteOpIds,
    };
  }

  switchBranch(sessionId: string, parentId: string | null, targetChildId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    const key = parentId ?? ROOT_KEY;
    const siblings = session.childrenByParent[key] ?? [];
    if (!siblings.includes(targetChildId)) return false;
    session.activeChildByParent[key] = targetChildId;
    this.persistScope({ profileId: session.profileId, region: session.region });
    this.emit();
    return true;
  }

  /**
   * Route streaming text delta strictly by `(sessionId, runId)` so switching active sessions
   * NEVER bleeds streaming chunks into another conversation.
   */
  routeStreamDelta(runId: string, deltaText: string): boolean {
    const route = this.activeRunRoutes.get(runId);
    if (!route) return false;
    const session = this.sessions.get(route.sessionId);
    if (!session) return false;
    const node = session.nodes[route.messageId];
    if (!node || node.runId !== runId || node.status !== 'streaming') return false;
    node.content += deltaText;
    session.updatedAt = new Date().toISOString();
    this.emit();
    return true;
  }

  routeReasoningDelta(runId: string, deltaText: string): boolean {
    const route = this.activeRunRoutes.get(runId);
    if (!route) return false;
    const session = this.sessions.get(route.sessionId);
    if (!session) return false;
    const node = session.nodes[route.messageId];
    if (!node || node.runId !== runId || node.status !== 'streaming') return false;
    node.reasoningContent = (node.reasoningContent ?? '') + deltaText;
    session.updatedAt = new Date().toISOString();
    this.emit();
    return true;
  }

  updateMessage(
    sessionId: string,
    messageId: string,
    patch: Partial<
      Pick<
        ChatBranchNode,
        | 'content'
        | 'reasoningContent'
        | 'status'
        | 'jobId'
        | 'progressCard'
        | 'interactionSnapshot'
        | 'modelLabel'
        | 'errorMessage'
        | 'completedWriteOpIds'
        | 'turnTimestamp'
      >
    >,
  ): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    const node = session.nodes[messageId];
    if (!node) return false;
    Object.assign(node, structuredClone(patch));
    if (patch.status && patch.status !== 'streaming' && node.runId) {
      this.activeRunRoutes.delete(node.runId);
    }
    session.updatedAt = new Date().toISOString();
    this.persistScope({ profileId: session.profileId, region: session.region });
    this.emit();
    return true;
  }

  updateDraft(sessionId: string, draftText: string, draftAttachments?: ChatAttachmentItem[]): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.draftText = draftText;
    if (draftAttachments) session.draftAttachments = structuredClone(draftAttachments);
    this.persistScope({ profileId: session.profileId, region: session.region });
  }

  setCompactionCheckpoint(sessionId: string, checkpoint: CompactionCheckpoint | null): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.compactionCheckpoint = checkpoint ? structuredClone(checkpoint) : null;
    this.persistScope({ profileId: session.profileId, region: session.region });
  }

  getActiveThread(sessionId: string): Array<{
    node: ChatBranchNode;
    branchIndex: number;
    branchCount: number;
    siblingIds: string[];
  }> {
    const session = this.sessions.get(sessionId);
    if (!session) return [];
    const result: Array<{
      node: ChatBranchNode;
      branchIndex: number;
      branchCount: number;
      siblingIds: string[];
    }> = [];
    let parentKey: string = ROOT_KEY;
    const visited = new Set<string>();
    while (true) {
      const siblings = session.childrenByParent[parentKey] ?? [];
      if (siblings.length === 0) break;
      const activeId = session.activeChildByParent[parentKey] ?? siblings[siblings.length - 1];
      if (!activeId || visited.has(activeId)) break;
      visited.add(activeId);
      const node = session.nodes[activeId];
      if (!node) break;
      const idx = Math.max(0, siblings.indexOf(activeId));
      result.push({
        node: structuredClone(node),
        branchIndex: idx,
        branchCount: siblings.length,
        siblingIds: [...siblings],
      });
      parentKey = activeId;
    }
    return result;
  }

  renameSession(sessionId: string, title: string): boolean {
    const s = this.sessions.get(sessionId);
    if (!s) return false;
    s.title = title.trim() || s.title;
    s.updatedAt = new Date().toISOString();
    this.persistScope({ profileId: s.profileId, region: s.region });
    this.emit();
    return true;
  }

  togglePin(sessionId: string): boolean {
    const s = this.sessions.get(sessionId);
    if (!s) return false;
    s.pinned = !s.pinned;
    this.persistScope({ profileId: s.profileId, region: s.region });
    this.emit();
    return true;
  }

  setArchived(sessionId: string, archived: boolean): boolean {
    const s = this.sessions.get(sessionId);
    if (!s) return false;
    s.archived = archived;
    this.persistScope({ profileId: s.profileId, region: s.region });
    this.emit();
    return true;
  }

  deleteSessions(sessionIds: readonly string[]): number {
    const touchedScopes = new Map<string, ProfileScope>();
    let removed = 0;
    for (const id of sessionIds) {
      const s = this.sessions.get(id);
      if (!s) continue;
      touchedScopes.set(`${s.profileId}:${s.region}`, { profileId: s.profileId, region: s.region });
      this.sessions.delete(id);
      removed += 1;
    }
    for (const scope of touchedScopes.values()) {
      this.persistScope(scope);
    }
    if (removed > 0) this.emit();
    return removed;
  }

  getSession(sessionId: string): ChatSessionRecord | null {
    const s = this.sessions.get(sessionId);
    if (!s) return null;
    this.touchSession(sessionId, s);
    return structuredClone(s);
  }

  listSessions(
    scope: ProfileScope,
    options?: { includeArchived?: boolean; query?: string },
  ): ChatSessionRecord[] {
    const q = options?.query?.trim().toLowerCase() ?? '';
    return [...this.sessions.values()]
      .filter((s) => s.profileId === scope.profileId && s.region === scope.region)
      .filter((s) => (options?.includeArchived ? true : !s.archived))
      .filter((s) => {
        if (!q) return true;
        if (s.title.toLowerCase().includes(q)) return true;
        return Object.values(s.nodes).some((n) => n.content.toLowerCase().includes(q));
      })
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return b.updatedAt.localeCompare(a.updatedAt);
      })
      .map((s) => structuredClone(s));
  }

  /**
   * Desensitized export (Markdown or JSON): strips API keys, tokens, secrets, and raw profileId.
   */
  exportSessionDesensitized(sessionId: string, format: 'markdown' | 'json' = 'markdown'): string {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error(`SESSION_NOT_FOUND: ${sessionId}`);
    const thread = this.getActiveThread(sessionId);
    if (format === 'json') {
      const safe = {
        version: 1,
        title: redactSensitiveText(s.title, s.profileId),
        region: s.region,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        messages: thread.map(({ node }) => ({
          role: node.role,
          content: redactSensitiveText(node.content, s.profileId),
          createdAt: node.createdAt,
          modelLabel: node.modelLabel,
        })),
      };
      return JSON.stringify(safe, null, 2);
    }
    const lines = [
      `# ${redactSensitiveText(s.title, s.profileId)}`,
      '',
      tai('ai.rt.chat.exportRegion', '- 区服：{{region}}', { region: s.region }),
      tai('ai.rt.chat.exportTime', '- 导出时间：{{timestamp}}（已脱敏）', { timestamp: new Date().toISOString() }),
      '',
    ];
    for (const { node } of thread) {
      const roleLabel =
        node.role === 'user'
          ? tai('ai.rt.chat.exportRoleUser', '玩家')
          : tai('ai.rt.chat.exportRoleAssistant', 'FGO 助手');
      lines.push(`## ${roleLabel} (${node.createdAt})`);
      lines.push('');
      lines.push(redactSensitiveText(node.content, s.profileId));
      lines.push('');
    }
    return lines.join('\n');
  }

  exportSessionsForSync(scope: ProfileScope): ChatSessionRecord[] {
    return this.listSessions(scope, { includeArchived: true });
  }

  /**
   * Applies synced sessions for the given scope.
   * Strictly strips any runtime long-task links (`jobId`, `progressCard`, `runId`) and never
   * invokes any model request.
   */
  applySyncedSessions(scope: ProfileScope, incoming: ChatSessionRecord[]): void {
    for (const [id, existing] of [...this.sessions.entries()]) {
      if (existing.profileId === scope.profileId && existing.region === scope.region) {
        this.sessions.delete(id);
      }
    }
    for (const session of incoming) {
      if (session.profileId !== scope.profileId || session.region !== scope.region) continue;
      const cloned = structuredClone(session);
      for (const node of Object.values(cloned.nodes)) {
        delete node.jobId;
        delete node.progressCard;
        delete node.runId;
        if (node.status === 'streaming') {
          node.status = 'interrupted';
        }
      }
      this.sessions.delete(cloned.sessionId);
      this.sessions.set(cloned.sessionId, cloned);
    }
    this.evictOverflowSessions(undefined, this.maxSessions);
    this.enforcePreviewBudget({ maxBytes: this.maxTotalPreviewBytes });
    this.persistScope(scope);
    this.emit();
  }

  /**
   * Strips base64 `data:` `previewUrl` strings from completed historical message attachments
   * (never touching unsent `draftAttachments` or actively streaming nodes).
   */
  trimTransientMedia(options?: {
    keepSessionId?: string | null;
    maxTotalPreviewBytes?: number;
  }): number {
    const stripped = this.enforcePreviewBudget({
      protectedSessionId: options?.keepSessionId ?? undefined,
      maxBytes: options?.maxTotalPreviewBytes ?? 0,
      stripProtectedWhenZero: true,
    });
    if (stripped > 0) this.emit();
    return stripped;
  }

  /**
   * Trims transient attachment previews and evicts least-recently-used non-pinned,
   * non-streaming sessions when idle/backgrounded.
   * When persistence is attached, never drops sessions belonging to `keepScope` below
   * `this.maxSessions` so a subsequent `persistScope()` cannot lose older user sessions on disk.
   */
  trimMemory(options?: {
    keepSessionId?: string | null;
    keepScope?: ProfileScope | null;
    maxSessions?: number;
    maxTotalPreviewBytes?: number;
  }): { strippedPreviews: number; evictedSessions: number } {
    const strippedPreviews = this.enforcePreviewBudget({
      protectedSessionId: options?.keepSessionId ?? undefined,
      maxBytes: options?.maxTotalPreviewBytes ?? 0,
      stripProtectedWhenZero: true,
    });
    const effectiveMax = this.persistence
      ? Math.max(options?.maxSessions ?? this.maxSessions, options?.keepScope ? 1 : this.maxSessions)
      : (options?.maxSessions ?? this.maxSessions);
    const evictedSessions = this.evictOverflowSessions(
      options?.keepSessionId ?? undefined,
      effectiveMax,
      this.persistence ? (options?.keepScope ?? null) : null,
    );
    if (strippedPreviews > 0 || evictedSessions > 0) {
      this.emit();
    }
    return { strippedPreviews, evictedSessions };
  }

  private touchSession(sessionId: string, session: ChatSessionRecord): void {
    this.sessions.delete(sessionId);
    this.sessions.set(sessionId, session);
  }

  private isSessionStreaming(sessionId: string): boolean {
    for (const route of this.activeRunRoutes.values()) {
      if (route.sessionId === sessionId) return true;
    }
    return false;
  }

  private evictOverflowSessions(
    protectedSessionId?: string,
    limit = this.maxSessions,
    preserveScope?: ProfileScope | null,
  ): number {
    const cap = Math.max(1, Math.floor(limit));
    if (this.sessions.size <= cap) return 0;

    let evicted = 0;
    const isProtected = (sessionId: string, session: ChatSessionRecord): boolean =>
      sessionId === protectedSessionId ||
      session.pinned ||
      this.isSessionStreaming(sessionId) ||
      Boolean(
        preserveScope &&
          session.profileId === preserveScope.profileId &&
          session.region === preserveScope.region,
      );

    // Pass 1: Evict oldest archived, non-protected sessions.
    for (const [id, session] of [...this.sessions.entries()]) {
      if (this.sessions.size <= cap) break;
      if (!session.archived || isProtected(id, session)) continue;
      this.sessions.delete(id);
      evicted += 1;
    }

    // Pass 2: Evict oldest non-pinned, non-streaming sessions (LRU order).
    for (const [id, session] of [...this.sessions.entries()]) {
      if (this.sessions.size <= cap) break;
      if (isProtected(id, session)) continue;
      this.sessions.delete(id);
      evicted += 1;
    }

    return evicted;
  }

  private enforcePreviewBudget(options: {
    protectedSessionId?: string;
    protectedNodeId?: string;
    maxBytes: number;
    stripProtectedWhenZero?: boolean;
  }): number {
    const maxBytes = Math.max(0, Math.floor(options.maxBytes));
    const entries: Array<{
      sessionId: string;
      nodeId: string;
      createdAt: string;
      isProtectedSession: boolean;
      attachment: ChatAttachmentItem;
      bytes: number;
    }> = [];
    let totalBytes = 0;

    for (const session of this.sessions.values()) {
      const streamingSession = this.isSessionStreaming(session.sessionId);
      for (const node of Object.values(session.nodes)) {
        if (node.status === 'streaming') continue;
        if (
          streamingSession &&
          options.protectedSessionId &&
          session.sessionId === options.protectedSessionId
        ) {
          continue;
        }
        if (!node.attachments || node.attachments.length === 0) continue;
        for (const attachment of node.attachments) {
          const preview = attachment.previewUrl;
          if (!preview || !preview.startsWith('data:')) continue;
          const bytes = preview.length;
          totalBytes += bytes;
          entries.push({
            sessionId: session.sessionId,
            nodeId: node.id,
            createdAt: node.createdAt,
            isProtectedSession: session.sessionId === options.protectedSessionId,
            attachment,
            bytes,
          });
        }
      }
    }

    if (totalBytes <= maxBytes) return 0;

    // Evict non-protected sessions first, oldest createdAt first.
    entries.sort((a, b) => {
      if (a.isProtectedSession !== b.isProtectedSession) {
        return a.isProtectedSession ? 1 : -1;
      }
      return a.createdAt.localeCompare(b.createdAt);
    });

    let stripped = 0;
    for (const item of entries) {
      if (totalBytes <= maxBytes) break;
      if (
        item.nodeId === options.protectedNodeId &&
        item.sessionId === options.protectedSessionId &&
        !(maxBytes === 0 && options.stripProtectedWhenZero)
      ) {
        continue;
      }
      if (item.isProtectedSession && maxBytes === 0 && !options.stripProtectedWhenZero) {
        continue;
      }
      item.attachment.previewUrl = undefined;
      totalBytes -= item.bytes;
      stripped += 1;
    }

    return stripped;
  }

  private collectCompletedWriteOps(session: ChatSessionRecord): string[] {
    const ops = new Set<string>();
    for (const node of Object.values(session.nodes)) {
      for (const opId of node.completedWriteOpIds ?? []) {
        ops.add(opId);
      }
    }
    return [...ops];
  }

  private persistScope(scope: ProfileScope): void {
    if (!this.persistence) return;
    const list = [...this.sessions.values()].filter(
      (s) => s.profileId === scope.profileId && s.region === scope.region,
    );
    void this.persistence
      .saveNamespace(scope, 'sessions', JSON.stringify({ version: 1, sessions: list }))
      .catch(() => {});
  }

  private emit(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // Ignore subscriber error
      }
    }
  }
}
