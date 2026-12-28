import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import {
  Bell,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Laptop,
  Loader2,
  MoreHorizontal,
  OctagonAlert,
  Pencil,
  Plug,
  QrCode,
  Smartphone,
} from 'lucide-react';
import { toast } from 'sonner';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { ModalBody, ModalDialog, ModalFooter, ModalHeader } from '@/components/ui/Modal';
import { SelectInput } from '@/components/ui/SelectInput';
import { isPageVisible, startVisibilityAwarePolling } from '@/utils/visibilityPolling';
import {
  SettingsControlRow,
  SettingsPaneLayout,
  SettingsSectionBlock,
  SettingsSwitchRow,
  settingsInputClass,
  settingsPrimaryButtonClass,
  settingsSecondaryButtonClass,
} from '@/components/settings/SettingsPrimitives';
import {
  agentConsoleBridge,
  DEFAULT_AGENT_CONSOLE_FALLBACK_INPUT_ENABLED,
  DEFAULT_AGENT_CONSOLE_SCOPE,
  DEFAULT_AGENT_CONSOLE_SCREENSHOT_ENABLED,
  formatAddedDate,
  formatDisplayAddress,
  inferAuthorizationTtl,
  isLoopbackUrl,
  pickPreferredLanUrl,
  preferLanBaseUrl,
  resolveSessionConnectionUrls,
  SESSION_TTL_OPTIONS,
  ttlToMcpHours,
  type PendingPairChallenge,
} from './agentConsoleBridge';
import { renderQrSvg } from './qrSvg';
import {
  DEFAULT_SQ_REFILL_POLICY,
  type AgentConsoleSettings,
  type AgentConsoleStatusDto,
  type AuditEntry,
  type AuditSummaryDto,
  type BindScope,
  type CreatedSessionDto,
  type DiscoveredLanPeer,
  type McpClientSummaryDto,
  type PairRequestOutcome,
  type ScreenshotGateSettings,
  type SessionCapabilities,
  type SessionRole,
  type SessionSummary,
  type SessionTtl,
  type SqRefillPolicy,
  type TrustedPeerSummaryDto,
} from './types';

type PermissionMode = 'observer' | 'operator';

interface AuthorizedItem {
  key: string;
  kind: 'session' | 'mcp' | 'peer';
  id: string;
  name: string;
  role: SessionRole;
  ttl: SessionTtl | null;
  expiresAt: string | null;
  isControlling: boolean;
  lastSeenAt: string | null;
  createdAt: string;
  boundClientIp?: string | null;
  boundNetworkLabel?: string | null;
}

interface ActivityItem {
  id: string;
  timeText: string;
  text: string;
  tone: 'normal' | 'warning' | 'error';
}

const DEFAULT_UI_SCREENSHOT_SETTINGS: ScreenshotGateSettings = {
  enabled: DEFAULT_AGENT_CONSOLE_SCREENSHOT_ENABLED,
  maxFrameAgeMs: 5000,
};

function validateWebhookUrlInput(raw: string): { ok: true; value: string | null } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  if (trimmed.length > 512) return { ok: false };
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return { ok: false };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false };
    }
    if (!parsed.hostname) return { ok: false };
    return { ok: true, value: trimmed };
  } catch {
    return { ok: false };
  }
}

const getErrorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

const formatVerifyCode = (code: string) => {
  const digits = code.replace(/[^0-9]/g, '');
  return digits.length === 6 ? `${digits.slice(0, 3)} ${digits.slice(3)}` : code.replace(/-/g, ' ');
};

const formatTimeHHMM = (iso: string | null | undefined) => {
  if (!iso) return '--:--';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '--:--';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

async function writeClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return false;
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

const buildMcpConfigSnippet = (endpointUrl: string, token: string) =>
  JSON.stringify(
    { mcpServers: { fgaa: { url: endpointUrl, headers: { Authorization: `Bearer ${token}` } } } },
    null,
    2,
  );

function buildActivityTimeline(
  audit: AuditSummaryDto | null,
  clientNameById: Map<string, string>,
  t: (key: string, opts?: Record<string, unknown>) => string,
): ActivityItem[] {
  if (!audit) return [];
  const combined: AuditEntry[] = [...(audit.securityEvents ?? []), ...(audit.readAggregates ?? [])].sort(
    (a, b) => b.timestamp.localeCompare(a.timestamp) || b.seq - a.seq,
  );

  const items: ActivityItem[] = [];
  let statusGroup: { actor: string; count: number; id: string; timeText: string } | null = null;
  const flushStatus = () => {
    if (!statusGroup) return;
    items.push({
      id: statusGroup.id,
      timeText: statusGroup.timeText,
      text:
        statusGroup.count > 1
          ? t('agentConsole.activity.eventStatusReadGrouped', {
              actor: statusGroup.actor,
              count: statusGroup.count,
            })
          : t('agentConsole.activity.eventStatusRead', { actor: statusGroup.actor }),
      tone: 'normal',
    });
    statusGroup = null;
  };

  for (const entry of combined) {
    const actor =
      (entry.sessionId ? clientNameById.get(entry.sessionId) : undefined) ??
      (entry.actorKind === 'local' || entry.actorKind === 'local_user'
        ? t('agentConsole.activity.actorLocal')
        : entry.actorKind === 'peer'
          ? t('agentConsole.activity.actorPeer')
          : t('agentConsole.activity.actorExternal'));
    const action = (entry.action || '').toLowerCase();
    const outcome = (entry.outcome || '').toLowerCase();
    const isBlocked = outcome === 'denied' || outcome === 'rejected';
    const isError = outcome === 'error';
    const timeText = formatTimeHHMM(entry.timestamp);

    if (entry.channel === 'read_aggregate' || action.includes('status') || action.includes('snapshot')) {
      if (statusGroup && statusGroup.actor === actor) {
        statusGroup.count += 1;
      } else {
        flushStatus();
        statusGroup = { actor, count: 1, id: `act-${entry.seq}-${entry.timestamp}`, timeText };
      }
      continue;
    }

    flushStatus();
    let tone: ActivityItem['tone'] = 'normal';
    let text: string;

    if (action.includes('sq') && (isBlocked || action.includes('block'))) {
      text = t('agentConsole.activity.eventSqBlocked');
      tone = 'warning';
    } else if (action.includes('emergency')) {
      text = t('agentConsole.activity.eventEmergencyStop');
      tone = 'error';
    } else if (action.includes('takeover')) {
      text = t('agentConsole.activity.eventLocalTakeover');
    } else if (action.includes('screenshot')) {
      text = isBlocked
        ? t('agentConsole.activity.eventBlockedGeneric', { actor })
        : t('agentConsole.activity.eventScreenshot', { actor });
      if (isBlocked) tone = 'warning';
    } else if (action.includes('fallback') || action.includes('touch') || action.includes('tap')) {
      text = isBlocked
        ? t('agentConsole.activity.eventBlockedGeneric', { actor })
        : t('agentConsole.activity.eventTouch', { actor });
      if (isBlocked) tone = 'warning';
    } else if (action.includes('sq')) {
      text = t('agentConsole.activity.eventSqUpdated');
    } else if (action.includes('mcp')) {
      text = action.includes('revoke')
        ? t('agentConsole.activity.eventMcpRevoked')
        : t('agentConsole.activity.eventMcpCreated');
    } else if (action.includes('session')) {
      text = action.includes('revoke')
        ? t('agentConsole.activity.eventSessionRevoked')
        : t('agentConsole.activity.eventSessionCreated');
    } else if (action.includes('peer')) {
      text = action.includes('revoke')
        ? t('agentConsole.activity.eventPeerRevoked')
        : t('agentConsole.activity.eventPeerPaired');
    } else if (action.includes('batch') || action.includes('start')) {
      text = t('agentConsole.activity.eventRunStarted', { actor });
    } else if (action.includes('pause')) {
      text = t('agentConsole.activity.eventRunPaused', { actor });
    } else if (action.includes('resume')) {
      text = t('agentConsole.activity.eventRunResumed', { actor });
    } else if (action.includes('stop') || action.includes('cancel')) {
      text = t('agentConsole.activity.eventRunStopped', { actor });
    } else if (isBlocked) {
      text = t('agentConsole.activity.eventBlockedGeneric', { actor });
      tone = 'warning';
    } else if (isError) {
      text = t('agentConsole.activity.eventErrorGeneric', { actor });
      tone = 'error';
    } else {
      text = t('agentConsole.activity.eventGeneric', { actor });
    }

    items.push({ id: `act-${entry.seq}-${entry.timestamp}`, timeText, text, tone });
  }

  flushStatus();
  return items;
}

export function AgentConsoleSettingsPage() {
  const { t } = useTranslation('fgaa');

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [emergencyBusy, setEmergencyBusy] = useState(false);

  const [status, setStatus] = useState<AgentConsoleStatusDto | null>(null);
  const [settings, setSettings] = useState<AgentConsoleSettings | null>(null);
  const [screenshotSettings, setScreenshotSettings] = useState<ScreenshotGateSettings>(
    DEFAULT_UI_SCREENSHOT_SETTINGS,
  );
  const [fallbackInputEnabled, setFallbackInputEnabled] = useState<boolean>(
    DEFAULT_AGENT_CONSOLE_FALLBACK_INPUT_ENABLED,
  );
  const [sqPolicy, setSqPolicy] = useState<SqRefillPolicy>(DEFAULT_SQ_REFILL_POLICY);
  const [localWebhookUrl, setLocalWebhookUrl] = useState<string | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [mcpClients, setMcpClients] = useState<McpClientSummaryDto[]>([]);
  const [inboundPeers, setInboundPeers] = useState<TrustedPeerSummaryDto[]>([]);
  const [audit, setAudit] = useState<AuditSummaryDto | null>(null);

  const [permissionMode, setPermissionMode] = useState<PermissionMode>('observer');
  const [connectionTtl, setConnectionTtl] = useState<SessionTtl>('until_app_exit');
  const [showAddConnection, setShowAddConnection] = useState(false);
  const [copiedFlash, setCopiedFlash] = useState(false);
  const copiedTimerRef = useRef<number | null>(null);
  const [pendingCopyCache, setPendingCopyCache] = useState<{
    kind: 'session' | 'mcp';
    role: PermissionMode;
    ttl: SessionTtl;
    text: string;
  } | null>(null);
  const [manualCopyText, setManualCopyText] = useState<string | null>(null);

  const [moreSheetOpen, setMoreSheetOpen] = useState(false);
  const [webhookModalOpen, setWebhookModalOpen] = useState(false);
  const [webhookInput, setWebhookInput] = useState('');
  const [webhookError, setWebhookError] = useState<string | null>(null);
  const [confirmLanAction, setConfirmLanAction] = useState<'qr' | 'pair' | null>(null);
  const [qrSession, setQrSession] = useState<CreatedSessionDto | null>(null);

  const [editingItem, setEditingItem] = useState<AuthorizedItem | null>(null);
  const [editName, setEditName] = useState('');
  const [editTtl, setEditTtl] = useState<SessionTtl>('until_app_exit');
  const [editError, setEditError] = useState<string | null>(null);

  const [pairModalOpen, setPairModalOpen] = useState(false);
  const [pairScanning, setPairScanning] = useState(false);
  const [pairScanError, setPairScanError] = useState<string | null>(null);
  const [discoveredPeers, setDiscoveredPeers] = useState<DiscoveredLanPeer[]>([]);
  const [outboundPairing, setOutboundPairing] = useState<{
    peer: DiscoveredLanPeer;
    role: PermissionMode;
    outcome: PairRequestOutcome;
  } | null>(null);
  const [pendingIncoming, setPendingIncoming] = useState<PendingPairChallenge | null>(null);

  const [confirmEnableTouch, setConfirmEnableTouch] = useState(false);
  const [confirmEnableSq, setConfirmEnableSq] = useState(false);

  const [activityExpanded, setActivityExpanded] = useState(false);
  const [activityModalOpen, setActivityModalOpen] = useState(false);

  const loadAll = useCallback(async (silent = false) => {
    if (!silent) {
      setLoading(true);
      setLoadError(null);
    }
    try {
      const [statusDto, settingsDto, sessionList, mcpList, inboundList, auditDto] =
        await Promise.all([
          agentConsoleBridge.getStatus(),
          agentConsoleBridge.getSettings(),
          agentConsoleBridge.listSessions(),
          agentConsoleBridge.listMcpClients(),
          agentConsoleBridge.listInboundTrustedPeers(),
          agentConsoleBridge.getAuditSummary(50),
        ]);
      setStatus(statusDto);
      setSettings(settingsDto);
      setScreenshotSettings({
        ...DEFAULT_UI_SCREENSHOT_SETTINGS,
        ...(statusDto.screenshotSettings ?? {}),
        enabled: statusDto.screenshotSettings?.enabled ?? DEFAULT_AGENT_CONSOLE_SCREENSHOT_ENABLED,
      });
      setFallbackInputEnabled(
        statusDto.fallbackInputEnabled ??
          settingsDto.fallbackInputEnabled ??
          DEFAULT_AGENT_CONSOLE_FALLBACK_INPUT_ENABLED,
      );
      const nextSq: SqRefillPolicy = {
        allowSqRefill: Boolean(
          statusDto.sqRefillPolicy?.allowSqRefill ??
            settingsDto.sqRefillPolicy?.allowSqRefill ??
            DEFAULT_SQ_REFILL_POLICY.allowSqRefill,
        ),
      };
      setSqPolicy(nextSq);
      setLocalWebhookUrl(
        statusDto.localWebhookUrl ?? settingsDto.localWebhookUrl ?? null,
      );
      setSessions(sessionList);
      setMcpClients(mcpList);
      setInboundPeers(inboundList);
      setAudit(auditDto);
      setLoadError(null);
    } catch (err) {
      if (!silent) setLoadError(getErrorMessage(err));
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
    return () => {
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    };
  }, [loadAll]);

  useEffect(() => {
    const onIncoming = (event: Event) => {
      const detail = (event as CustomEvent<PendingPairChallenge>).detail;
      if (detail?.challengeId && detail?.verifyCode) setPendingIncoming(detail);
    };
    window.addEventListener('fgaa:agent-console:pair-request', onIncoming);
    return () => window.removeEventListener('fgaa:agent-console:pair-request', onIncoming);
  }, []);

  const isServiceOn = Boolean(status?.enabled && status?.running);
  const scope: BindScope = status?.scope ?? settings?.scope ?? DEFAULT_AGENT_CONSOLE_SCOPE;
  const preferredLanUrl = useMemo(() => pickPreferredLanUrl(status), [status]);
  const lanDisplayAddress = useMemo(() => formatDisplayAddress(preferredLanUrl), [preferredLanUrl]);

  const activeControllerId = useMemo(() => {
    const arbiter = status?.arbiterSummary;
    if (!arbiter) return null;
    if (arbiter.controlState.state === 'external_paused') return arbiter.controlState.sessionId;
    return arbiter.activeWriterSession ?? null;
  }, [status]);

  const isExternallyControlled = Boolean(activeControllerId);

  const clientNameById = useMemo(() => {
    const map = new Map<string, string>();
    sessions.forEach((s) => map.set(s.sessionId, s.label));
    mcpClients.forEach((m) => map.set(m.clientId, m.label));
    inboundPeers.forEach((p) => map.set(p.deviceId, p.deviceName));
    return map;
  }, [sessions, mcpClients, inboundPeers]);

  const activeControllerName =
    (activeControllerId ? clientNameById.get(activeControllerId) : undefined) ??
    t('agentConsole.connection.unknownController');

  const authorizedItems = useMemo<AuthorizedItem[]>(() => {
    const list: AuthorizedItem[] = [
      ...sessions
        .filter((s) => !s.revoked)
        .map((s) => ({
          key: `session:${s.sessionId}`,
          kind: 'session' as const,
          id: s.sessionId,
          name: s.label,
          role: s.role,
          ttl: s.ttl,
          expiresAt: s.expiresAt,
          isControlling: activeControllerId === s.sessionId,
          lastSeenAt: s.lastSeenAt,
          createdAt: s.createdAt,
          boundClientIp: s.boundClientIp?.trim() || null,
          boundNetworkLabel: s.boundNetworkLabel?.trim() || null,
        })),
      ...mcpClients
        .filter((m) => !m.revoked)
        .map((m) => ({
          key: `mcp:${m.clientId}`,
          kind: 'mcp' as const,
          id: m.clientId,
          name: m.label,
          role: m.role,
          ttl: inferAuthorizationTtl(m.ttl, m.createdAt, m.expiresAt),
          expiresAt: m.expiresAt,
          isControlling: activeControllerId === m.clientId,
          lastSeenAt: null,
          createdAt: m.createdAt,
        })),
      ...inboundPeers
        .filter((p) => !p.revoked)
        .map((p) => ({
          key: `peer:${p.deviceId}`,
          kind: 'peer' as const,
          id: p.deviceId,
          name: p.deviceName,
          role: p.role,
          ttl: null,
          expiresAt: null,
          isControlling: activeControllerId === p.deviceId,
          lastSeenAt: p.lastSeenAt,
          createdAt: p.pairedAt,
        })),
    ];
    return list.sort((a, b) =>
      a.isControlling !== b.isControlling
        ? a.isControlling
          ? -1
          : 1
        : b.createdAt.localeCompare(a.createdAt),
    );
  }, [sessions, mcpClients, inboundPeers, activeControllerId]);

  const hasAuthorized = authorizedItems.length > 0;
  // Per #202: State A shows ONLY 1 switch when service is OFF, no authorizations exist, and SQ refill is OFF.
  const isPureStateA = !isServiceOn && !hasAuthorized && !sqPolicy.allowSqRefill;
  const showSafetyBlock = isServiceOn || sqPolicy.allowSqRefill;
  const showConnectionBuilder = isServiceOn && (!hasAuthorized || showAddConnection || copiedFlash);

  const activityItems = useMemo(
    () => buildActivityTimeline(audit, clientNameById, t),
    [audit, clientNameById, t],
  );

  const formatPermissionLabel = (role: SessionRole) =>
    role === 'observer'
      ? t('agentConsole.connection.permissionObserver')
      : t('agentConsole.connection.permissionOperator');

  const formatTtlOptionLabel = (ttl: SessionTtl) => t(`agentConsole.ttl.${ttl}`);

  const formatTtlBadgeLabel = (ttl: SessionTtl) => t(`agentConsole.authorized.ttl.${ttl}`);

  const formatCopiedToastForTtl = (ttl: SessionTtl) =>
    t(`agentConsole.connection.copiedToastTtl.${ttl}`);

  const formatMcpCopiedToastForTtl = (ttl: SessionTtl) =>
    t(`agentConsole.more.mcpCopiedToastTtl.${ttl}`);

  const buildCapabilitiesForMode = (mode: PermissionMode): SessionCapabilities => ({
    allowAppleToggle: false,
    allowPreVerifiedPlanSwitch: mode === 'operator',
    allowDeclarativeBatchStart: mode === 'operator',
    allowSanitizedScreenshot: Boolean(screenshotSettings.enabled),
    allowFallbackInput: mode === 'operator' && Boolean(fallbackInputEnabled),
  });

  const nextClientLabel = (kind: 'session' | 'mcp') => {
    const used = new Set(authorizedItems.map((i) => i.name));
    const base =
      kind === 'mcp'
        ? t('agentConsole.connection.defaultMcpLabel')
        : t('agentConsole.connection.defaultClientLabel');
    if (!used.has(base)) return base;
    for (let idx = 2; idx < 100; idx += 1) {
      const candidate =
        kind === 'mcp'
          ? t('agentConsole.connection.defaultMcpLabelNumbered', { index: idx })
          : t('agentConsole.connection.defaultClientLabelNumbered', { index: idx });
      if (!used.has(candidate)) return candidate;
    }
    return `${base} ${Date.now() % 1000}`;
  };

  const buildSessionCopyPayload = (
    created: CreatedSessionDto,
    lanBaseUrl: string | null = preferredLanUrl,
  ) => {
    const resolved = resolveSessionConnectionUrls(created, lanBaseUrl);
    return t('agentConsole.connection.promptTemplate', {
      role: formatPermissionLabel(created.summary.role),
      connectUrl: resolved.connectUrl,
      shortBaseUrl: resolved.shortBaseUrl,
      statusUrl: resolved.shortStatusUrl,
      manualUrl: resolved.shortManualUrl,
      url: resolved.connectUrl,
    });
  };

  const formatAuthorizedSubtitle = (item: AuthorizedItem) => {
    const parts: string[] = [formatPermissionLabel(item.role)];
    if (item.boundClientIp) {
      parts.push(item.boundClientIp);
    }
    const addedDate = formatAddedDate(item.createdAt);
    if (addedDate) {
      parts.push(t('agentConsole.authorized.addedOn', { date: addedDate }));
    }
    if (item.ttl) {
      parts.push(formatTtlBadgeLabel(item.ttl));
    } else if (!item.isControlling) {
      parts.push(t('agentConsole.authorized.pairedDevice'));
    }

    if (item.isControlling) {
      return {
        prefix: `${parts.join(' · ')} · `,
        statusText: t('agentConsole.authorized.controlling'),
        highlight: true,
      };
    }
    return {
      prefix: parts.join(' · '),
      statusText: '',
      highlight: false,
    };
  };

  const handleToggleMaster = async (nextEnabled: boolean) => {
    if (!settings) return;
    setBusyAction('toggle-master');
    try {
      if (nextEnabled) {
        const nextSettings: AgentConsoleSettings = {
          ...settings,
          enabled: true,
          scope: settings.scope ?? DEFAULT_AGENT_CONSOLE_SCOPE,
        };
        let updated = await agentConsoleBridge.updateSettings(nextSettings, screenshotSettings);
        if (!updated.running) updated = await agentConsoleBridge.start();
        setStatus(updated);
        setSettings(nextSettings);
        setPendingCopyCache(null);
        await loadAll(true);
      } else {
        if (isExternallyControlled) await agentConsoleBridge.localTakeover().catch(() => {});
        await agentConsoleBridge.stop().catch(() => {});
        const nextSettings: AgentConsoleSettings = {
          ...settings,
          enabled: false,
          acceptingPairRequests: false,
        };
        const updated = await agentConsoleBridge.updateSettings(nextSettings, screenshotSettings);
        setStatus(updated);
        setSettings(nextSettings);
        setShowAddConnection(false);
        setPendingCopyCache(null);
        await loadAll(true);
      }
    } catch (err) {
      toast.error(getErrorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleChangeScope = async (nextScope: BindScope) => {
    if (!settings || nextScope === scope || busyAction !== null) return;
    setBusyAction('switch-scope');
    try {
      const nextSettings: AgentConsoleSettings = {
        ...settings,
        scope: nextScope,
        acceptingPairRequests: nextScope === 'lan' ? settings.acceptingPairRequests : false,
      };
      let updated = await agentConsoleBridge.updateSettings(nextSettings, screenshotSettings);
      const hasPrivateInterface = (updated.localInterfaces ?? []).some(
        (iface) => !iface.isLoopback && iface.isPrivate,
      );
      const hasNonLoopbackUrl = (updated.urls ?? []).some((url) => !isLoopbackUrl(url));
      const needsRebind =
        isServiceOn &&
        (!updated.running ||
          updated.scope !== nextScope ||
          (nextScope === 'lan' && hasPrivateInterface && !hasNonLoopbackUrl) ||
          (nextScope === 'loopback' && hasNonLoopbackUrl));
      if (needsRebind) {
        updated = await agentConsoleBridge.restart();
      }
      setStatus(updated);
      setSettings(nextSettings);
      setPendingCopyCache(null);
      await loadAll(true);
      toast.success(
        t('agentConsole.connection.scopeSwitchedToast', {
          scope:
            nextScope === 'lan'
              ? t('agentConsole.connection.scopeLan')
              : t('agentConsole.connection.scopeLocal'),
        }),
      );
    } catch (err) {
      toast.error(getErrorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  // Dedicated emergency stop — NEVER blocked by general busyAction!
  const handleEmergencyStop = async () => {
    if (emergencyBusy) return;
    setEmergencyBusy(true);
    try {
      await agentConsoleBridge.localEmergencyStop();
      toast.success(t('agentConsole.emergency.stoppedToast'));
      await loadAll(true);
    } catch (err) {
      toast.error(getErrorMessage(err));
    } finally {
      setEmergencyBusy(false);
    }
  };

  const handleCopyConnectionInfo = async () => {
    setBusyAction('copy-connection');
    try {
      let textToCopy: string;
      if (
        pendingCopyCache?.kind === 'session' &&
        pendingCopyCache.role === permissionMode &&
        pendingCopyCache.ttl === connectionTtl
      ) {
        textToCopy = pendingCopyCache.text;
      } else {
        const created = await agentConsoleBridge.createSession({
          label: nextClientLabel('session'),
          role: permissionMode,
          ttl: connectionTtl,
          capabilities: buildCapabilitiesForMode(permissionMode),
        });
        textToCopy = buildSessionCopyPayload(created);
        setPendingCopyCache({
          kind: 'session',
          role: permissionMode,
          ttl: connectionTtl,
          text: textToCopy,
        });
        await loadAll(true);
      }
      if (await writeClipboard(textToCopy)) {
        setPendingCopyCache(null);
        setShowAddConnection(false);
        setCopiedFlash(true);
        if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = window.setTimeout(() => {
          setCopiedFlash(false);
          copiedTimerRef.current = null;
        }, 2500);
        toast.success(formatCopiedToastForTtl(connectionTtl));
      } else {
        setManualCopyText(textToCopy);
        toast.error(t('agentConsole.common.clipboardUnavailable'));
      }
    } catch (err) {
      toast.error(getErrorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  const openQrFlow = async (statusOverride?: AgentConsoleStatusDto) => {
    setBusyAction('open-qr');
    try {
      const lanBaseUrl = pickPreferredLanUrl(statusOverride ?? status);
      const created = await agentConsoleBridge.createSession({
        label: nextClientLabel('session'),
        role: permissionMode,
        ttl: connectionTtl,
        capabilities: buildCapabilitiesForMode(permissionMode),
      });
      const resolved = resolveSessionConnectionUrls(created, lanBaseUrl);
      setQrSession({
        ...created,
        sessionUrl: preferLanBaseUrl(created.sessionUrl, lanBaseUrl),
        manualUrl: preferLanBaseUrl(created.manualUrl, lanBaseUrl),
        bearerApiBaseUrl: preferLanBaseUrl(created.bearerApiBaseUrl, lanBaseUrl),
        connectUrl: resolved.connectUrl,
        shortBaseUrl: resolved.shortBaseUrl,
      });
      await loadAll(true);
    } catch (err) {
      toast.error(getErrorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleMoreCopyMcp = async () => {
    setMoreSheetOpen(false);
    setBusyAction('copy-mcp');
    try {
      let snippet: string;
      if (
        pendingCopyCache?.kind === 'mcp' &&
        pendingCopyCache.role === permissionMode &&
        pendingCopyCache.ttl === connectionTtl
      ) {
        snippet = pendingCopyCache.text;
      } else {
        const ttlHours = ttlToMcpHours(connectionTtl);
        const created = await agentConsoleBridge.createMcpClient({
          label: nextClientLabel('mcp'),
          role: permissionMode,
          capabilities: buildCapabilitiesForMode(permissionMode),
          allowedNamespaces:
            permissionMode === 'operator' ? ['fgaa.run', 'fgaa.control'] : ['fgaa.run'],
          ttl: connectionTtl,
          ttlHours,
          expiresInHours: ttlHours,
        });
        const endpointUrl = preferLanBaseUrl(created.mcpEndpointUrl, preferredLanUrl);
        snippet = buildMcpConfigSnippet(endpointUrl, created.token);
        setPendingCopyCache({
          kind: 'mcp',
          role: permissionMode,
          ttl: connectionTtl,
          text: snippet,
        });
        await loadAll(true);
      }
      if (await writeClipboard(snippet)) {
        setPendingCopyCache(null);
        setShowAddConnection(false);
        toast.success(formatMcpCopiedToastForTtl(connectionTtl));
      } else {
        setManualCopyText(snippet);
        toast.error(t('agentConsole.common.clipboardUnavailable'));
      }
    } catch (err) {
      toast.error(getErrorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  const startLanScan = useCallback(async () => {
    setPairScanning(true);
    setPairScanError(null);
    try {
      const [peers, pending] = await Promise.all([
        agentConsoleBridge.scanLanPeers(1500),
        agentConsoleBridge.listPendingPairChallenges?.().catch(() => [] as PendingPairChallenge[]) ??
          Promise.resolve([] as PendingPairChallenge[]),
      ]);
      setDiscoveredPeers(peers);
      if (pending.length > 0) setPendingIncoming(pending[0]);
    } catch (err) {
      setPairScanError(getErrorMessage(err));
    } finally {
      setPairScanning(false);
    }
  }, []);

  const openPairModal = async () => {
    setPairModalOpen(true);
    setOutboundPairing(null);
    if (settings && !settings.acceptingPairRequests) {
      const next = { ...settings, acceptingPairRequests: true };
      await agentConsoleBridge
        .updateSettings(next, screenshotSettings)
        .then((u) => {
          setStatus(u);
          setSettings(next);
        })
        .catch(() => {});
    }
    void startLanScan();
  };

  const closePairModal = useCallback(() => {
    setPairModalOpen(false);
    setOutboundPairing(null);
    if (settings && settings.acceptingPairRequests) {
      const next = { ...settings, acceptingPairRequests: false };
      void agentConsoleBridge
        .updateSettings(next, screenshotSettings)
        .then((u) => {
          setStatus(u);
          setSettings(next);
        })
        .catch(() => {});
    }
  }, [settings, screenshotSettings]);

  const handleConfirmSwitchToLan = async () => {
    const action = confirmLanAction;
    setConfirmLanAction(null);
    if (!settings || !action) return;
    setBusyAction('switch-lan');
    try {
      const nextSettings: AgentConsoleSettings = {
        ...settings,
        enabled: true,
        scope: 'lan',
        acceptingPairRequests: action === 'pair',
      };
      let updated = await agentConsoleBridge.updateSettings(nextSettings, screenshotSettings);
      if (!updated.running || updated.scope !== 'lan') {
        updated = await agentConsoleBridge.restart();
      }
      setStatus(updated);
      setSettings(nextSettings);
      setPendingCopyCache(null);
      if (action === 'qr') await openQrFlow(updated);
      else {
        setPairModalOpen(true);
        setOutboundPairing(null);
        void startLanScan();
      }
    } catch (err) {
      toast.error(getErrorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  useEffect(() => {
    if (!pairModalOpen || !outboundPairing) return;
    let cancelled = false;
    const poll = async () => {
      if (cancelled || !isPageVisible()) return;
      try {
        const res = await agentConsoleBridge.pollRemotePair({
          ip: outboundPairing.peer.ip,
          port: outboundPairing.peer.port,
          challengeId: outboundPairing.outcome.challengeId,
          deviceId: outboundPairing.peer.deviceId,
          deviceName: outboundPairing.peer.deviceName,
          platform: outboundPairing.peer.platform,
          requestedRole: outboundPairing.role,
        });
        if (!cancelled && res.approved) {
          toast.success(t('agentConsole.pair.pairedToast', { name: outboundPairing.peer.deviceName }));
          closePairModal();
          await loadAll(true);
        }
      } catch {
        // Keep polling until approved or cancelled
      }
    };
    let initialTimer: number | null = isPageVisible()
      ? window.setTimeout(() => {
          initialTimer = null;
          void poll();
        }, 450)
      : null;
    const clearInitial = () => {
      if (initialTimer !== null) {
        window.clearTimeout(initialTimer);
        initialTimer = null;
      }
    };
    const stopPolling = startVisibilityAwarePolling({
      intervalMs: 1500,
      runImmediately: false,
      onPoll: () => {
        clearInitial();
        void poll();
      },
      onHidden: clearInitial,
    });
    return () => {
      cancelled = true;
      clearInitial();
      stopPolling();
    };
  }, [pairModalOpen, outboundPairing, closePairModal, loadAll, t]);

  const openEditAuthorizedModal = (item: AuthorizedItem) => {
    setEditingItem(item);
    setEditName(item.name);
    setEditTtl(item.ttl ?? 'until_app_exit');
    setEditError(null);
  };

  const closeEditAuthorizedModal = () => {
    if (busyAction === 'edit-auth') return;
    setEditingItem(null);
    setEditError(null);
  };

  const handleSaveEditAuthorization = async () => {
    if (!editingItem) return;
    const trimmedName = editName.trim();
    if (!trimmedName) {
      setEditError(t('agentConsole.edit.nameRequired'));
      return;
    }
    if (trimmedName.length > 64) {
      setEditError(t('agentConsole.edit.nameTooLong'));
      return;
    }
    setEditError(null);
    setBusyAction('edit-auth');
    try {
      await agentConsoleBridge.updateAuthorization({
        kind: editingItem.kind,
        id: editingItem.id,
        label: trimmedName,
        ...(editingItem.kind === 'session' || editingItem.kind === 'mcp' ? { ttl: editTtl } : {}),
      });
      setEditingItem(null);
      toast.success(t('agentConsole.edit.savedToast'));
      await loadAll(true);
    } catch (err) {
      toast.error(getErrorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleRevokeItem = async (item: AuthorizedItem) => {
    setBusyAction(`revoke:${item.key}`);
    try {
      if (item.kind === 'session') await agentConsoleBridge.revokeSession(item.id);
      else if (item.kind === 'mcp') await agentConsoleBridge.revokeMcpClient(item.id);
      else await agentConsoleBridge.revokeInboundPeer(item.id);
      toast.success(t('agentConsole.authorized.revokedToast', { name: item.name }));
      await loadAll(true);
    } catch (err) {
      toast.error(getErrorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleScreenshot = async (nextEnabled: boolean) => {
    setBusyAction('toggle-screenshot');
    try {
      const updated = await agentConsoleBridge.updateScreenshotSettings({
        ...screenshotSettings,
        enabled: nextEnabled,
      });
      setScreenshotSettings(updated);
      toast.success(
        nextEnabled
          ? hasAuthorized
            ? t('agentConsole.safety.screenshotOnExistingHint')
            : t('agentConsole.safety.screenshotOnToast')
          : t('agentConsole.safety.screenshotOffToast'),
      );
    } catch (err) {
      toast.error(getErrorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleTouch = async (nextEnabled: boolean) => {
    if (nextEnabled) {
      setConfirmEnableTouch(true);
      return;
    }
    setBusyAction('toggle-touch');
    try {
      const confirmed = await agentConsoleBridge.updateFallbackInputPolicy(false);
      setFallbackInputEnabled(Boolean(confirmed));
      toast.success(t('agentConsole.safety.touchOffToast'));
    } catch (err) {
      toast.error(getErrorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleConfirmEnableTouch = async () => {
    setConfirmEnableTouch(false);
    setBusyAction('toggle-touch');
    try {
      const confirmed = await agentConsoleBridge.updateFallbackInputPolicy(true);
      setFallbackInputEnabled(Boolean(confirmed));
      toast.success(
        hasAuthorized
          ? t('agentConsole.safety.touchOnExistingHint')
          : t('agentConsole.safety.touchOnToast'),
      );
    } catch (err) {
      toast.error(getErrorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleSq = async (nextEnabled: boolean) => {
    if (nextEnabled) {
      setConfirmEnableSq(true);
      return;
    }
    // Turning OFF: IMMEDIATE backend request, NO Save button, NO confirm dialog!
    setBusyAction('toggle-sq-off');
    try {
      const updated = await agentConsoleBridge.updateSqPolicy({
        allowSqRefill: false,
      });
      setSqPolicy({ allowSqRefill: Boolean(updated.allowSqRefill) });
      toast.success(t('agentConsole.safety.sqOffToast'));
    } catch (err) {
      toast.error(t('agentConsole.safety.sqOffFailedToast', { message: getErrorMessage(err) }));
    } finally {
      setBusyAction(null);
    }
  };

  const handleConfirmEnableSq = async () => {
    setConfirmEnableSq(false);
    setBusyAction('save-sq');
    try {
      const updated = await agentConsoleBridge.updateSqPolicy({
        allowSqRefill: true,
      });
      setSqPolicy({ allowSqRefill: Boolean(updated.allowSqRefill) });
      toast.success(t('agentConsole.safety.sqOnToast'));
    } catch (err) {
      toast.error(getErrorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  const openWebhookModal = () => {
    setMoreSheetOpen(false);
    setWebhookInput(localWebhookUrl ?? '');
    setWebhookError(null);
    setWebhookModalOpen(true);
  };

  const closeWebhookModal = () => {
    if (busyAction === 'save-webhook') return;
    setWebhookModalOpen(false);
    setWebhookError(null);
  };

  const handleSaveWebhook = async (rawValue: string | null) => {
    const validated =
      rawValue === null ? ({ ok: true as const, value: null }) : validateWebhookUrlInput(rawValue);
    if (!validated.ok) {
      setWebhookError(t('agentConsole.webhook.invalidUrl'));
      return;
    }
    setWebhookError(null);
    setBusyAction('save-webhook');
    try {
      const saved = await agentConsoleBridge.updateLocalWebhook(validated.value);
      setLocalWebhookUrl(saved ?? null);
      setWebhookModalOpen(false);
      toast.success(
        saved ? t('agentConsole.webhook.savedToast') : t('agentConsole.webhook.clearedToast'),
      );
      await loadAll(true);
    } catch (err) {
      toast.error(getErrorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  const qrSvgMarkup = useMemo(() => {
    if (!qrSession) return '';
    try {
      const resolved = resolveSessionConnectionUrls(qrSession, preferredLanUrl);
      return renderQrSvg(resolved.connectUrl, { margin: 4, label: t('agentConsole.qr.title') });
    } catch {
      return '';
    }
  }, [qrSession, preferredLanUrl, t]);

  const connectionRowSubtitle = !isServiceOn
    ? t('agentConsole.connection.toggleSubtitleOff')
    : isExternallyControlled
      ? scope === 'lan'
        ? lanDisplayAddress
          ? t('agentConsole.connection.statusControllingLanAddress', {
              name: activeControllerName,
              address: lanDisplayAddress,
            })
          : t('agentConsole.connection.statusControllingLan', { name: activeControllerName })
        : t('agentConsole.connection.statusControllingLocal', { name: activeControllerName })
      : scope === 'lan'
        ? lanDisplayAddress
          ? t('agentConsole.connection.statusWaitingLanAddress', { address: lanDisplayAddress })
          : t('agentConsole.connection.statusWaitingLan')
        : t('agentConsole.connection.statusWaitingLocal');

  if (loading) {
    return (
      <SettingsPaneLayout>
        <div
          data-testid="agent-console-settings-page"
          role="status"
          className="flex min-h-[180px] items-center justify-center gap-2 text-sm text-text-secondary"
        >
          <Loader2 className="h-4 w-4 animate-spin text-accent" />
          <span>{t('agentConsole.common.loading')}</span>
        </div>
      </SettingsPaneLayout>
    );
  }

  if (loadError) {
    return (
      <SettingsPaneLayout>
        <div
          data-testid="agent-console-settings-page"
          role="alert"
          className="rounded-2xl border border-error/30 bg-error/10 p-4 space-y-3"
        >
          <p className="break-words text-sm text-error">
            {t('agentConsole.common.loadError', { message: loadError })}
          </p>
          <button type="button" onClick={() => void loadAll()} className={settingsSecondaryButtonClass}>
            {t('agentConsole.common.retry')}
          </button>
        </div>
      </SettingsPaneLayout>
    );
  }

  return (
    <SettingsPaneLayout>
      <div data-testid="agent-console-settings-page" className="space-y-5 min-w-0">
        {/* Block 1: Connection */}
        <SettingsSectionBlock>
          <SettingsSwitchRow
            title={t('agentConsole.connection.toggleTitle')}
            subtitle={connectionRowSubtitle}
            checked={isServiceOn}
            disabled={busyAction === 'toggle-master'}
            onChange={(checked) => void handleToggleMaster(checked)}
          />

          {isExternallyControlled && (
            <div className="px-4 py-3">
              <button
                type="button"
                data-testid="agent-console-emergency-stop-btn"
                disabled={emergencyBusy}
                onClick={() => void handleEmergencyStop()}
                className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border border-error/40 bg-error/10 px-4 py-2.5 text-sm font-semibold text-error transition-colors hover:bg-error/15 active:bg-error/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-error disabled:cursor-not-allowed disabled:opacity-60"
              >
                {emergencyBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <OctagonAlert className="h-4 w-4" />}
                <span>
                  {emergencyBusy ? t('agentConsole.emergency.stoppingBtn') : t('agentConsole.emergency.stopBtn')}
                </span>
              </button>
            </div>
          )}

          {isServiceOn && (
            <SettingsControlRow
              title={t('agentConsole.connection.accessScope')}
              control={
                <div
                  role="group"
                  aria-label={t('agentConsole.connection.accessScope')}
                  className="inline-flex rounded-xl border border-border bg-bg-tertiary p-0.5"
                >
                  {(['lan', 'loopback'] as const).map((option) => (
                    <button
                      key={option}
                      type="button"
                      data-testid={`agent-console-scope-${option}`}
                      aria-pressed={scope === option}
                      disabled={busyAction !== null}
                      onClick={() => void handleChangeScope(option)}
                      className={clsx(
                        'min-h-[34px] rounded-lg px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-50',
                        scope === option
                          ? 'bg-bg-primary text-text-primary shadow-sm'
                          : 'text-text-secondary hover:text-text-primary',
                      )}
                    >
                      {option === 'lan'
                        ? t('agentConsole.connection.scopeLan')
                        : t('agentConsole.connection.scopeLocal')}
                    </button>
                  ))}
                </div>
              }
            />
          )}

          {showConnectionBuilder && (
            <>
              <SettingsControlRow
                title={t('agentConsole.connection.permissionTitle')}
                subtitle={
                  permissionMode === 'operator'
                    ? t('agentConsole.connection.permissionOperatorHint')
                    : undefined
                }
                control={
                  <div
                    role="group"
                    aria-label={t('agentConsole.connection.permissionTitle')}
                    className="inline-flex rounded-xl border border-border bg-bg-tertiary p-0.5"
                  >
                    {(['observer', 'operator'] as const).map((mode) => (
                      <button
                        key={mode}
                        type="button"
                        data-testid={`agent-console-perm-${mode}`}
                        aria-pressed={permissionMode === mode}
                        onClick={() => {
                          setPermissionMode(mode);
                          setPendingCopyCache(null);
                        }}
                        className={clsx(
                          'min-h-[34px] rounded-lg px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                          permissionMode === mode
                            ? 'bg-bg-primary text-text-primary shadow-sm'
                            : 'text-text-secondary hover:text-text-primary',
                        )}
                      >
                        {mode === 'observer'
                          ? t('agentConsole.connection.permissionObserver')
                          : t('agentConsole.connection.permissionOperator')}
                      </button>
                    ))}
                  </div>
                }
              />

              <SettingsControlRow
                title={t('agentConsole.connection.ttlTitle')}
                control={
                  <div data-testid="agent-console-ttl-select" className="w-40 sm:w-44">
                    <SelectInput
                      aria-label={t('agentConsole.connection.ttlTitle')}
                      value={connectionTtl}
                      disabled={busyAction !== null}
                      onValueChange={(next) => {
                        setConnectionTtl(next as SessionTtl);
                        setPendingCopyCache(null);
                      }}
                    >
                      {SESSION_TTL_OPTIONS.map((ttlOption) => (
                        <option key={ttlOption} value={ttlOption}>
                          {formatTtlOptionLabel(ttlOption)}
                        </option>
                      ))}
                    </SelectInput>
                  </div>
                }
              />

              <div className="px-4 py-3.5 space-y-2.5">
                <div className="flex items-center gap-2 min-w-0">
                  <button
                    type="button"
                    data-testid="agent-console-copy-connection-btn"
                    disabled={busyAction !== null}
                    onClick={() => void handleCopyConnectionInfo()}
                    className="inline-flex min-h-[42px] flex-1 items-center justify-center gap-2 rounded-xl accent-action px-4 py-2 text-sm font-medium transition-opacity active:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {busyAction === 'copy-connection' ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : copiedFlash ? (
                      <Check className="h-4 w-4" />
                    ) : (
                      <Copy className="h-4 w-4" />
                    )}
                    <span className="truncate">
                      {copiedFlash
                        ? t('agentConsole.connection.copiedBtn')
                        : t('agentConsole.connection.copyInfoBtn')}
                    </span>
                  </button>

                  <button
                    type="button"
                    data-testid="agent-console-more-methods-btn"
                    disabled={busyAction !== null}
                    aria-label={t('agentConsole.connection.moreMethodsLabel')}
                    title={t('agentConsole.connection.moreMethodsLabel')}
                    onClick={() => setMoreSheetOpen(true)}
                    className="inline-flex min-h-[42px] min-w-[42px] shrink-0 items-center justify-center rounded-xl border border-border bg-bg-primary text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <MoreHorizontal className="h-4 w-4" />
                  </button>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs text-text-muted">{t('agentConsole.connection.copyHelper')}</p>
                  {hasAuthorized && (
                    <button
                      type="button"
                      onClick={() => {
                        setShowAddConnection(false);
                        setCopiedFlash(false);
                      }}
                      className="shrink-0 text-xs font-medium text-text-secondary hover:text-text-primary"
                    >
                      {t('agentConsole.connection.collapseAdd')}
                    </button>
                  )}
                </div>
              </div>
            </>
          )}
        </SettingsSectionBlock>

        {isPureStateA && (
          <p data-testid="agent-console-off-note" className="px-1 text-xs text-text-muted">
            {t('agentConsole.off.footerNote')}
          </p>
        )}

        {/* Block 2: Authorized */}
        {hasAuthorized && (
          <SettingsSectionBlock title={t('agentConsole.authorized.sectionTitle')}>
            {authorizedItems.map((item) => {
              const sub = formatAuthorizedSubtitle(item);
              const revoking = busyAction === `revoke:${item.key}`;
              return (
                <div
                  key={item.key}
                  data-testid="agent-console-authorized-row"
                  className="flex min-h-[56px] items-center justify-between gap-3 px-4 py-3"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium text-text-primary">{item.name}</div>
                    <div className="mt-0.5 break-words text-xs text-text-secondary">
                      <span>{sub.prefix}</span>
                      {sub.statusText && (
                        <span className={sub.highlight ? 'font-medium text-accent' : undefined}>
                          {sub.statusText}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      data-testid={`agent-console-edit-${item.kind}-${item.id}`}
                      disabled={busyAction !== null}
                      aria-label={t('agentConsole.authorized.editBtnAria')}
                      title={t('agentConsole.authorized.editBtnAria')}
                      onClick={() => openEditAuthorizedModal(item)}
                      className="inline-flex min-h-[36px] min-w-[36px] shrink-0 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      data-testid={`agent-console-revoke-${item.kind}-${item.id}`}
                      disabled={busyAction !== null}
                      onClick={() => void handleRevokeItem(item)}
                      className="inline-flex min-h-[36px] shrink-0 items-center justify-center rounded-lg px-2.5 text-xs font-medium text-error transition-colors hover:bg-error/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-error disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {revoking ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : t('agentConsole.authorized.revokeBtn')}
                    </button>
                  </div>
                </div>
              );
            })}

            {isServiceOn && !showAddConnection && (
              <button
                type="button"
                data-testid="agent-console-add-connection-btn"
                onClick={() => setShowAddConnection(true)}
                className="flex min-h-[52px] w-full items-center justify-between gap-3 px-4 py-3 text-left text-sm font-medium text-accent transition-colors hover:bg-bg-hover/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <span>{t('agentConsole.authorized.addConnection')}</span>
                <ChevronRight className="h-4 w-4 shrink-0 text-text-muted" />
              </button>
            )}
          </SettingsSectionBlock>
        )}

        {/* Block 3: Safety */}
        {showSafetyBlock && (
          <SettingsSectionBlock title={t('agentConsole.safety.sectionTitle')}>
            <SettingsSwitchRow
              title={t('agentConsole.safety.screenshotTitle')}
              subtitle={t('agentConsole.safety.screenshotDesc')}
              checked={Boolean(screenshotSettings.enabled)}
              disabled={busyAction === 'toggle-screenshot'}
              onChange={(checked) => void handleToggleScreenshot(checked)}
            />

            <SettingsSwitchRow
              title={t('agentConsole.safety.touchTitle')}
              subtitle={t('agentConsole.safety.touchDesc')}
              checked={fallbackInputEnabled}
              disabled={busyAction === 'toggle-touch'}
              onChange={(checked) => void handleToggleTouch(checked)}
            />

            <SettingsSwitchRow
              title={t('agentConsole.safety.sqTitle')}
              subtitle={
                sqPolicy.allowSqRefill
                  ? t('agentConsole.safety.sqOnDesc')
                  : t('agentConsole.safety.sqOffDesc')
              }
              checked={sqPolicy.allowSqRefill}
              disabled={busyAction === 'toggle-sq-off' || busyAction === 'save-sq'}
              onChange={(checked) => void handleToggleSq(checked)}
            />
          </SettingsSectionBlock>
        )}

        {/* On-demand Row: Recent Activity */}
        {(isServiceOn || hasAuthorized) && activityItems.length > 0 && (
          <SettingsSectionBlock>
            <button
              type="button"
              data-testid="agent-console-recent-activity-toggle"
              aria-expanded={activityExpanded}
              onClick={() => setActivityExpanded((v) => !v)}
              className="flex min-h-[52px] w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-bg-hover/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <span className="text-sm font-medium text-text-primary">{t('agentConsole.activity.title')}</span>
              {activityExpanded ? (
                <ChevronDown className="h-4 w-4 shrink-0 text-text-muted" />
              ) : (
                <ChevronRight className="h-4 w-4 shrink-0 text-text-muted" />
              )}
            </button>

            {activityExpanded && (
              <div data-testid="agent-console-recent-activity-list" className="px-4 py-3 space-y-2.5">
                <ul className="space-y-2">
                  {activityItems.slice(0, 5).map((item) => (
                    <li key={item.id} className="flex items-baseline gap-3 text-xs min-w-0">
                      <span className="shrink-0 font-mono tabular-nums text-text-muted">{item.timeText}</span>
                      <span
                        className={clsx(
                          'min-w-0 break-words',
                          item.tone === 'error'
                            ? 'font-medium text-error'
                            : item.tone === 'warning'
                              ? 'font-medium text-warning'
                              : 'text-text-primary',
                        )}
                      >
                        {item.text}
                      </span>
                    </li>
                  ))}
                </ul>
                <div className="flex justify-end pt-1">
                  <button
                    type="button"
                    data-testid="agent-console-view-all-activity-btn"
                    onClick={() => setActivityModalOpen(true)}
                    className="rounded text-xs font-medium text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    {t('agentConsole.activity.viewMore')}
                  </button>
                </div>
              </div>
            )}
          </SettingsSectionBlock>
        )}
      </div>

      {/* More Connection Methods Sheet */}
      <ModalDialog
        open={moreSheetOpen}
        onClose={() => setMoreSheetOpen(false)}
        ariaLabel={t('agentConsole.more.title')}
        mobileVariant="sheet"
        panelClassName="max-w-sm"
        data-testid="agent-console-more-sheet"
      >
        <ModalHeader
          title={t('agentConsole.more.title')}
          onClose={() => setMoreSheetOpen(false)}
          closeLabel={t('agentConsole.common.close')}
        />
        <ModalBody className="p-2">
          <div className="divide-y divide-border/60">
            {[
              {
                testId: 'agent-console-more-qr-btn',
                icon: QrCode,
                title: t('agentConsole.more.showQr'),
                desc: t('agentConsole.more.showQrDesc'),
                onClick: () => {
                  setMoreSheetOpen(false);
                  if (scope === 'loopback') setConfirmLanAction('qr');
                  else void openQrFlow();
                },
              },
              {
                testId: 'agent-console-more-mcp-btn',
                icon: Plug,
                title: t('agentConsole.more.copyMcp'),
                desc: t('agentConsole.more.copyMcpDesc'),
                onClick: () => void handleMoreCopyMcp(),
              },
              {
                testId: 'agent-console-more-pair-btn',
                icon: Smartphone,
                title: t('agentConsole.more.pairDevice'),
                desc: t('agentConsole.more.pairDeviceDesc'),
                onClick: () => {
                  setMoreSheetOpen(false);
                  if (scope === 'loopback') setConfirmLanAction('pair');
                  else void openPairModal();
                },
              },
              {
                testId: 'agent-console-more-webhook-btn',
                icon: Bell,
                title: t('agentConsole.more.webhook'),
                desc: localWebhookUrl
                  ? t('agentConsole.more.webhookDescConfigured')
                  : t('agentConsole.more.webhookDesc'),
                onClick: openWebhookModal,
              },
            ].map(({ testId, icon: Icon, title, desc, onClick }) => (
              <button
                key={testId}
                type="button"
                data-testid={testId}
                onClick={onClick}
                className="flex min-h-[54px] w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left transition-colors hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <Icon className="h-4 w-4 shrink-0 text-text-secondary" />
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-text-primary">{title}</div>
                  <div className="mt-0.5 text-xs text-text-secondary">{desc}</div>
                </div>
              </button>
            ))}
          </div>
        </ModalBody>
      </ModalDialog>

      {/* Local-UI-only Event Webhook Modal */}
      <ModalDialog
        open={webhookModalOpen}
        onClose={closeWebhookModal}
        ariaLabel={t('agentConsole.webhook.title')}
        mobileVariant="sheet"
        panelClassName="max-w-sm"
        data-testid="agent-console-webhook-modal"
      >
        <ModalHeader
          title={t('agentConsole.webhook.title')}
          subtitle={t('agentConsole.webhook.subtitle')}
          onClose={closeWebhookModal}
          closeLabel={t('agentConsole.common.close')}
        />
        <ModalBody className="space-y-3">
          <div className="space-y-1.5">
            <label
              htmlFor="agent-console-webhook-input"
              className="block text-xs font-medium text-text-secondary"
            >
              {t('agentConsole.webhook.urlLabel')}
            </label>
            <input
              id="agent-console-webhook-input"
              data-testid="agent-console-webhook-input"
              type="url"
              maxLength={512}
              value={webhookInput}
              disabled={busyAction === 'save-webhook'}
              placeholder={t('agentConsole.webhook.urlPlaceholder')}
              aria-invalid={Boolean(webhookError)}
              onChange={(e) => {
                setWebhookInput(e.target.value);
                if (webhookError) setWebhookError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void handleSaveWebhook(webhookInput);
                }
              }}
              className={clsx(
                settingsInputClass,
                webhookError && 'border-error focus:border-error focus-visible:ring-error',
              )}
            />
            {webhookError ? (
              <p role="alert" className="text-xs font-medium text-error">
                {webhookError}
              </p>
            ) : (
              <p className="text-xs text-text-muted">{t('agentConsole.webhook.hint')}</p>
            )}
          </div>
        </ModalBody>
        <ModalFooter>
          <button
            type="button"
            data-testid="agent-console-webhook-clear-btn"
            disabled={busyAction === 'save-webhook'}
            onClick={() => void handleSaveWebhook(null)}
            className={settingsSecondaryButtonClass}
          >
            {t('agentConsole.webhook.clearBtn')}
          </button>
          <button
            type="button"
            data-testid="agent-console-webhook-save-btn"
            disabled={busyAction === 'save-webhook'}
            onClick={() => void handleSaveWebhook(webhookInput)}
            className={settingsPrimaryButtonClass}
          >
            {busyAction === 'save-webhook' && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            <span>{t('agentConsole.common.save')}</span>
          </button>
        </ModalFooter>
      </ModalDialog>

      {/* QR Code Modal */}
      <ModalDialog
        open={qrSession !== null}
        onClose={() => setQrSession(null)}
        ariaLabel={t('agentConsole.qr.title')}
        mobileVariant="sheet"
        panelClassName="max-w-sm"
        data-testid="agent-console-qr-modal"
      >
        <ModalHeader
          title={t('agentConsole.qr.title')}
          subtitle={t('agentConsole.qr.subtitle')}
          onClose={() => setQrSession(null)}
          closeLabel={t('agentConsole.common.close')}
        />
        <ModalBody className="flex flex-col items-center space-y-3 text-center">
          {qrSvgMarkup && (
            <div
              className="w-52 max-w-full rounded-2xl border border-border bg-bg-primary p-3 text-text-primary"
              dangerouslySetInnerHTML={{ __html: qrSvgMarkup }}
            />
          )}
          <p className="text-xs text-text-muted">{t('agentConsole.qr.warning')}</p>
        </ModalBody>
        <ModalFooter>
          <button
            type="button"
            onClick={async () => {
              if (!qrSession) return;
              const payload = buildSessionCopyPayload(qrSession);
              if (await writeClipboard(payload)) {
                toast.success(formatCopiedToastForTtl(qrSession.summary.ttl));
              } else {
                setQrSession(null);
                setManualCopyText(payload);
              }
            }}
            className={settingsSecondaryButtonClass}
          >
            <Copy className="h-3.5 w-3.5" />
            <span>{t('agentConsole.qr.copyBtn')}</span>
          </button>
        </ModalFooter>
      </ModalDialog>

      {/* Manual Copy Fallback Modal */}
      <ModalDialog
        open={manualCopyText !== null}
        onClose={() => setManualCopyText(null)}
        ariaLabel={t('agentConsole.manualCopy.title')}
        mobileVariant="sheet"
        panelClassName="max-w-md"
        data-testid="agent-console-manual-copy-modal"
      >
        <ModalHeader
          title={t('agentConsole.manualCopy.title')}
          subtitle={t('agentConsole.manualCopy.subtitle')}
          onClose={() => setManualCopyText(null)}
          closeLabel={t('agentConsole.common.close')}
        />
        <ModalBody>
          <textarea
            readOnly
            rows={6}
            value={manualCopyText ?? ''}
            onFocus={(e) => e.currentTarget.select()}
            className={clsx(settingsInputClass, 'font-mono text-xs leading-relaxed')}
          />
        </ModalBody>
        <ModalFooter>
          <button type="button" onClick={() => setManualCopyText(null)} className={settingsSecondaryButtonClass}>
            {t('agentConsole.common.close')}
          </button>
          <button
            type="button"
            onClick={async () => {
              if (!manualCopyText) return;
              if (await writeClipboard(manualCopyText)) {
                setManualCopyText(null);
                setPendingCopyCache(null);
                toast.success(formatCopiedToastForTtl(connectionTtl));
              } else {
                toast.error(t('agentConsole.common.clipboardUnavailable'));
              }
            }}
            className={settingsSecondaryButtonClass}
          >
            {t('agentConsole.manualCopy.retryBtn')}
          </button>
        </ModalFooter>
      </ModalDialog>

      {/* LAN Discovery & 1-Click Pairing Modal */}
      <ModalDialog
        open={pairModalOpen}
        onClose={closePairModal}
        ariaLabel={t('agentConsole.pair.title')}
        mobileVariant="sheet"
        panelClassName="max-w-sm"
        data-testid="agent-console-lan-modal"
      >
        <ModalHeader
          title={outboundPairing ? t('agentConsole.pair.verifyTitle') : t('agentConsole.pair.title')}
          onClose={closePairModal}
          closeLabel={t('agentConsole.common.close')}
        />
        <ModalBody className="space-y-3">
          {outboundPairing ? (
            <div className="space-y-4 py-2 text-center">
              <p className="text-xs text-text-secondary">
                {t('agentConsole.pair.verifyDesc', { name: outboundPairing.peer.deviceName })}
              </p>
              <div
                data-testid="agent-console-pair-verify-code"
                className="rounded-2xl border border-border bg-bg-primary py-4 font-mono text-2xl font-semibold tracking-[0.25em] text-text-primary tabular-nums"
              >
                {formatVerifyCode(outboundPairing.outcome.verifyCode)}
              </div>
              <p className="text-xs text-text-secondary">
                {t('agentConsole.pair.verifyPermission', { role: formatPermissionLabel(outboundPairing.role) })}
              </p>
              <div className="inline-flex items-center gap-2 text-xs text-text-muted">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" />
                <span>{t('agentConsole.pair.waitingApproval')}</span>
              </div>
            </div>
          ) : pairScanning ? (
            <div className="flex min-h-[120px] flex-col items-center justify-center gap-2 text-center">
              <Loader2 className="h-5 w-5 animate-spin text-accent" />
              <p className="text-xs text-text-secondary">{t('agentConsole.pair.searching')}</p>
            </div>
          ) : pairScanError ? (
            <div className="space-y-3 py-2 text-center">
              <p role="alert" className="break-words text-xs text-error">
                {pairScanError}
              </p>
              <button type="button" onClick={() => void startLanScan()} className={settingsSecondaryButtonClass}>
                {t('agentConsole.common.retry')}
              </button>
            </div>
          ) : discoveredPeers.length === 0 ? (
            <div className="space-y-3 py-4 text-center">
              <p className="text-sm text-text-primary">{t('agentConsole.pair.empty')}</p>
              <p className="text-xs text-text-muted">{t('agentConsole.pair.hint')}</p>
              <button type="button" onClick={() => void startLanScan()} className={settingsSecondaryButtonClass}>
                {t('agentConsole.common.retry')}
              </button>
            </div>
          ) : (
            <div className="space-y-3">
              <div className="overflow-hidden rounded-2xl border border-border bg-bg-primary divide-y divide-border/70">
                {discoveredPeers.map((peer) => {
                  const platformKey = peer.platform.toLowerCase();
                  const isMobilePeer = platformKey === 'android' || platformKey === 'ios';
                  const pairing = busyAction === `pair:${peer.deviceId}`;
                  return (
                    <div
                      key={peer.deviceId}
                      data-testid="agent-console-discovered-peer"
                      className="flex min-h-[54px] items-center justify-between gap-3 px-3.5 py-2.5"
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-2.5">
                        {isMobilePeer ? (
                          <Smartphone className="h-4 w-4 shrink-0 text-text-secondary" />
                        ) : (
                          <Laptop className="h-4 w-4 shrink-0 text-text-secondary" />
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-sm font-medium text-text-primary">{peer.deviceName}</div>
                          <div className="truncate text-xs text-text-secondary">
                            {t(`agentConsole.pair.platforms.${platformKey}`, { defaultValue: peer.platform })}
                          </div>
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={busyAction !== null}
                        onClick={async () => {
                          setBusyAction(`pair:${peer.deviceId}`);
                          try {
                            const outcome = await agentConsoleBridge.pairRemotePeer({
                              ip: peer.ip,
                              port: peer.port,
                              requestedRole: permissionMode,
                            });
                            setOutboundPairing({ peer, role: permissionMode, outcome });
                          } catch (err) {
                            toast.error(getErrorMessage(err));
                          } finally {
                            setBusyAction(null);
                          }
                        }}
                        className={settingsSecondaryButtonClass}
                      >
                        {pairing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : t('agentConsole.pair.connectBtn')}
                      </button>
                    </div>
                  );
                })}
              </div>
              <p className="px-1 text-xs text-text-muted">{t('agentConsole.pair.hint')}</p>
            </div>
          )}
        </ModalBody>
        {outboundPairing && (
          <ModalFooter>
            <button type="button" onClick={() => setOutboundPairing(null)} className={settingsSecondaryButtonClass}>
              {t('agentConsole.common.cancel')}
            </button>
          </ModalFooter>
        )}
      </ModalDialog>

      {/* Incoming Pairing Verification Modal */}
      <ModalDialog
        open={pendingIncoming !== null}
        onClose={async () => {
          if (!pendingIncoming) return;
          const id = pendingIncoming.challengeId;
          setPendingIncoming(null);
          await agentConsoleBridge.denyPairChallenge(id).catch(() => {});
          toast.info(t('agentConsole.pair.incomingDeniedToast'));
        }}
        ariaLabel={
          pendingIncoming
            ? t('agentConsole.pair.incomingTitle', { name: pendingIncoming.deviceName })
            : t('agentConsole.pair.title')
        }
        mobileVariant="sheet"
        panelClassName="max-w-sm"
        data-testid="agent-console-incoming-pair-modal"
      >
        {pendingIncoming && (
          <>
            <ModalHeader
              title={t('agentConsole.pair.incomingTitle', { name: pendingIncoming.deviceName })}
              onClose={async () => {
                const id = pendingIncoming.challengeId;
                setPendingIncoming(null);
                await agentConsoleBridge.denyPairChallenge(id).catch(() => {});
                toast.info(t('agentConsole.pair.incomingDeniedToast'));
              }}
              closeLabel={t('agentConsole.common.close')}
            />
            <ModalBody className="space-y-4 text-center">
              <p className="text-xs text-text-secondary">{t('agentConsole.pair.incomingDesc')}</p>
              <div className="rounded-2xl border border-border bg-bg-primary py-4 font-mono text-2xl font-semibold tracking-[0.25em] text-text-primary tabular-nums">
                {formatVerifyCode(pendingIncoming.verifyCode)}
              </div>
              <p className="text-xs text-text-secondary">
                {t('agentConsole.pair.verifyPermission', { role: formatPermissionLabel(pendingIncoming.requestedRole) })}
              </p>
            </ModalBody>
            <ModalFooter>
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={async () => {
                  const id = pendingIncoming.challengeId;
                  setPendingIncoming(null);
                  await agentConsoleBridge.denyPairChallenge(id).catch(() => {});
                  toast.info(t('agentConsole.pair.incomingDeniedToast'));
                }}
                className={settingsSecondaryButtonClass}
              >
                {t('agentConsole.pair.incomingDeny')}
              </button>
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={async () => {
                  const req = pendingIncoming;
                  setBusyAction('approve-incoming');
                  try {
                    const grantedRole: PermissionMode = req.requestedRole === 'observer' ? 'observer' : 'operator';
                    await agentConsoleBridge.approvePairChallenge({
                      challengeId: req.challengeId,
                      verifyCode: req.verifyCode,
                      grantedRole,
                      grantedCapabilities: buildCapabilitiesForMode(grantedRole),
                      peerIp: req.peerIp,
                      peerPort: req.peerPort,
                    });
                    setPendingIncoming(null);
                    toast.success(t('agentConsole.pair.incomingApprovedToast', { name: req.deviceName }));
                    await loadAll(true);
                  } catch (err) {
                    toast.error(getErrorMessage(err));
                  } finally {
                    setBusyAction(null);
                  }
                }}
                className="inline-flex min-h-[40px] items-center justify-center rounded-xl accent-action px-4 py-2 text-xs font-medium transition-opacity active:opacity-90 disabled:opacity-50"
              >
                {t('agentConsole.pair.incomingApprove')}
              </button>
            </ModalFooter>
          </>
        )}
      </ModalDialog>

      {/* Full Recent Activity Timeline Modal */}
      <ModalDialog
        open={activityModalOpen}
        onClose={() => setActivityModalOpen(false)}
        ariaLabel={t('agentConsole.activity.modalTitle')}
        mobileVariant="sheet"
        panelClassName="max-w-lg"
        data-testid="agent-console-activity-modal"
      >
        <ModalHeader
          title={t('agentConsole.activity.modalTitle')}
          onClose={() => setActivityModalOpen(false)}
          closeLabel={t('agentConsole.common.close')}
        />
        <ModalBody>
          <ul className="divide-y divide-border/60">
            {activityItems.map((item) => (
              <li key={item.id} className="flex items-baseline gap-3 py-2.5 text-xs min-w-0">
                <span className="shrink-0 font-mono tabular-nums text-text-muted">{item.timeText}</span>
                <span
                  className={clsx(
                    'min-w-0 break-words',
                    item.tone === 'error'
                      ? 'font-medium text-error'
                      : item.tone === 'warning'
                        ? 'font-medium text-warning'
                        : 'text-text-primary',
                  )}
                >
                  {item.text}
                </span>
              </li>
            ))}
          </ul>
        </ModalBody>
      </ModalDialog>

      {/* Edit Authorized Connection Modal */}
      <ModalDialog
        open={editingItem !== null}
        onClose={closeEditAuthorizedModal}
        ariaLabel={t('agentConsole.edit.title')}
        mobileVariant="sheet"
        panelClassName="max-w-sm"
        data-testid="agent-console-edit-modal"
      >
        <ModalHeader
          title={t('agentConsole.edit.title')}
          onClose={closeEditAuthorizedModal}
          closeLabel={t('agentConsole.common.close')}
        />
        <ModalBody className="space-y-4">
          <div className="space-y-1.5">
            <label
              htmlFor="agent-console-edit-name-input"
              className="block text-xs font-medium text-text-secondary"
            >
              {t('agentConsole.edit.nameLabel')}
            </label>
            <input
              id="agent-console-edit-name-input"
              data-testid="agent-console-edit-name-input"
              type="text"
              maxLength={64}
              value={editName}
              disabled={busyAction === 'edit-auth'}
              placeholder={t('agentConsole.edit.namePlaceholder')}
              aria-invalid={Boolean(editError)}
              onChange={(e) => {
                setEditName(e.target.value);
                if (editError) setEditError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void handleSaveEditAuthorization();
                }
              }}
              className={clsx(
                settingsInputClass,
                editError && 'border-error focus:border-error focus-visible:ring-error',
              )}
            />
            {editError && (
              <p role="alert" className="text-xs font-medium text-error">
                {editError}
              </p>
            )}
          </div>

          {editingItem && (editingItem.kind === 'session' || editingItem.kind === 'mcp') && (
            <div className="space-y-1.5">
              <div className="text-xs font-medium text-text-secondary">
                {t('agentConsole.edit.ttlLabel')}
              </div>
              <div data-testid="agent-console-edit-ttl-select">
                <SelectInput
                  aria-label={t('agentConsole.edit.ttlLabel')}
                  value={editTtl}
                  disabled={busyAction === 'edit-auth'}
                  onValueChange={(next) => setEditTtl(next as SessionTtl)}
                >
                  {SESSION_TTL_OPTIONS.map((ttlOption) => (
                    <option key={ttlOption} value={ttlOption}>
                      {formatTtlOptionLabel(ttlOption)}
                    </option>
                  ))}
                </SelectInput>
              </div>
            </div>
          )}
        </ModalBody>
        <ModalFooter>
          <button
            type="button"
            disabled={busyAction === 'edit-auth'}
            onClick={closeEditAuthorizedModal}
            className={settingsSecondaryButtonClass}
          >
            {t('agentConsole.common.cancel')}
          </button>
          <button
            type="button"
            data-testid="agent-console-edit-save-btn"
            disabled={busyAction === 'edit-auth'}
            onClick={() => void handleSaveEditAuthorization()}
            className={settingsPrimaryButtonClass}
          >
            {busyAction === 'edit-auth' && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            <span>{t('agentConsole.common.save')}</span>
          </button>
        </ModalFooter>
      </ModalDialog>

      {/* Confirmations */}
      <ConfirmDialog
        open={confirmLanAction !== null}
        title={t('agentConsole.more.lanConfirmTitle')}
        message={t('agentConsole.more.lanConfirmMessage')}
        confirmText={t('agentConsole.more.lanConfirmAction')}
        cancelText={t('agentConsole.common.cancel')}
        onConfirm={() => void handleConfirmSwitchToLan()}
        onCancel={() => setConfirmLanAction(null)}
      />

      <ConfirmDialog
        open={confirmEnableTouch}
        title={t('agentConsole.safety.touchConfirmTitle')}
        message={t('agentConsole.safety.touchConfirmMessage')}
        confirmText={t('agentConsole.safety.touchConfirmAction')}
        cancelText={t('agentConsole.common.cancel')}
        onConfirm={() => void handleConfirmEnableTouch()}
        onCancel={() => setConfirmEnableTouch(false)}
      />

      <ConfirmDialog
        open={confirmEnableSq}
        title={t('agentConsole.safety.sqConfirmTitle')}
        message={t('agentConsole.safety.sqConfirmMessage')}
        confirmText={t('agentConsole.safety.sqConfirmAction')}
        cancelText={t('agentConsole.common.cancel')}
        destructive
        onConfirm={() => void handleConfirmEnableSq()}
        onCancel={() => setConfirmEnableSq(false)}
      />
    </SettingsPaneLayout>
  );
}
