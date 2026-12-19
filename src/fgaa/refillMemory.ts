import type { OptionValue, SelectedTask } from '@/types/interface';
import { refillResources, taskOptionKey } from './taskInterface';

const resourceKey = taskOptionKey('Battle', 'refill_resource');
const countKey = taskOptionKey('Battle', 'refill_count');
const resources = refillResources.filter((value) => value !== 'none');

/** UI memory only: never becomes an engine preference or an additional refill resource. */
export function readRefillMemory(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      ([key, count]) => resources.includes(key) && typeof count === 'string' && count.length <= 64,
    ),
  );
}

export function updateRefillMemory(
  task: SelectedTask,
  key: string,
  value: OptionValue,
): SelectedTask {
  if (task.taskName !== 'FGAA.Battle' || ![resourceKey, countKey].includes(key))
    return { ...task, optionValues: { ...task.optionValues, [key]: value } };
  const previous = task.optionValues[resourceKey];
  const selected = previous?.type === 'select' ? previous.caseName : 'none';
  const previousCount = task.optionValues[countKey];
  const count = previousCount?.type === 'input' ? (previousCount.values.value ?? '0') : '0';
  const memory = readRefillMemory(task.fgaaRefillCounts);
  if (resources.includes(selected)) memory[selected] = count;
  const options = { ...task.optionValues, [key]: value };
  if (key === resourceKey && value.type === 'select' && resources.includes(value.caseName)) {
    // A legacy task may have a count while refills are deselected. Preserve it on
    // its first selection; thereafter newly selected resources start at zero.
    const restored =
      memory[value.caseName] ??
      (task.fgaaRefillCounts === undefined && selected === 'none' ? count : '0');
    options[countKey] = { type: 'input', values: { value: restored } };
    memory[value.caseName] = restored;
  } else if (key === countKey && value.type === 'input' && resources.includes(selected)) {
    memory[selected] = value.values.value;
  }
  return { ...task, optionValues: options, fgaaRefillCounts: memory };
}
