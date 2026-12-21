import { create } from 'zustand';
import { isAndroidNativeHost } from '@/fgaa/androidConnection';

export type FgaGameServer = 'Cn' | 'Jp' | 'Jp BFGO' | 'En' | 'En BFGO' | 'Tw' | 'Kr';
export type AndroidServerRegion = 'CN' | 'JP' | 'NA' | 'TW' | 'KR';
export type SimpleGameServer = 'Cn' | 'Jp' | 'En' | 'Tw' | 'Kr';

export interface AndroidInstalledGame {
  packageName: string;
  label: string;
  server: string;
}

export const ANDROID_SERVER_STORAGE_KEY = 'fgaa-android-server-v1';
export const LEGACY_ANDROID_GAME_KEY = 'fgaa-android-game';

export const ALL_FGA_SERVERS: readonly FgaGameServer[] = [
  'Cn',
  'Jp',
  'Jp BFGO',
  'En',
  'En BFGO',
  'Tw',
  'Kr',
] as const;

export const ALL_ANDROID_REGIONS: readonly AndroidServerRegion[] = [
  'CN',
  'JP',
  'NA',
  'TW',
  'KR',
] as const;

export const FGO_PACKAGES_BY_SERVER: Record<FgaGameServer, readonly string[]> = {
  Cn: [
    'com.bilibili.fatego',
    'com.bilibili.fatego.sharejoy',
    'com.bilibili.fgo.mi',
    'com.bilibili.fgo.uc',
    'com.bilibili.fgo.vivo',
    'com.bilibili.fgo.m4399',
    'com.tencent.tmgp.fgo',
    'com.bilibili.uo.fatego',
  ],
  Jp: ['com.aniplex.fategrandorder'],
  'Jp BFGO': ['io.rayshift.betterfgo'],
  En: ['com.aniplex.fategrandorder.en'],
  'En BFGO': ['io.rayshift.betterfgo.en'],
  Tw: ['com.komoe.fgomycard', 'com.xiaomeng.fategrandorder'],
  Kr: ['com.netmarble.fgok'],
};

const PACKAGE_TO_SERVER: Record<string, FgaGameServer> = Object.fromEntries(
  (Object.entries(FGO_PACKAGES_BY_SERVER) as [FgaGameServer, readonly string[]][]).flatMap(
    ([server, packages]) => packages.map((pkg) => [pkg, server] as const),
  ),
);

export function isFgaGameServer(value: unknown): value is FgaGameServer {
  return typeof value === 'string' && (ALL_FGA_SERVERS as readonly string[]).includes(value);
}

export function fgaServerToRegion(server: string): AndroidServerRegion {
  switch (server) {
    case 'Jp':
    case 'Jp BFGO':
      return 'JP';
    case 'En':
    case 'En BFGO':
      return 'NA';
    case 'Tw':
      return 'TW';
    case 'Kr':
      return 'KR';
    case 'Cn':
    default:
      return 'CN';
  }
}

export function fgaServerToSimple(server: string): SimpleGameServer {
  const simple = server.replace(/ BFGO$/, '');
  if (simple === 'Cn' || simple === 'Jp' || simple === 'En' || simple === 'Tw' || simple === 'Kr') {
    return simple;
  }
  return 'Cn';
}

export function regionToDefaultFgaServer(
  region: AndroidServerRegion,
  currentServer?: FgaGameServer,
  installedGames: readonly AndroidInstalledGame[] = [],
): FgaGameServer {
  if (currentServer && fgaServerToRegion(currentServer) === region) {
    return currentServer;
  }
  const installedMatch = installedGames.find(
    (game) => isFgaGameServer(game.server) && fgaServerToRegion(game.server) === region,
  );
  if (installedMatch && isFgaGameServer(installedMatch.server)) {
    return installedMatch.server;
  }
  switch (region) {
    case 'JP':
      return 'Jp';
    case 'NA':
      return 'En';
    case 'TW':
      return 'Tw';
    case 'KR':
      return 'Kr';
    case 'CN':
    default:
      return 'Cn';
  }
}

export function inferFgaServerFromPackage(packageName: string | null | undefined): FgaGameServer | null {
  if (!packageName) return null;
  const trimmed = packageName.trim();
  return PACKAGE_TO_SERVER[trimmed] ?? null;
}

export function defaultPackageForServer(server: FgaGameServer): string {
  return FGO_PACKAGES_BY_SERVER[server][0];
}

function resolvePackageForServer(
  server: FgaGameServer,
  currentPackage: string,
  installedGames: readonly AndroidInstalledGame[],
): string {
  const currentInServer =
    inferFgaServerFromPackage(currentPackage) === server &&
    (installedGames.length === 0 || installedGames.some((g) => g.packageName === currentPackage));
  if (currentInServer) return currentPackage;

  const exactInstalled = installedGames.find((g) => g.server === server);
  if (exactInstalled) return exactInstalled.packageName;

  const region = fgaServerToRegion(server);
  const regionInstalled = installedGames.find((g) => fgaServerToRegion(g.server) === region);
  if (regionInstalled && regionInstalled.server === server) return regionInstalled.packageName;

  return defaultPackageForServer(server);
}

function safeStorage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

interface PersistedAndroidServer {
  server: FgaGameServer;
  packageName: string;
}

function loadInitialState(): { server: FgaGameServer; region: AndroidServerRegion; packageName: string } {
  const storage = safeStorage();
  if (storage) {
    try {
      const raw = storage.getItem(ANDROID_SERVER_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<PersistedAndroidServer>;
        if (isFgaGameServer(parsed.server)) {
          const packageName =
            typeof parsed.packageName === 'string' && parsed.packageName.trim()
              ? parsed.packageName.trim()
              : defaultPackageForServer(parsed.server);
          return {
            server: parsed.server,
            region: fgaServerToRegion(parsed.server),
            packageName,
          };
        }
      }
    } catch {
      /* fall through to legacy migration */
    }

    try {
      const legacyPkg = storage.getItem(LEGACY_ANDROID_GAME_KEY)?.trim() ?? '';
      if (legacyPkg) {
        const inferred = inferFgaServerFromPackage(legacyPkg) ?? 'Cn';
        const migrated = {
          server: inferred,
          region: fgaServerToRegion(inferred),
          packageName: legacyPkg,
        };
        persistState(migrated.server, migrated.packageName);
        return migrated;
      }
    } catch {
      /* ignore storage errors */
    }
  }
  return {
    server: 'Cn',
    region: 'CN',
    packageName: defaultPackageForServer('Cn'),
  };
}

function persistState(server: FgaGameServer, packageName: string): void {
  const storage = safeStorage();
  if (!storage) return;
  try {
    storage.setItem(ANDROID_SERVER_STORAGE_KEY, JSON.stringify({ server, packageName }));
    if (packageName) {
      storage.setItem(LEGACY_ANDROID_GAME_KEY, packageName);
    }
  } catch {
    /* ignore quota/security errors */
  }
}

export interface AndroidServerSyncOptions {
  syncTasks?: boolean;
  syncOverlay?: boolean;
}

export interface AndroidServerState {
  server: FgaGameServer;
  region: AndroidServerRegion;
  packageName: string;
  installedGames: AndroidInstalledGame[];
  gamesLoaded: boolean;
  gamesFailed: boolean;
  setServer(server: FgaGameServer, options?: AndroidServerSyncOptions): void;
  setRegion(region: AndroidServerRegion, options?: AndroidServerSyncOptions): void;
  setPackageName(packageName: string, options?: AndroidServerSyncOptions): void;
  setInstalledGames(games: AndroidInstalledGame[], failed?: boolean): void;
  refreshInstalledGames(): Promise<AndroidInstalledGame[]>;
  syncActiveInstanceTasks(server?: FgaGameServer, packageName?: string): void;
  syncOverlayServer(server?: FgaGameServer): Promise<void>;
}

const initial = loadInitialState();

/**
 * Overlay server command name on Android host. Updated if Rust/Android host
 * exposes a specific command name; gracefully ignored when unavailable.
 */
let overlayServerCommand = 'fgaa_android_set_overlay_server';

export function setOverlayServerCommandName(command: string): void {
  overlayServerCommand = command;
}

export const useAndroidServerStore = create<AndroidServerState>((set, get) => ({
  server: initial.server,
  region: initial.region,
  packageName: initial.packageName,
  installedGames: [],
  gamesLoaded: false,
  gamesFailed: false,

  setServer(server, options) {
    if (!isFgaGameServer(server)) return;
    const state = get();
    const packageName = resolvePackageForServer(server, state.packageName, state.installedGames);
    const region = fgaServerToRegion(server);
    persistState(server, packageName);
    set({ server, region, packageName });
    if (options?.syncTasks !== false) {
      get().syncActiveInstanceTasks(server, packageName);
    }
    if (options?.syncOverlay !== false) {
      void get().syncOverlayServer(server);
    }
  },

  setRegion(region, options) {
    const state = get();
    const nextServer = regionToDefaultFgaServer(region, state.server, state.installedGames);
    get().setServer(nextServer, options);
  },

  setPackageName(packageName, options) {
    const trimmed = packageName.trim();
    if (!trimmed) return;
    const state = get();
    const matchedGame = state.installedGames.find((g) => g.packageName === trimmed);
    const inferredServer =
      (matchedGame && isFgaGameServer(matchedGame.server) ? matchedGame.server : null) ??
      inferFgaServerFromPackage(trimmed) ??
      state.server;
    const region = fgaServerToRegion(inferredServer);
    persistState(inferredServer, trimmed);
    set({ server: inferredServer, region, packageName: trimmed });
    if (options?.syncTasks !== false) {
      get().syncActiveInstanceTasks(inferredServer, trimmed);
    }
    if (options?.syncOverlay !== false) {
      void get().syncOverlayServer(inferredServer);
    }
  },

  setInstalledGames(games, failed = false) {
    const state = get();
    let { server, packageName } = state;
    if (games.length > 0 && !games.some((g) => g.packageName === packageName)) {
      const sameServer = games.find((g) => g.server === server);
      const sameRegion = games.find((g) => fgaServerToRegion(g.server) === state.region);
      const chosen = sameServer ?? sameRegion ?? games[0];
      if (chosen) {
        packageName = chosen.packageName;
        if (isFgaGameServer(chosen.server)) {
          server = chosen.server;
        }
        persistState(server, packageName);
      }
    }
    set({
      installedGames: games,
      gamesLoaded: true,
      gamesFailed: failed,
      server,
      region: fgaServerToRegion(server),
      packageName,
    });
  },

  async refreshInstalledGames() {
    if (!isAndroidNativeHost()) {
      set({ gamesLoaded: true, gamesFailed: false });
      return get().installedGames;
    }
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const result = await invoke<{ games: AndroidInstalledGame[] }>('fgaa_android_virtual_games');
      const games = Array.isArray(result?.games) ? result.games : [];
      get().setInstalledGames(games, false);
      return games;
    } catch {
      set({ gamesLoaded: true, gamesFailed: true });
      return get().installedGames;
    }
  },

  syncActiveInstanceTasks(serverArg, packageArg) {
    if (!isAndroidNativeHost()) return;
    const server = serverArg ?? get().server;
    const packageName = packageArg ?? get().packageName;
    void import('./appStore')
      .then(({ useAppStore }) => {
        const appState = useAppStore.getState();
        const instance = appState.getActiveInstance();
        if (!instance || instance.isRunning) return;
        const pi = appState.projectInterface;
        if (pi && pi.name !== 'FGAA') return;

        // Keep outer instance.resourceName synced to the active Android server.
        if (appState.selectedResource[instance.id] !== server || instance.resourceName !== server) {
          appState.setSelectedResource(instance.id, server);
        }

        for (const task of instance.selectedTasks) {
          if (!task.taskName.startsWith('FGAA.')) continue;
          const mode = task.taskName.slice('FGAA.'.length);
          if (mode === 'StartGame') {
            const pkgOptionKey = 'FGAA.StartGame.package';
            if (pi?.option?.[pkgOptionKey]) {
              const defaultPkg = defaultPackageForServer(server);
              const targetPkg = packageName && packageName !== defaultPkg ? packageName : '';
              const currentPkg = task.optionValues[pkgOptionKey];
              if (currentPkg?.type !== 'input' || (currentPkg.values.value ?? '') !== targetPkg) {
                appState.setTaskOptionValue(instance.id, task.id, pkgOptionKey, {
                  type: 'input',
                  values: { value: targetPkg },
                });
              }
            }
          }
        }
      })
      .catch(() => {
        /* Safe no-op in isolated non-UI environments */
      });
  },

  async syncOverlayServer(serverArg) {
    if (!isAndroidNativeHost()) return;
    const server = serverArg ?? get().server;
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke(overlayServerCommand, { server });
    } catch {
      /* Overlay server sync is best-effort if host command is absent. */
    }
  },
}));
