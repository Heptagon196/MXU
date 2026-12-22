import type { StreamFn } from '@earendil-works/pi-agent-core';
import {
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
  type Api,
  type AssistantMessage,
  type JsonObject,
  type Message,
  type Model,
  type SimpleStreamOptions,
  type Tool,
  type TranscriptContext,
} from '@earendil-works/pi-ai';
import type { AiProviderConfig, AiRequestAuditEntry } from './types';
import { tai } from './aiLocaleText';

export interface HostProxyChatPayload {
  requestId: string;
  providerId: string;
  model: string;
  messages: OpenAiWireMessage[];
  tools?: OpenAiWireTool[];
  temperature?: number;
  maxTokens?: number;
  stream?: boolean;
}

export interface HostProxyStreamChunk {
  requestId: string;
  kind?: 'stage' | 'text_delta' | 'reasoning_delta' | 'tool_call_delta' | 'done' | 'error';
  type?: 'stage' | 'text_delta' | 'reasoning_delta' | 'tool_call_delta' | 'done' | 'error';
  text?: string;
  stageLabel?: string;
  finishReason?: string;
  errorMessage?: string;
}

export interface HostProxyChatResponseWire {
  requestId: string;
  providerId: string;
  model: string;
  content: string;
  reasoningContent?: string | null;
  reasoning_content?: string | null;
  toolCalls: Array<{
    id: string;
    name: string;
    arguments: string;
  }>;
  finishReason: string;
  usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    known: boolean;
  };
  durationMs: number;
  statusCode: number;
}

export interface OpenAiWireMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }>;
  reasoning_content?: string;
  tool_call_id?: string;
  name?: string;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
}

export interface OpenAiWireTool {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface HostProxyTransport {
  chat: (
    payload: HostProxyChatPayload,
    signal?: AbortSignal,
  ) => Promise<HostProxyChatResponseWire>;
  chatStream?: (
    payload: HostProxyChatPayload,
    onChunk: (chunk: HostProxyStreamChunk) => void,
    signal?: AbortSignal,
  ) => Promise<HostProxyChatResponseWire>;
  cancel?: (requestId: string) => Promise<void>;
}

export interface RequestPrivacyPolicy {
  allowAccountSummary: boolean;
  allowImages: boolean;
  forbiddenSubstrings?: string[];
}

export interface HostStreamOptions {
  provider: AiProviderConfig;
  role: 'planner' | 'executor' | 'single';
  transport: HostProxyTransport;
  privacy: RequestPrivacyPolicy;
  onAudit?: (entry: AiRequestAuditEntry) => void;
  onRequestPreview?: (payload: HostProxyChatPayload) => void;
}

export function estimateTokensRough(text: string): number {
  if (!text) return 0;
  // Approximate CJK + Latin mixed token count
  let cjk = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) > 0x2e80) cjk += 1;
  }
  const nonCjk = text.length - cjk;
  return Math.ceil(cjk * 1.1 + nonCjk / 4);
}

/**
 * Extract active tool declarations from normalized pi-agent-core transcript system messages.
 */
function extractSystemAndTools(context: TranscriptContext): {
  systemText: string;
  tools: Tool[];
  conversation: Message[];
} {
  const systemText = getCurrentSystemPrompt(context.messages);
  const tools = getCurrentTools(context.messages);
  const conversation = context.messages.filter((msg) => msg.role !== 'system');
  return {
    systemText,
    tools,
    conversation,
  };
}

const OPENAI_TOOL_NAME_RE = /^[a-zA-Z0-9_-]+$/;

/**
 * OpenAI-compatible APIs (OpenAI, DeepSeek, etc.) reject dots in tool function names
 * and enforce `^[a-zA-Z0-9_-]+$`. Encode internal dotted names (e.g. `skills.find`) to
 * wire-safe names (`skills__find`) on outbound requests and decode back on tool calls.
 */
export function encodeWireToolName(internalName: string): string {
  if (OPENAI_TOOL_NAME_RE.test(internalName)) return internalName;
  return internalName.replace(/[^a-zA-Z0-9_-]/g, '__');
}

export function buildWireMessages(
  systemText: string,
  conversation: Message[],
  allowImages: boolean,
): { messages: OpenAiWireMessage[]; hasImages: boolean } {
  const wire: OpenAiWireMessage[] = [];
  let hasImages = false;
  const pendingToolImages: Array<{ toolName: string; mimeType: string; data: string }> = [];

  const flushPendingToolImages = () => {
    if (pendingToolImages.length === 0) return;
    const parts: Array<
      { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }
    > = [];
    for (const img of pendingToolImages) {
      parts.push({
        type: 'text',
        text: `[Tool screenshot attachment from ${img.toolName}]`,
      });
      parts.push({
        type: 'image_url',
        image_url: { url: `data:${img.mimeType};base64,${img.data}` },
      });
    }
    wire.push({ role: 'user', content: parts });
    pendingToolImages.length = 0;
  };

  if (systemText.trim()) {
    wire.push({ role: 'system', content: systemText });
  }

  for (const msg of conversation) {
    if (msg.role !== 'toolResult') {
      flushPendingToolImages();
    }
    if (msg.role === 'user') {
      if (typeof msg.content === 'string') {
        wire.push({ role: 'user', content: msg.content });
      } else if (Array.isArray(msg.content)) {
        const parts: Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }> = [];
        for (const block of msg.content) {
          if (block.type === 'text') {
            parts.push({ type: 'text', text: block.text });
          } else if (block.type === 'image') {
            if (!allowImages) {
              throw new Error('PRIVACY_BLOCKED: Image upload is not permitted for this session/provider');
            }
            hasImages = true;
            parts.push({
              type: 'image_url',
              image_url: { url: `data:${block.mimeType};base64,${block.data}` },
            });
          }
        }
        wire.push({ role: 'user', content: parts.length === 1 && parts[0].type === 'text' ? parts[0].text : parts });
      }
    } else if (msg.role === 'assistant') {
      const textParts: string[] = [];
      const thinkingParts: string[] = [];
      const toolCalls: NonNullable<OpenAiWireMessage['tool_calls']> = [];
      for (const block of msg.content) {
        if (block.type === 'text') {
          textParts.push(block.text);
        } else if (block.type === 'thinking' && block.thinking) {
          thinkingParts.push(block.thinking);
        } else if (block.type === 'toolCall') {
          toolCalls.push({
            id: block.id,
            type: 'function',
            function: {
              name: encodeWireToolName(block.name),
              arguments: JSON.stringify(block.arguments ?? {}),
            },
          });
        }
      }
      const reasoningFallback =
        typeof (msg as { reasoningContent?: unknown }).reasoningContent === 'string'
          ? (msg as { reasoningContent?: string }).reasoningContent
          : undefined;
      const reasoningContent = thinkingParts.join('') || reasoningFallback || undefined;
      wire.push({
        role: 'assistant',
        content: textParts.join(''),
        ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      });
    } else if (msg.role === 'toolResult') {
      const text = msg.content
        .map((c) => {
          if (c.type === 'text') return c.text;
          if (c.type === 'image') {
            if (!allowImages) {
              throw new Error('PRIVACY_BLOCKED: Tool result image upload is not permitted');
            }
            hasImages = true;
            pendingToolImages.push({
              toolName: msg.toolName,
              mimeType: c.mimeType,
              data: c.data,
            });
            return `[Image attachment from ${msg.toolName} attached in following user message]`;
          }
          return '';
        })
        .filter(Boolean)
        .join('\n');
      wire.push({
        role: 'tool',
        tool_call_id: msg.toolCallId,
        name: encodeWireToolName(msg.toolName),
        content: text,
      });
    }
  }

  flushPendingToolImages();
  return { messages: wire, hasImages };
}

const toWireMessages = buildWireMessages;

function assertPrivacyCompliance(
  payload: HostProxyChatPayload,
  policy: RequestPrivacyPolicy,
): { includedAccountSummary: boolean } {
  const serialized = JSON.stringify(payload);
  const includedAccountSummary = serialized.includes('"accountSummary"') || serialized.includes('AccountSnapshot');
  if (!policy.allowAccountSummary && serialized.includes('UNAUTHORIZED_INVENTORY_LEAK')) {
    throw new Error('PRIVACY_BLOCKED: Unauthorized account inventory detected in outbound model payload');
  }
  for (const forbidden of policy.forbiddenSubstrings ?? []) {
    if (forbidden && forbidden.length >= 4 && serialized.includes(forbidden)) {
      throw new Error('PRIVACY_BLOCKED: Sensitive credential or account identifier blocked before outbound send');
    }
  }
  return { includedAccountSummary };
}

function makeErrorAssistantMessage(
  model: Model<Api>,
  stopReason: 'error' | 'aborted',
  errorMessage: string,
): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    errorMessage,
    timestamp: Date.now(),
  };
}

let reqSeq = 0;

/**
 * Creates a Pi `StreamFn` backed by the FGAA host proxy transport.
 * API keys stay inside the host (Rust credential store or test server) and never enter WebView state.
 */
export function createHostProxyStreamFn(options: HostStreamOptions): StreamFn {
  return (model: Model<Api>, context: TranscriptContext, streamOpts?: SimpleStreamOptions) => {
    const stream = createAssistantMessageEventStream();
    const requestId = `aireq_${++reqSeq}_${Date.now()}`;
    const startedAt = Date.now();

    void (async () => {
      try {
        if (streamOpts?.signal?.aborted) {
          const abortedMsg = makeErrorAssistantMessage(model, 'aborted', 'AI_CANCELLED');
          stream.push({ type: 'error', reason: 'aborted', error: abortedMsg });
          stream.end(abortedMsg);
          return;
        }

        const { systemText, tools, conversation } = extractSystemAndTools(context);
        const { messages, hasImages } = toWireMessages(
          systemText,
          conversation,
          options.privacy.allowImages,
        );

        const wireToInternalName = new Map<string, string>();
        for (const tool of tools) {
          wireToInternalName.set(encodeWireToolName(tool.name), tool.name);
        }

        const wireTools: OpenAiWireTool[] | undefined =
          tools.length > 0 && options.provider.supportsTools !== false
            ? tools.map((tool) => ({
                type: 'function',
                function: {
                  name: encodeWireToolName(tool.name),
                  description: tool.description,
                  parameters: (tool.parameters as Record<string, unknown>) ?? {
                    type: 'object',
                    properties: {},
                  },
                },
              }))
            : undefined;

        const payload: HostProxyChatPayload = {
          requestId,
          providerId: options.provider.id,
          model: model.id,
          messages,
          ...(wireTools ? { tools: wireTools } : {}),
          temperature: streamOpts?.temperature,
          maxTokens: streamOpts?.maxTokens,
        };

        const { includedAccountSummary } = assertPrivacyCompliance(payload, options.privacy);
        options.onRequestPreview?.(payload);

        const estimatedInputTokens = estimateTokensRough(JSON.stringify(payload));
        const onAbort = () => {
          void options.transport.cancel?.(requestId);
        };
        streamOpts?.signal?.addEventListener('abort', onAbort, { once: true });

        const partialMessage: AssistantMessage = {
          role: 'assistant',
          content: [],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: 'stop',
          timestamp: Date.now(),
        };

        let streamedStarted = false;
        let streamedThinkingIndex = -1;
        let streamedTextIndex = -1;
        let streamedReasoningAccum = '';
        let streamedTextAccum = '';

        const emitIncrementalChunk = (chunk: HostProxyStreamChunk) => {
          if (streamOpts?.signal?.aborted) return;
          const chunkKind = chunk.kind ?? chunk.type;
          if (chunkKind === 'reasoning_delta' && chunk.text) {
            if (!streamedStarted) {
              streamedStarted = true;
              stream.push({ type: 'start', partial: partialMessage });
            }
            if (streamedThinkingIndex < 0) {
              streamedThinkingIndex = partialMessage.content.length;
              partialMessage.content.push({ type: 'thinking', thinking: '' });
              stream.push({
                type: 'thinking_start',
                contentIndex: streamedThinkingIndex,
                partial: partialMessage,
              });
            }
            streamedReasoningAccum += chunk.text;
            const thinkingBlock = partialMessage.content[streamedThinkingIndex];
            if (thinkingBlock && thinkingBlock.type === 'thinking') {
              thinkingBlock.thinking = streamedReasoningAccum;
            }
            stream.push({
              type: 'thinking_delta',
              contentIndex: streamedThinkingIndex,
              delta: chunk.text,
              partial: partialMessage,
            });
          } else if (chunkKind === 'text_delta' && chunk.text) {
            if (!streamedStarted) {
              streamedStarted = true;
              stream.push({ type: 'start', partial: partialMessage });
            }
            if (streamedTextIndex < 0) {
              streamedTextIndex = partialMessage.content.length;
              partialMessage.content.push({ type: 'text', text: '' });
              stream.push({
                type: 'text_start',
                contentIndex: streamedTextIndex,
                partial: partialMessage,
              });
            }
            streamedTextAccum += chunk.text;
            const textBlock = partialMessage.content[streamedTextIndex];
            if (textBlock && textBlock.type === 'text') {
              textBlock.text = streamedTextAccum;
            }
            stream.push({
              type: 'text_delta',
              contentIndex: streamedTextIndex,
              delta: chunk.text,
              partial: partialMessage,
            });
          }
        };

        let response: HostProxyChatResponseWire;
        try {
          if (options.transport.chatStream) {
            response = await options.transport.chatStream(
              { ...payload, stream: true },
              emitIncrementalChunk,
              streamOpts?.signal,
            );
          } else {
            response = await options.transport.chat(payload, streamOpts?.signal);
          }
        } finally {
          streamOpts?.signal?.removeEventListener('abort', onAbort);
        }

        const contentBlocks: AssistantMessage['content'] = [];
        const finalReasoningContent =
          response.reasoningContent ?? response.reasoning_content ?? streamedReasoningAccum;
        const finalTextContent = response.content || streamedTextAccum;
        if (finalReasoningContent) {
          contentBlocks.push({ type: 'thinking', thinking: finalReasoningContent });
        }
        if (finalTextContent) {
          contentBlocks.push({ type: 'text', text: finalTextContent });
        }
        for (const tc of response.toolCalls) {
          let parsedArgs: JsonObject = {};
          try {
            const raw = JSON.parse(tc.arguments || '{}');
            if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
              parsedArgs = raw as JsonObject;
            }
          } catch {
            parsedArgs = { __rawArguments: tc.arguments };
          }
          contentBlocks.push({
            type: 'toolCall',
            id: tc.id,
            name: wireToInternalName.get(tc.name) ?? tc.name,
            arguments: parsedArgs,
          });
        }

        const stopReason: AssistantMessage['stopReason'] =
          response.toolCalls.length > 0 ? 'toolUse' : 'stop';

        const assistantMessage: AssistantMessage = {
          role: 'assistant',
          content: contentBlocks,
          api: model.api,
          provider: model.provider,
          model: response.model || model.id,
          usage: {
            input: response.usage.known ? response.usage.promptTokens : 0,
            output: response.usage.known ? response.usage.completionTokens : 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: response.usage.known ? response.usage.totalTokens : 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason,
          timestamp: Date.now(),
        };

        options.onAudit?.({
          requestId,
          providerId: options.provider.id,
          model: assistantMessage.model,
          role: options.role,
          timestamp: new Date().toISOString(),
          messageCount: messages.length,
          toolNames: wireTools ? tools.map((t) => t.name) : [],
          includedAccountSummary,
          includedImages: hasImages,
          estimatedInputTokens,
          promptTokens: response.usage.known ? response.usage.promptTokens : null,
          completionTokens: response.usage.known ? response.usage.completionTokens : null,
          durationMs: response.durationMs || Date.now() - startedAt,
          status: 'ok',
        });

        if (!streamedStarted) {
          stream.push({ type: 'start', partial: assistantMessage });
        }
        contentBlocks.forEach((block, index) => {
          if (block.type === 'thinking') {
            if (streamedThinkingIndex >= 0 && index === streamedThinkingIndex) {
              if (
                block.thinking.length > streamedReasoningAccum.length &&
                block.thinking.startsWith(streamedReasoningAccum)
              ) {
                const tail = block.thinking.slice(streamedReasoningAccum.length);
                stream.push({
                  type: 'thinking_delta',
                  contentIndex: index,
                  delta: tail,
                  partial: assistantMessage,
                });
              }
              stream.push({
                type: 'thinking_end',
                contentIndex: index,
                content: block.thinking,
                partial: assistantMessage,
              });
            } else {
              stream.push({ type: 'thinking_start', contentIndex: index, partial: assistantMessage });
              stream.push({
                type: 'thinking_delta',
                contentIndex: index,
                delta: block.thinking,
                partial: assistantMessage,
              });
              stream.push({
                type: 'thinking_end',
                contentIndex: index,
                content: block.thinking,
                partial: assistantMessage,
              });
            }
          } else if (block.type === 'text') {
            if (streamedTextIndex >= 0 && index === streamedTextIndex) {
              if (block.text.length > streamedTextAccum.length && block.text.startsWith(streamedTextAccum)) {
                const tail = block.text.slice(streamedTextAccum.length);
                stream.push({ type: 'text_delta', contentIndex: index, delta: tail, partial: assistantMessage });
              }
              stream.push({ type: 'text_end', contentIndex: index, content: block.text, partial: assistantMessage });
            } else {
              stream.push({ type: 'text_start', contentIndex: index, partial: assistantMessage });
              stream.push({ type: 'text_delta', contentIndex: index, delta: block.text, partial: assistantMessage });
              stream.push({ type: 'text_end', contentIndex: index, content: block.text, partial: assistantMessage });
            }
          } else if (block.type === 'toolCall') {
            stream.push({ type: 'toolcall_start', contentIndex: index, partial: assistantMessage });
            stream.push({
              type: 'toolcall_delta',
              contentIndex: index,
              delta: JSON.stringify(block.arguments),
              partial: assistantMessage,
            });
            stream.push({ type: 'toolcall_end', contentIndex: index, toolCall: block, partial: assistantMessage });
          }
        });
        stream.push({
          type: 'done',
          reason: stopReason,
          message: assistantMessage,
        });
        stream.end(assistantMessage);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const isAborted =
          streamOpts?.signal?.aborted || message.includes('AI_CANCELLED') || message.includes('AbortError');
        const stopReason = isAborted ? 'aborted' : 'error';
        const errorMsg = makeErrorAssistantMessage(model, stopReason, message);

        options.onAudit?.({
          requestId,
          providerId: options.provider.id,
          model: model.id,
          role: options.role,
          timestamp: new Date().toISOString(),
          messageCount: context.messages.length,
          toolNames: [],
          includedAccountSummary: false,
          includedImages: false,
          estimatedInputTokens: 0,
          promptTokens: null,
          completionTokens: null,
          durationMs: Date.now() - startedAt,
          status: isAborted ? 'cancelled' : 'error',
          errorMessage: message,
        });

        stream.push({ type: 'error', reason: stopReason, error: errorMsg });
        stream.end(errorMsg);
      }
    })();

    return stream;
  };
}

/**
 * Production Tauri transport forwarding calls through `fgaa_ai_proxy_chat_stream` /
 * `fgaa_ai_proxy_chat` / `fgaa_ai_proxy_cancel`.
 */
export function createTauriProxyTransport(
  invokeFn: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>,
  listenFn?: <T>(event: string, handler: (event: { payload: T }) => void) => Promise<() => void>,
): HostProxyTransport {
  return {
    chat: async (payload) => {
      return await invokeFn<HostProxyChatResponseWire>('fgaa_ai_proxy_chat', {
        request: { ...payload, stream: false },
      });
    },
    chatStream: async (payload, onChunk, signal) => {
      let unlisten: (() => void) | null = null;
      const listener =
        listenFn ??
        (async <T>(event: string, handler: (e: { payload: T }) => void) => {
          const { listen } = await import('@tauri-apps/api/event');
          return listen<T>(event, handler);
        });
      try {
        unlisten = await listener<HostProxyStreamChunk>('fgaa:ai:stream', (event) => {
          if (signal?.aborted) return;
          if (event.payload?.requestId === payload.requestId) {
            onChunk(event.payload);
          }
        });
        return await invokeFn<HostProxyChatResponseWire>('fgaa_ai_proxy_chat_stream', {
          request: { ...payload, stream: true },
        });
      } finally {
        unlisten?.();
      }
    },
    cancel: async (requestId) => {
      await invokeFn<boolean>('fgaa_ai_proxy_cancel', { requestId });
    },
  };
}

function parseFullOpenAiResponse(
  payload: HostProxyChatPayload,
  text: string,
  statusCode: number,
  durationMs: number,
): HostProxyChatResponseWire {
  const parsed = JSON.parse(text) as {
    model?: string;
    choices?: Array<{
      finish_reason?: string;
      message?: {
        content?: string | null;
        reasoning_content?: string | null;
        tool_calls?: Array<{
          id?: string;
          function?: { name?: string; arguments?: string };
        }>;
      };
    }>;
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      total_tokens?: number;
    };
  };
  const choice = parsed.choices?.[0];
  if (!choice?.message) {
    throw new Error('AI_PARSE_ERROR: Missing choices[0].message');
  }
  const toolCalls = (choice.message.tool_calls ?? [])
    .filter((tc) => tc.function?.name)
    .map((tc, idx) => ({
      id: tc.id ?? `call_${idx}`,
      name: tc.function!.name!,
      arguments: tc.function!.arguments ?? '{}',
    }));
  const usageKnown = Boolean(parsed.usage && typeof parsed.usage === 'object');
  return {
    requestId: payload.requestId,
    providerId: payload.providerId,
    model: parsed.model ?? payload.model,
    content: choice.message.content ?? '',
    ...(choice.message.reasoning_content
      ? { reasoningContent: choice.message.reasoning_content }
      : {}),
    toolCalls,
    finishReason: choice.finish_reason ?? (toolCalls.length > 0 ? 'tool_calls' : 'stop'),
    usage: {
      promptTokens: parsed.usage?.prompt_tokens ?? 0,
      completionTokens: parsed.usage?.completion_tokens ?? 0,
      totalTokens: parsed.usage?.total_tokens ?? 0,
      known: usageKnown,
    },
    durationMs,
    statusCode,
  };
}

/**
 * Direct OpenAI-compatible HTTP transport for local/mock server testing (Node/Vitest).
 * Supports both true SSE streaming (`text/event-stream`) and automatic non-streaming JSON fallback.
 */
export function createOpenAiHttpTransport(params: {
  baseUrl: string;
  apiKey?: string;
  fetchImpl?: typeof fetch;
}): HostProxyTransport {
  const fetcher = params.fetchImpl ?? fetch;
  const cleanBase = params.baseUrl.replace(/\/+$/, '');
  const endpoint = cleanBase.endsWith('/chat/completions')
    ? cleanBase
    : cleanBase.endsWith('/v1')
      ? `${cleanBase}/chat/completions`
      : `${cleanBase}/v1/chat/completions`;

  const doRequest = async (
    payload: HostProxyChatPayload,
    wantStream: boolean,
    onChunk?: (chunk: HostProxyStreamChunk) => void,
    signal?: AbortSignal,
  ): Promise<HostProxyChatResponseWire> => {
    const started = Date.now();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(wantStream ? { Accept: 'text/event-stream' } : {}),
    };
    if (params.apiKey) {
      headers.Authorization = `Bearer ${params.apiKey}`;
    }
    const response = await fetcher(endpoint, {
      method: 'POST',
      headers,
      signal,
      body: JSON.stringify({
        model: payload.model,
        messages: payload.messages,
        ...(payload.tools ? { tools: payload.tools } : {}),
        ...(payload.temperature !== undefined ? { temperature: payload.temperature } : {}),
        ...(payload.maxTokens !== undefined ? { max_tokens: payload.maxTokens } : {}),
        stream: wantStream,
      }),
    });

    if (!response.ok) {
      const text = await response.text();
      const redacted = params.apiKey ? text.split(params.apiKey).join('[REDACTED_API_KEY]') : text;
      const prefix =
        response.status === 401 || response.status === 403
          ? 'AI_AUTH_ERROR'
          : response.status === 429
            ? 'AI_RATE_LIMIT'
            : `AI_HTTP_${response.status}`;
      throw new Error(`${prefix} (${response.status}): ${redacted.slice(0, 200)}`);
    }

    const ct = (response.headers.get('content-type') ?? '').toLowerCase();
    if (!wantStream || !ct.includes('text/event-stream') || !response.body) {
      onChunk?.({
        requestId: payload.requestId,
        kind: 'stage',
        stageLabel: tai('ai.rt.stream.fullReplyReceived', '模型已返回完整回复'),
      });
      const text = await response.text();
      return parseFullOpenAiResponse(payload, text, response.status, Date.now() - started);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let accContent = '';
    let accReasoning = '';
    let accModel = payload.model;
    let finishReason: string | undefined;
    let usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0, known: false };
    const toolAcc = new Map<number, { id: string; name: string; arguments: string }>();

    try {
      while (true) {
        if (signal?.aborted) {
          await reader.cancel().catch(() => {});
          throw new DOMException('AI_CANCELLED', 'AbortError');
        }
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let nlIdx = buffer.indexOf('\n');
        while (nlIdx >= 0) {
          const rawLine = buffer.slice(0, nlIdx).replace(/\r$/, '');
          buffer = buffer.slice(nlIdx + 1);
          nlIdx = buffer.indexOf('\n');

          const trimmed = rawLine.trim();
          if (!trimmed || trimmed.startsWith(':')) continue;
          if (!trimmed.startsWith('data:')) continue;
          const dataStr = trimmed.slice(5).trim();
          if (dataStr === '[DONE]') break;
          let parsed: {
            model?: string;
            usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
            choices?: Array<{
              finish_reason?: string | null;
              delta?: {
                content?: string | null;
                reasoning_content?: string | null;
                tool_calls?: Array<{
                  index?: number;
                  id?: string;
                  function?: { name?: string; arguments?: string };
                }>;
              };
            }>;
          };
          try {
            parsed = JSON.parse(dataStr);
          } catch {
            continue;
          }
          if (parsed.model) accModel = parsed.model;
          if (parsed.usage) {
            usage = {
              promptTokens: parsed.usage.prompt_tokens ?? 0,
              completionTokens: parsed.usage.completion_tokens ?? 0,
              totalTokens: parsed.usage.total_tokens ?? 0,
              known: true,
            };
          }
          const choice = parsed.choices?.[0];
          if (choice?.finish_reason) finishReason = choice.finish_reason;
          const delta = choice?.delta;
          if (delta?.reasoning_content) {
            if (signal?.aborted) break;
            accReasoning += delta.reasoning_content;
            onChunk?.({
              requestId: payload.requestId,
              kind: 'reasoning_delta',
              text: delta.reasoning_content,
            });
          }
          if (delta?.content) {
            if (signal?.aborted) break;
            accContent += delta.content;
            onChunk?.({
              requestId: payload.requestId,
              kind: 'text_delta',
              text: delta.content,
            });
          }
          if (Array.isArray(delta?.tool_calls)) {
            for (const tc of delta.tool_calls) {
              const idx = tc.index ?? 0;
              const entry = toolAcc.get(idx) ?? { id: `call_${idx}`, name: '', arguments: '' };
              if (tc.id) entry.id = tc.id;
              if (tc.function?.name) entry.name += tc.function.name;
              if (tc.function?.arguments) entry.arguments += tc.function.arguments;
              toolAcc.set(idx, entry);
            }
          }
        }
      }
    } finally {
      reader.releaseLock();
    }

    const toolCalls = [...toolAcc.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, v]) => ({ id: v.id, name: v.name, arguments: v.arguments || '{}' }))
      .filter((tc) => tc.name.length > 0);
    const finalFinish = finishReason ?? (toolCalls.length > 0 ? 'tool_calls' : 'stop');
    onChunk?.({ requestId: payload.requestId, kind: 'done', finishReason: finalFinish });
    return {
      requestId: payload.requestId,
      providerId: payload.providerId,
      model: accModel,
      content: accContent,
      ...(accReasoning ? { reasoningContent: accReasoning } : {}),
      toolCalls,
      finishReason: finalFinish,
      usage,
      durationMs: Date.now() - started,
      statusCode: response.status,
    };
  };

  return {
    chat: (payload, signal) => doRequest(payload, false, undefined, signal),
    chatStream: (payload, onChunk, signal) => doRequest(payload, true, onChunk, signal),
  };
}

export function buildPiModel(providerId: string, modelId: string, baseUrl: string): Model<Api> {
  return {
    id: modelId,
    name: modelId,
    api: 'openai-completions',
    provider: providerId,
    baseUrl,
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 4096,
  };
}
