import { useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  Cpu,
  Laptop,
  Loader2,
  RefreshCw,
  Settings2,
  Smartphone,
  Unplug,
  Wifi,
  WifiOff,
} from 'lucide-react';
import { settingsSelectClass } from '@/components/settings/SettingsPrimitives';
import { useShellNavigationStore } from '../shellNavigationStore';
import type { ProfileScope } from '../ai/types';
import {
  evaluateRemoteProfileAlignment,
  useRemoteTargetStore,
  type PiExecutionTarget,
} from './remotePiTools';
import type { OutboundRemotePeerRecord } from './types';

export interface RemoteTargetSwitcherProps {
  localScope: ProfileScope;
  onOpenConsoleSettings?: () => void;
}

/**
 * Only show the persistent LAN target bar when at least one peer is paired or a remote peer
 * is currently active. When running purely locally with zero paired peers, hide the bar to
 * avoid wasting 1-2 lines of chrome at the top of AI chat (pairing lives in the AI header menu
 * and Remote Control settings).
 */
export function shouldShowRemoteTargetSwitcher(
  target: PiExecutionTarget,
  remotePeers: readonly OutboundRemotePeerRecord[],
): boolean {
  return target.kind === 'remote_peer' || remotePeers.length > 0;
}

export function RemoteTargetSwitcher({
  localScope,
  onOpenConsoleSettings,
}: RemoteTargetSwitcherProps) {
  const { t } = useTranslation('fgaa');
  const target = useRemoteTargetStore((s) => s.target);
  const rawRemotePeers = useRemoteTargetStore((s) => s.remotePeers);
  const remotePeers = useMemo(
    () => (Array.isArray(rawRemotePeers) ? rawRemotePeers : []),
    [rawRemotePeers],
  );
  const remoteSnapshot = useRemoteTargetStore((s) => s.remoteSnapshot);
  const loadingSnapshot = useRemoteTargetStore((s) => s.loadingSnapshot);
  const lastError = useRemoteTargetStore((s) => s.lastError);
  const selectLocal = useRemoteTargetStore((s) => s.selectLocal);
  const selectRemotePeer = useRemoteTargetStore((s) => s.selectRemotePeer);
  const refreshRemotePeers = useRemoteTargetStore((s) => s.refreshRemotePeers);
  const refreshSelectedTargetStatus = useRemoteTargetStore((s) => s.refreshSelectedTargetStatus);
  const shellPage = useShellNavigationStore((s) => s.page);

  useEffect(() => {
    void refreshRemotePeers();
  }, [refreshRemotePeers]);

  useEffect(() => {
    if (shellPage === 'assistant') {
      void refreshRemotePeers();
    }
  }, [shellPage, refreshRemotePeers]);

  const activeRemoteDeviceId = target.kind === 'remote_peer' ? target.deviceId : null;

  useEffect(() => {
    if (!activeRemoteDeviceId) return;
    void refreshSelectedTargetStatus();
  }, [activeRemoteDeviceId, refreshSelectedTargetStatus]);

  const remoteProfileCandidate = useMemo(() => {
    if (target.kind !== 'remote_peer') return null;
    return {
      profileId: remoteSnapshot?.profileId ?? target.expectedProfileId,
      region: remoteSnapshot?.region ?? target.expectedRegion,
    };
  }, [target, remoteSnapshot]);

  const alignment = useMemo(() => {
    if (target.kind !== 'remote_peer') return null;
    return evaluateRemoteProfileAlignment(localScope, remoteProfileCandidate);
  }, [target.kind, localScope, remoteProfileCandidate]);

  if (!shouldShowRemoteTargetSwitcher(target, remotePeers)) {
    return null;
  }

  const isProfileMismatch =
    target.kind === 'remote_peer' && alignment?.code === 'PROFILE_REGION_MISMATCH';

  const isConnected = target.kind === 'remote_peer' && remoteSnapshot !== null && !lastError;
  const selectValue = target.kind === 'remote_peer' ? target.deviceId : '__local__';

  const handleSelectChange = (value: string) => {
    if (value === '__local__') {
      selectLocal();
      return;
    }
    const peer = remotePeers.find((p) => p.deviceId === value);
    if (peer) {
      selectRemotePeer(peer);
    }
  };

  return (
    <div
      data-testid="fgaa-remote-target-switcher"
      className="shrink-0 border-b border-border bg-bg-secondary/75 px-3 py-2 space-y-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
        <div className="flex flex-wrap items-center gap-2 min-w-0 flex-1">
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-text-secondary shrink-0">
            {target.kind === 'remote_peer' ? (
              <Smartphone className="h-3.5 w-3.5 text-[var(--color-accent-text)]" />
            ) : (
              <Laptop className="h-3.5 w-3.5 text-text-secondary" />
            )}
            <span>{t('agentConsole.remoteTarget.label')}</span>
          </span>

          <select
            data-testid="fgaa-remote-target-select"
            aria-label={t('agentConsole.remoteTarget.label')}
            value={selectValue}
            onChange={(e) => handleSelectChange(e.target.value)}
            className={`${settingsSelectClass} min-h-[40px] sm:min-h-[32px] max-w-full min-w-[160px] py-1 text-xs`}
          >
            <option value="__local__">{t('agentConsole.remoteTarget.localInstance')}</option>
            {remotePeers.map((peer) => (
              <option key={peer.deviceId} value={peer.deviceId}>
                {`${t('agentConsole.remoteTarget.remotePeer', { name: peer.deviceName })} (${peer.ip}:${peer.port})`}
              </option>
            ))}
          </select>

          {target.kind === 'remote_peer' && (
            <div className="flex flex-wrap items-center gap-1.5 min-w-0">
              <span
                data-testid="fgaa-remote-target-status"
                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                  isConnected
                    ? 'border-success/30 bg-success/12 text-success'
                    : 'border-error/30 bg-error/10 text-error'
                }`}
              >
                {loadingSnapshot ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : isConnected ? (
                  <Wifi className="h-3 w-3" />
                ) : (
                  <WifiOff className="h-3 w-3" />
                )}
                <span>
                  {isConnected
                    ? t('agentConsole.remoteTarget.connected')
                    : t('agentConsole.remoteTarget.disconnected')}
                </span>
              </span>

              <span
                data-testid="fgaa-remote-target-role"
                className="inline-flex items-center rounded-full border border-accent/35 bg-accent/12 px-2 py-0.5 text-[11px] font-medium text-[var(--color-accent-text)]"
              >
                {t('agentConsole.remoteTarget.roleBadge', {
                  role: t(`agentConsole.rolesShort.${target.role}`),
                })}
              </span>
            </div>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {target.kind === 'remote_peer' ? (
            <>
              <button
                type="button"
                onClick={() => void refreshSelectedTargetStatus()}
                disabled={loadingSnapshot}
                aria-label={t('agentConsole.remoteTarget.remotePeer', { name: target.deviceName })}
                className="inline-flex min-h-[40px] min-w-[40px] sm:min-h-[30px] sm:min-w-[30px] items-center justify-center rounded-lg border border-border bg-bg-primary text-text-secondary hover:bg-bg-hover hover:text-text-primary disabled:opacity-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loadingSnapshot ? 'animate-spin' : ''}`} />
              </button>
              <button
                type="button"
                data-testid="fgaa-remote-target-disconnect"
                onClick={selectLocal}
                className="inline-flex min-h-[40px] sm:min-h-[30px] items-center gap-1 rounded-lg border border-border bg-bg-primary px-2.5 py-1 text-xs font-medium text-text-primary hover:bg-bg-hover"
              >
                <Unplug className="h-3.5 w-3.5" />
                <span>{t('agentConsole.remoteTarget.disconnectBtn')}</span>
              </button>
            </>
          ) : (
            onOpenConsoleSettings && (
              <button
                type="button"
                data-testid="fgaa-remote-open-console-settings"
                onClick={onOpenConsoleSettings}
                className="inline-flex min-h-[40px] sm:min-h-[30px] items-center gap-1 rounded-lg border border-border bg-bg-primary px-2.5 py-1 text-xs text-text-secondary hover:bg-bg-hover hover:text-text-primary"
              >
                <Settings2 className="h-3.5 w-3.5" />
                <span>{t('agentConsole.remoteTarget.openConsoleSettings')}</span>
              </button>
            )
          )}
        </div>
      </div>

      {target.kind === 'remote_peer' && (
        <div className="flex items-center gap-1.5 text-[11px] text-text-secondary min-w-0">
          <Cpu className="h-3.5 w-3.5 shrink-0 text-[var(--color-accent-text)]" />
          <span className="truncate">{t('agentConsole.remoteTarget.localSimRemoteApplyHint')}</span>
          <span className="ml-auto shrink-0 font-mono tabular-nums text-text-muted">
            {`${target.ip}:${target.port}`}
          </span>
        </div>
      )}

      {isProfileMismatch && alignment && (
        <div
          role="alert"
          data-testid="fgaa-remote-profile-mismatch-banner"
          className="flex items-start gap-2 rounded-xl border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="font-semibold">
              {t('agentConsole.remoteTarget.profileMismatchTitle')}
            </div>
            <p className="text-text-primary break-words">
              {t('agentConsole.remoteTarget.profileMismatchDesc', {
                localProfile: alignment.localProfileId,
                localRegion: alignment.localRegion,
                remoteProfile: alignment.remoteProfileId ?? '-',
                remoteRegion: alignment.remoteRegion ?? '-',
              })}
            </p>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono tabular-nums text-[11px] text-text-secondary">
              <span>{`${t('agentConsole.remoteTarget.localInstance')}: ${alignment.localProfileId} / ${alignment.localRegion}`}</span>
              <span>
                {`${target.deviceName}: ${alignment.remoteProfileId ?? '-'} / ${alignment.remoteRegion ?? '-'}`}
              </span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
