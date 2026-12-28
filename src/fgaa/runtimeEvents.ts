export type RunStatus = 'running' | 'paused' | 'completed' | 'stopped' | 'attention' | 'failed';
export interface RuntimeEvent {
  protocol: 1;
  event:
    | 'started'
    | 'finished'
    | 'notify'
    | 'log'
    | 'highlight'
    | 'runState'
    | 'runOptions'
    | 'commandReceipt'
    | 'patchState'
    | 'betweenRunsBoundary'
    | 'battleProgress'
    | 'battleTraceSummary'
    | 'modalBlocked'
    | 'watchdogStall'
    | 'deviceHealth'
    | 'accountResources'
    | 'resourceConsumption';
  runId: string;
  nativeTaskId: number;
  sequence: number;
  time: string;
  launchId?: string;
  payload: Record<string, unknown>;
}
export interface RuntimeRun {
  highlights?: RuntimeHighlight[];
  runId: string;
  taskId: string | null;
  mode: string | null;
  nativeTaskId: number;
  sequence: number;
  status: RunStatus;
  stopAfterRun?: boolean;
  lastBoundarySeq?: number;
  lastPatchState?: {
    patchId: string;
    state: string;
    runConfigRevision?: number;
    reason?: string;
  };
  reason?: string;
  details?: Record<string, unknown>;
  messages: RuntimeEvent[];
  incomplete: boolean;
}
export interface RuntimeHighlight {
  sequence: number;
  x: number; y: number; width: number; height: number;
  color: 'Error' | 'Success' | 'Warning' | 'Info';
  expiresAt: number;
}
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const ALLOWED_RUNTIME_EVENTS = new Set([
  'started',
  'finished',
  'notify',
  'log',
  'highlight',
  'runState',
  'runOptions',
  'commandReceipt',
  'patchState',
  'betweenRunsBoundary',
  'battleProgress',
  'battleTraceSummary',
  'modalBlocked',
  'watchdogStall',
  'deviceHealth',
  'accountResources',
  'resourceConsumption',
]);

/** Agent output batches may contain multiple JSON records mixed with ordinary stderr. */
export function parseRuntimeEvent(line: string): RuntimeEvent | null {
  if (line.length > 131072) return null;
  try {
    const value: unknown = JSON.parse(line);
    if (
      !object(value) ||
      value.protocol !== 1 ||
      !ALLOWED_RUNTIME_EVENTS.has(String(value.event)) ||
      typeof value.runId !== 'string' ||
      !/^[\da-f-]{36}$/i.test(value.runId) ||
      !Number.isSafeInteger(value.nativeTaskId) ||
      !Number.isSafeInteger(value.sequence) ||
      (value.sequence as number) < 1 ||
      typeof value.time !== 'string' ||
      !Number.isFinite(Date.parse(value.time)) ||
      (value.launchId !== undefined &&
        value.launchId !== null &&
        (typeof value.launchId !== 'string' || value.launchId.length > 128)) ||
      !object(value.payload)
    )
      return null;
    if (
      value.event === 'started' &&
      (value.sequence !== 1 ||
        ![value.payload.taskId, value.payload.mode].every(
          (v) => v === null || (typeof v === 'string' && v.length <= 80),
        ))
    )
      return null;
    if (
      value.event === 'finished' &&
      (!['completed', 'stopped', 'attention', 'failed'].includes(String(value.payload.status)) ||
        typeof value.payload.reason !== 'string' ||
        value.payload.reason.length > 128 ||
        !object(value.payload.details))
    )
      return null;
    if (value.event === 'runState' && !['paused', 'running'].includes(String(value.payload.state))) return null;
    if (value.event === 'runOptions' && typeof value.payload.stopAfterRun !== 'boolean') return null;
    if (
      value.event === 'commandReceipt' &&
      (typeof value.payload.commandId !== 'string' || typeof value.payload.status !== 'string')
    )
      return null;
    if (
      value.event === 'patchState' &&
      (typeof value.payload.patchId !== 'string' || typeof value.payload.state !== 'string')
    )
      return null;
    if (
      value.event === 'betweenRunsBoundary' &&
      (!Number.isSafeInteger(value.payload.boundarySeq) || typeof value.payload.phase !== 'string')
    )
      return null;
    if (
      value.event === 'battleTraceSummary' &&
      ((value.payload.runIndex !== undefined && !Number.isSafeInteger(value.payload.runIndex)) ||
        (value.payload.outcome !== undefined && typeof value.payload.outcome !== 'string'))
    )
      return null;
    if (
      value.event === 'modalBlocked' &&
      (typeof value.payload.modalType !== 'string' ||
        (value.payload.buttons !== undefined && !Array.isArray(value.payload.buttons)))
    )
      return null;
    if (
      value.event === 'watchdogStall' &&
      value.payload.stallSeconds !== undefined &&
      (typeof value.payload.stallSeconds !== 'number' ||
        !Number.isFinite(value.payload.stallSeconds) ||
        value.payload.stallSeconds < 0)
    )
      return null;
    const payloadObj = value.payload;
    if (
      value.event === 'resourceConsumption' &&
      !(['refills', 'completedRuns', 'materials', 'ceDrops', 'fpSummons'] as const).every(
        (key) => Number.isSafeInteger(payloadObj[key]) && (payloadObj[key] as number) >= 0,
      )
    )
      return null;
    return value as unknown as RuntimeEvent;
  } catch {
    return null;
  }
}

export function applyRuntimeEvent(runs: RuntimeRun[], event: RuntimeEvent, now = Date.now()): RuntimeRun[] {
  const index = runs.findIndex((run) => run.runId === event.runId);
  if (event.event === 'started') {
    if (index >= 0) return runs;
    return [
      ...runs.slice(-19),
      {
        runId: event.runId,
        taskId: event.payload.taskId as string | null,
        mode: event.payload.mode as string | null,
        nativeTaskId: event.nativeTaskId,
        sequence: 1,
        status: 'running',
        messages: [],
        incomplete: false,
      },
    ];
  }
  if (index < 0) return runs;
  const previous = runs[index];
  if (
    !['running', 'paused'].includes(previous.status) ||
    event.sequence <= previous.sequence ||
    event.nativeTaskId !== previous.nativeTaskId
  )
    return runs;
  const next: RuntimeRun = {
    ...previous,
    sequence: event.sequence,
    incomplete: previous.incomplete || event.sequence !== previous.sequence + 1,
  };
  if (event.event === 'finished') {
    next.highlights = [];
    next.status = event.payload.status as RunStatus;
    next.reason = event.payload.reason as string;
    next.details = event.payload.details as Record<string, unknown>;
  } else if (event.event === 'runState') {
    next.status = event.payload.state as 'paused' | 'running';
    if (next.status === 'paused') next.highlights = [];
  } else if (event.event === 'runOptions') {
    next.stopAfterRun = event.payload.stopAfterRun as boolean;
  } else if (event.event === 'betweenRunsBoundary') {
    next.lastBoundarySeq = Number(event.payload.boundarySeq);
    next.messages = [...previous.messages.slice(-99), event];
  } else if (event.event === 'patchState') {
    next.lastPatchState = {
      patchId: String(event.payload.patchId),
      state: String(event.payload.state),
      ...(typeof event.payload.runConfigRevision === 'number'
        ? { runConfigRevision: event.payload.runConfigRevision }
        : {}),
      ...(typeof event.payload.reason === 'string' ? { reason: event.payload.reason } : {}),
    };
    next.messages = [...previous.messages.slice(-99), event];
  } else if (event.event === 'highlight') {
    const p = event.payload;
    if (['x', 'y', 'width', 'height', 'durationMs'].every(key => typeof p[key] === 'number' && Number.isFinite(p[key])) &&
      Number(p.width) > 0 && Number(p.height) > 0 && Number(p.durationMs) > 0 &&
      ['Error', 'Success', 'Warning', 'Info'].includes(String(p.color))) {
      next.highlights = [...(previous.highlights ?? []).filter(h => h.expiresAt > now).slice(-63), {
        sequence: event.sequence, x: Number(p.x), y: Number(p.y), width: Number(p.width), height: Number(p.height),
        color: p.color as RuntimeHighlight['color'], expiresAt: now + Math.min(Number(p.durationMs), 60000),
      }];
    }
  } else {
    next.messages = [...previous.messages.slice(-99), event];
  }
  return runs.map((run, i) => (i === index ? next : run));
}
