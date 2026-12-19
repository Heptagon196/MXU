import type { Instance, ProjectInterface, SelectedTask } from '@/types/interface';

export interface OverlayPreset {
  id: string;
  label: string;
  instanceId: string;
  entry: string;
  pipelineOverride: string;
  selectedTaskId: string | null;
}

/** Saved task identity and execution connection are intentionally independent on Android. */
export function collectOverlayPresets(
  instances: readonly Instance[],
  ownerId: string | null,
  project: ProjectInterface | null | undefined,
  snapshot: (task: SelectedTask, project: ProjectInterface) => string,
  translate: (key: string, fallback: string) => string,
): OverlayPreset[] {
  if (project?.name !== 'FGAA' || !ownerId || !instances.some(item => item.id === ownerId)) return [];
  return instances.flatMap(source => source.selectedTasks.flatMap(task => {
    const definition = project.task.find(item => item.name === task.taskName);
    if (!definition || !task.taskName.startsWith('FGAA.')) return [];
    try {
      const taskLabel = task.customName || translate((definition.label || task.taskName).replace(/^\$/, ''), task.taskName);
      return [{
        id: `${source.id}/${task.id}`,
        label: `${source.name} · ${taskLabel}`,
        instanceId: ownerId,
        entry: definition.entry,
        pipelineOverride: snapshot(task, project),
        // Runtime row mappings belong to the connection's instance. Do not mark
        // an unrelated row there when another configuration supplies the task.
        selectedTaskId: source.id === ownerId ? task.id : null,
      }];
    } catch { return []; }
  }));
}
