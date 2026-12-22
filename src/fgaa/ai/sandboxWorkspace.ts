import type {
  ProfileScope,
  SandboxCandidate,
  SandboxMetrics,
  SandboxPatchOperation,
  SandboxWorkspace,
} from './types';

export interface SandboxValidationIssue {
  code: string;
  message: string;
  opId?: string;
}

export interface SandboxApplyResult<T = Record<string, unknown>> {
  ok: boolean;
  conflict?: boolean;
  reason?: string;
  appliedOpIds: string[];
  validationIssues: SandboxValidationIssue[];
  nextDraft?: T;
  newVersion?: number;
}

export type SandboxDraftValidator<T> = (
  draft: T,
  appliedOpIds: string[],
) => SandboxValidationIssue[];

function setPathValue(target: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split('.').filter(Boolean);
  if (parts.length === 0) return;
  let cursor: Record<string, unknown> = target;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const key = parts[i];
    const next = cursor[key];
    if (!next || typeof next !== 'object' || Array.isArray(next)) {
      cursor[key] = {};
    }
    cursor = cursor[key] as Record<string, unknown>;
  }
  const leaf = parts[parts.length - 1];
  if (value === undefined) {
    delete cursor[leaf];
  } else {
    cursor[leaf] = structuredClone(value);
  }
}

export class SandboxWorkspaceManager<T extends Record<string, unknown> = Record<string, unknown>> {
  private readonly workspaces = new Map<string, SandboxWorkspace<T>>();
  private readonly listeners = new Set<() => void>();
  private seq = 0;

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // Ignore subscriber errors.
      }
    }
  }

  listWorkspaces(scope: ProfileScope): SandboxWorkspace<T>[] {
    const out: SandboxWorkspace<T>[] = [];
    for (const ws of this.workspaces.values()) {
      if (ws.profileId === scope.profileId && ws.region === scope.region) {
        out.push(structuredClone(ws));
      }
    }
    return out;
  }

  create(params: {
    scope: ProfileScope;
    targetId: string;
    baselineVersion: string;
    baseline: T;
    baselineMetrics?: SandboxMetrics;
  }): SandboxWorkspace<T> {
    const workspaceId = `sbx_${++this.seq}_${Date.now()}`;
    const workspace: SandboxWorkspace<T> = {
      workspaceId,
      profileId: params.scope.profileId,
      region: params.scope.region,
      targetId: params.targetId,
      baselineVersion: params.baselineVersion,
      baseline: structuredClone(params.baseline),
      baselineMetrics: params.baselineMetrics ?? { unverifiedItems: [] },
      candidates: [],
      history: [
        {
          version: 1,
          savedAt: new Date().toISOString(),
          note: 'Baseline snapshot',
          snapshot: structuredClone(params.baseline),
        },
      ],
    };
    this.workspaces.set(workspaceId, workspace);
    this.emit();
    return structuredClone(workspace);
  }

  get(workspaceId: string, scope: ProfileScope): SandboxWorkspace<T> {
    const ws = this.workspaces.get(workspaceId);
    if (!ws) throw new Error(`SANDBOX_NOT_FOUND: ${workspaceId}`);
    if (ws.profileId !== scope.profileId || ws.region !== scope.region) {
      throw new Error(`SANDBOX_SCOPE_DENIED: ${workspaceId}`);
    }
    return structuredClone(ws);
  }

  addCandidate(
    workspaceId: string,
    scope: ProfileScope,
    input: {
      candidateId?: string;
      label: string;
      draft: T;
      operations: SandboxPatchOperation[];
      metrics: SandboxMetrics;
      sourceNote?: string;
    },
  ): SandboxCandidate<T> {
    const ws = this.requireWorkspace(workspaceId, scope);
    const candidate: SandboxCandidate<T> = {
      candidateId: input.candidateId ?? `cand_${ws.candidates.length + 1}`,
      label: input.label,
      createdAt: new Date().toISOString(),
      draft: structuredClone(input.draft),
      operations: structuredClone(input.operations),
      metrics: structuredClone(input.metrics),
      sourceNote: input.sourceNote,
    };
    ws.candidates.push(candidate);
    this.emit();
    return structuredClone(candidate);
  }

  /**
   * Preview or commit either all operations or a selected subset from one candidate.
   * Detects baseline drift and runs dependency re-validation on partial acceptance.
   */
  applyCandidate(params: {
    workspaceId: string;
    scope: ProfileScope;
    candidateId: string;
    currentLiveBaselineVersion: string;
    selectedOpIds?: string[];
    saveAsCopy?: boolean;
    validator?: SandboxDraftValidator<T>;
  }): SandboxApplyResult<T> {
    const ws = this.requireWorkspace(params.workspaceId, params.scope);
    const candidate = ws.candidates.find((c) => c.candidateId === params.candidateId);
    if (!candidate) {
      return {
        ok: false,
        reason: `Candidate not found: ${params.candidateId}`,
        appliedOpIds: [],
        validationIssues: [],
      };
    }

    if (!params.saveAsCopy && params.currentLiveBaselineVersion !== ws.baselineVersion) {
      return {
        ok: false,
        conflict: true,
        reason: `Baseline changed (${ws.baselineVersion} -> ${params.currentLiveBaselineVersion}); re-diff before committing`,
        appliedOpIds: [],
        validationIssues: [
          {
            code: 'BASELINE_CONFLICT',
            message: 'Formal configuration changed while editing in sandbox.',
          },
        ],
      };
    }

    const selected = params.selectedOpIds
      ? candidate.operations.filter((op) => params.selectedOpIds!.includes(op.opId))
      : candidate.operations;

    const selectedSet = new Set(selected.map((op) => op.opId));
    const dependencyIssues: SandboxValidationIssue[] = [];
    for (const op of selected) {
      for (const dep of op.dependsOn ?? []) {
        if (!selectedSet.has(dep)) {
          dependencyIssues.push({
            code: 'MISSING_OPERATION_DEPENDENCY',
            opId: op.opId,
            message: `Operation "${op.label}" depends on unselected operation "${dep}"`,
          });
        }
      }
    }

    const nextDraft = structuredClone(ws.baseline);
    for (const op of selected) {
      setPathValue(nextDraft, op.path, op.after);
    }

    const customIssues = params.validator
      ? params.validator(nextDraft, [...selectedSet])
      : [];
    const validationIssues = [...dependencyIssues, ...customIssues];

    if (validationIssues.length > 0) {
      return {
        ok: false,
        reason: 'Partial acceptance failed dependency re-validation',
        appliedOpIds: [...selectedSet],
        validationIssues,
        nextDraft,
      };
    }

    const nextVersion = ws.history.length + 1;
    if (!params.saveAsCopy) {
      ws.baseline = structuredClone(nextDraft);
      ws.baselineVersion = `${params.currentLiveBaselineVersion}#v${nextVersion}`;
      ws.history.push({
        version: nextVersion,
        savedAt: new Date().toISOString(),
        note: `Applied ${selected.length} change(s) from ${candidate.label}`,
        snapshot: structuredClone(nextDraft),
      });
      this.emit();
    }

    return {
      ok: true,
      appliedOpIds: [...selectedSet],
      validationIssues: [],
      nextDraft,
      newVersion: nextVersion,
    };
  }

  rejectCandidate(workspaceId: string, scope: ProfileScope, candidateId: string): boolean {
    const ws = this.requireWorkspace(workspaceId, scope);
    const before = ws.candidates.length;
    ws.candidates = ws.candidates.filter((c) => c.candidateId !== candidateId);
    const removed = ws.candidates.length < before;
    if (removed) this.emit();
    return removed;
  }

  restoreHistoryVersion(
    workspaceId: string,
    scope: ProfileScope,
    version: number,
  ): SandboxApplyResult<T> {
    const ws = this.requireWorkspace(workspaceId, scope);
    const entry = ws.history.find((h) => h.version === version);
    if (!entry) {
      return {
        ok: false,
        reason: `History version ${version} not found`,
        appliedOpIds: [],
        validationIssues: [],
      };
    }
    const restored = structuredClone(entry.snapshot);
    const newVersion = ws.history.length + 1;
    ws.baseline = structuredClone(restored);
    ws.history.push({
      version: newVersion,
      savedAt: new Date().toISOString(),
      note: `Restored from version ${version}`,
      snapshot: structuredClone(restored),
    });
    this.emit();
    return {
      ok: true,
      appliedOpIds: [],
      validationIssues: [],
      nextDraft: restored,
      newVersion,
    };
  }

  private requireWorkspace(workspaceId: string, scope: ProfileScope): SandboxWorkspace<T> {
    const ws = this.workspaces.get(workspaceId);
    if (!ws) throw new Error(`SANDBOX_NOT_FOUND: ${workspaceId}`);
    if (ws.profileId !== scope.profileId || ws.region !== scope.region) {
      throw new Error(`SANDBOX_SCOPE_DENIED: ${workspaceId}`);
    }
    return ws;
  }
}
