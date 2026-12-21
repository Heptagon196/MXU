import { PI_AI_VERSION } from '@earendil-works/pi-ai';
import { FgaaAiOrchestrator } from './agentOrchestrator';
import type {
  HostProxyChatPayload,
  HostProxyChatResponseWire,
  HostProxyTransport,
} from './hostProxyStream';
import { IncidentRecorder, type IncidentEventPhase } from './incidentRecorder';
import {
  FORBIDDEN_RECOVERY_SEMANTICS,
  registerRecoveryAndTraceTools,
  SmartRecoveryController,
  type DetectedUiTarget,
  type LiveDeviceSnapshot,
  type RecordingGameController,
} from './smartRecoveryController';
import type { StructuredToolOutput } from './toolRegistry';
import type { AiHostConfig, AiProviderConfig, AiRegion, ProfileScope } from './types';

interface HeadlessPiRuntime {
  orchestrator: FgaaAiOrchestrator;
  incidentRecorder: IncidentRecorder;
  recoveryController: SmartRecoveryController;
}

const NOOP_HEADLESS_CONTROLLER: RecordingGameController = {
  captureCurrentFrame: () => ({
    connectionGeneration: 0,
    displayId: -1,
    orientation: 'landscape',
    gamePackage: '',
    screenLocked: true,
    frameFresh: false,
    gameWindowOnlyConfirmed: false,
    currentPage: 'disconnected',
    targets: [],
    frameSignature: 'none',
  }),
  clickTarget: () => ({ status: 'not_executed', observedPageAfter: 'disconnected' }),
  acquireExclusiveControl: () => false,
  releaseExclusiveControl: () => {},
};

function createHeadlessPiRuntime(gameController?: RecordingGameController): HeadlessPiRuntime {
  const orchestrator = new FgaaAiOrchestrator();
  const incidentRecorder = new IncidentRecorder();
  const recoveryController = new SmartRecoveryController(
    gameController ?? NOOP_HEADLESS_CONTROLLER,
    incidentRecorder,
  );
  registerRecoveryAndTraceTools(orchestrator.registry, recoveryController);
  return {
    orchestrator,
    incidentRecorder,
    recoveryController,
  };
}

export const HEADLESS_PI_BUNDLE_VERSION = '1';

// ---------------------------------------------------------------------------
// Pure-ECMAScript polyfills for bare V8 isolates (androidx.javascriptengine)
// ---------------------------------------------------------------------------

interface AbortListenerEntry {
  listener: EventListenerOrEventListenerObject;
  once: boolean;
}

function invokeAbortListener(
  entry: EventListenerOrEventListenerObject,
  event: { type: string; target: unknown },
): void {
  if (typeof entry === 'function') {
    entry(event as unknown as Event);
  } else if (entry && typeof entry.handleEvent === 'function') {
    entry.handleEvent(event as unknown as Event);
  }
}

function cloneValueDeep<T>(value: T, seen = new WeakMap<object, unknown>()): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  const obj = value as unknown as object;
  if (seen.has(obj)) {
    return seen.get(obj) as T;
  }
  if (value instanceof Date) {
    return new Date(value.getTime()) as unknown as T;
  }
  if (value instanceof RegExp) {
    return new RegExp(value.source, value.flags) as unknown as T;
  }
  if (value instanceof ArrayBuffer) {
    return value.slice(0) as unknown as T;
  }
  if (ArrayBuffer.isView(value)) {
    const view = value as ArrayBufferView;
    const copyBuf = view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength);
    const Ctor = (view as unknown as { constructor: new (b: ArrayBuffer) => unknown }).constructor;
    return new Ctor(copyBuf) as T;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    seen.set(obj, out);
    for (let i = 0; i < value.length; i += 1) {
      out[i] = cloneValueDeep(value[i], seen);
    }
    return out as unknown as T;
  }
  if (value instanceof Map) {
    const out = new Map<unknown, unknown>();
    seen.set(obj, out);
    for (const [k, v] of value.entries()) {
      out.set(cloneValueDeep(k, seen), cloneValueDeep(v, seen));
    }
    return out as unknown as T;
  }
  if (value instanceof Set) {
    const out = new Set<unknown>();
    seen.set(obj, out);
    for (const v of value.values()) {
      out.add(cloneValueDeep(v, seen));
    }
    return out as unknown as T;
  }
  const out: Record<string, unknown> = {};
  seen.set(obj, out);
  for (const key of Object.keys(value as Record<string, unknown>)) {
    out[key] = cloneValueDeep((value as Record<string, unknown>)[key], seen);
  }
  return out as unknown as T;
}

function utf8Encode(input = ''): Uint8Array {
  const str = String(input);
  const bytes: number[] = [];
  for (let i = 0; i < str.length; i += 1) {
    let code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = ((code - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        i += 1;
      }
    }
    if (code <= 0x7f) {
      bytes.push(code);
    } else if (code <= 0x7ff) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code <= 0xffff) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return new Uint8Array(bytes);
}

function utf8Decode(input?: ArrayBufferView | ArrayBuffer): string {
  if (!input) return '';
  const bytes =
    input instanceof ArrayBuffer
      ? new Uint8Array(input)
      : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  let out = '';
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i++];
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
    } else if ((b0 & 0xe0) === 0xc0 && i < bytes.length) {
      const b1 = bytes[i++];
      out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
    } else if ((b0 & 0xf0) === 0xe0 && i + 1 < bytes.length) {
      const b1 = bytes[i++];
      const b2 = bytes[i++];
      out += String.fromCharCode(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f));
    } else if ((b0 & 0xf8) === 0xf0 && i + 2 < bytes.length) {
      const b1 = bytes[i++];
      const b2 = bytes[i++];
      const b3 = bytes[i++];
      const cp =
        (((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f)) - 0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    } else {
      out += '\ufffd';
    }
  }
  return out;
}

export function installHeadlessPolyfills(target: Record<string, unknown> = globalThis as Record<string, unknown>): void {
  if (!target.console || typeof target.console !== 'object') {
    const noop = () => {};
    target.console = { log: noop, info: noop, warn: noop, error: noop, debug: noop, trace: noop };
  } else {
    const c = target.console as Record<string, unknown>;
    const noop = () => {};
    for (const m of ['log', 'info', 'warn', 'error', 'debug', 'trace']) {
      if (typeof c[m] !== 'function') c[m] = noop;
    }
  }

  if (typeof target.queueMicrotask !== 'function') {
    target.queueMicrotask = (fn: () => void) => {
      Promise.resolve().then(fn);
    };
  }

  if (!target.performance || typeof (target.performance as { now?: unknown }).now !== 'function') {
    const origin = Date.now();
    target.performance = { now: () => Date.now() - origin };
  }

  if (typeof target.DOMException !== 'function') {
    class PolyfillDOMException extends Error {
      constructor(message = '', name = 'Error') {
        super(message);
        this.name = name;
      }
    }
    target.DOMException = PolyfillDOMException;
  }

  if (typeof target.structuredClone !== 'function') {
    target.structuredClone = <T>(v: T): T => cloneValueDeep(v);
  }

  if (typeof target.TextEncoder !== 'function') {
    class PolyfillTextEncoder {
      readonly encoding = 'utf-8';
      encode(input = ''): Uint8Array {
        return utf8Encode(input);
      }
      encodeInto(source: string, destination: Uint8Array): { read: number; written: number } {
        const encoded = utf8Encode(source);
        const written = Math.min(encoded.length, destination.length);
        destination.set(encoded.subarray(0, written));
        return { read: source.length, written };
      }
    }
    target.TextEncoder = PolyfillTextEncoder;
  }

  if (typeof target.TextDecoder !== 'function') {
    class PolyfillTextDecoder {
      readonly encoding: string;
      constructor(label = 'utf-8') {
        this.encoding = String(label || 'utf-8').toLowerCase();
      }
      decode(input?: ArrayBufferView | ArrayBuffer): string {
        return utf8Decode(input);
      }
    }
    target.TextDecoder = PolyfillTextDecoder;
  }

  if (typeof target.AbortSignal !== 'function' || typeof target.AbortController !== 'function') {
    const DOMEx = target.DOMException as new (msg?: string, name?: string) => Error;

    class PolyfillAbortSignal {
      aborted = false;
      reason: unknown = undefined;
      onabort: ((event: Event) => void) | null = null;
      private readonly _listeners: AbortListenerEntry[] = [];

      addEventListener(
        type: string,
        listener: EventListenerOrEventListenerObject | null,
        options?: boolean | { once?: boolean },
      ): void {
        if (type !== 'abort' || !listener) return;
        const once = typeof options === 'object' && options !== null ? Boolean(options.once) : false;
        if (this._listeners.some((entry) => entry.listener === listener)) return;
        this._listeners.push({ listener, once });
      }

      removeEventListener(
        type: string,
        listener: EventListenerOrEventListenerObject | null,
      ): void {
        if (type !== 'abort' || !listener) return;
        const idx = this._listeners.findIndex((entry) => entry.listener === listener);
        if (idx >= 0) this._listeners.splice(idx, 1);
      }

      throwIfAborted(): void {
        if (this.aborted) {
          throw this.reason ?? new DOMEx('The operation was aborted.', 'AbortError');
        }
      }

      _triggerAbort(reason?: unknown): void {
        if (this.aborted) return;
        this.aborted = true;
        this.reason = reason !== undefined ? reason : new DOMEx('The operation was aborted.', 'AbortError');
        const event = { type: 'abort', target: this };
        if (typeof this.onabort === 'function') {
          try {
            this.onabort(event as unknown as Event);
          } catch {
            // Isolate listener errors
          }
        }
        const snapshot = this._listeners.slice();
        for (const entry of snapshot) {
          if (entry.once) {
            const idx = this._listeners.indexOf(entry);
            if (idx >= 0) this._listeners.splice(idx, 1);
          }
          try {
            invokeAbortListener(entry.listener, event);
          } catch {
            // Isolate listener errors
          }
        }
      }

      static abort(reason?: unknown): PolyfillAbortSignal {
        const sig = new PolyfillAbortSignal();
        sig._triggerAbort(reason);
        return sig;
      }

      static any(signals: Iterable<PolyfillAbortSignal>): PolyfillAbortSignal {
        const composite = new PolyfillAbortSignal();
        for (const sig of signals) {
          if (sig.aborted) {
            composite._triggerAbort(sig.reason);
            return composite;
          }
          sig.addEventListener('abort', () => composite._triggerAbort(sig.reason), { once: true });
        }
        return composite;
      }
    }

    class PolyfillAbortController {
      readonly signal = new PolyfillAbortSignal();
      abort(reason?: unknown): void {
        this.signal._triggerAbort(reason);
      }
    }

    target.AbortSignal = PolyfillAbortSignal;
    target.AbortController = PolyfillAbortController;
  }

  const cryptoObj = (target.crypto && typeof target.crypto === 'object'
    ? target.crypto
    : {}) as Record<string, unknown>;
  if (typeof cryptoObj.getRandomValues !== 'function') {
    cryptoObj.getRandomValues = <T extends ArrayBufferView>(array: T): T => {
      const view = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
      for (let i = 0; i < view.length; i += 1) {
        view[i] = Math.floor(Math.random() * 256) & 0xff;
      }
      return array;
    };
  }
  if (typeof cryptoObj.randomUUID !== 'function') {
    cryptoObj.randomUUID = (): string => {
      const bytes = new Uint8Array(16);
      (cryptoObj.getRandomValues as (a: Uint8Array) => Uint8Array)(bytes);
      bytes[6] = (bytes[6] & 0x0f) | 0x40;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      const hex: string[] = [];
      for (let i = 0; i < 16; i += 1) {
        hex.push(bytes[i].toString(16).padStart(2, '0'));
      }
      return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex.slice(6, 8).join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10, 16).join('')}`;
    };
  }
  target.crypto = cryptoObj;
}

installHeadlessPolyfills();

// ---------------------------------------------------------------------------
// Step RPC Contract Types (aligned with Android HeadlessPiSandbox.kt)
// ---------------------------------------------------------------------------

export type HostCallKind = 'llm_chat' | 'capture_frame' | 'click_target' | 'record_event';

export interface HeadlessProviderInput {
  id: string;
  model: string;
  label?: string;
  apiType?: string;
  baseUrl?: string;
  supportsTools?: boolean;
  supportsVision?: boolean;
  contextWindowTokens?: number;
}

export interface HeadlessRecoveryRequest {
  runId: string;
  sessionId: string;
  incidentId: string;
  taskPhase: string;
  connectionMode: string;
  displayId: number;
  provider: HeadlessProviderInput;
  incidentSummary: string;
  grantedTools?: string[];
  maxSteps?: number;
  maxClicks?: number;
  frameSnapshot?: Partial<LiveDeviceSnapshot>;
  profileId?: string;
  region?: AiRegion;
  connectionGeneration?: number;
  gamePackage?: string;
  responseLanguage?: string;
}

export interface HeadlessHostCall {
  callId: string;
  kind: HostCallKind;
  payload: Record<string, unknown>;
}

export interface HeadlessSessionEvent {
  seq: number;
  ts: string;
  kind: string;
  detail: Record<string, unknown>;
}

export interface AwaitingHostStepResponse {
  status: 'awaiting_host';
  sessionId: string;
  runId: string;
  stepIndex: number;
  hostCall: HeadlessHostCall;
}

export interface TerminalStepResponse {
  status: 'completed' | 'cancelled' | 'failed';
  sessionId: string;
  runId: string;
  incidentId: string;
  outcome: string;
  actionsExecuted: number;
  toolCallsCount: number;
  modelCallsCount: number;
  assistantSummary: string;
  errorCode?: string;
  errorMessage?: string;
  events: HeadlessSessionEvent[];
}

export type HeadlessStepResponse = AwaitingHostStepResponse | TerminalStepResponse;

export interface HostCallResultInput {
  ok: boolean;
  data?: unknown;
  error?: string;
}

export interface HeadlessPingResponse {
  ok: true;
  piCoreVersion: string;
  bundleVersion: string;
  skillCount: number;
  toolCount: number;
  hasTextEncoder: boolean;
  hasAbortController: boolean;
}

export interface HeadlessSessionStateResponse {
  found: boolean;
  sessionId: string;
  runId: string;
  incidentId: string;
  status: 'running' | 'awaiting_host' | 'completed' | 'cancelled' | 'failed' | 'not_found';
  stepIndex: number;
  pendingCallId: string | null;
  pendingCallKind: HostCallKind | null;
  actionsExecuted: number;
  toolCallsCount: number;
  modelCallsCount: number;
  outcome: string | null;
  assistantSummary: string;
  errorCode?: string;
  errorMessage?: string;
  events: HeadlessSessionEvent[];
}

export interface FgaaHeadlessPiBridge {
  ping(): string;
  startRecoverySession(requestJson: string): Promise<string>;
  resumeHostCall(sessionId: string, callId: string, resultJson: string): Promise<string>;
  cancelSession(sessionId: string, reason: string): string;
  getSessionState(sessionId: string): string;
}

// ---------------------------------------------------------------------------
// Session State & Helpers
// ---------------------------------------------------------------------------

interface PendingHostCall {
  callId: string;
  kind: HostCallKind;
  payload: Record<string, unknown>;
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
}

interface ActiveHeadlessSession {
  sessionId: string;
  runId: string;
  incidentId: string;
  internalIncidentId: string;
  grantId: string;
  scope: ProfileScope;
  connectionGeneration: number;
  displayId: number;
  gamePackage: string;
  connectionMode: string;
  maxSteps: number;
  maxClicks: number;
  runtime: HeadlessPiRuntime;
  abortController: AbortController;
  state: 'running' | 'awaiting_host' | 'completed' | 'cancelled' | 'failed';
  cancelled: boolean;
  cancelReason: string | null;
  stepIndex: number;
  opSeq: number;
  clicksExecuted: number;
  actionsExecuted: number;
  toolCallsCount: number;
  modelCallsCount: number;
  assistantSummary: string;
  outcome: string | null;
  errorCode?: string;
  errorMessage?: string;
  lastIssuedFrameId: string | null;
  latestHostFrame: LiveDeviceSnapshot;
  approvedClickCapture: {
    targetId: string;
    operationId: string;
    displayId: number;
  } | null;
  pendingHostCall: PendingHostCall | null;
  waiter: { resolve: (stepJson: string) => void } | null;
  terminalResponse: TerminalStepResponse | null;
  events: HeadlessSessionEvent[];
}

const VALID_REGIONS: ReadonlySet<string> = new Set(['CN', 'JP', 'NA', 'TW', 'KR']);
const VALID_PHASES: ReadonlySet<IncidentEventPhase> = new Set([
  'navigation',
  'support',
  'formation',
  'battle',
  'settlement',
  'connection',
  'recovery',
]);
const DEFAULT_RECOVERY_TOOLS = ['game.capture', 'game.click', 'battle.traceDiff', 'recovery.recordEvent'];
const SPEC_MAX_CLICKS_PER_FAULT = 2;

const sessions = new Map<string, ActiveHeadlessSession>();

let cachedPingStats: { skillCount: number; toolCount: number } | null = null;

function getPingStats(): { skillCount: number; toolCount: number } {
  if (!cachedPingStats) {
    const probeRuntime = createHeadlessPiRuntime();
    cachedPingStats = {
      skillCount: probeRuntime.orchestrator.catalog.listBuiltinPackages().length,
      // Registered recovery tools (battle.traceDiff, game.capture, game.click) + recovery.recordEvent + Pi discovery tools (skills.find, skills.open)
      toolCount: probeRuntime.orchestrator.registry.listNames().length + 3,
    };
  }
  return cachedPingStats;
}

function appendEvent(
  session: ActiveHeadlessSession,
  kind: string,
  detail: Record<string, unknown>,
): void {
  session.events.push({
    seq: session.events.length + 1,
    ts: new Date().toISOString(),
    kind,
    detail,
  });
}

function normalizeTargets(raw: unknown): DetectedUiTarget[] {
  if (!Array.isArray(raw)) return [];
  const out: DetectedUiTarget[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const t = item as Record<string, unknown>;
    const targetId = typeof t.targetId === 'string' ? t.targetId.trim() : '';
    if (!targetId) continue;
    const semantic = (typeof t.semantic === 'string' ? t.semantic : 'unknown') as DetectedUiTarget['semantic'];
    out.push({
      targetId,
      semantic,
      label: typeof t.label === 'string' ? t.label : targetId,
      unique: t.unique !== false,
      visible: t.visible !== false,
    });
  }
  return out;
}

function normalizeFrameSnapshot(
  raw: unknown,
  defaults: {
    connectionGeneration: number;
    displayId: number;
    gamePackage: string;
  },
): LiveDeviceSnapshot {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const orientation = src.orientation === 'portrait' ? 'portrait' : 'landscape';
  return {
    connectionGeneration:
      typeof src.connectionGeneration === 'number'
        ? src.connectionGeneration
        : defaults.connectionGeneration,
    displayId: typeof src.displayId === 'number' ? src.displayId : defaults.displayId,
    orientation,
    gamePackage:
      typeof src.gamePackage === 'string' && src.gamePackage.length > 0
        ? src.gamePackage
        : defaults.gamePackage,
    screenLocked: src.screenLocked === true,
    frameFresh: src.frameFresh !== false,
    gameWindowOnlyConfirmed: src.gameWindowOnlyConfirmed !== false,
    currentPage: typeof src.currentPage === 'string' ? src.currentPage : 'unknown_page',
    targets: normalizeTargets(src.targets),
    frameSignature:
      typeof src.frameSignature === 'string' && src.frameSignature.length > 0
        ? src.frameSignature
        : `sig_${Date.now()}`,
  };
}

function normalizeLlmChatResponse(
  payload: HostProxyChatPayload,
  rawData: unknown,
): HostProxyChatResponseWire {
  const src = rawData && typeof rawData === 'object' ? (rawData as Record<string, unknown>) : {};

  const rawToolCalls = Array.isArray(src.toolCalls)
    ? src.toolCalls
    : Array.isArray(src.tool_calls)
      ? src.tool_calls
      : [];

  const toolCalls: HostProxyChatResponseWire['toolCalls'] = [];
  for (let i = 0; i < rawToolCalls.length; i += 1) {
    const item = rawToolCalls[i];
    if (!item || typeof item !== 'object') continue;
    const tc = item as Record<string, unknown>;
    const fnObj = tc.function && typeof tc.function === 'object' ? (tc.function as Record<string, unknown>) : null;
    const name =
      typeof tc.name === 'string'
        ? tc.name
        : typeof fnObj?.name === 'string'
          ? fnObj.name
          : '';
    if (!name) continue;
    const rawArgs = tc.arguments !== undefined ? tc.arguments : fnObj?.arguments;
    const argumentsStr =
      typeof rawArgs === 'string'
        ? rawArgs
        : rawArgs && typeof rawArgs === 'object'
          ? JSON.stringify(rawArgs)
          : '{}';
    toolCalls.push({
      id: typeof tc.id === 'string' && tc.id ? tc.id : `call_${i + 1}`,
      name,
      arguments: argumentsStr,
    });
  }

  const rawUsage = src.usage && typeof src.usage === 'object' ? (src.usage as Record<string, unknown>) : null;
  const promptTokens =
    typeof rawUsage?.promptTokens === 'number'
      ? rawUsage.promptTokens
      : typeof rawUsage?.prompt_tokens === 'number'
        ? rawUsage.prompt_tokens
        : 0;
  const completionTokens =
    typeof rawUsage?.completionTokens === 'number'
      ? rawUsage.completionTokens
      : typeof rawUsage?.completion_tokens === 'number'
        ? rawUsage.completion_tokens
        : 0;
  const totalTokens =
    typeof rawUsage?.totalTokens === 'number'
      ? rawUsage.totalTokens
      : typeof rawUsage?.total_tokens === 'number'
        ? rawUsage.total_tokens
        : promptTokens + completionTokens;
  const usageKnown =
    typeof rawUsage?.known === 'boolean' ? rawUsage.known : rawUsage !== null;

  return {
    requestId: typeof src.requestId === 'string' ? src.requestId : payload.requestId,
    providerId: typeof src.providerId === 'string' ? src.providerId : payload.providerId,
    model: typeof src.model === 'string' && src.model ? src.model : payload.model,
    content: typeof src.content === 'string' ? src.content : '',
    toolCalls,
    finishReason:
      typeof src.finishReason === 'string'
        ? src.finishReason
        : typeof src.finish_reason === 'string'
          ? src.finish_reason
          : toolCalls.length > 0
            ? 'tool_calls'
            : 'stop',
    usage: {
      promptTokens,
      completionTokens,
      totalTokens,
      known: usageKnown,
    },
    durationMs: typeof src.durationMs === 'number' ? src.durationMs : 0,
    statusCode: typeof src.statusCode === 'number' ? src.statusCode : 200,
  };
}

function buildTerminalResponse(
  session: ActiveHeadlessSession,
  status: 'completed' | 'cancelled' | 'failed',
  outcome: string,
  assistantSummary: string,
  errorCode?: string,
  errorMessage?: string,
): TerminalStepResponse {
  const resp: TerminalStepResponse = {
    status,
    sessionId: session.sessionId,
    runId: session.runId,
    incidentId: session.incidentId,
    outcome,
    actionsExecuted: session.actionsExecuted,
    toolCallsCount: session.toolCallsCount,
    modelCallsCount: session.modelCallsCount,
    assistantSummary,
    ...(errorCode ? { errorCode } : {}),
    ...(errorMessage ? { errorMessage } : {}),
    events: session.events.map((e) => ({ ...e, detail: { ...e.detail } })),
  };
  return resp;
}

function settleWaiter(session: ActiveHeadlessSession, response: HeadlessStepResponse): void {
  const waiter = session.waiter;
  if (!waiter) return;
  session.waiter = null;
  waiter.resolve(JSON.stringify(response));
}

function finalizeSession(
  session: ActiveHeadlessSession,
  status: 'completed' | 'cancelled' | 'failed',
  outcome: string,
  assistantSummary: string,
  errorCode?: string,
  errorMessage?: string,
): TerminalStepResponse {
  if (session.terminalResponse) {
    return session.terminalResponse;
  }
  session.state = status;
  session.outcome = outcome;
  session.assistantSummary = assistantSummary;
  session.errorCode = errorCode;
  session.errorMessage = errorMessage;

  try {
    session.runtime.recoveryController.revokeGrant(session.grantId);
  } catch {
    // Ignore grant cleanup failure
  }

  appendEvent(session, `session_${status}`, {
    outcome,
    ...(errorCode ? { errorCode } : {}),
    ...(errorMessage ? { errorMessage } : {}),
  });

  const terminal = buildTerminalResponse(
    session,
    status,
    outcome,
    assistantSummary,
    errorCode,
    errorMessage,
  );
  session.terminalResponse = terminal;
  settleWaiter(session, terminal);
  return terminal;
}

function requestHostCall(
  session: ActiveHeadlessSession,
  kind: HostCallKind,
  payload: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  if (session.cancelled || session.terminalResponse || signal?.aborted || session.abortController.signal.aborted) {
    return Promise.reject(new Error(`AI_CANCELLED: ${session.cancelReason ?? 'session cancelled'}`));
  }

  session.stepIndex += 1;
  const callId = `hc_${session.stepIndex}_${crypto.randomUUID().slice(0, 8)}`;
  session.state = 'awaiting_host';

  appendEvent(session, 'host_call_requested', {
    callId,
    kind,
    stepIndex: session.stepIndex,
  });

  const hostPromise = new Promise<unknown>((resolve, reject) => {
    session.pendingHostCall = {
      callId,
      kind,
      payload,
      resolve,
      reject,
    };
  });

  const stepResponse: AwaitingHostStepResponse = {
    status: 'awaiting_host',
    sessionId: session.sessionId,
    runId: session.runId,
    stepIndex: session.stepIndex,
    hostCall: {
      callId,
      kind,
      payload,
    },
  };

  settleWaiter(session, stepResponse);
  return hostPromise;
}

function registerHeadlessRecoveryTools(session: ActiveHeadlessSession): void {
  const { orchestrator, recoveryController, incidentRecorder } = session.runtime;

  // Override game.capture with async host-bridged capture backed by real SmartRecoveryController
  orchestrator.registry.register({
    name: 'game.capture',
    label: '受控截取脱敏游戏画面',
    description:
      'Capture one redacted live frame from the Android host under the active recovery grant. Always call this before game.click to obtain a fresh frameId and safe target list.',
    effect: 'privileged_game_read',
    allowedScopes: ['recovery', 'chat'],
    serial: true,
    parameters: {
      type: 'object',
      properties: {
        grantId: { type: 'string', description: 'Optional recovery grantId (defaults to active session grant)' },
        purpose: { type: 'string', description: 'Reason for capturing the current game frame' },
        incidentId: { type: 'string' },
      },
      required: ['purpose'],
      additionalProperties: false,
    },
    execute: async (params, ctx): Promise<StructuredToolOutput> => {
      session.toolCallsCount += 1;
      if (session.cancelled || ctx.signal?.aborted || session.abortController.signal.aborted) {
        appendEvent(session, 'capture_denied', { reason: 'AI_CANCELLED' });
        return {
          status: 'denied',
          summary: '恢复会话已取消，拒绝截取画面',
          failureReason: 'AI_CANCELLED',
        };
      }

      const purpose = String(params.purpose ?? 'inspect_recovery_screen');
      const grantId =
        typeof params.grantId === 'string' && params.grantId.trim().length > 0
          ? params.grantId.trim()
          : session.grantId;

      let hostFrameData: unknown;
      try {
        hostFrameData = await requestHostCall(
          session,
          'capture_frame',
          {
            runId: session.runId,
            sessionId: session.sessionId,
            incidentId: session.incidentId,
            displayId: session.displayId,
            connectionMode: session.connectionMode,
            purpose,
          },
          ctx.signal,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        appendEvent(session, 'capture_failed', { error: msg });
        return {
          status: 'failed',
          summary: `宿主取帧失败: ${msg}`,
          failureReason: msg.includes('AI_CANCELLED') ? 'AI_CANCELLED' : 'HOST_CAPTURE_FAILED',
        };
      }

      session.latestHostFrame = normalizeFrameSnapshot(hostFrameData, {
        connectionGeneration: session.connectionGeneration,
        displayId: session.displayId,
        gamePackage: session.gamePackage,
      });

      const out = recoveryController.captureGame({
        grantId,
        sessionScope: ctx.sessionScope,
        scope: ctx.scope,
        purpose,
        incidentId: session.internalIncidentId,
      });

      if (out.status === 'ok' && out.data && typeof out.data === 'object') {
        const data = out.data as { frameId?: string; currentPage?: string; targets?: DetectedUiTarget[] };
        if (typeof data.frameId === 'string') {
          session.lastIssuedFrameId = data.frameId;
        }
        appendEvent(session, 'capture_frame_ok', {
          frameId: data.frameId ?? null,
          currentPage: data.currentPage ?? 'unknown',
          safeTargetCount: Array.isArray(data.targets) ? data.targets.length : 0,
        });
      } else {
        appendEvent(session, 'capture_frame_denied', {
          status: out.status,
          failureReason: out.failureReason ?? 'UNKNOWN',
        });
      }

      return out;
    },
  });

  // Override game.click with strict SmartRecoveryController pre-gate + async host click_target
  orchestrator.registry.register({
    name: 'game.click',
    label: '受控执行宿主复核的单次点击',
    description:
      'Dispatch one host-verified click on a safe target returned by game.capture using frameId, targetId, and one-time operationId.',
    effect: 'privileged_game_input',
    allowedScopes: ['recovery', 'chat'],
    serial: true,
    parameters: {
      type: 'object',
      properties: {
        grantId: { type: 'string', description: 'Optional recovery grantId (defaults to active session grant)' },
        frameId: { type: 'string', description: 'Issued frameId from game.capture' },
        targetId: { type: 'string', description: 'Safe targetId from game.capture' },
        operationId: { type: 'string', description: 'One-time idempotency operationId' },
        purpose: { type: 'string', description: 'Recovery intent for this click' },
        incidentId: { type: 'string' },
      },
      required: ['targetId'],
      additionalProperties: false,
    },
    execute: async (params, ctx): Promise<StructuredToolOutput> => {
      session.toolCallsCount += 1;
      if (session.cancelled || ctx.signal?.aborted || session.abortController.signal.aborted) {
        appendEvent(session, 'click_denied', { reason: 'AI_CANCELLED' });
        return {
          status: 'denied',
          summary: '恢复会话已取消，拒绝点击',
          failureReason: 'AI_CANCELLED',
        };
      }

      const targetId = String(params.targetId ?? '').trim();
      const grantId =
        typeof params.grantId === 'string' && params.grantId.trim().length > 0
          ? params.grantId.trim()
          : session.grantId;
      const frameId =
        typeof params.frameId === 'string' && params.frameId.trim().length > 0
          ? params.frameId.trim()
          : (session.lastIssuedFrameId ?? '');
      const operationId =
        typeof params.operationId === 'string' && params.operationId.trim().length > 0
          ? params.operationId.trim()
          : `op_${session.sessionId}_${++session.opSeq}`;
      const purpose =
        typeof params.purpose === 'string' && params.purpose.trim().length > 0
          ? params.purpose.trim()
          : `click_${targetId}`;

      // Enforce stricter per-session maxClicks budget before even consulting controller
      if (session.clicksExecuted >= session.maxClicks) {
        appendEvent(session, 'click_denied', {
          targetId,
          operationId,
          reason: 'CLICK_BUDGET_EXHAUSTED',
          maxClicks: session.maxClicks,
        });
        return {
          status: 'denied',
          summary: `单故障点击次数已达上限 (${session.maxClicks})`,
          failureReason: 'CLICK_BUDGET_EXHAUSTED',
        };
      }

      // Run ALL SmartRecoveryController invariants (grant, expiry, scope, budget, frame lease,
      // live drift/rotation, uniqueness, forbidden semantics, revocation, operationId idempotency).
      session.approvedClickCapture = null;
      const gateResult = recoveryController.clickGame({
        grantId,
        sessionScope: ctx.sessionScope,
        scope: ctx.scope,
        frameId,
        targetId,
        operationId,
        purpose,
        incidentId: session.internalIncidentId,
      });

      if (gateResult.status !== 'ok') {
        appendEvent(session, 'click_denied', {
          targetId,
          operationId,
          reason: gateResult.failureReason ?? 'DENIED',
        });
        return gateResult;
      }

      const approved = session.approvedClickCapture as {
        targetId: string;
        operationId: string;
        displayId: number;
      } | null;
      session.approvedClickCapture = null;

      // If approved is null, SmartRecoveryController returned a cached idempotent result
      // for a duplicate operationId — never dispatch a second host click.
      if (!approved) {
        appendEvent(session, 'click_idempotent_replay', { targetId, operationId });
        return gateResult;
      }

      // Re-check cancellation right before crossing into host RPC
      if (session.cancelled || ctx.signal?.aborted || session.abortController.signal.aborted) {
        appendEvent(session, 'click_denied', {
          targetId: approved.targetId,
          operationId: approved.operationId,
          reason: 'REVOKED_BEFORE_DISPATCH',
        });
        return {
          status: 'denied',
          summary: '派发前会话已取消',
          failureReason: 'REVOKED_BEFORE_DISPATCH',
        };
      }

      const liveTarget = session.latestHostFrame.targets.find((t) => t.targetId === approved.targetId);
      let hostClickRaw: unknown;
      try {
        hostClickRaw = await requestHostCall(
          session,
          'click_target',
          {
            runId: session.runId,
            sessionId: session.sessionId,
            incidentId: session.incidentId,
            grantId,
            frameId,
            targetId: approved.targetId,
            semantic: liveTarget?.semantic ?? 'unknown',
            label: liveTarget?.label ?? approved.targetId,
            operationId: approved.operationId,
            displayId: approved.displayId,
            purpose,
          },
          ctx.signal,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        appendEvent(session, 'click_host_failed', {
          targetId: approved.targetId,
          operationId: approved.operationId,
          error: msg,
        });
        return {
          status: 'failed',
          summary: `宿主点击执行失败: ${msg}`,
          failureReason: msg.includes('AI_CANCELLED') ? 'AI_CANCELLED' : 'HOST_CLICK_FAILED',
        };
      }

      const hostClickObj =
        hostClickRaw && typeof hostClickRaw === 'object'
          ? (hostClickRaw as Record<string, unknown>)
          : {};
      const clickStatus =
        hostClickObj.status === 'not_executed' || hostClickObj.status === 'unknown'
          ? hostClickObj.status
          : 'confirmed';
      const observedPageAfter =
        typeof hostClickObj.observedPageAfter === 'string' && hostClickObj.observedPageAfter
          ? hostClickObj.observedPageAfter
          : 'recovered';

      session.clicksExecuted += 1;
      if (clickStatus === 'confirmed') {
        session.actionsExecuted += 1;
      }

      appendEvent(session, 'click_target_completed', {
        targetId: approved.targetId,
        operationId: approved.operationId,
        status: clickStatus,
        observedPageAfter,
      });

      return {
        status: clickStatus === 'confirmed' ? 'ok' : 'failed',
        summary: `已执行单次点击 ${liveTarget?.label ?? approved.targetId}：${clickStatus}（新页面：${observedPageAfter}）`,
        data: {
          operationId: approved.operationId,
          targetId: approved.targetId,
          semantic: liveTarget?.semantic ?? 'unknown',
          result: clickStatus,
          observedPageAfter,
        },
      };
    },
  });

  // Register explicit recovery.recordEvent tool for host-persisted recovery milestones
  orchestrator.registry.register({
    name: 'recovery.recordEvent',
    label: '记录后台恢复事件',
    description: 'Record a structured recovery diagnostic event to the native Android host supervisor.',
    effect: 'local_compute',
    allowedScopes: ['recovery'],
    serial: true,
    parameters: {
      type: 'object',
      properties: {
        eventKind: { type: 'string', description: 'Short machine-readable event kind' },
        summary: { type: 'string', description: 'Human-readable event summary' },
        detail: { type: 'object', description: 'Optional structured detail payload' },
      },
      required: ['eventKind', 'summary'],
      additionalProperties: false,
    },
    execute: async (params, ctx): Promise<StructuredToolOutput> => {
      session.toolCallsCount += 1;
      if (session.cancelled || ctx.signal?.aborted || session.abortController.signal.aborted) {
        return { status: 'denied', summary: '会话已取消', failureReason: 'AI_CANCELLED' };
      }
      const eventKind = String(params.eventKind ?? 'recovery_note');
      const summary = String(params.summary ?? '');
      const detail =
        params.detail && typeof params.detail === 'object' && !Array.isArray(params.detail)
          ? (params.detail as Record<string, unknown>)
          : {};

      appendEvent(session, eventKind, { summary, ...detail });
      incidentRecorder.appendRecoveryAttempt(session.internalIncidentId, {
        relativeMs: 0,
        timestamp: new Date().toISOString(),
        phase: 'recovery',
        actor: 'ai_recovery',
        actionId: `record_event:${eventKind}`,
        expected: 'record_event',
        observed: summary,
        outcome: 'ok',
        attemptState: 'ai_suggested',
      });

      try {
        await requestHostCall(
          session,
          'record_event',
          {
            runId: session.runId,
            sessionId: session.sessionId,
            incidentId: session.incidentId,
            eventKind,
            summary,
            detail,
          },
          ctx.signal,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          status: 'failed',
          summary: `记录事件失败: ${msg}`,
          failureReason: msg.includes('AI_CANCELLED') ? 'AI_CANCELLED' : 'HOST_RECORD_EVENT_FAILED',
        };
      }

      return {
        status: 'ok',
        summary: `已记录事件 ${eventKind}`,
        data: { eventKind, summary },
      };
    },
  });
}

function buildRecoveryPrompt(req: HeadlessRecoveryRequest, grantId: string, maxClicks: number): string {
  const forbiddenList = [...FORBIDDEN_RECOVERY_SEMANTICS].join(', ');
  const parts = [
    `[Android 后台无界面智能恢复任务]`,
    `runId=${req.runId} | sessionId=${req.sessionId} | incidentId=${req.incidentId}`,
    `taskPhase=${req.taskPhase} | connectionMode=${req.connectionMode} | displayId=${req.displayId}`,
    `grantId=${grantId} | maxClicks=${maxClicks}`,
    `异常摘要：${req.incidentSummary}`,
    `安全规则：先调用 game.capture 获取最新脱敏画面与安全目标列表，再仅对白名单安全语义（network_retry / dismiss_info_popup / cancel_uncommitted_selection / resume_interrupted_battle / advance_settlement_no_cost）调用 game.click。严禁执行消费/战斗/高危语义（${forbiddenList}）。若无法安全恢复或已无可用目标，请立即停止并给出简短中文总结。`,
  ];
  if (req.frameSnapshot) {
    parts.push(`初始画面快照参考：${JSON.stringify(req.frameSnapshot)}`);
  }
  return parts.join('\n');
}

async function runRecoveryPipeline(
  session: ActiveHeadlessSession,
  request: HeadlessRecoveryRequest,
  grantedTools: string[],
): Promise<void> {
  const providerConfig: AiProviderConfig = {
    id: request.provider.id,
    name: request.provider.label ?? request.provider.id,
    baseUrl: request.provider.baseUrl ?? 'host://fgaa-android-proxy',
    model: request.provider.model,
    models: [request.provider.model],
    allowAccountSummary: false,
    supportsTools: request.provider.supportsTools ?? true,
    supportsVision: request.provider.supportsVision ?? false,
    contextWindowTokens: request.provider.contextWindowTokens ?? 16384,
    hasApiKey: true,
    apiKeyHint: 'host_managed',
  };

  const hostConfig: AiHostConfig = {
    version: 1,
    enabled: true,
    providers: [providerConfig],
    plannerModel: { providerId: providerConfig.id, model: providerConfig.model },
    executorModel: null,
    maxToolRounds: session.maxSteps,
    maxSimulationsPerRequest: 0,
    autoCompactionEnabled: true,
    defaultContextWindowTokens: providerConfig.contextWindowTokens ?? 16384,
    enableExternalMcp: false,
  };

  const maxModelCalls = session.maxSteps + 3;

  const transport: HostProxyTransport = {
    chat: async (payload: HostProxyChatPayload, signal?: AbortSignal): Promise<HostProxyChatResponseWire> => {
      if (session.cancelled || signal?.aborted || session.abortController.signal.aborted) {
        throw new Error('AI_CANCELLED');
      }
      if (session.modelCallsCount >= maxModelCalls) {
        throw new Error(`MODEL_CALL_BUDGET_EXHAUSTED: max ${maxModelCalls}`);
      }
      session.modelCallsCount += 1;
      const rawResponse = await requestHostCall(
        session,
        'llm_chat',
        payload as unknown as Record<string, unknown>,
        signal,
      );
      if (session.cancelled || signal?.aborted || session.abortController.signal.aborted) {
        throw new Error('AI_CANCELLED');
      }
      const normalized = normalizeLlmChatResponse(payload, rawResponse);
      appendEvent(session, 'llm_chat_completed', {
        requestId: normalized.requestId,
        model: normalized.model,
        toolCalls: normalized.toolCalls.length,
        finishReason: normalized.finishReason,
      });
      return normalized;
    },
    cancel: async (_requestId: string) => {
      // Host-side cancellation is driven directly by native Android/Rust cancel path.
    },
  };

  const alwaysExposed = grantedTools.filter((name) =>
    session.runtime.orchestrator.registry.get(name),
  );

  try {
    const result = await session.runtime.orchestrator.run({
      prompt: buildRecoveryPrompt(request, session.grantId, session.maxClicks),
      scope: session.scope,
      sessionScope: 'recovery',
      config: hostConfig,
      transportForProvider: () => transport,
      grantedTools,
      alwaysExposedTools: alwaysExposed,
      toolLoadingMode: 'on_demand',
      allowNetworkPublicRead: false,
      allowImages: false,
      responseLanguage: request.responseLanguage ?? 'zh-CN',
      signal: session.abortController.signal,
    });

    if (session.cancelled || result.status === 'cancelled') {
      finalizeSession(
        session,
        'cancelled',
        'cancelled',
        result.finalText || '',
        'AI_CANCELLED',
        session.cancelReason ?? result.errorMessage ?? 'cancelled',
      );
      return;
    }

    if (result.status === 'failed' || result.status === 'paused_context_overflow') {
      finalizeSession(
        session,
        'failed',
        'failed',
        result.finalText || '',
        result.status === 'paused_context_overflow' ? 'CONTEXT_OVERFLOW' : 'RECOVERY_FAILED',
        result.errorMessage ?? 'Recovery failed',
      );
      return;
    }

    const hadDeniedTool =
      result.blockedTools.length > 0 ||
      result.executedTools.some((t) => t.status === 'denied');
    const outcome =
      session.actionsExecuted > 0
        ? 'recovered_ai'
        : hadDeniedTool
          ? 'stopped_denied'
          : 'no_action_needed';

    session.runtime.incidentRecorder.finalizeIncident(session.internalIncidentId, {
      recoveryOutcome: session.actionsExecuted > 0 ? 'recovered_ai' : 'stopped_failed',
      finalProgress: request.taskPhase,
      note: result.finalText.slice(0, 200),
    });

    finalizeSession(session, 'completed', outcome, result.finalText || '');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (session.cancelled || session.abortController.signal.aborted || msg.includes('AI_CANCELLED')) {
      finalizeSession(
        session,
        'cancelled',
        'cancelled',
        '',
        'AI_CANCELLED',
        session.cancelReason ?? msg,
      );
    } else {
      finalizeSession(session, 'failed', 'failed', '', 'RECOVERY_EXCEPTION', msg);
    }
  }
}

// ---------------------------------------------------------------------------
// Public Global RPC Implementation
// ---------------------------------------------------------------------------

function makeErrorTerminal(
  sessionId: string,
  runId: string,
  incidentId: string,
  errorCode: string,
  errorMessage: string,
): string {
  const resp: TerminalStepResponse = {
    status: 'failed',
    sessionId,
    runId,
    incidentId,
    outcome: 'failed',
    actionsExecuted: 0,
    toolCallsCount: 0,
    modelCallsCount: 0,
    assistantSummary: '',
    errorCode,
    errorMessage,
    events: [],
  };
  return JSON.stringify(resp);
}

export function createHeadlessPiBridge(): FgaaHeadlessPiBridge {
  return {
    ping(): string {
      const stats = getPingStats();
      const resp: HeadlessPingResponse = {
        ok: true,
        piCoreVersion: PI_AI_VERSION,
        bundleVersion: HEADLESS_PI_BUNDLE_VERSION,
        skillCount: stats.skillCount,
        toolCount: stats.toolCount,
        hasTextEncoder: typeof globalThis.TextEncoder === 'function',
        hasAbortController: typeof globalThis.AbortController === 'function',
      };
      return JSON.stringify(resp);
    },

    async startRecoverySession(requestJson: string): Promise<string> {
      let req: HeadlessRecoveryRequest;
      try {
        req = JSON.parse(requestJson) as HeadlessRecoveryRequest;
      } catch (err) {
        return makeErrorTerminal(
          '',
          '',
          '',
          'INVALID_REQUEST_JSON',
          err instanceof Error ? err.message : String(err),
        );
      }

      if (!req || typeof req !== 'object' || !req.sessionId || !req.runId || !req.provider?.id || !req.provider?.model) {
        return makeErrorTerminal(
          req?.sessionId ?? '',
          req?.runId ?? '',
          req?.incidentId ?? '',
          'INVALID_REQUEST_FIELDS',
          'Missing required fields: sessionId, runId, provider.id, provider.model',
        );
      }

      const existing = sessions.get(req.sessionId);
      if (existing && !existing.terminalResponse) {
        return makeErrorTerminal(
          req.sessionId,
          req.runId,
          req.incidentId ?? '',
          'SESSION_ALREADY_ACTIVE',
          `Session "${req.sessionId}" is already running`,
        );
      }

      const region: AiRegion =
        req.region && VALID_REGIONS.has(req.region) ? req.region : 'CN';
      const scope: ProfileScope = {
        profileId: req.profileId?.trim() || 'android_default',
        region,
      };
      const connectionGeneration =
        typeof req.connectionGeneration === 'number'
          ? req.connectionGeneration
          : typeof req.frameSnapshot?.connectionGeneration === 'number'
            ? req.frameSnapshot.connectionGeneration
            : 1;
      const displayId = typeof req.displayId === 'number' ? req.displayId : 0;
      const gamePackage =
        req.gamePackage?.trim() || req.frameSnapshot?.gamePackage || 'com.bilibili.fatego';
      const maxSteps =
        typeof req.maxSteps === 'number' && req.maxSteps > 0
          ? Math.min(20, Math.floor(req.maxSteps))
          : 6;
      const maxClicks =
        typeof req.maxClicks === 'number' && req.maxClicks >= 0
          ? Math.min(SPEC_MAX_CLICKS_PER_FAULT, Math.floor(req.maxClicks))
          : SPEC_MAX_CLICKS_PER_FAULT;

      let sessionRef: ActiveHeadlessSession | null = null;
      const initialFrame = normalizeFrameSnapshot(req.frameSnapshot, {
        connectionGeneration,
        displayId,
        gamePackage,
      });

      const gameController: RecordingGameController = {
        captureCurrentFrame: () => structuredClone(sessionRef ? sessionRef.latestHostFrame : initialFrame),
        clickTarget: (targetId, operationId, expectedDisplayId) => {
          if (sessionRef) {
            sessionRef.approvedClickCapture = {
              targetId,
              operationId,
              displayId: expectedDisplayId,
            };
          }
          return { status: 'confirmed', observedPageAfter: 'pending_host_dispatch' };
        },
        acquireExclusiveControl: () => true,
        releaseExclusiveControl: () => {},
      };

      const runtime = createHeadlessPiRuntime(gameController);
      const phase: IncidentEventPhase = VALID_PHASES.has(req.taskPhase as IncidentEventPhase)
        ? (req.taskPhase as IncidentEventPhase)
        : 'recovery';
      const incident = runtime.incidentRecorder.openIncident({
        runId: req.runId,
        platform: 'android',
        connectionMode: req.connectionMode || 'unknown',
        module: phase,
        region,
        aiRecoveryEnabled: true,
        firstAnomalyCode: 'RECOVERY_TRIGGERED',
        firstAnomalyStep: req.taskPhase || 'recovery',
        lastConfirmedStep: req.taskPhase || 'unknown',
        targetGoalSummary: req.incidentSummary || 'Background recovery',
        progressAtInterrupt: req.taskPhase || 'unknown',
        observedDetail: req.incidentSummary || 'Background recovery triggered',
      });

      const grant = runtime.recoveryController.createRecoveryRunGrant({
        runId: req.runId,
        scope,
        connectionGeneration,
        displayId,
        gamePackage,
        providerId: req.provider.id,
        expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
      });
      const beginRes = runtime.recoveryController.beginFaultRecovery(grant.grantId);
      if (!beginRes.ok) {
        return makeErrorTerminal(
          req.sessionId,
          req.runId,
          req.incidentId ?? '',
          beginRes.reason ?? 'BEGIN_RECOVERY_FAILED',
          'Failed to acquire recovery grant',
        );
      }

      const session: ActiveHeadlessSession = {
        sessionId: req.sessionId,
        runId: req.runId,
        incidentId: req.incidentId || incident.incidentId,
        internalIncidentId: incident.incidentId,
        grantId: grant.grantId,
        scope,
        connectionGeneration,
        displayId,
        gamePackage,
        connectionMode: req.connectionMode || 'unknown',
        maxSteps,
        maxClicks,
        runtime,
        abortController: new AbortController(),
        state: 'running',
        cancelled: false,
        cancelReason: null,
        stepIndex: 0,
        opSeq: 0,
        clicksExecuted: 0,
        actionsExecuted: 0,
        toolCallsCount: 0,
        modelCallsCount: 0,
        assistantSummary: '',
        outcome: null,
        lastIssuedFrameId: null,
        latestHostFrame: initialFrame,
        approvedClickCapture: null,
        pendingHostCall: null,
        waiter: null,
        terminalResponse: null,
        events: [],
      };
      sessionRef = session;
      sessions.set(session.sessionId, session);

      registerHeadlessRecoveryTools(session);

      const grantedTools = Array.isArray(req.grantedTools)
        ? [...req.grantedTools]
        : [...DEFAULT_RECOVERY_TOOLS];

      appendEvent(session, 'session_started', {
        runId: session.runId,
        incidentId: session.incidentId,
        displayId: session.displayId,
        connectionMode: session.connectionMode,
        maxSteps,
        maxClicks,
        grantedTools,
      });

      const nextStepPromise = new Promise<string>((resolve) => {
        session.waiter = { resolve };
      });

      void runRecoveryPipeline(session, req, grantedTools);

      return nextStepPromise;
    },

    async resumeHostCall(sessionId: string, callId: string, resultJson: string): Promise<string> {
      const session = sessions.get(sessionId);
      if (!session) {
        return makeErrorTerminal(
          sessionId,
          '',
          '',
          'SESSION_NOT_FOUND',
          `Unknown headless Pi session "${sessionId}"`,
        );
      }

      // If session already finished or was cancelled, immediately return terminal state
      // without ever triggering new model calls or game clicks.
      if (session.terminalResponse || session.cancelled) {
        const terminal =
          session.terminalResponse ??
          finalizeSession(
            session,
            'cancelled',
            'cancelled',
            '',
            'AI_CANCELLED',
            session.cancelReason ?? 'cancelled',
          );
        return JSON.stringify(terminal);
      }

      const pending = session.pendingHostCall;
      if (!pending || pending.callId !== callId) {
        return makeErrorTerminal(
          session.sessionId,
          session.runId,
          session.incidentId,
          'CALL_ID_MISMATCH',
          pending
            ? `Expected pending callId "${pending.callId}", received "${callId}"`
            : `No pending host call for session "${sessionId}"`,
        );
      }

      let parsed: HostCallResultInput;
      try {
        parsed = JSON.parse(resultJson) as HostCallResultInput;
      } catch (err) {
        parsed = {
          ok: false,
          error: `INVALID_HOST_RESULT_JSON: ${err instanceof Error ? err.message : String(err)}`,
        };
      }

      session.pendingHostCall = null;
      session.state = 'running';
      appendEvent(session, 'host_call_resumed', {
        callId,
        kind: pending.kind,
        ok: Boolean(parsed?.ok),
        ...(parsed?.error ? { error: parsed.error } : {}),
      });

      const nextStepPromise = new Promise<string>((resolve) => {
        session.waiter = { resolve };
      });

      if (parsed && parsed.ok) {
        pending.resolve(parsed.data);
      } else {
        pending.reject(new Error(parsed?.error || 'HOST_CALL_FAILED'));
      }

      return nextStepPromise;
    },

    cancelSession(sessionId: string, reason: string): string {
      const session = sessions.get(sessionId);
      if (!session) {
        const resp: TerminalStepResponse = {
          status: 'cancelled',
          sessionId,
          runId: '',
          incidentId: '',
          outcome: 'cancelled',
          actionsExecuted: 0,
          toolCallsCount: 0,
          modelCallsCount: 0,
          assistantSummary: '',
          errorCode: 'SESSION_NOT_FOUND',
          errorMessage: reason || 'Session not found',
          events: [],
        };
        return JSON.stringify(resp);
      }

      if (session.terminalResponse) {
        return JSON.stringify(session.terminalResponse);
      }

      const cancelReason = reason?.trim() || 'cancelled_by_host';
      session.cancelled = true;
      session.cancelReason = cancelReason;

      // Immediately revoke SmartRecoveryController grant and abort Pi Agent loop
      try {
        session.runtime.recoveryController.revokeGrant(session.grantId);
      } catch {
        // Ignore
      }
      session.abortController.abort(cancelReason);

      // Clear and reject any pending host call so no late resume can proceed
      const pending = session.pendingHostCall;
      session.pendingHostCall = null;
      if (pending) {
        pending.reject(new Error(`AI_CANCELLED: ${cancelReason}`));
      }

      const terminal = finalizeSession(
        session,
        'cancelled',
        'cancelled',
        session.assistantSummary,
        'AI_CANCELLED',
        cancelReason,
      );
      return JSON.stringify(terminal);
    },

    getSessionState(sessionId: string): string {
      const session = sessions.get(sessionId);
      if (!session) {
        const resp: HeadlessSessionStateResponse = {
          found: false,
          sessionId,
          runId: '',
          incidentId: '',
          status: 'not_found',
          stepIndex: 0,
          pendingCallId: null,
          pendingCallKind: null,
          actionsExecuted: 0,
          toolCallsCount: 0,
          modelCallsCount: 0,
          outcome: null,
          assistantSummary: '',
          events: [],
        };
        return JSON.stringify(resp);
      }

      const resp: HeadlessSessionStateResponse = {
        found: true,
        sessionId: session.sessionId,
        runId: session.runId,
        incidentId: session.incidentId,
        status: session.state,
        stepIndex: session.stepIndex,
        pendingCallId: session.pendingHostCall?.callId ?? null,
        pendingCallKind: session.pendingHostCall?.kind ?? null,
        actionsExecuted: session.actionsExecuted,
        toolCallsCount: session.toolCallsCount,
        modelCallsCount: session.modelCallsCount,
        outcome: session.outcome,
        assistantSummary: session.assistantSummary,
        ...(session.errorCode ? { errorCode: session.errorCode } : {}),
        ...(session.errorMessage ? { errorMessage: session.errorMessage } : {}),
        events: session.events.map((e) => ({ ...e, detail: { ...e.detail } })),
      };
      return JSON.stringify(resp);
    },
  };
}

// Mount global bridge for androidx.javascriptengine JavaScriptIsolate
const bridge = createHeadlessPiBridge();
(globalThis as Record<string, unknown>).__FGAA_HEADLESS_PI__ = bridge;
