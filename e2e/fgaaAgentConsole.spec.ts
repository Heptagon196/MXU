import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { createFgaInterface } from '../src/fgaa/taskInterface';
import zh from '../src/i18n/locales/fgaa-zh-CN';

const SCREENSHOT_DIR = process.env.FGAA_CONSOLE_SCREENSHOT_DIR || '';

async function maybeCaptureScreenshot(page: Page, filename: string) {
  if (!SCREENSHOT_DIR) return;
  await page.waitForTimeout(300);
  // Hide transient Sonner toasts only for clean static state screenshots
  await page.evaluate(() => {
    document.querySelectorAll('[data-sonner-toaster]').forEach((el) => {
      (el as HTMLElement).style.visibility = 'hidden';
    });
  });
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, filename), fullPage: false });
  await page.evaluate(() => {
    document.querySelectorAll('[data-sonner-toaster]').forEach((el) => {
      (el as HTMLElement).style.visibility = '';
    });
  });
}

function flattenTranslations(
  value: object,
  prefix = '',
  output: Record<string, string> = {},
): Record<string, string> {
  for (const [key, item] of Object.entries(value)) {
    const name = prefix ? `${prefix}.${key}` : key;
    if (typeof item === 'string') output[name] = item;
    else if (item && typeof item === 'object') {
      flattenTranslations(item as object, name, output);
    }
  }
  return output;
}

async function setupCommonRoutes(page: Page) {
  const pi = createFgaInterface();
  pi.languages = { zh_cn: 'i18n/zh-CN.json' };
  await page.route('**/api/interface', (route) =>
    route.fulfill({
      json: {
        interface: pi,
        translations: { zh_cn: flattenTranslations(zh) },
        basePath: '',
        dataPath: '/fixture',
      },
    }),
  );
  await page.route('**/interface.json', (route) => route.fulfill({ json: pi }));
  await page.route('**/i18n/zh-CN.json', (route) =>
    route.fulfill({ json: flattenTranslations(zh) }),
  );
  await page.route('**/api/config', (route) => route.fulfill({ status: 404 }));
  await page.route('**/api/maa/state', (route) =>
    route.fulfill({
      json: {
        instances: {
          'default-instance': {
            connected: true,
            resource_loaded: true,
            tasker_inited: true,
            is_running: false,
            task_run_state: {
              statuses: {},
              mappings: {},
              pending_task_ids: [],
              current_task_index: 0,
              overall_status: 'Idle',
            },
          },
        },
        cached_adb_devices: [],
        cached_win32_windows: [],
        cached_wlroots_sockets: [],
        cached_gamescope_instances: [],
      },
    }),
  );
}

interface MockBridgeOptions {
  android?: boolean;
  initialEnabled?: boolean;
  initialScope?: 'lan' | 'loopback';
  seedActiveControl?: boolean;
  prePairedMismatchPeer?: boolean;
}

async function installMockAgentConsoleBridge(page: Page, options?: MockBridgeOptions) {
  await page.addInitScript(
    ({ android, initialEnabled, initialScope, seedActiveControl, prePairedMismatchPeer }) => {
      localStorage.setItem('mxu-language', 'zh-CN');
      if (android) {
        Object.defineProperty(window, '__FGAA_ANDROID__', { value: true });
      }
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            (window as unknown as { __FGAA_LAST_COPIED__?: string }).__FGAA_LAST_COPIED__ = text;
          },
          readText: async () =>
            (window as unknown as { __FGAA_LAST_COPIED__?: string }).__FGAA_LAST_COPIED__ ?? '',
        },
      });

      const perfSpy = {
        listDraftsCalls: 0,
        getRecentTracesCalls: 0,
        getCampaignLedgerCalls: 0,
        scopeUpdates: [] as string[],
        lastCreateSessionParams: null as Record<string, unknown> | null,
        lastCreateMcpParams: null as Record<string, unknown> | null,
        updateAuthorizationCalls: [] as Array<Record<string, unknown>>,
        sqPolicyCalls: [] as Array<Record<string, unknown>>,
        webhookCalls: [] as Array<string | null>,
      };
      (window as unknown as { __FGAA_CONSOLE_SPY__: typeof perfSpy }).__FGAA_CONSOLE_SPY__ = perfSpy;

      let sqRefillPolicy = {
        allowSqRefill: false,
      };

      const settings = {
        enabled: Boolean(initialEnabled || seedActiveControl),
        scope: (initialScope ?? 'lan') as 'loopback' | 'lan',
        port: 12702,
        bindInterfaceIp: null as string | null,
        allowedPrivateHostnames: [] as string[],
        defaultRole: 'observer' as 'observer' | 'tuner' | 'operator',
        defaultTtl: 'until_app_exit' as 'until_app_exit' | 'hours24' | 'days7' | 'persistent',
        deviceId: 'pc-desktop-001',
        deviceName: 'FGAA-PC',
        acceptingPairRequests: false,
        fallbackInputEnabled: true,
        localWebhookUrl: null as string | null,
      };

      let screenshotSettings = {
        enabled: true,
        maxFrameAgeMs: 5000,
      };

      let running = settings.enabled;
      let controlEpoch = 1;
      let activeWriterSession: string | null = seedActiveControl ? 'sess-claude' : null;
      let sessionCounter = 0;
      let mcpCounter = 0;

      const twelveMinAgo = new Date(Date.now() - 12 * 60_000).toISOString();
      const sessions: Array<Record<string, unknown>> = seedActiveControl
        ? [
            {
              sessionId: 'sess-claude',
              label: 'Claude',
              role: 'operator',
              capabilities: {
                allowAppleToggle: false,
                allowPreVerifiedPlanSwitch: true,
                allowDeclarativeBatchStart: true,
                allowSanitizedScreenshot: true,
                allowFallbackInput: true,
              },
              ttl: 'until_app_exit',
              createdAt: '2026-12-26T14:28:00Z',
              expiresAt: null,
              revoked: false,
              revokedAt: null,
              lastSeenAt: new Date().toISOString(),
              boundClientIp: '192.168.1.50',
              boundNetworkLabel: 'Wi-Fi (192.168.1.0/24)',
            },
            {
              sessionId: 'sess-openclaw',
              label: 'OpenClaw',
              role: 'observer',
              capabilities: {
                allowAppleToggle: false,
                allowPreVerifiedPlanSwitch: false,
                allowDeclarativeBatchStart: false,
                allowSanitizedScreenshot: true,
                allowFallbackInput: false,
              },
              ttl: 'until_app_exit',
              createdAt: '2026-12-26T14:20:00Z',
              expiresAt: null,
              revoked: false,
              revokedAt: null,
              lastSeenAt: twelveMinAgo,
              boundClientIp: null,
              boundNetworkLabel: null,
            },
          ]
        : [];

      const mcpClients: Array<Record<string, unknown>> = [];
      const inboundPeers: Array<Record<string, unknown>> = [];
      const remotePeers: Array<Record<string, unknown>> = prePairedMismatchPeer
        ? [
            {
              deviceId: 'android-k80-01',
              deviceName: 'REDMI K80',
              platform: 'android',
              ip: '192.168.1.88',
              port: 12702,
              grantedRole: 'observer',
              grantedCapabilities: {
                allowAppleToggle: false,
                allowPreVerifiedPlanSwitch: false,
                allowSanitizedScreenshot: true,
                allowFallbackInput: false,
              },
              tokenHint: '****88ab',
              expectedProfileId: 'jp-alt-account',
              expectedRegion: 'JP',
              pairedAt: '2026-12-26T00:00:00Z',
              lastConnectedAt: '2026-12-26T01:00:00Z',
            },
          ]
        : [];

      const securityEvents: Array<Record<string, unknown>> = seedActiveControl
        ? [
            {
              seq: 4,
              timestamp: '2026-12-26T14:41:00Z',
              channel: 'security_control',
              action: 'batch.start',
              outcome: 'allowed',
              statusCode: 200,
              sessionId: 'sess-claude',
              actorKind: 'external_session',
              instanceId: 'default-instance',
              runId: 'run-1',
              detail: 'started',
            },
            {
              seq: 3,
              timestamp: '2026-12-26T14:38:00Z',
              channel: 'security_control',
              action: 'screenshot.capture',
              outcome: 'allowed',
              statusCode: 200,
              sessionId: 'sess-claude',
              actorKind: 'external_session',
              instanceId: 'default-instance',
              runId: 'run-1',
              detail: 'screenshot',
            },
            {
              seq: 2,
              timestamp: '2026-12-26T14:35:00Z',
              channel: 'security_control',
              action: 'sq.refill_blocked',
              outcome: 'rejected',
              statusCode: 403,
              sessionId: 'sess-claude',
              actorKind: 'external_session',
              instanceId: 'default-instance',
              runId: 'run-1',
              detail: 'sq blocked',
            },
            {
              seq: 1,
              timestamp: '2026-12-26T14:28:00Z',
              channel: 'security_control',
              action: 'session.create',
              outcome: 'allowed',
              statusCode: 200,
              sessionId: 'sess-claude',
              actorKind: 'local_user',
              instanceId: 'default-instance',
              runId: null,
              detail: 'created',
            },
          ]
        : [];

      const buildStatus = () => ({
        enabled: settings.enabled,
        running,
        scope: settings.scope,
        configuredPort: settings.port,
        actualPort: running ? settings.port : 0,
        bindInterfaceIp: settings.bindInterfaceIp,
        urls: running
          ? settings.scope === 'lan'
            ? [`http://192.168.1.20:${settings.port}`, `http://127.0.0.1:${settings.port}`]
            : [`http://127.0.0.1:${settings.port}`]
          : [],
        localInterfaces: [
          { name: 'Loopback', ip: '127.0.0.1', isLoopback: true, isPrivate: false },
          { name: 'Wi-Fi', ip: '192.168.1.20', isLoopback: false, isPrivate: true },
        ],
        deviceId: settings.deviceId,
        deviceName: settings.deviceName,
        acceptingPairRequests: settings.acceptingPairRequests,
        activeSessionCount: sessions.filter((s) => !s.revoked).length,
        trustedPeerCount: inboundPeers.filter((p) => !p.revoked).length,
        remotePeerCount: remotePeers.length,
        screenshotSettings: { ...screenshotSettings },
        sqRefillPolicy: { ...sqRefillPolicy },
        fallbackInputEnabled: settings.fallbackInputEnabled,
        localWebhookUrl: settings.localWebhookUrl,
        sqConsumedInCampaign: 1,
        knownSqBalance: 240,
        arbiterSummary: {
          instanceId: 'default-instance',
          activeRunId: activeWriterSession ? 'run-1' : null,
          controlState: activeWriterSession ? { state: 'normal' } : { state: 'idle' },
          epochs: {
            controlEpoch,
            sceneEpoch: 0,
            runConfigRevision: 1,
            libraryRevision: 12,
            connectionGeneration: 1,
            boundarySeq: 0,
          },
          activeWriterSession,
          activeStagedPatch: null,
          stopQueueAfterBattle: false,
        },
      });

      (
        window as unknown as { __FGAA_AGENT_CONSOLE_BRIDGE__: Record<string, unknown> }
      ).__FGAA_AGENT_CONSOLE_BRIDGE__ = {
        getStatus: async () => buildStatus(),
        getSettings: async () => ({ ...settings, sqRefillPolicy: { ...sqRefillPolicy } }),
        updateSettings: async (next: typeof settings, nextShot?: typeof screenshotSettings) => {
          if (next.scope && next.scope !== settings.scope) {
            perfSpy.scopeUpdates.push(next.scope);
          }
          Object.assign(settings, next);
          if (nextShot) screenshotSettings = { ...nextShot };
          running = Boolean(settings.enabled);
          return buildStatus();
        },
        updateScreenshotSettings: async (nextShot: typeof screenshotSettings) => {
          screenshotSettings = { ...nextShot };
          return { ...screenshotSettings };
        },
        start: async () => {
          settings.enabled = true;
          running = true;
          return buildStatus();
        },
        stop: async () => {
          running = false;
          return buildStatus();
        },
        restart: async () => {
          running = true;
          return buildStatus();
        },
        localInterfaces: async () => buildStatus().localInterfaces,

        listSessions: async () => sessions.map((s) => ({ ...s })),
        createSession: async (params: {
          label: string;
          role?: string;
          ttl?: string;
          capabilities?: Record<string, unknown>;
        }) => {
          perfSpy.lastCreateSessionParams = params as Record<string, unknown>;
          sessionCounter += 1;
          const sessionId = `sess-${sessionCounter}`;
          const token = `tok_live_${sessionCounter}_xyz987`;
          const host = settings.scope === 'lan' ? '192.168.1.20' : '127.0.0.1';
          const ttl = params.ttl ?? 'until_app_exit';
          const expiresAt =
            ttl === 'hours24'
              ? new Date(Date.now() + 24 * 3_600_000).toISOString()
              : ttl === 'days7'
                ? new Date(Date.now() + 7 * 24 * 3_600_000).toISOString()
                : null;
          const summary = {
            sessionId,
            label: params.label,
            role: params.role ?? 'observer',
            capabilities: params.capabilities ?? {},
            ttl,
            createdAt: new Date().toISOString(),
            expiresAt,
            revoked: false,
            revokedAt: null,
            lastSeenAt: null,
          };
          sessions.unshift(summary);
          securityEvents.unshift({
            seq: securityEvents.length + 1,
            timestamp: new Date().toISOString(),
            channel: 'security_control',
            action: 'session.create',
            outcome: 'allowed',
            statusCode: 200,
            sessionId,
            actorKind: 'local_user',
            instanceId: 'default-instance',
            runId: null,
            detail: 'created',
          });
          const base = `http://${host}:${settings.port}`;
          const connectUrl = `${base}/agent/connect?token=${token}`;
          const shortBaseUrl = `${base}/agent`;
          return {
            summary: {
              ...summary,
              boundClientIp: null,
              boundNetworkLabel: null,
            },
            token,
            csrfToken: `csrf_${sessionCounter}`,
            sessionUrl: `${base}/agent/s/${token}/`,
            manualUrl: `${base}/agent/s/${token}/manual`,
            bearerApiBaseUrl: `${base}/agent/api/v1`,
            connectUrl,
            shortBaseUrl,
            recommendedPrompt: `Connect once via ${connectUrl}, then use ${shortBaseUrl}/manual`,
          };
        },
        rotateSession: async () => {
          throw new Error('unused');
        },
        revokeSession: async (sessionId: string) => {
          const target = sessions.find((s) => s.sessionId === sessionId);
          if (target) {
            target.revoked = true;
            if (activeWriterSession === sessionId) activeWriterSession = null;
            return true;
          }
          return false;
        },
        revokeAllSessions: async () => 0,

        listMcpClients: async () => mcpClients.map((m) => ({ ...m })),
        createMcpClient: async (params: {
          label: string;
          role?: string;
          allowedNamespaces?: string[];
          ttl?: string;
          ttlHours?: number | null;
          expiresInHours?: number | null;
        }) => {
          perfSpy.lastCreateMcpParams = params as Record<string, unknown>;
          mcpCounter += 1;
          const clientId = `mcp-${mcpCounter}`;
          const ttl = params.ttl ?? 'hours24';
          const hours =
            params.ttlHours !== undefined
              ? params.ttlHours
              : params.expiresInHours !== undefined
                ? params.expiresInHours
                : ttl === 'hours24'
                  ? 24
                  : ttl === 'days7'
                    ? 168
                    : null;
          const rec = {
            clientId,
            label: params.label,
            role: params.role ?? 'observer',
            capabilities: {},
            allowedNamespaces: params.allowedNamespaces ?? ['fgaa.run'],
            ttl,
            createdAt: new Date().toISOString(),
            expiresAt: hours ? new Date(Date.now() + hours * 3_600_000).toISOString() : null,
            revoked: false,
          };
          mcpClients.unshift(rec);
          const host = settings.scope === 'lan' ? '192.168.1.20' : '127.0.0.1';
          return {
            ...rec,
            token: `mcp_bearer_secret_${mcpCounter}`,
            mcpEndpointUrl: `http://${host}:${settings.port}/agent/mcp`,
          };
        },
        revokeMcpClient: async (clientId: string) => {
          const target = mcpClients.find((m) => m.clientId === clientId);
          if (target) {
            target.revoked = true;
            return true;
          }
          return false;
        },
        updateAuthorization: async (params: {
          kind: 'session' | 'mcp' | 'peer';
          id: string;
          label?: string;
          ttl?: string;
        }) => {
          perfSpy.updateAuthorizationCalls.push(params as Record<string, unknown>);
          const computeExp = (ttl?: string) =>
            ttl === 'hours24'
              ? new Date(Date.now() + 24 * 3_600_000).toISOString()
              : ttl === 'days7'
                ? new Date(Date.now() + 7 * 24 * 3_600_000).toISOString()
                : null;
          if (params.kind === 'session') {
            const target = sessions.find((s) => s.sessionId === params.id);
            if (target) {
              if (params.label !== undefined) target.label = params.label;
              if (params.ttl !== undefined) {
                target.ttl = params.ttl;
                target.expiresAt = computeExp(params.ttl);
              }
            }
          } else if (params.kind === 'mcp') {
            const target = mcpClients.find((m) => m.clientId === params.id);
            if (target) {
              if (params.label !== undefined) target.label = params.label;
              if (params.ttl !== undefined) {
                target.ttl = params.ttl;
                target.expiresAt = computeExp(params.ttl);
              }
            }
          } else if (params.kind === 'peer') {
            const target = inboundPeers.find((p) => p.deviceId === params.id);
            if (target && params.label !== undefined) {
              target.deviceName = params.label;
            }
          }
        },

        localTakeover: async () => {
          controlEpoch += 1;
          activeWriterSession = null;
          return {
            instanceId: 'default-instance',
            newControlEpoch: controlEpoch,
            revokedWriterSession: null,
            cancelledPatchId: null,
            hostRevocationMicros: 500,
          };
        },
        localEmergencyStop: async () => {
          controlEpoch += 1;
          activeWriterSession = null;
          securityEvents.unshift({
            seq: securityEvents.length + 1,
            timestamp: new Date().toISOString(),
            channel: 'security_control',
            action: 'emergency_stop',
            outcome: 'allowed',
            statusCode: 200,
            sessionId: null,
            actorKind: 'local_user',
            instanceId: 'default-instance',
            runId: null,
            detail: 'stopped',
          });
          return {
            instanceId: 'default-instance',
            newControlEpoch: controlEpoch,
            revokedWriterSession: 'sess-claude',
            cancelledPatchId: null,
            hostRevocationMicros: 600,
          };
        },
        getRuntimeSnapshot: async () => ({
          snapshot: {
            instanceId: 'default-instance',
            connected: { value: true, observedAt: null, freshness: 'live', source: 'host_maa_state', sequence: 1 },
            runId: null,
            nativeTaskId: null,
            taskId: null,
            mode: null,
            profileId: 'default-instance',
            region: 'CN',
            status: 'idle',
            finishReason: null,
            stopAfterRun: { value: null, observedAt: null, freshness: 'unknown', source: 'unavailable', sequence: null },
            completedRuns: { value: null, observedAt: null, freshness: 'unknown', source: 'unavailable', sequence: null },
            refillsConsumed: { value: null, observedAt: null, freshness: 'unknown', source: 'unavailable', sequence: null },
            ceDrops: { value: null, observedAt: null, freshness: 'unknown', source: 'unavailable', sequence: null },
            currentAp: { value: null, observedAt: null, freshness: 'unknown', source: 'unavailable', sequence: null },
            appleInventory: { value: null, observedAt: null, freshness: 'unknown', source: 'unavailable', sequence: null },
            currentWave: { value: null, observedAt: null, freshness: 'unknown', source: 'unavailable', sequence: null },
            currentTurn: { value: null, observedAt: null, freshness: 'unknown', source: 'unavailable', sequence: null },
            lastBoundarySeq: null,
            lastPatchState: null,
            epochs: buildStatus().arbiterSummary.epochs,
            controlState: { state: 'idle' },
            lastSequence: 0,
            updatedAt: new Date().toISOString(),
          },
          arbiter: buildStatus().arbiterSummary,
        }),

        listDrafts: async () => {
          perfSpy.listDraftsCalls += 1;
          return [];
        },
        getDraft: async () => null,
        rejectDraft: async () => true,
        promoteDraft: async () => ({ draftId: '', entryId: '', entryName: '', libraryRevision: 1 }),
        getAuditSummary: async () => ({
          auditPath: 'data/fgaa/agent-console/audit.jsonl',
          securityEvents,
          readAggregates: [],
        }),

        scanLanPeers: async () => [
          {
            deviceId: 'android-k80-01',
            deviceName: 'REDMI K80',
            platform: 'android',
            ip: '192.168.1.88',
            port: 12702,
            protocolVersion: 1,
            acceptingPairRequests: true,
            transport: 'mdns+udp',
            discoveredAt: new Date().toISOString(),
          },
        ],
        listInboundTrustedPeers: async () => inboundPeers.map((p) => ({ ...p })),
        listPendingPairChallenges: async () => [],
        approvePairChallenge: async () => {
          const rec = {
            deviceId: 'peer-in-1',
            deviceName: 'Windows 电脑',
            platform: 'windows',
            role: 'operator',
            capabilities: {},
            lastKnownIp: '192.168.1.50',
            lastKnownPort: 12702,
            pairedAt: new Date().toISOString(),
            lastSeenAt: null,
            revoked: false,
          };
          inboundPeers.push(rec);
          return rec;
        },
        denyPairChallenge: async () => true,
        revokeInboundPeer: async (deviceId: string) => {
          const t = inboundPeers.find((p) => p.deviceId === deviceId);
          if (t) t.revoked = true;
          return true;
        },

        listRemotePeers: async () => remotePeers.map((p) => ({ ...p })),
        pairRemotePeer: async () => ({
          challengeId: 'chal-482917',
          verifyCode: '482-917',
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
          status: 'pending',
        }),
        pollRemotePair: async (params: {
          deviceId: string;
          deviceName: string;
          platform: string;
          ip: string;
          port: number;
          requestedRole?: string;
        }) => {
          const peer = {
            deviceId: params.deviceId,
            deviceName: params.deviceName,
            platform: params.platform,
            ip: params.ip,
            port: params.port,
            grantedRole: params.requestedRole ?? 'observer',
            grantedCapabilities: {},
            tokenHint: '****917a',
            expectedProfileId: 'jp-alt-account',
            expectedRegion: 'JP',
            pairedAt: new Date().toISOString(),
            lastConnectedAt: new Date().toISOString(),
          };
          const idx = remotePeers.findIndex((p) => p.deviceId === peer.deviceId);
          if (idx >= 0) remotePeers[idx] = peer;
          else remotePeers.push(peer);
          return { approved: true, peer };
        },
        removeRemotePeer: async () => true,
        remoteProxyStatus: async () => ({
          status: 200,
          endpointIp: '192.168.1.88',
          endpointPort: 12702,
          rediscoveredViaIpDrift: false,
          body: {
            ok: true,
            snapshot: {
              profileId: 'jp-alt-account',
              region: 'JP',
              status: 'running',
              runId: 'run-android-jp-01',
              epochs: { controlEpoch: 4, runConfigRevision: 9 },
            },
          },
        }),
        remoteProxyAction: async () => ({ status: 202, endpointIp: '192.168.1.88', endpointPort: 12702, rediscoveredViaIpDrift: false, body: { ok: true } }),
        remoteProxyValidatePatch: async () => ({ status: 200, endpointIp: '192.168.1.88', endpointPort: 12702, rediscoveredViaIpDrift: false, body: { ok: true } }),
        remoteProxyStagePatch: async () => ({ status: 202, endpointIp: '192.168.1.88', endpointPort: 12702, rediscoveredViaIpDrift: false, body: { ok: true } }),
        remoteProxySaveDraft: async () => ({ status: 201, endpointIp: '192.168.1.88', endpointPort: 12702, rediscoveredViaIpDrift: false, body: { ok: true } }),
        notifyAi6RecoveryState: async () => {},
        updateSqPolicy: async (next: typeof sqRefillPolicy) => {
          perfSpy.sqPolicyCalls.push({ ...next });
          sqRefillPolicy = { ...next };
          return { ...sqRefillPolicy };
        },
        updateFallbackInputPolicy: async (enabled: boolean) => {
          settings.fallbackInputEnabled = Boolean(enabled);
          return settings.fallbackInputEnabled;
        },
        updateLocalWebhook: async (url: string | null) => {
          perfSpy.webhookCalls.push(url);
          settings.localWebhookUrl = url;
          return settings.localWebhookUrl;
        },
        getRecentTraces: async () => {
          perfSpy.getRecentTracesCalls += 1;
          return [];
        },
        getCampaignLedger: async () => {
          perfSpy.getCampaignLedgerCalls += 1;
          return null;
        },
        resetCampaignLedger: async () => null,
        replySimulation: async () => true,
      };
    },
    {
      android: Boolean(options?.android),
      initialEnabled: Boolean(options?.initialEnabled),
      initialScope: options?.initialScope,
      seedActiveControl: Boolean(options?.seedActiveControl),
      prePairedMismatchPeer: Boolean(options?.prePairedMismatchPeer),
    },
  );
}

async function dismissStartup(page: Page) {
  const skipDev = page.getByRole('button', { name: '跳过（DEV）', exact: true });
  if (await skipDev.isVisible({ timeout: 2000 }).catch(() => false)) {
    await skipDev.click();
  }
  const chaldeaSkip = page.locator('#fgaa-chaldea-startup-skip');
  if (await chaldeaSkip.isVisible({ timeout: 1500 }).catch(() => false)) {
    await chaldeaSkip.click();
  }
  const closeToast = page.locator('[data-sonner-toast] button[aria-label="Close toast"]');
  while (await closeToast.first().isVisible({ timeout: 200 }).catch(() => false)) {
    await closeToast.first().click().catch(() => {});
  }
}

async function assertNoHorizontalOverflow(page: Page, label: string) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(
    metrics.scrollWidth,
    `Horizontal overflow detected at ${label}: scrollWidth=${metrics.scrollWidth} > innerWidth=${metrics.innerWidth}`,
  ).toBeLessThanOrEqual(metrics.innerWidth + 1);
}

async function openRemoteControlSettings(page: Page) {
  await page.getByRole('tab', { name: '全局设置', exact: true }).click();
  const settingsRoot = page.locator('#fgaa-page-settings');
  const nav = settingsRoot.getByRole('navigation', { name: '设置', exact: true });
  await nav.getByRole('button', { name: '云端与协作', exact: true }).click();
  await settingsRoot.locator('#settings-sub-fgaa-agent-console').click();
  const consolePage = page.getByTestId('agent-console-settings-page');
  await expect(consolePage).toBeVisible();
  return consolePage;
}

test.describe('Radically Simplified Remote Control E2E', () => {
  test('4-state progressive disclosure: State A (1 switch) -> State B (copy/more/safety defaults) -> State D (SQ empty-default confirm & instant off) + performance', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width: 1280, height: 720 });
    await setupCommonRoutes(page);
    await installMockAgentConsoleBridge(page);

    await page.goto('/');
    await dismissStartup(page);

    const consolePage = await openRemoteControlSettings(page);

    // --- State A: OFF -> literally 1 switch + calm muted footer note, ZERO subpages/jargon ---
    await expect(consolePage.getByRole('switch')).toHaveCount(1);
    await expect(consolePage.getByRole('button')).toHaveCount(0);
    await expect(consolePage.getByRole('tab')).toHaveCount(0);
    await expect(consolePage.getByTestId('agent-console-off-note')).toContainText('默认禁止消耗圣晶石');
    await expect(consolePage).not.toContainText('12702');
    await expect(consolePage).not.toContainText('保存并应用');
    await expect(consolePage).not.toContainText('高级设置');
    await maybeCaptureScreenshot(page, 'state-a-off-light.png');

    // Performance check: loadAll must NOT fetch drafts, traces, or ledger
    const perf = await page.evaluate(
      () =>
        (window as unknown as {
          __FGAA_CONSOLE_SPY__: {
            listDraftsCalls: number;
            getRecentTracesCalls: number;
            getCampaignLedgerCalls: number;
          };
        }).__FGAA_CONSOLE_SPY__,
    );
    expect(perf.listDraftsCalls).toBe(0);
    expect(perf.getRecentTracesCalls).toBe(0);
    expect(perf.getCampaignLedgerCalls).toBe(0);

    // --- State B: Toggle ON -> auto-starts on default LAN scope with live LAN address ---
    await consolePage.getByRole('switch', { name: '允许远程控制' }).click();
    await expect(consolePage).toContainText('等待连接 · 局域网 192.168.1.20:12702');
    const lanScopeBtn = consolePage.getByTestId('agent-console-scope-lan');
    const localScopeBtn = consolePage.getByTestId('agent-console-scope-loopback');
    await expect(lanScopeBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(localScopeBtn).toHaveAttribute('aria-pressed', 'false');
    await expect(consolePage.getByTestId('agent-console-copy-connection-btn')).toBeVisible();
    await expect(consolePage.getByTestId('agent-console-more-methods-btn')).toBeVisible();

    // Safety defaults per #202: Screenshot ON, Emergency Touch ON, SQ Refill OFF
    const shotSwitch = consolePage.getByRole('switch', { name: '允许查看游戏截图' });
    const touchSwitch = consolePage.getByRole('switch', { name: '允许应急触控' });
    const sqSwitch = consolePage.getByRole('switch', { name: '允许使用圣晶石回体' });
    await expect(shotSwitch).toBeChecked();
    await expect(consolePage).not.toContainText('自动隐藏昵称');
    await expect(touchSwitch).toBeChecked();
    await expect(sqSwitch).not.toBeChecked();
    await expect(consolePage.locator('input[type="number"]')).toHaveCount(0);
    await maybeCaptureScreenshot(page, 'state-b-on-light.png');

    // Permission segmented toggle: 仅查看 (default) -> 允许刷本 shows dynamic 1-line helper
    await consolePage.getByTestId('agent-console-perm-operator').click();
    await expect(consolePage).toContainText('只能使用本机已有方案和资源限额。');

    // TTL dropdown in Block 1: default 本次运行, exposes all 4 options (本次运行 / 1 天 / 7 天 / 永久)
    const ttlSelectTrigger = consolePage.getByTestId('agent-console-ttl-select').getByRole('button', {
      name: '有效期',
    });
    await expect(ttlSelectTrigger).toContainText('本次运行');
    await ttlSelectTrigger.click();
    const ttlListbox = page.getByRole('listbox');
    await expect(ttlListbox.getByRole('option', { name: '本次运行', exact: true })).toBeVisible();
    await expect(ttlListbox.getByRole('option', { name: '1 天', exact: true })).toBeVisible();
    await expect(ttlListbox.getByRole('option', { name: '7 天', exact: true })).toBeVisible();
    await expect(ttlListbox.getByRole('option', { name: '永久', exact: true })).toBeVisible();
    await ttlListbox.getByRole('option', { name: '7 天', exact: true }).click();
    await expect(ttlSelectTrigger).toContainText('7 天');

    // One-click Copy Connection Info -> auto-issues operator session with selected 7-day TTL & LAN short-link connect flow
    await consolePage.getByTestId('agent-console-copy-connection-btn').click();
    await expect(consolePage.getByTestId('agent-console-copy-connection-btn')).toContainText('已复制');
    const copiedInfo = await page.evaluate(
      () => (window as unknown as { __FGAA_LAST_COPIED__?: string }).__FGAA_LAST_COPIED__,
    );
    expect(copiedInfo).toContain('http://192.168.1.20:12702/agent/connect?token=tok_live_1_xyz987');
    expect(copiedInfo).toContain('http://192.168.1.20:12702/agent/api/v1/status');
    expect(copiedInfo).toContain('http://192.168.1.20:12702/agent/manual');
    expect(copiedInfo).toContain('Wi-Fi');
    expect(copiedInfo).not.toContain('/agent/s/tok_live_1_xyz987/');

    const lastCreateParams = await page.evaluate(
      () =>
        (window as unknown as {
          __FGAA_CONSOLE_SPY__: {
            lastCreateSessionParams: {
              role: string;
              ttl: string;
              capabilities: Record<string, boolean>;
            } | null;
          };
        }).__FGAA_CONSOLE_SPY__.lastCreateSessionParams,
    );
    expect(lastCreateParams?.role).toBe('operator');
    expect(lastCreateParams?.ttl).toBe('days7');
    expect(lastCreateParams?.capabilities.allowDeclarativeBatchStart).toBe(true);
    expect(lastCreateParams?.capabilities.allowSanitizedScreenshot).toBe(true);
    expect(lastCreateParams?.capabilities.allowFallbackInput).toBe(true);

    // Authorized block now shows the new client with added date & 7-day expiry (never raw ISO string)
    const firstAuthRow = consolePage.getByTestId('agent-console-authorized-row').first();
    await expect(consolePage.getByTestId('agent-console-authorized-row')).toHaveCount(1);
    await expect(firstAuthRow).toContainText(/\d{4}-\d{2}-\d{2} 添加/);
    await expect(firstAuthRow).toContainText('7 天有效');
    await expect(firstAuthRow).not.toContainText(/T\d{2}:\d{2}/);

    // Edit name + expiry via Pencil modal -> validates empty name, persists & updates row immediately
    await consolePage.getByTestId('agent-console-edit-session-sess-1').click();
    const editModal = page.getByTestId('agent-console-edit-modal');
    await expect(editModal).toBeVisible();
    const editNameInput = editModal.getByTestId('agent-console-edit-name-input');
    await expect(editNameInput).toHaveValue('AI 助手');
    await editNameInput.fill('   ');
    await editModal.getByTestId('agent-console-edit-save-btn').click();
    await expect(editModal).toContainText('名称不能为空。');

    await editNameInput.fill('我的刷本助手');
    await editModal.getByTestId('agent-console-edit-ttl-select').getByRole('button', { name: '有效期' }).click();
    await page.getByRole('listbox').getByRole('option', { name: '永久', exact: true }).click();
    await editModal.getByTestId('agent-console-edit-save-btn').click();
    await expect(editModal).toBeHidden();

    await expect(firstAuthRow).toContainText('我的刷本助手');
    await expect(firstAuthRow).toContainText('永久有效');
    const authUpdates = await page.evaluate(
      () =>
        (window as unknown as {
          __FGAA_CONSOLE_SPY__: {
            updateAuthorizationCalls: Array<{ kind: string; id: string; label?: string; ttl?: string }>;
          };
        }).__FGAA_CONSOLE_SPY__.updateAuthorizationCalls,
    );
    expect(authUpdates).toEqual([
      { kind: 'session', id: 'sess-1', label: '我的刷本助手', ttl: 'persistent' },
    ]);

    // --- More Methods Sheet: MCP Copy (LAN URL + selected TTL), QR (instant on LAN -> SVG), LAN Pairing ---
    const reopenAddBtn = consolePage.getByTestId('agent-console-add-connection-btn');
    if (await reopenAddBtn.isVisible().catch(() => false)) {
      await reopenAddBtn.click();
    }
    await consolePage.getByTestId('agent-console-more-methods-btn').click();
    const moreSheet = page.getByTestId('agent-console-more-sheet');
    await expect(moreSheet).toBeVisible();
    await page.getByTestId('agent-console-more-mcp-btn').click();
    const copiedMcp = await page.evaluate(
      () => (window as unknown as { __FGAA_LAST_COPIED__?: string }).__FGAA_LAST_COPIED__,
    );
    expect(copiedMcp).toContain('"mcpServers"');
    expect(copiedMcp).toContain('http://192.168.1.20:12702/agent/mcp');
    expect(copiedMcp).toContain('mcp_bearer_secret_1');
    const lastMcpParams = await page.evaluate(
      () =>
        (window as unknown as {
          __FGAA_CONSOLE_SPY__: {
            lastCreateMcpParams: { ttl?: string; ttlHours?: number | null } | null;
          };
        }).__FGAA_CONSOLE_SPY__.lastCreateMcpParams,
    );
    expect(lastMcpParams?.ttl).toBe('days7');
    expect(lastMcpParams?.ttlHours).toBe(168);
    await expect(consolePage.getByTestId('agent-console-authorized-row')).toHaveCount(2);

    // 1-tap toggle from 局域网 -> 仅本机 (NO confirm dialog, NO Save button) updates live status
    await localScopeBtn.click();
    await expect(consolePage).toContainText('等待连接 · 仅本机');
    await expect(localScopeBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(lanScopeBtn).toHaveAttribute('aria-pressed', 'false');

    // 1-tap toggle back to 局域网 immediately restores live LAN address
    await lanScopeBtn.click();
    await expect(consolePage).toContainText('等待连接 · 局域网 192.168.1.20:12702');
    await expect(lanScopeBtn).toHaveAttribute('aria-pressed', 'true');

    // Re-open connection builder via "添加连接" -> QR flow opens directly on LAN without extra prompt
    const addBtn = consolePage.getByTestId('agent-console-add-connection-btn');
    if (await addBtn.isVisible().catch(() => false)) {
      await addBtn.click();
    }
    await consolePage.getByTestId('agent-console-more-methods-btn').click();
    await page.getByTestId('agent-console-more-qr-btn').click();
    const qrModal = page.getByTestId('agent-console-qr-modal');
    await expect(qrModal).toBeVisible();
    await expect(qrModal.locator('svg[role="img"] path')).toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(qrModal).toBeHidden();

    // LAN pairing auto-scans on open without a Scan button, displays 6-digit code, auto-completes
    if (await addBtn.isVisible().catch(() => false)) {
      await addBtn.click();
    }
    await consolePage.getByTestId('agent-console-more-methods-btn').click();
    await page.getByTestId('agent-console-more-pair-btn').click();
    const lanModal = page.getByTestId('agent-console-lan-modal');
    await expect(lanModal).toBeVisible();
    await expect(lanModal).not.toContainText('配对编号');
    await expect(lanModal).not.toContainText('192.168.1.88');
    await expect(lanModal.getByText('REDMI K80')).toBeVisible();
    await lanModal.getByRole('button', { name: '连接', exact: true }).click();
    await expect(page.getByTestId('agent-console-pair-verify-code')).toContainText('482 917');
    await expect(lanModal).toBeHidden({ timeout: 5000 });

    // Local-UI-only Event Webhook modal inside `···` More sheet: validate, save, and clear
    if (await addBtn.isVisible().catch(() => false)) {
      await addBtn.click();
    }
    await consolePage.getByTestId('agent-console-more-methods-btn').click();
    await page.getByTestId('agent-console-more-webhook-btn').click();
    const webhookModal = page.getByTestId('agent-console-webhook-modal');
    await expect(webhookModal).toBeVisible();
    const webhookInput = webhookModal.getByTestId('agent-console-webhook-input');
    await webhookInput.fill('ftp://invalid.local/hook');
    await webhookModal.getByTestId('agent-console-webhook-save-btn').click();
    await expect(webhookModal).toContainText('请输入有效的 http:// 或 https:// 地址。');
    await webhookInput.fill('http://127.0.0.1:8787/hook');
    await webhookModal.getByTestId('agent-console-webhook-save-btn').click();
    await expect(webhookModal).toBeHidden();

    if (await addBtn.isVisible().catch(() => false)) {
      await addBtn.click();
    }
    await consolePage.getByTestId('agent-console-more-methods-btn').click();
    await expect(page.getByTestId('agent-console-more-webhook-btn')).toContainText('已配置推送回调地址');
    await page.getByTestId('agent-console-more-webhook-btn').click();
    await expect(webhookModal).toBeVisible();
    await expect(webhookModal.getByTestId('agent-console-webhook-input')).toHaveValue(
      'http://127.0.0.1:8787/hook',
    );
    await webhookModal.getByTestId('agent-console-webhook-clear-btn').click();
    await expect(webhookModal).toBeHidden();

    const webhookCalls = await page.evaluate(
      () =>
        (window as unknown as {
          __FGAA_CONSOLE_SPY__: { webhookCalls: Array<string | null> };
        }).__FGAA_CONSOLE_SPY__.webhookCalls,
    );
    expect(webhookCalls).toEqual(['http://127.0.0.1:8787/hook', null]);

    // --- State D: Safety Switches (Screenshot instant, Touch instant-off & confirm-on, SQ empty-default confirm & instant-off) ---
    await shotSwitch.click();
    await expect(shotSwitch).not.toBeChecked();
    await shotSwitch.click();
    await expect(shotSwitch).toBeChecked();

    await touchSwitch.click();
    await expect(touchSwitch).not.toBeChecked();
    await touchSwitch.click();
    await expect(page.getByText('确认开启应急触控？')).toBeVisible();
    await page.getByRole('button', { name: '取消', exact: true }).click();
    await expect(touchSwitch).not.toBeChecked();
    await touchSwitch.click();
    await page.getByRole('button', { name: '确认开启', exact: true }).click();
    await expect(touchSwitch).toBeChecked();

    // SQ Refill: Pure switch with confirm-on-enable and ZERO number inputs / cap / floor fields!
    await sqSwitch.click();
    await expect(consolePage.locator('input[type="number"]')).toHaveCount(0);
    await expect(page.getByText('确认开启圣晶石回体？')).toBeVisible();
    await page.getByRole('button', { name: '取消', exact: true }).click();
    await expect(sqSwitch).not.toBeChecked();

    await sqSwitch.click();
    await page.getByRole('button', { name: '确认开启', exact: true }).last().click();
    await expect(sqSwitch).toBeChecked();
    await expect(consolePage.locator('input[type="number"]')).toHaveCount(0);
    await expect(consolePage).toContainText('已允许刷本助手使用圣晶石回体，仅可在此设备上关闭。');
    await expect(consolePage).not.toContainText('本周期最多使用');
    await expect(consolePage).not.toContainText('至少保留');
    await maybeCaptureScreenshot(page, 'state-d-sq-light.png');

    // SQ Refill: Turning OFF is IMMEDIATE (NO confirm dialog, NO Save button!)
    await sqSwitch.click();
    await expect(sqSwitch).not.toBeChecked();
    await expect(consolePage).toContainText('当前禁止消耗圣晶石。');

    const sqCalls = await page.evaluate(
      () =>
        (window as unknown as {
          __FGAA_CONSOLE_SPY__: {
            sqPolicyCalls: Array<{
              allowSqRefill: boolean;
            }>;
          };
        }).__FGAA_CONSOLE_SPY__.sqPolicyCalls,
    );
    expect(sqCalls).toEqual([{ allowSqRefill: true }, { allowSqRefill: false }]);

    await assertNoHorizontalOverflow(page, 'desktop-1280x720-simplified');
  });

  test('State C: Active external controller, instant Emergency Stop, per-client Revoke, Recent Activity expand + modal, and RemoteTargetSwitcher T29 guard', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width: 1280, height: 720 });
    await setupCommonRoutes(page);
    await installMockAgentConsoleBridge(page, {
      initialEnabled: true,
      seedActiveControl: true,
      prePairedMismatchPeer: true,
    });

    await page.goto('/');
    await dismissStartup(page);

    const consolePage = await openRemoteControlSettings(page);

    // State C: Active controller + Emergency Stop right at top of Block 1
    await expect(consolePage).toContainText('Claude 正在控制 · 局域网 192.168.1.20:12702');
    const emergencyBtn = consolePage.getByTestId('agent-console-emergency-stop-btn');
    await expect(emergencyBtn).toBeVisible();
    await expect(consolePage.getByTestId('agent-console-scope-lan')).toHaveAttribute('aria-pressed', 'true');
    await expect(consolePage.getByTestId('agent-console-authorized-row')).toHaveCount(2);
    await expect(consolePage).toContainText(
      /允许刷本 · 192\.168\.1\.50 · \d{4}-\d{2}-\d{2} 添加 · 本次运行有效 · 正在控制/,
    );
    await expect(consolePage.getByTestId('agent-console-authorized-row').nth(1)).toContainText(
      /仅查看 · \d{4}-\d{2}-\d{2} 添加 · 本次运行有效/,
    );
    await expect(consolePage).toContainText('OpenClaw');
    await expect(consolePage).not.toContainText('T14:28:00Z');
    await maybeCaptureScreenshot(page, 'state-c-active-emergency-light.png');

    // Clicking Emergency Stop executes immediately without confirm dialog and reclaims control
    await emergencyBtn.click();
    await expect(emergencyBtn).toBeHidden();
    await expect(consolePage).toContainText('等待连接 · 局域网 192.168.1.20:12702');

    // Revoke OpenClaw without affecting Claude
    await page.getByTestId('agent-console-revoke-session-sess-openclaw').click();
    await expect(consolePage.getByTestId('agent-console-authorized-row')).toHaveCount(1);
    await expect(consolePage).toContainText('Claude');
    await expect(consolePage).not.toContainText('OpenClaw');

    // Recent Activity expands inline (natural language, zero HTTP codes / raw actions / log path)
    await consolePage.getByTestId('agent-console-recent-activity-toggle').click();
    const activityList = consolePage.getByTestId('agent-console-recent-activity-list');
    await expect(activityList).toBeVisible();
    await expect(activityList).toContainText('已拦截圣晶石回体请求');
    await expect(activityList).toContainText('已执行紧急停止');
    await expect(activityList).not.toContainText('403');
    await expect(activityList).not.toContainText('audit.jsonl');

    // View more opens clean modal timeline
    await consolePage.getByTestId('agent-console-view-all-activity-btn').click();
    const activityModal = page.getByTestId('agent-console-activity-modal');
    await expect(activityModal).toBeVisible();
    await expect(activityModal).toContainText('Claude 启动了刷本任务');
    await page.keyboard.press('Escape');
    await expect(activityModal).toBeHidden();

    // AI Assistant RemoteTargetSwitcher T29 mismatch banner regression check
    await page.getByRole('tab', { name: 'AI 助手', exact: true }).click();
    const targetSelect = page.getByTestId('fgaa-remote-target-select');
    await targetSelect.selectOption('android-k80-01');
    await expect(page.getByTestId('fgaa-remote-profile-mismatch-banner')).toBeVisible();
    await page.getByTestId('fgaa-remote-target-disconnect').click();
    await expect(page.getByTestId('fgaa-remote-profile-mismatch-banner')).toBeHidden();
  });

  test('Light, Dark, Pearl accent contrast + Desktop (1280x720) & Mobile (390x844, 844x390) zero overflow', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width: 1280, height: 720 });
    await setupCommonRoutes(page);
    await installMockAgentConsoleBridge(page, { initialEnabled: true });

    await page.goto('/');
    await dismissStartup(page);

    // Light + Pearl accent check
    await page.getByRole('tab', { name: '全局设置', exact: true }).click();
    const settingsRoot = page.locator('#fgaa-page-settings');
    const nav = settingsRoot.getByRole('navigation', { name: '设置', exact: true });
    await nav.getByRole('button', { name: '外观', exact: true }).click();
    await settingsRoot.getByRole('button', { name: '浅色', exact: true }).click();
    const pearlBtn = settingsRoot.getByRole('button', { name: /珍珠/ });
    if (await pearlBtn.isVisible().catch(() => false)) {
      await pearlBtn.click();
    }

    await nav.getByRole('button', { name: '云端与协作', exact: true }).click();
    await settingsRoot.locator('#settings-sub-fgaa-agent-console').click();
    await expect(page.getByTestId('agent-console-settings-page')).toBeVisible();

    const pearlContrast = await page.evaluate(() => {
      const rootStyle = getComputedStyle(document.documentElement);
      const onAccent = rootStyle.getPropertyValue('--color-on-accent').trim();
      const btn = document.querySelector('[data-testid="agent-console-copy-connection-btn"]');
      const btnColor = btn ? getComputedStyle(btn).color : '';
      const btnBg = btn ? getComputedStyle(btn).backgroundColor : '';
      return { onAccent, btnColor, btnBg };
    });
    expect(pearlContrast.onAccent.length).toBeGreaterThan(0);
    expect(pearlContrast.btnColor).not.toBe(pearlContrast.btnBg);
    await assertNoHorizontalOverflow(page, 'light-pearl-1280x720');

    // Dark theme check
    await nav.getByRole('button', { name: '外观', exact: true }).click();
    await settingsRoot.getByRole('button', { name: '深色', exact: true }).click();
    await expect(page.locator('html')).toHaveClass(/dark/);
    await nav.getByRole('button', { name: '云端与协作', exact: true }).click();
    await settingsRoot.locator('#settings-sub-fgaa-agent-console').click();
    await expect(page.getByTestId('agent-console-settings-page')).toBeVisible();
    await assertNoHorizontalOverflow(page, 'dark-1280x720');
    await maybeCaptureScreenshot(page, 'state-b-on-dark.png');

    // Switch back to Light + default accent before Mobile Android check
    await nav.getByRole('button', { name: '外观', exact: true }).click();
    await settingsRoot.getByRole('button', { name: '浅色', exact: true }).click();
    const emeraldBtn = settingsRoot.getByRole('button', { name: /翠|绿|Emerald/i }).first();
    if (await emeraldBtn.isVisible().catch(() => false)) {
      await emeraldBtn.click();
    }

    // Mobile Android Portrait (390x844) & Landscape (844x390) in Light theme
    await installMockAgentConsoleBridge(page, {
      android: true,
      initialEnabled: true,
      seedActiveControl: true,
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    await dismissStartup(page);

    await page.locator('#fgaa-mobile-menu-button').click();
    await page.locator('#fgaa-drawer-section-settings').click();
    await page.locator('#fgaa-drawer-settings').click();
    await page.locator('#settings-cat-fgaa-connect').click();
    await page.locator('#settings-sub-fgaa-agent-console').click();
    await expect(page.getByTestId('agent-console-settings-page')).toBeVisible();
    await expect(page.locator('header.fgaa-mobile-topbar')).toHaveCount(1);
    await assertNoHorizontalOverflow(page, 'mobile-portrait-390x844');
    await maybeCaptureScreenshot(page, 'state-b-mobile-390-light.png');

    // Open Edit modal on mobile sheet & verify zero overflow
    await page.getByTestId('agent-console-edit-session-sess-claude').click();
    await expect(page.getByTestId('agent-console-edit-modal')).toBeVisible();
    await assertNoHorizontalOverflow(page, 'mobile-portrait-390x844-edit-modal');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('agent-console-edit-modal')).toBeHidden();

    // Expand Add Connection on mobile to verify TTL dropdown & zero overflow
    await page.getByTestId('agent-console-add-connection-btn').click();
    await expect(page.getByTestId('agent-console-ttl-select')).toBeVisible();
    await assertNoHorizontalOverflow(page, 'mobile-portrait-390x844-add-builder');

    await page.setViewportSize({ width: 844, height: 390 });
    await page.waitForTimeout(150);
    await expect(page.locator('header.fgaa-mobile-topbar')).toHaveCount(1);
    await assertNoHorizontalOverflow(page, 'mobile-landscape-844x390');
  });
});
