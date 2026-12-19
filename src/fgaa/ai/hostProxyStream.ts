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

export interface HostProxyChatPayload {
  requestId: string;
  providerId: string;
  model: string;
  messages: OpenAiWireMessage[];
  tools?: OpenAiWireTool[];
  temperature?: number;
  maxTokens?: number;
}

export interface HostProxyChatResponseWire {
  requestId: string;
  providerId: string;
  model: string;
  content: string;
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

function toWireMessages(
  systemText: string,
  conversation: Message[],
  allowImages: boolean,
): { messages: OpenAiWireMessage[]; hasImages: boolean } {
  const wire: OpenAiWireMessage[] = [];
  let hasImages = false;

  if (systemText.trim()) {
    wire.push({ role: 'system', content: systemText });
  }

  for (const msg of conversation) {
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
      const toolCalls: NonNullable<OpenAiWireMessage['tool_calls']> = [];
      for (const block of msg.content) {
        if (block.type === 'text') {
          textParts.push(block.text);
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
      wire.push({
        role: 'assistant',
        content: textParts.join(''),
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
            return '[image omitted in text tool result]';
          }
          return '';
        })
        .join('\n');
      wire.push({
        role: 'tool',
        tool_call_id: msg.toolCallId,
        name: encodeWireToolName(msg.toolName),
        content: text,
      });
    }
  }

  return { messages: wire, hasImages };
}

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

        let response: HostProxyChatResponseWire;
        try {
          response = await options.transport.chat(payload, streamOpts?.signal);
        } finally {
          streamOpts?.signal?.removeEventListener('abort', onAbort);
        }

        const contentBlocks: AssistantMessage['content'] = [];
        if (response.content) {
          contentBlocks.push({ type: 'text', text: response.content });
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

        stream.push({ type: 'start', partial: assistantMessage });
        contentBlocks.forEach((block, index) => {
          if (block.type === 'text') {
            stream.push({ type: 'text_start', contentIndex: index, partial: assistantMessage });
            stream.push({ type: 'text_delta', contentIndex: index, delta: block.text, partial: assistantMessage });
            stream.push({ type: 'text_end', contentIndex: index, content: block.text, partial: assistantMessage });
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
 * Production Tauri transport forwarding calls through `fgaa_ai_proxy_chat` / `fgaa_ai_proxy_cancel`.
 */
export function createTauriProxyTransport(
  invokeFn: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>,
): HostProxyTransport {
  return {
    chat: async (payload) => {
      return await invokeFn<HostProxyChatResponseWire>('fgaa_ai_proxy_chat', {
        request: payload,
      });
    },
    cancel: async (requestId) => {
      await invokeFn<boolean>('fgaa_ai_proxy_cancel', { requestId });
    },
  };
}

/**
 * Direct OpenAI-compatible HTTP transport for local/mock server testing (Node/Vitest).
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

  return {
    chat: async (payload, signal) => {
      const started = Date.now();
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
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
          stream: false,
        }),
      });
      const text = await response.text();
      const durationMs = Date.now() - started;
      if (!response.ok) {
        const redacted = params.apiKey ? text.split(params.apiKey).join('[REDACTED_API_KEY]') : text;
        const prefix =
          response.status === 401 || response.status === 403
            ? 'AI_AUTH_ERROR'
            : response.status === 429
              ? 'AI_RATE_LIMIT'
              : `AI_HTTP_${response.status}`;
        throw new Error(`${prefix} (${response.status}): ${redacted.slice(0, 200)}`);
      }
      const parsed = JSON.parse(text) as {
        model?: string;
        choices?: Array<{
          finish_reason?: string;
          message?: {
            content?: string | null;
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
        toolCalls,
        finishReason: choice.finish_reason ?? (toolCalls.length > 0 ? 'tool_calls' : 'stop'),
        usage: {
          promptTokens: parsed.usage?.prompt_tokens ?? 0,
          completionTokens: parsed.usage?.completion_tokens ?? 0,
          totalTokens: parsed.usage?.total_tokens ?? 0,
          known: usageKnown,
        },
        durationMs,
        statusCode: response.status,
      };
    },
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
