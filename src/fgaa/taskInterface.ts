import type {
  ProjectInterface,
  OptionDefinition,
  SelectedTask,
  OptionValue,
} from '@/types/interface';
import type { BattleLibrary, FgaConfig } from './battleLibrary';
import {
  globalDefaults,
  resolveGlobalsForServer,
  type GlobalServerOverrides,
  type GlobalSettings,
} from './globalSettings';
import { chaldeaRegionForFga, readChaldeaConfig } from './chaldeaConfig';
import {
  evaluatePartyEditorRuntimeGuard,
  partyEditorConfigKey,
} from './partyEditorConfig';

export const launcherDefaults: Record<string, Record<string, string | number | boolean>> = {
  Battle: {
    battle_config: '',
    navigate_quest: false,
    refill_resource: 'none',
    refill_count: 0,
    wait_for_ap_regeneration: false,
    should_limit_runs: false,
    limit_runs: 1,
    should_limit_mats: false,
    limit_mats: 1,
    should_limit_ces: false,
    limit_ces: 1,
  },
  FP: { should_fp_limit: false, fp_limit: 1 },
  Lottery: {
    receive_embers_when_gift_box_full: false,
    max_gold_ember_set_size: 1,
    max_gold_ember_total_count: 100,
  },
  PresentBox: { max_gold_ember_set_size: 1, max_gold_ember_total_count: 100 },
  CEBomb: { ce_bomb_target_rarity: 1 },
  ServantLevel: {
    level_redirect_servant_ascension: false,
    level_perform_servant_ascension: false,
    level_redirect_servant_grail: false,
  },
  SupportImageMaker: {},
  Navigate: { quest_config: '' },
};
/** Default first entry is 'Cn'; exposed as outer-layer ProjectInterface.resource entries. */
export const taskServers = ['Cn', 'Jp', 'Jp BFGO', 'En', 'En BFGO', 'Tw', 'Kr'];
export const startGamePackagesByServer: Record<string, readonly string[]> = {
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
export function startGameDefaultPackage(server: string): string {
  return startGamePackagesByServer[server]?.[0] ?? 'com.bilibili.fatego';
}
export function startGameLoginNext(server: string): string[] | undefined {
  switch (server) {
    case 'Jp':
    case 'Jp BFGO':
      return ['FGAA_Login_Jp_Entry'];
    case 'En':
    case 'En BFGO':
      return ['FGAA_Login_En_Entry'];
    case 'Tw':
      return ['FGAA_Login_Tw_Entry'];
    case 'Kr':
      return ['FGAA_Login_Kr_Entry'];
    case 'Cn':
    default:
      return undefined;
  }
}
const ANDROID_PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;
export const refillResources = ['none', 'Copper', 'Bronze', 'Silver', 'Gold', 'SQ'];
export const taskOptionKey = (mode: string, field: string) => `FGAA.${mode}.${field}`;

export function normalizeFgaServerName(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'FGA') return null;
  return taskServers.includes(trimmed) ? trimmed : null;
}

export function parameterBounds(field: string): [number, number] {
  return [
    field === 'refill_count' || field === 'max_gold_ember_set_size' ? 0 : 1,
    field === 'ce_bomb_target_rarity'
      ? 2
      : field === 'max_gold_ember_set_size'
        ? 100
        : field === 'max_gold_ember_total_count'
          ? 600
          : 999,
  ];
}

/** Standard MXU task/option definitions; server selection lives in the outer layer (Resource on PC, top bar on Android). */
export function createFgaInterface(): ProjectInterface {
  const option: Record<string, OptionDefinition> = {};
  const task = Object.entries(launcherDefaults).map(([mode, defaults]) => {
    const keys = Object.keys(defaults).map((field) => taskOptionKey(mode, field));
    for (const [field, value] of Object.entries(defaults)) {
      const key = taskOptionKey(mode, field);
      if (field === 'quest_config')
        option[key] = {
          type: 'input',
          label: '$tasks.quest_config',
          inputs: [
            { name: 'value', label: '$tasks.quest_config', default: '', pipeline_type: 'string' },
          ],
        };
      else if (typeof value === 'boolean')
        option[key] = {
          type: 'switch',
          label: `$tasks.${field}`,
          default_case: 'No',
          cases: [
            { name: 'No', label: '$tasks.off' },
            { name: 'Yes', label: '$tasks.on' },
          ],
        };
      else if (typeof value === 'number') {
        const [min, max] = parameterBounds(field);
        option[key] = {
          type: 'input',
          label: `$tasks.${field}`,
          inputs: [
            {
              name: 'value',
              label: `$tasks.${field}`,
              default: String(value),
              pipeline_type: 'int',
              verify: `^(?:${Array.from({ length: max - min + 1 }, (_, i) => i + min).join('|')})$`,
              pattern_msg: '$tasks.invalidNumber',
            },
          ],
        };
      } else
        option[key] = {
          type: 'select',
          label: `$tasks.${field}`,
          default_case: value,
          cases:
            field === 'refill_resource'
              ? refillResources.map((name) => ({ name, label: `$tasks.refill.${name}` }))
              : [{ name: '', label: '$tasks.chooseBattle' }],
        };
    }
    const dependent = new Set<string>();
    const gated: Record<string, string[]> = {
      should_limit_runs: ['limit_runs'],
      should_limit_mats: ['limit_mats'],
      should_limit_ces: ['limit_ces'],
      should_fp_limit: ['fp_limit'],
      receive_embers_when_gift_box_full: ['max_gold_ember_set_size', 'max_gold_ember_total_count'],
    };
    for (const [flag, fields] of Object.entries(gated)) {
      const definition = option[taskOptionKey(mode, flag)];
      if (definition?.type !== 'switch') continue;
      definition.cases[1].option = fields.map((field) => taskOptionKey(mode, field));
      fields.forEach((field) => dependent.add(taskOptionKey(mode, field)));
    }
    const visibleOptions = keys.filter((key) => !dependent.has(key));
    return {
      name: `FGAA.${mode}`,
      label: `$tasks.modes.${mode}`,
      description: '$tasks.pendingEngine',
      entry: `FGAA_${mode}`,
      default_check: false,
      ...(visibleOptions.length > 0 ? { option: visibleOptions } : {}),
    };
  });
  const startGamePackageKey = taskOptionKey('StartGame', 'package');
  option[startGamePackageKey] = {
    type: 'input',
    label: '$tasks.startGamePackage',
    inputs: [
      {
        name: 'value',
        label: '$tasks.startGamePackage',
        default: '',
        pipeline_type: 'string',
      },
    ],
  };
  return {
    interface_version: 2,
    name: 'FGAA',
    label: 'FGAA',
    icon: 'resource/image/FGAA/icon.png',
    version: '0.1.0',
    controller: [{ name: 'Android', type: 'Adb', display_short_side: 720 }],
    resource: taskServers.map((server) => ({
      name: server,
      label: `$settings.options.${server}`,
      path: ['./resource'],
    })),
    task: [
      ...task,
      {
        name: 'FGAA.StartGame',
        label: '$tasks.startGame',
        description: '$tasks.startGameDetail',
        entry: 'FGAA_StartGame',
        default_check: false,
        option: [startGamePackageKey],
      },
    ],
    option,
  };
}

export function withBattleChoices(pi: ProjectInterface, library: BattleLibrary): ProjectInterface {
  if (pi.name !== 'FGAA' || !pi.option?.[taskOptionKey('Battle', 'battle_config')]) return pi;
  return {
    ...pi,
    option: {
      ...pi.option,
      [taskOptionKey('Battle', 'battle_config')]: {
        type: 'select',
        label: '$tasks.battle_config',
        default_case: '',
        cases: [
          { name: '', label: '$tasks.chooseBattle' },
          ...library.entries.map((entry) => ({
            name: entry.id,
            label: String(entry.data.autoskill_name || entry.id),
            pipeline_override: {
              FGAA_Battle: { custom_action_param: { battleConfig: structuredClone(entry.data) } },
            },
          })),
        ],
      },
    },
  };
}

function resolveValue(
  value: OptionValue | undefined,
  fallback: string | number | boolean,
  field: string,
): string | number | boolean {
  if (value === undefined) return fallback;
  if (field === 'quest_config' && value.type === 'input') return value.values.value ?? '';
  if (typeof fallback === 'boolean' && value.type === 'switch') return value.value;
  if (typeof fallback === 'string' && value.type === 'select') return value.caseName;
  if (typeof fallback === 'number' && value.type === 'input') {
    const raw = value.values.value;
    const number = Number(raw);
    const [min, max] = parameterBounds(field);
    if (/^\d+$/.test(raw ?? '') && Number.isSafeInteger(number) && number >= min && number <= max)
      return number;
  }
  throw new Error(`Invalid FGA task parameter: ${field}`);
}

export function resolveFgaTaskServer(
  selected: SelectedTask,
  mode: string,
  outerServer?: string | null,
): string {
  const fromOuter = normalizeFgaServerName(outerServer);
  if (fromOuter) return fromOuter;
  const legacyOpt = selected.optionValues[taskOptionKey(mode, 'server')];
  if (legacyOpt !== undefined) {
    const legacy = resolveValue(legacyOpt, 'Cn', 'server') as string;
    if (!taskServers.includes(legacy)) throw new Error('Unknown FGA server');
    return legacy;
  }
  return 'Cn';
}

export interface FgaNavigationLauncherOverrides {
  navigation_root?: string;
  navigation_ota_dir?: string;
  navigation_catalog_rev?: number;
  navigation_preferred_pack_id?: string;
}

const NAV_PACK_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{1,63}$/;

function sanitizeNavigationLauncherOverrides(
  overrides?: FgaNavigationLauncherOverrides | null,
): Record<string, string | number> {
  if (!overrides) return {};
  const out: Record<string, string | number> = {};
  if (typeof overrides.navigation_root === 'string' && overrides.navigation_root.length > 0) {
    if (overrides.navigation_root.length > 1024 || overrides.navigation_root.includes('\u0000')) {
      throw new Error('Invalid FGA task parameter: navigation_root');
    }
    out.navigation_root = overrides.navigation_root;
  }
  if (typeof overrides.navigation_ota_dir === 'string' && overrides.navigation_ota_dir.length > 0) {
    if (
      overrides.navigation_ota_dir.length > 1024 ||
      overrides.navigation_ota_dir.includes('\u0000')
    ) {
      throw new Error('Invalid FGA task parameter: navigation_ota_dir');
    }
    out.navigation_ota_dir = overrides.navigation_ota_dir;
  }
  if (
    typeof overrides.navigation_catalog_rev === 'number' &&
    overrides.navigation_catalog_rev > 0
  ) {
    if (
      !Number.isSafeInteger(overrides.navigation_catalog_rev) ||
      overrides.navigation_catalog_rev > 2_147_483_647
    ) {
      throw new Error('Invalid FGA task parameter: navigation_catalog_rev');
    }
    out.navigation_catalog_rev = overrides.navigation_catalog_rev;
  }
  if (
    typeof overrides.navigation_preferred_pack_id === 'string' &&
    overrides.navigation_preferred_pack_id.trim().length > 0
  ) {
    const trimmed = overrides.navigation_preferred_pack_id.trim();
    if (!NAV_PACK_ID_PATTERN.test(trimmed)) {
      throw new Error('Invalid FGA task parameter: navigation_preferred_pack_id');
    }
    out.navigation_preferred_pack_id = trimmed;
  }
  return out;
}

/** One full override avoids Maa's replacement of successive custom_action_param objects. */
export function fgaTaskOverride(
  selected: SelectedTask,
  pi: ProjectInterface,
  globals: GlobalSettings = globalDefaults,
  library?: BattleLibrary,
  serverOverrides?: GlobalServerOverrides,
  outerServer?: string | null,
  defaultStartPackage?: string | null,
  navigationOverrides?: FgaNavigationLauncherOverrides | null,
): string {
  if (selected.taskName === 'FGAA.StartGame' && pi.name === 'FGAA') {
    const server = resolveFgaTaskServer(selected, 'StartGame', outerServer);
    const pkgOption = selected.optionValues[taskOptionKey('StartGame', 'package')];
    const customPkg = pkgOption?.type === 'input' ? (pkgOption.values.value ?? '').trim() : '';
    if (customPkg && !ANDROID_PACKAGE_RE.test(customPkg)) {
      throw new Error('Invalid FGA task parameter: package');
    }
    const candidateDefaultPkg =
      defaultStartPackage &&
      startGamePackagesByServer[server]?.includes(defaultStartPackage.trim())
        ? defaultStartPackage.trim()
        : '';
    const pkg = customPkg || candidateDefaultPkg || startGameDefaultPackage(server);
    const next = startGameLoginNext(server);
    return JSON.stringify([
      {
        FGAA_StartGame: next ? { package: pkg, next } : { package: pkg },
      },
    ]);
  }
  const mode = selected.taskName.slice('FGAA.'.length);
  const defaults = launcherDefaults[mode];
  if (!defaults || pi.name !== 'FGAA') throw new Error('Unknown FGA task');
  const launcher = Object.fromEntries(
    Object.entries(defaults).map(([field, fallback]) => [
      field,
      resolveValue(selected.optionValues[taskOptionKey(mode, field)], fallback, field),
    ]),
  );
  const server = resolveFgaTaskServer(selected, mode, outerServer);
  let battleConfig: FgaConfig = {};
  if (mode === 'Navigate') {
    const raw = String(launcher.quest_config);
    if (!raw || raw.length > 1_048_576) throw new Error('Select a navigation quest and phase');
    battleConfig = { fgaa_chaldea: JSON.parse(raw) };
  }
  if (mode === 'Battle') {
    if (!refillResources.includes(String(launcher.refill_resource)))
      throw new Error('Unknown refill resource');
    const definition = pi.option?.[taskOptionKey(mode, 'battle_config')];
    const choice =
      definition && 'cases' in definition
        ? definition.cases.find((item) => item.name === launcher.battle_config)
        : undefined;
    const node = choice?.pipeline_override?.FGAA_Battle as
      | { custom_action_param?: { battleConfig?: FgaConfig } }
      | undefined;
    const current = library
      ? library.entries.find((entry) => entry.id === launcher.battle_config)?.data
      : node?.custom_action_param?.battleConfig;
    if (!launcher.battle_config || !current)
      throw new Error('Select an existing FGA battle configuration');
    battleConfig = current;
    const guard = evaluatePartyEditorRuntimeGuard(battleConfig);
    if (guard.blocked) {
      throw new Error(
        `Extended party/support conditions are not yet supported by the runtime (${guard.reasons.join(', ')})`,
      );
    }
    if (guard.stripEditorMetadataForHost && partyEditorConfigKey in battleConfig) {
      const sanitized = structuredClone(battleConfig);
      delete sanitized[partyEditorConfigKey];
      battleConfig = sanitized;
    }
    const configServer = battleConfig.battle_config_server;
    if (configServer && String(configServer).replace(' BFGO', '') !== server.replace(' BFGO', ''))
      throw new Error('Battle configuration server does not match task');
  }
  let preferredPackFromConfig: string | undefined;
  if (mode === 'Navigate' || (mode === 'Battle' && launcher.navigate_quest)) {
    const target = readChaldeaConfig(battleConfig);
    if (target.kind !== 'ready' || !target.value.quest?.phase)
      throw new Error('Select a navigation quest and phase');
    if (target.value.region !== chaldeaRegionForFga(server))
      throw new Error('Navigation quest region does not match task server');
    if (target.value.recommendedNavPack?.packId) {
      preferredPackFromConfig = target.value.recommendedNavPack.packId;
    }
  }
  const navFields =
    mode === 'Navigate' || (mode === 'Battle' && launcher.navigate_quest)
      ? sanitizeNavigationLauncherOverrides({
          ...(preferredPackFromConfig
            ? { navigation_preferred_pack_id: preferredPackFromConfig }
            : {}),
          ...navigationOverrides,
        })
      : {};
  const finalLauncher =
    mode === 'Navigate' ? { ...navFields } : { ...launcher, ...navFields };
  return JSON.stringify([
    {
      [`FGAA_${mode}`]: {
        action: 'Custom',
        custom_action: 'FGAA_RUN',
        custom_action_param: {
          protocol: 1,
          taskId: selected.id,
          mode,
          server,
          launcher: finalLauncher,
          battleConfig,
          globals: resolveGlobalsForServer(globals, server, serverOverrides),
        },
      },
    },
  ]);
}
