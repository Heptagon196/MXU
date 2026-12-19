import {
  BUNDLED_SKILLS_CATALOG,
  type BundledSkillPackage,
} from './generatedSkillsCatalog';
import type { AiSessionScope, ArtifactType } from './types';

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
}

export interface SkillCatalogFilter {
  scope: AiSessionScope;
  allowedTools: ReadonlySet<string>;
  allowNetworkPublicRead?: boolean;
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
}

export class ControlledSkillCatalog {
  private readonly skills: readonly BundledSkillPackage[];

  constructor(packages: readonly BundledSkillPackage[] = BUNDLED_SKILLS_CATALOG) {
    this.skills = packages;
  }

  listAvailable(filter: SkillCatalogFilter): SkillSummary[] {
    return this.skills
      .filter((skill) => {
        if (
          !filter.allowNetworkPublicRead &&
          skill.effects.includes('network_public_read')
        ) {
          return false;
        }
        // Filter catalog by host-granted tool permissions: never expose skills with zero permitted tools.
        if (!skill.tools.some((tool) => filter.allowedTools.has(tool))) {
          return false;
        }
        return true;
      })
      .map((skill) => this.toSummary(skill, filter.allowedTools));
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
    const pkg = this.skills.find((s) => s.id === skillId);
    if (!pkg) {
      throw new Error(`SKILL_NOT_FOUND: Unknown skill "${skillId}"`);
    }
    const grantedTools = pkg.tools.filter((tool) => filter.allowedTools.has(tool));
    const withheldTools = pkg.tools.filter((tool) => !filter.allowedTools.has(tool));
    return {
      summary: this.toSummary(pkg, filter.allowedTools),
      instructions: pkg.instructions,
      maxToolCalls: pkg.maxToolCalls ?? 8,
      grantedTools,
      withheldTools,
    };
  }

  private toSummary(
    pkg: BundledSkillPackage,
    allowedTools: ReadonlySet<string>,
  ): SkillSummary {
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
      allowedTools: pkg.tools.filter((t) => allowedTools.has(t)),
    };
  }
}
