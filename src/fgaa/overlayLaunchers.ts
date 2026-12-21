import type { ProjectInterface, SelectedTask } from '@/types/interface';
import type { BattleLibrary } from './battleLibrary';
import type { GlobalServerOverrides, GlobalSettings } from './globalSettings';
import { fgaTaskOverride, launcherDefaults, parameterBounds, refillResources, taskOptionKey, taskServers } from './taskInterface';

export interface OverlayLauncherField {
  key: string;
  label: string;
  kind: 'boolean' | 'number' | 'choice';
  value: string | number | boolean;
  min?: number;
  max?: number;
  choices?: { value: string; label: string }[];
}
export interface OverlayLauncherTemplate {
  id: string;
  label: string;
  mode: string;
  server: string;
  pipelineOverride: string;
  fields: OverlayLauncherField[];
}

/** Ephemeral launch templates; saved battle data and task queues are never edited. */
export function collectOverlayLaunchers(project: ProjectInterface, library: BattleLibrary,
  globals: GlobalSettings, translate: (key: string) => string, serverOverrides?: GlobalServerOverrides): OverlayLauncherTemplate[] {
  if (project.name !== 'FGAA') return [];
  const result: OverlayLauncherTemplate[] = [];
  for (const server of taskServers) for (const [mode, defaults] of Object.entries(launcherDefaults)) {
    if (mode === 'Navigate') continue; // Current-page execution must not navigate to a different quest.
    const configurations = mode === 'Battle' ? library.entries : [null];
    for (const config of configurations) {
      const id = `${server}/${mode}/${config?.id || 'default'}`;
      const task: SelectedTask = { id, taskName: `FGAA.${mode}`, enabled: true, expanded: false,
        optionValues: { [taskOptionKey(mode, 'server')]: { type: 'select', caseName: server } } };
      if (config) task.optionValues[taskOptionKey(mode, 'battle_config')] = { type: 'select', caseName: config.id };
      let pipelineOverride: string;
      try { pipelineOverride = fgaTaskOverride(task, project, globals, library, serverOverrides, server); }
      catch { continue; } // A different server's battle configuration is not a valid choice.
      const fields = Object.entries(defaults).flatMap<OverlayLauncherField>(([key, value]) => {
        if (key === 'battle_config' || key === 'navigate_quest') return [];
        const base = { key, label: translate(`tasks.${key}`), value };
        if (typeof value === 'boolean') return [{ ...base, kind: 'boolean' as const }];
        if (typeof value === 'number') {
          const [min, max] = parameterBounds(key);
          return [{ ...base, kind: 'number' as const, min, max }];
        }
        return [{ ...base, kind: 'choice' as const, choices: refillResources
          .filter(resource => resource !== 'SQ' || !globals.hide_sq_in_ap_resources)
          .map(resource => ({ value: resource, label: translate(`tasks.refill.${resource}`) })) }];
      });
      result.push({ id, mode, server, label: config ? String(config.data.autoskill_name || config.id) : translate(`tasks.modes.${mode}`),
        pipelineOverride, fields });
    }
  }
  return result;
}
