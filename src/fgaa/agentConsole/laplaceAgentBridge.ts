/**
 * WebView Laplace Simulation Fallback Bridge for P4-7d (`POST /agent/api/v1/simulate`).
 *
 * When the Rust host cannot run a local headless Node Laplace worker (e.g. Android or Node-less
 * desktop), it emits `fgaa-agent-sim-request` to the WebView. This bridge executes `runBatch` on
 * the existing headless Dart-JS `LaplaceWorkerClient` with a bounded timeout and returns the
 * result via `agentConsoleBridge.replySimulation` (`fgaa_agent_console_sim_reply`).
 */

import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { isTauri } from '@/utils/paths';
import { getLaplaceWorkerClient } from '../laplace/laplaceWorkerClient';
import type { BatchScenario, BattleInputBundle, RunBatchResult } from '../laplace/types';
import { agentConsoleBridge } from './agentConsoleBridge';
import type { AgentSimReplyPayload, AgentSimRequestEvent } from './types';

export const AGENT_SIM_REQUEST_EVENT = 'fgaa-agent-sim-request';
const DEFAULT_SIM_TIMEOUT_MS = 30_000;
const MIN_SIM_TIMEOUT_MS = 1_000;
const MAX_SIM_TIMEOUT_MS = 120_000;

export interface LaplaceSimBridgeDeps {
  runBatch: (
    payload: {
      bundle: BattleInputBundle;
      irPlan: Record<string, unknown>;
      scenarios: BatchScenario[];
    },
    signal: AbortSignal,
  ) => Promise<RunBatchResult>;
  reply: (payload: AgentSimReplyPayload) => Promise<boolean | void>;
}

function clampTimeout(raw?: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_SIM_TIMEOUT_MS;
  return Math.max(MIN_SIM_TIMEOUT_MS, Math.min(MAX_SIM_TIMEOUT_MS, Math.round(raw)));
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Pure handler for one incoming `fgaa-agent-sim-request` event (unit-testable without Tauri).
 */
export async function handleAgentSimRequest(
  rawPayload: unknown,
  deps?: Partial<LaplaceSimBridgeDeps>,
): Promise<AgentSimReplyPayload> {
  const replyFn = deps?.reply ?? ((p) => agentConsoleBridge.replySimulation(p));

  if (!isRecord(rawPayload) || typeof rawPayload.requestId !== 'string' || !rawPayload.requestId.trim()) {
    const invalidReply: AgentSimReplyPayload = {
      requestId: isRecord(rawPayload) && typeof rawPayload.requestId === 'string' ? rawPayload.requestId : '',
      ok: false,
      result: null,
      error: 'INVALID_SIM_REQUEST: missing requestId',
    };
    if (invalidReply.requestId) {
      await replyFn(invalidReply).catch(() => {});
    }
    return invalidReply;
  }

  const req = rawPayload as unknown as AgentSimRequestEvent;
  const inner = isRecord(req.payload) ? req.payload : (rawPayload as Record<string, unknown>);
  const simBody = isRecord(inner.opPayload) ? inner.opPayload : inner;
  const bundle = simBody.bundle;
  const irPlan = simBody.irPlan;
  const scenarios = simBody.scenarios;
  const rawTimeout =
    typeof simBody.timeoutMs === 'number'
      ? simBody.timeoutMs
      : typeof inner.timeoutMs === 'number'
        ? inner.timeoutMs
        : req.timeoutMs;

  if (!isRecord(bundle) || !isRecord(irPlan) || !Array.isArray(scenarios)) {
    const badReply: AgentSimReplyPayload = {
      requestId: req.requestId,
      ok: false,
      result: null,
      error: 'INVALID_SIM_REQUEST: bundle, irPlan, and scenarios are required',
    };
    await replyFn(badReply).catch(() => {});
    return badReply;
  }

  const runBatchFn =
    deps?.runBatch ??
    ((payload, signal) => getLaplaceWorkerClient().runBatch(payload, signal));

  const timeoutMs = clampTimeout(rawTimeout);
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  let replyPayload: AgentSimReplyPayload;
  try {
    const result = await runBatchFn(
      {
        bundle: bundle as unknown as BattleInputBundle,
        irPlan,
        scenarios: scenarios as unknown as BatchScenario[],
      },
      controller.signal,
    );
    replyPayload = {
      requestId: req.requestId,
      ok: true,
      result: result as unknown as Record<string, unknown>,
      error: null,
    };
  } catch (err) {
    const message = timedOut
      ? `SIMULATOR_TIMEOUT: Laplace worker timed out after ${timeoutMs}ms`
      : err instanceof Error
        ? err.message
        : String(err);
    replyPayload = {
      requestId: req.requestId,
      ok: false,
      result: null,
      error: message,
    };
  } finally {
    clearTimeout(timer);
  }

  await replyFn(replyPayload).catch(() => {});
  return replyPayload;
}

/**
 * Mounts the Tauri event listener for `fgaa-agent-sim-request`.
 * Safe no-op in browser/non-Tauri environments.
 */
export async function startLaplaceAgentBridge(
  deps?: Partial<LaplaceSimBridgeDeps>,
): Promise<UnlistenFn> {
  if (!isTauri()) {
    return () => {};
  }
  return listen<AgentSimRequestEvent>(AGENT_SIM_REQUEST_EVENT, (event) => {
    void handleAgentSimRequest(event.payload, deps);
  });
}
