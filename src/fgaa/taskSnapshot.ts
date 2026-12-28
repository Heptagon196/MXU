import type { ProjectInterface, SelectedTask } from '@/types/interface';
import { snapshotGlobalsDocument } from '@/stores/fgaaSettingsStore';
import { useAndroidServerStore } from '@/stores/androidServerStore';
import { isAndroidNativeHost } from './androidConnection';
import { useBattleStore } from './battleStore';
import { useNavigationCatalogStore } from './navigation/navigationCatalogStore';
import { fgaTaskOverride, normalizeFgaServerName } from './taskInterface';

/** Build at launch from authoritative stores, never the asynchronously rendered option cache. */
export function currentFgaTaskSnapshot(
  task: SelectedTask,
  project: ProjectInterface,
  resourceName?: string,
): string {
  const android = isAndroidNativeHost();
  const outerServer = android
    ? useAndroidServerStore.getState().server
    : normalizeFgaServerName(resourceName);
  const defaultStartPackage = android ? useAndroidServerStore.getState().packageName : undefined;
  if (task.taskName === 'FGAA.StartGame') {
    return fgaTaskOverride(task, project, undefined, undefined, undefined, outerServer, defaultStartPackage);
  }
  const state = useBattleStore.getState();
  if (state.blocked || state.loading) throw new Error('FGA battle library could not be loaded');
  const { values, serverOverrides } = snapshotGlobalsDocument();
  const catalogRev = useNavigationCatalogStore.getState().snapshot?.catalogRev ?? 0;
  return fgaTaskOverride(
    task,
    project,
    values,
    state.library,
    serverOverrides,
    outerServer,
    undefined,
    catalogRev > 0 ? { navigation_catalog_rev: catalogRev } : undefined,
  );
}
