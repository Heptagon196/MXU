import type { PresetItem } from '../types/interface';

export interface StartupInstanceInitContext {
  existingInstanceCount: number;
  presets: readonly PresetItem[] | undefined;
  presetInitialized: boolean;
  defaultInstanceName: string;
  resolveLabel: (preset: PresetItem) => string;
  createInstance: (name: string, skipDefaultTasks?: boolean) => string;
  applyPreset: (instanceId: string, presetName: string) => void;
  setActiveInstance: (instanceId: string) => void;
  setPresetInitialized: (value: boolean) => void;
}

export interface StartupInstanceInitResult {
  action: 'created_presets' | 'marked_initialized_existing' | 'created_default' | 'noop';
  createdInstanceIds: string[];
}

/**
 * 首次启动实例与预设初始化：
 * - 仅当 `existingInstanceCount === 0` 且存在预设且尚未初始化时，按预设创建初始标签页并激活首个预设页；
 * - 若已有实例（例如老用户升级后 `interface.json` 新增默认 `preset`），仅置 `presetInitialized = true`，
 *   绝不新建重复实例，也不切换当前活跃实例，从而保护原有任务队列、AI 隔离会话与单实例隐藏中控台规则；
 * - 无预设或已完成预设初始化且实例列表为空时，兜底创建一个默认实例。
 */
export function initializeStartupInstances(
  ctx: StartupInstanceInitContext,
): StartupInstanceInitResult {
  const presets = ctx.presets;
  if (presets && presets.length > 0 && !ctx.presetInitialized) {
    if (ctx.existingInstanceCount === 0) {
      const createdInstanceIds: string[] = [];
      for (const preset of presets) {
        const label = ctx.resolveLabel(preset) || preset.name;
        const instanceId = ctx.createInstance(label, true);
        ctx.applyPreset(instanceId, preset.name);
        createdInstanceIds.push(instanceId);
      }
      if (createdInstanceIds.length > 0) {
        ctx.setActiveInstance(createdInstanceIds[0]);
      }
      ctx.setPresetInitialized(true);
      return { action: 'created_presets', createdInstanceIds };
    }
    ctx.setPresetInitialized(true);
    return { action: 'marked_initialized_existing', createdInstanceIds: [] };
  }

  if (ctx.existingInstanceCount === 0) {
    const id = ctx.createInstance(ctx.defaultInstanceName);
    return { action: 'created_default', createdInstanceIds: [id] };
  }

  return { action: 'noop', createdInstanceIds: [] };
}
