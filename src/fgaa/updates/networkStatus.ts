import { invoke } from '@tauri-apps/api/core';
import { isTauri } from '@/utils/paths';
import type { NetworkMeteringInfo, NetworkStatusSource, NetworkTransport } from './types';

export interface NetworkInformationLike {
  type?: string;
  effectiveType?: string;
  saveData?: boolean;
}

export interface NavigatorNetworkLike {
  onLine?: boolean;
  connection?: NetworkInformationLike;
}

type TauriInvoker = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

const VALID_TRANSPORTS = new Set<NetworkTransport>([
  'wifi',
  'cellular',
  'ethernet',
  'desktop',
  'unknown',
]);

const VALID_SOURCES = new Set<NetworkStatusSource>([
  'android_native',
  'desktop',
  'navigator',
  'fallback',
]);

function isAndroidHostFlag(): boolean {
  return typeof window !== 'undefined' && '__FGAA_ANDROID__' in window;
}

function normalizeHostNetworkInfo(raw: unknown): NetworkMeteringInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Partial<NetworkMeteringInfo>;
  if (typeof record.online !== 'boolean' || typeof record.metered !== 'boolean') {
    return null;
  }
  const transport: NetworkTransport =
    typeof record.transport === 'string' && VALID_TRANSPORTS.has(record.transport as NetworkTransport)
      ? (record.transport as NetworkTransport)
      : 'unknown';
  const source: NetworkStatusSource =
    typeof record.source === 'string' && VALID_SOURCES.has(record.source as NetworkStatusSource)
      ? (record.source as NetworkStatusSource)
      : 'fallback';
  return {
    online: record.online,
    metered: record.metered,
    transport,
    source,
  };
}

export function detectNavigatorNetworkMetering(
  nav?: NavigatorNetworkLike | null,
  options?: { isAndroid?: boolean },
): NetworkMeteringInfo {
  const isAndroid = options?.isAndroid ?? isAndroidHostFlag();
  try {
    const resolvedNav =
      nav !== undefined
        ? nav
        : typeof navigator !== 'undefined'
          ? (navigator as Navigator & { connection?: NetworkInformationLike })
          : null;

    const online = typeof resolvedNav?.onLine === 'boolean' ? resolvedNav.onLine : true;
    const conn = resolvedNav?.connection;
    if (conn && typeof conn === 'object') {
      const saveData = Boolean(conn.saveData);
      const connType = (conn.type ?? '').trim().toLowerCase();
      if (connType === 'cellular' || connType === 'wimax') {
        return {
          online,
          metered: true,
          transport: 'cellular',
          source: 'navigator',
        };
      }
      if (connType === 'wifi') {
        return {
          online,
          metered: saveData,
          transport: 'wifi',
          source: 'navigator',
        };
      }
      if (connType === 'ethernet') {
        return {
          online,
          metered: saveData,
          transport: 'ethernet',
          source: 'navigator',
        };
      }
      if (saveData) {
        return {
          online,
          metered: true,
          transport: isAndroid ? 'cellular' : 'unknown',
          source: 'navigator',
        };
      }
      return {
        online,
        metered: false,
        transport: isAndroid ? 'unknown' : 'desktop',
        source: 'navigator',
      };
    }

    return {
      online,
      metered: false,
      transport: isAndroid ? 'unknown' : 'desktop',
      source: 'fallback',
    };
  } catch {
    return {
      online: true,
      metered: false,
      transport: isAndroid ? 'unknown' : 'desktop',
      source: 'fallback',
    };
  }
}

export async function detectNetworkMetering(options?: {
  invokeFn?: TauriInvoker;
  navigatorLike?: NavigatorNetworkLike | null;
  isAndroid?: boolean;
}): Promise<NetworkMeteringInfo> {
  const shouldInvokeHost = Boolean(options?.invokeFn) || isTauri();
  if (shouldInvokeHost) {
    try {
      const invokeFn = options?.invokeFn ?? invoke;
      const raw = await invokeFn<unknown>('fgaa_network_status');
      const normalized = normalizeHostNetworkInfo(raw);
      if (normalized) {
        return normalized;
      }
    } catch {
      // Fall through cleanly to navigator / desktop fallback.
    }
  }
  return detectNavigatorNetworkMetering(options?.navigatorLike, {
    isAndroid: options?.isAndroid,
  });
}
