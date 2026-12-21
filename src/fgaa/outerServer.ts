import { useAppStore } from '@/stores/appStore';
import { useAndroidServerStore, type FgaGameServer } from '@/stores/androidServerStore';
import { isAndroidNativeHost } from './androidConnection';
import { normalizeFgaServerName } from './taskInterface';

/**
 * Resolves the active outer-layer FGO game server for a given instance:
 * - On Android: synced from `useAndroidServerStore` (Tasks top bar / Android AI bar).
 * - On PC: synced from the instance's selected Resource (`instance.resourceName`).
 * Falls back to `'Cn'` for legacy `'FGA'` or unset values.
 */
export function useOuterFgaServer(instanceId: string): FgaGameServer {
  const androidServer = useAndroidServerStore((s) => s.server);
  const pcResource = useAppStore((s) => {
    const inst = s.instances.find((item) => item.id === instanceId);
    return s.selectedResource[instanceId] || inst?.resourceName || s.projectInterface?.resource?.[0]?.name;
  });
  if (isAndroidNativeHost()) return androidServer;
  return (normalizeFgaServerName(pcResource) ?? 'Cn') as FgaGameServer;
}

export function getOuterFgaServer(instanceId?: string | null, resourceName?: string | null): FgaGameServer {
  if (isAndroidNativeHost()) {
    return useAndroidServerStore.getState().server;
  }
  const fromResource = normalizeFgaServerName(resourceName);
  if (fromResource) return fromResource as FgaGameServer;
  if (instanceId) {
    const st = useAppStore.getState();
    const inst = st.instances.find((item) => item.id === instanceId);
    const candidate = st.selectedResource[instanceId] || inst?.resourceName;
    const fromInst = normalizeFgaServerName(candidate);
    if (fromInst) return fromInst as FgaGameServer;
  }
  return 'Cn';
}
