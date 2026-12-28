import {
  BUNDLED_SKILLS_CATALOG,
  type BundledSkillPackage,
} from './generatedSkillsCatalog';
import type { AiSessionScope, ArtifactType } from './types';

export type SkillOrigin = 'builtin' | 'external';
export type SkillSourceKind = 'builtin' | 'github_repo' | 'discussion' | 'local_import';

export interface SkillReferenceFile {
  path: string;
  content: string;
}

export interface ExternalSkillRuntimePackage extends BundledSkillPackage {
  origin: 'external';
  enabled?: boolean;
  approvedTools: readonly string[];
  approvedEffects?: readonly string[];
  sourceKind?: Exclude<SkillSourceKind, 'builtin'>;
  sourceLabel?: string;
  originUrl?: string | null;
  references?: readonly SkillReferenceFile[];
}

export interface SkillPackage extends BundledSkillPackage {
  origin: SkillOrigin;
  approvedTools?: readonly string[];
  approvedEffects?: readonly string[];
  sourceKind?: SkillSourceKind;
  sourceLabel?: string;
  originUrl?: string | null;
  references?: readonly SkillReferenceFile[];
}

export interface SkillSummary {
  id: string;
  version: number;
  title: string;
  when: string;
  notWhen?: string;
  requires: string[];
  optional: string[];
  produces: string[];
  effects: string[];
  outcomes: string[];
  allowedTools: string[];
  origin: SkillOrigin;
  sourceKind?: SkillSourceKind;
  sourceLabel?: string;
}

export interface SkillCatalogFilter {
  scope: AiSessionScope;
  allowedTools: ReadonlySet<string>;
  allowNetworkPublicRead?: boolean;
  /** Defaults to false: external skills are excluded unless explicitly enabled (e.g. interactive chat). */
  includeExternal?: boolean;
}

export interface SkillSearchQuery {
  goal?: string;
  missingArtifact?: ArtifactType | string;
}

export interface SkillSearchResult {
  matchedBy: 'query' | 'artifact_type' | 'fallback_catalog';
  skills: SkillSummary[];
}

export interface OpenedSkillPackage {
  summary: SkillSummary;
  instructions: string;
  maxToolCalls: number;
  /** Tools from this skill that are permitted under current host policy. */
  grantedTools: string[];
  /** Tools requested by the skill that were withheld by host policy. */
  withheldTools: string[];
  references?: SkillReferenceFile[];
}

const NETWORK_PUBLIC_READ_TOOLS = new Set([
  'web.search',
  'web.read',
  'browser',
  'teams.search',
  'teams.get',
]);

/** Mirrors HostToolRegistry FORBIDDEN_TOOL_NAMES + privileged game control tools. */
export const EXTERNAL_SKILL_FORBIDDEN_TOOLS = new Set([
  'bash',
  'shell',
  'exec',
  'terminal',
  'fs.read',
  'fs.write',
  'file.read',
  'file.write',
  'eval',
  'adb.shell',
  'adb.tap',
  'device.clickRaw',
  'http.fetchAny',
  'game.capture',
  'game.click',
  'game.swipe',
  'game.input',
  'nav.captureSessionFrame',
  'recovery.capture',
  'recovery.click',
  'recovery.resume',
  'recovery.abort',
]);

export const EXTERNAL_SKILL_ALLOWED_EFFECTS = new Set([
  'local_read',
  'local_compute',
  'draft_write',
  'network_public_read',
]);

export function isForbiddenExternalSkillTool(toolName: string): boolean {
  const normalized = toolName.trim();
  if (!normalized) return true;
  if (EXTERNAL_SKILL_FORBIDDEN_TOOLS.has(normalized)) return true;
  if (
    normalized.startsWith('game.') ||
    normalized.startsWith('adb.') ||
    normalized.startsWith('device.') ||
    normalized.startsWith('fs.') ||
    normalized.startsWith('file.') ||
    normalized.startsWith('recovery.')
  ) {
    return true;
  }
  return false;
}

export function isValidExternalSkillId(skillId: string): boolean {
  return /^(ext\.[a-z0-9_-]+\.[a-z][a-z0-9_]{1,47}|ext:[a-z0-9_.-]+)$/.test(skillId);
}

export class ControlledSkillCatalog {
  private readonly builtinSkills: readonly SkillPackage[];
  private readonly builtinIds: ReadonlySet<string>;
  private externalSkills: SkillPackage[] = [];
  private readonly listeners = new Set<() => void>();

  constructor(packages: readonly BundledSkillPackage[] = BUNDLED_SKILLS_CATALOG) {
    this.builtinSkills = packages.map((pkg) => ({
      ...pkg,
      origin: 'builtin' as const,
      sourceKind: 'builtin' as const,
    }));
    this.builtinIds = new Set(this.builtinSkills.map((s) => s.id));
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitChange(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // Ignore UI subscriber errors.
      }
    }
  }

  listBuiltinPackages(): readonly SkillPackage[] {
    return this.builtinSkills;
  }

  listExternalPackages(): readonly SkillPackage[] {
    return this.externalSkills;
  }

  listAllPackages(): readonly SkillPackage[] {
    return [...this.builtinSkills, ...this.externalSkills];
  }

  /**
   * Hot-reloads external skills into memory without restarting the app.
   * Enforces namespace isolation (cannot override built-in IDs), declarative effect whitelist,
   * forbidden/privileged tool stripping, and maxToolCalls clamping [1, 12].
   */
  replaceExternalSkills(packages: readonly ExternalSkillRuntimePackage[]): void {
    const accepted: SkillPackage[] = [];
    const seen = new Set<string>();

    for (const pkg of packages) {
      if (!pkg || typeof pkg.id !== 'string') continue;
      if (pkg.enabled === false) continue;
      if (this.builtinIds.has(pkg.id)) continue;
      if (!isValidExternalSkillId(pkg.id)) continue;
      if (seen.has(pkg.id)) continue;

      const effects = Array.isArray(pkg.effects) ? pkg.effects : [];
      if (effects.some((effect) => !EXTERNAL_SKILL_ALLOWED_EFFECTS.has(effect))) {
        continue;
      }

      const declaredTools = (pkg.tools ?? []).filter((t) => !isForbiddenExternalSkillTool(t));
      const approvedTools = (pkg.approvedTools ?? []).filter(
        (t) => !isForbiddenExternalSkillTool(t),
      );
      const approvedEffects = (pkg.approvedEffects ?? effects).filter((effect) =>
        EXTERNAL_SKILL_ALLOWED_EFFECTS.has(effect),
      );

      const clampedMaxCalls = Math.min(
        12,
        Math.max(1, Number.isFinite(pkg.maxToolCalls) ? Math.floor(pkg.maxToolCalls!) : 8),
      );

      seen.add(pkg.id);
      accepted.push({
        ...pkg,
        origin: 'external',
        tools: declaredTools,
        approvedTools,
        approvedEffects,
        effects: [...effects],
        maxToolCalls: clampedMaxCalls,
        sourceKind: pkg.sourceKind ?? 'local_import',
        sourceLabel: pkg.sourceLabel ?? 'External Skill',
      });
    }

    this.externalSkills = accepted;
    this.emitChange();
  }

  private effectiveAllowedTools(filter: SkillCatalogFilter): ReadonlySet<string> {
    if (filter.allowNetworkPublicRead) {
      return filter.allowedTools;
    }
    const filtered = new Set<string>();
    for (const tool of filter.allowedTools) {
      if (!NETWORK_PUBLIC_READ_TOOLS.has(tool)) {
        filtered.add(tool);
      }
    }
    return filtered;
  }

  private shouldIncludeExternal(filter: SkillCatalogFilter): boolean {
    if (filter.scope === 'recovery') return false;
    return filter.includeExternal === true;
  }

  private resolveGrantedTools(pkg: SkillPackage, allowed: ReadonlySet<string>): string[] {
    if (pkg.origin === 'builtin') {
      return pkg.tools.filter((tool) => allowed.has(tool));
    }
    // External skills strictly require 3-way intersection:
    // skill.tools ∩ skill.approvedTools ∩ sessionAllowedTools (minus forbidden/privileged tools).
    const approvedSet = new Set(pkg.approvedTools ?? []);
    return pkg.tools.filter(
      (tool) =>
        approvedSet.has(tool) &&
        allowed.has(tool) &&
        !isForbiddenExternalSkillTool(tool),
    );
  }

  private candidatePackages(filter: SkillCatalogFilter): readonly SkillPackage[] {
    return this.shouldIncludeExternal(filter)
      ? [...this.builtinSkills, ...this.externalSkills]
      : this.builtinSkills;
  }

  listAvailable(filter: SkillCatalogFilter): SkillSummary[] {
    const allowed = this.effectiveAllowedTools(filter);
    return this.candidatePackages(filter)
      .filter((skill) => {
        const hasLocalCapability = skill.effects.some(
          (e) => e === 'local_read' || e === 'local_compute',
        );
        if (
          !filter.allowNetworkPublicRead &&
          !hasLocalCapability &&
          skill.effects.includes('network_public_read')
        ) {
          return false;
        }
        if (
          skill.origin === 'external' &&
          skill.effects.includes('network_public_read') &&
          skill.approvedEffects &&
          !skill.approvedEffects.includes('network_public_read') &&
          !hasLocalCapability
        ) {
          return false;
        }
        const granted = this.resolveGrantedTools(skill, allowed);
        // Never expose skills with zero permitted tools.
        if (granted.length === 0) {
          return false;
        }
        return true;
      })
      .map((skill) => this.toSummary(skill, allowed));
  }

  find(query: SkillSearchQuery, filter: SkillCatalogFilter): SkillSearchResult {
    const available = this.listAvailable(filter);
    const goal = query.goal?.trim().toLowerCase() ?? '';
    const missing = query.missingArtifact?.trim().toLowerCase() ?? '';

    if (missing) {
      const byArtifact = available.filter((s) =>
        s.produces.some((p) => p.toLowerCase() === missing),
      );
      if (byArtifact.length > 0) {
        return { matchedBy: 'artifact_type', skills: byArtifact };
      }
    }

    if (goal) {
      const tokens = goal
        .split(/[\s,，。、;；:：/]+/)
        .map((t) => t.trim())
        .filter((t) => t.length > 0);
      const scored = available
        .map((skill) => {
          const haystack = [
            skill.id,
            skill.title,
            skill.when,
            ...skill.requires,
            ...skill.produces,
            ...skill.allowedTools,
          ]
            .join(' ')
            .toLowerCase();
          let score = 0;
          if (haystack.includes(goal)) score += 5;
          for (const token of tokens) {
            if (haystack.includes(token)) score += 2;
          }
          // Single-character CJK overlap fallback for concise Chinese queries
          if (score === 0) {
            for (const ch of goal) {
              if (/[\u4e00-\u9fff]/.test(ch) && haystack.includes(ch)) {
                score += 1;
              }
            }
          }
          return { skill, score };
        })
        .filter((entry) => entry.score > 0)
        .sort((a, b) => b.score - a.score);

      if (scored.length > 0) {
        return {
          matchedBy: 'query',
          skills: scored.map((entry) => entry.skill),
        };
      }
    }

    // Per spec: if keyword lookup finds nothing, expand available catalog by artifact types so nothing is missed.
    return { matchedBy: 'fallback_catalog', skills: available };
  }

  open(skillId: string, filter: SkillCatalogFilter): OpenedSkillPackage {
    const pkg =
      this.builtinSkills.find((s) => s.id === skillId) ??
      this.externalSkills.find((s) => s.id === skillId);
    if (!pkg) {
      throw new Error(`SKILL_NOT_FOUND: Unknown skill "${skillId}"`);
    }
    if (pkg.origin === 'external' && !this.shouldIncludeExternal(filter)) {
      throw new Error(
        `SKILL_EXTERNAL_DENIED: External skill "${skillId}" is disabled in "${filter.scope}" scope`,
      );
    }
    const allowed = this.effectiveAllowedTools(filter);
    const hasLocalCapability = pkg.effects.some(
      (e) => e === 'local_read' || e === 'local_compute',
    );
    if (
      !filter.allowNetworkPublicRead &&
      !hasLocalCapability &&
      pkg.effects.includes('network_public_read')
    ) {
      throw new Error(`SKILL_NETWORK_DENIED: Skill "${skillId}" requires network_public_read`);
    }
    const grantedTools = this.resolveGrantedTools(pkg, allowed);
    const grantedSet = new Set(grantedTools);
    const withheldTools = pkg.tools.filter((tool) => !grantedSet.has(tool));
    if (pkg.origin === 'external' && grantedTools.length === 0) {
      throw new Error(
        `SKILL_PERMISSION_DENIED: External skill "${skillId}" has no mutually approved & session-allowed tools`,
      );
    }
    return {
      summary: this.toSummary(pkg, allowed),
      instructions: pkg.instructions,
      maxToolCalls: pkg.maxToolCalls ?? 8,
      grantedTools,
      withheldTools,
      ...(pkg.references ? { references: pkg.references.map((r) => ({ ...r })) } : {}),
    };
  }

  private toSummary(pkg: SkillPackage, allowedTools: ReadonlySet<string>): SkillSummary {
    return {
      id: pkg.id,
      version: pkg.version,
      title: pkg.title,
      when: pkg.when,
      notWhen: pkg.notWhen,
      requires: [...pkg.requires],
      optional: [...(pkg.optional ?? [])],
      produces: [...pkg.produces],
      effects: [...pkg.effects],
      outcomes: [...pkg.outcomes],
      allowedTools: this.resolveGrantedTools(pkg, allowedTools),
      origin: pkg.origin,
      sourceKind: pkg.sourceKind,
      sourceLabel: pkg.sourceLabel,
    };
  }
}
