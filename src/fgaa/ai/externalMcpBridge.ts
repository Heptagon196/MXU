import type { ControlledSkillCatalog } from './skillCatalog';
import type { HostToolRegistry, StructuredToolOutput } from './toolRegistry';
import type { ArtifactStore } from './artifactStore';
import type { ProfileScope } from './types';
import { tai } from './aiLocaleText';

export interface McpClientGrant {
  clientId: string;
  label: string;
  profileId: string;
  region: string;
  allowedTools: string[];
  grantedAt: string;
  revoked: boolean;
}

/** Tools permitted for external MCP clients (query, simulation, and draft only). */
const MCP_ELIGIBLE_EFFECTS = new Set(['local_read', 'local_compute', 'draft_write', 'network_public_read']);

/**
 * Controlled external MCP gateway.
 * - Disabled by default.
 * - Per-client authorization & revocation.
 * - Never exposes or inherits recovery permissions, game.capture, game.click, or live task launch.
 */
export class ExternalMcpGateway {
  private enabled = false;
  private readonly clients = new Map<string, McpClientGrant>();
  private readonly registry: HostToolRegistry;
  private readonly catalog: ControlledSkillCatalog;
  private readonly artifacts: ArtifactStore;

  constructor(deps: {
    registry: HostToolRegistry;
    catalog: ControlledSkillCatalog;
    artifacts: ArtifactStore;
  }) {
    this.registry = deps.registry;
    this.catalog = deps.catalog;
    this.artifacts = deps.artifacts;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  authorizeClient(params: {
    clientId: string;
    label: string;
    scope: ProfileScope;
    requestedTools: string[];
  }): McpClientGrant {
    const safeTools: string[] = [];
    for (const name of params.requestedTools) {
      if (
        name === 'game.capture' ||
        name === 'game.click' ||
        name === 'nav.captureSessionFrame'
      ) {
        throw new Error(`MCP_PRIVILEGED_TOOL_FORBIDDEN: "${name}" cannot be granted to external MCP clients`);
      }
      const spec = this.registry.get(name);
      if (!spec || !spec.allowedScopes.includes('mcp') || !MCP_ELIGIBLE_EFFECTS.has(spec.effect)) {
        throw new Error(`MCP_TOOL_NOT_ELIGIBLE: "${name}" is not allowed for external MCP clients`);
      }
      safeTools.push(name);
    }
    const grant: McpClientGrant = {
      clientId: params.clientId,
      label: params.label,
      profileId: params.scope.profileId,
      region: params.scope.region,
      allowedTools: safeTools,
      grantedAt: new Date().toISOString(),
      revoked: false,
    };
    this.clients.set(params.clientId, grant);
    return structuredClone(grant);
  }

  revokeClient(clientId: string): boolean {
    const grant = this.clients.get(clientId);
    if (!grant) return false;
    grant.revoked = true;
    return true;
  }

  listSkillsForClient(clientId: string) {
    const grant = this.requireActiveGrant(clientId);
    return this.catalog.listAvailable({
      scope: 'mcp',
      allowedTools: new Set(grant.allowedTools),
      allowNetworkPublicRead: false,
      includeExternal: false,
    });
  }

  async callTool(
    clientId: string,
    toolName: string,
    params: Record<string, unknown>,
  ): Promise<StructuredToolOutput> {
    if (!this.enabled) {
      return {
        status: 'denied',
        summary: tai(
          'ai.rt.mcp.disabled',
          '外部 MCP 接入默认关闭，请先在设置中启用并单独授权客户端',
        ),
        failureReason: 'MCP_DISABLED',
      };
    }
    const grant = this.clients.get(clientId);
    if (!grant || grant.revoked) {
      return {
        status: 'denied',
        summary: tai('ai.rt.mcp.clientRevoked', '外部客户端 {{clientId}} 未授权或已被撤销', {
          clientId,
        }),
        failureReason: 'MCP_CLIENT_REVOKED_OR_UNKNOWN',
      };
    }
    if (
      toolName === 'game.capture' ||
      toolName === 'game.click' ||
      toolName === 'nav.captureSessionFrame'
    ) {
      return {
        status: 'denied',
        summary: tai(
          'ai.rt.mcp.privilegedForbidden',
          '禁止外部 MCP 客户端继承修复会话或游戏控制权限',
        ),
        failureReason: 'MCP_PRIVILEGED_TOOL_FORBIDDEN',
      };
    }

    return this.registry.invoke(toolName, params, {
      scope: { profileId: grant.profileId, region: grant.region as ProfileScope['region'] },
      sessionScope: 'mcp',
      artifacts: this.artifacts,
      allowedTools: new Set(grant.allowedTools),
    });
  }

  private requireActiveGrant(clientId: string): McpClientGrant {
    if (!this.enabled) throw new Error('MCP_DISABLED');
    const grant = this.clients.get(clientId);
    if (!grant || grant.revoked) throw new Error('MCP_CLIENT_REVOKED_OR_UNKNOWN');
    return grant;
  }
}
