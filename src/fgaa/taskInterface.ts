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
  ClaimMailbox: { claim_exchange_tickets: false },
  FP: {
    should_fp_limit: false,
    fp_limit: 1,
    fp_auto_ce_bomb: false,
    fp_ce_bomb_target_rarity: 1,
    fp_ce_bomb_include_exp: true,
    fp_ce_bomb_auto_lock: true,
    fp_auto_servant_level: false,
    fp_target_servant_id: 0,
    fp_target_servant_name: '',
    fp_servant_target_level: 120,
    fp_servant_ascension_mode: 'none',
    fp_servant_grail_mode: 'none',
    fp_servant_max_grails: 5,
    fp_override_auto_burn: false,
    fp_auto_burn_ce_rarities: '',
    fp_auto_burn_servant_rarities: '1,2,3',
    fp_auto_burn_exp_rarities: '1,2,3',
  },
  Lottery: {
    receive_embers_when_gift_box_full: false,
    max_gold_ember_set_size: 1,
    max_gold_ember_total_count: 100,
  },
  PresentBox: { max_gold_ember_set_size: 1, max_gold_ember_total_count: 100 },
  CEBomb: {
    ce_bomb_target_rarity: 1,
    ce_bomb_include_exp: true,
    ce_bomb_auto_lock: true,
  },
  ServantLevel: {
    level_redirect_servant_ascension: false,
    level_perform_servant_ascension: false,
    level_redirect_servant_grail: false,
    level_perform_servant_grail: false,
    level_target_servant_id: 0,
    level_target_servant_name: '',
    level_target_level: 120,
    level_max_grails: 5,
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
export const START_GAME_PACKAGE_LABEL_KEYS: Readonly<Record<string, string>> = {
  'com.bilibili.fatego': 'cnOfficial',
  'com.bilibili.fatego.sharejoy': 'cnSharejoy',
  'com.bilibili.fgo.mi': 'cnXiaomi',
  'com.bilibili.fgo.uc': 'cnUc',
  'com.bilibili.fgo.vivo': 'cnVivo',
  'com.bilibili.fgo.m4399': 'cn4399',
  'com.tencent.tmgp.fgo': 'cnTencent',
  'com.bilibili.uo.fatego': 'cnUnion',
  'com.aniplex.fategrandorder': 'jpOfficial',
  'io.rayshift.betterfgo': 'jpBfgo',
  'com.aniplex.fategrandorder.en': 'enOfficial',
  'io.rayshift.betterfgo.en': 'enBfgo',
  'com.komoe.fgomycard': 'twMycard',
  'com.xiaomeng.fategrandorder': 'twGooglePlay',
  'com.netmarble.fgok': 'krOfficial',
};
export function startGamePackageLabelKey(pkg: string): string | null {
  return START_GAME_PACKAGE_LABEL_KEYS[pkg] ?? null;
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

export interface RefillSelectionResult {
  refill_resource: string;
  refill_count: string;
}

/**
 * Normalizes a `(refill_resource, refill_count)` pair so an active apple/SQ choice
 * never displays or executes in the contradictory `count === 0` state (O-P0-3).
 */
export function normalizeEffectiveRefillResource(resource: string, countRaw: string): string {
  if (!resource || resource === 'none') return 'none';
  const trimmed = countRaw.trim();
  if (/^\d+$/.test(trimmed) && Number(trimmed) <= 0) return 'none';
  return resource;
}

/**
 * Computes the coupled `(refill_resource, refill_count)` update when the user selects
 * or deselects an AP refill resource in BattleLauncher (O-P0-3):
 * - Deselecting to `'none'` resets `refill_count` to `'0'`.
 * - Selecting an apple/SQ restores its positive remembered count (if any) or bumps `<= 0` to `'1'`.
 */
export function resolveRefillResourceSelection(
  currentResource: string,
  targetResource: string,
  currentCountRaw: string,
  refillMemory?: Readonly<Record<string, string>>,
): RefillSelectionResult {
  const nextResource =
    targetResource && refillResources.includes(targetResource) ? targetResource : 'none';
  if (nextResource === 'none') {
    return { refill_resource: 'none', refill_count: '0' };
  }
  const remembered =
    refillMemory && typeof refillMemory[nextResource] === 'string'
      ? refillMemory[nextResource]
      : undefined;
  const candidateRaw =
    remembered !== undefined
      ? remembered
      : refillMemory === undefined && currentResource === 'none'
        ? currentCountRaw
        : '0';
  const trimmed = candidateRaw.trim();
  const parsed = /^\d+$/.test(trimmed) ? Number(trimmed) : 0;
  const [, maxCount] = parameterBounds('refill_count');
  const nextCount = parsed > 0 ? Math.min(maxCount, parsed) : 1;
  return {
    refill_resource: nextResource,
    refill_count: String(nextCount),
  };
}

/**
 * Computes the coupled `(refill_resource, refill_count)` update when the user edits
 * or steps `refill_count` (O-P0-3):
 * - Decrementing or typing `0` while a resource is selected automatically switches back to `'none'`.
 * - Empty or partial non-numeric edits keep the selected resource intact while typing.
 */
export function resolveRefillCountChange(
  currentResource: string,
  nextCountRaw: string,
): RefillSelectionResult & { resourceChanged: boolean } {
  const trimmed = nextCountRaw.trim();
  if (/^\d+$/.test(trimmed) && Number(trimmed) === 0) {
    return {
      refill_resource: 'none',
      refill_count: '0',
      resourceChanged: currentResource !== 'none',
    };
  }
  return {
    refill_resource: currentResource,
    refill_count: nextCountRaw,
    resourceChanged: false,
  };
}

export type ServantAscensionMode = 'none' | 'redirect' | 'perform';

export const servantAscensionModes: readonly ServantAscensionMode[] = [
  'none',
  'redirect',
  'perform',
];

/**
 * Maps the two underlying ServantLevel ascension booleans to the 3-way UI mode (O-P1-1).
 * Matches `AutoServantLevel.kt:186-200`, which ignores `shouldPerformAscension` unless
 * `shouldRedirectAscension` is true; legacy `(false, true)` normalizes to `'none'`.
 */
export function resolveServantAscensionMode(
  redirect: boolean,
  perform: boolean,
): ServantAscensionMode {
  if (!redirect) return 'none';
  return perform ? 'perform' : 'redirect';
}

/** Expands the 3-way ServantLevel ascension mode back to the two protocol boolean fields. */
export function servantAscensionBooleans(mode: ServantAscensionMode): {
  level_redirect_servant_ascension: boolean;
  level_perform_servant_ascension: boolean;
} {
  switch (mode) {
    case 'perform':
      return {
        level_redirect_servant_ascension: true,
        level_perform_servant_ascension: true,
      };
    case 'redirect':
      return {
        level_redirect_servant_ascension: true,
        level_perform_servant_ascension: false,
      };
    case 'none':
    default:
      return {
        level_redirect_servant_ascension: false,
        level_perform_servant_ascension: false,
      };
  }
}

export function resolveServantGrailMode(
  redirect: boolean,
  perform: boolean,
): ServantAscensionMode {
  if (perform) return 'perform';
  return redirect ? 'redirect' : 'none';
}

export function servantGrailBooleans(mode: ServantAscensionMode): {
  level_redirect_servant_grail: boolean;
  level_perform_servant_grail: boolean;
} {
  switch (mode) {
    case 'perform':
      return {
        level_redirect_servant_grail: true,
        level_perform_servant_grail: true,
      };
    case 'redirect':
      return {
        level_redirect_servant_grail: true,
        level_perform_servant_grail: false,
      };
    case 'none':
    default:
      return {
        level_redirect_servant_grail: false,
        level_perform_servant_grail: false,
      };
  }
}

export function normalizeFgaServerName(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'FGA') return null;
  return taskServers.includes(trimmed) ? trimmed : null;
}

export function parameterBounds(field: string): [number, number] {
  if (field === 'ce_bomb_target_rarity' || field === 'fp_ce_bomb_target_rarity') return [1, 2];
  if (field === 'level_target_servant_id' || field === 'fp_target_servant_id') return [0, 99_999_999];
  if (field === 'level_target_level' || field === 'fp_servant_target_level') return [1, 120];
  if (field === 'level_max_grails' || field === 'fp_servant_max_grails') return [0, 15];
  return [
    field === 'refill_count' || field === 'max_gold_ember_set_size' ? 0 : 1,
    field === 'max_gold_ember_set_size'
      ? 100
      : field === 'max_gold_ember_total_count'
        ? 600
        : 999,
  ];
}

const STRING_INPUT_FIELDS = new Set([
  'quest_config',
  'level_target_servant_name',
  'fp_target_servant_name',
  'fp_auto_burn_ce_rarities',
  'fp_auto_burn_servant_rarities',
  'fp_auto_burn_exp_rarities',
]);

const SERVANT_STEP_SELECT_FIELDS = new Set([
  'fp_servant_ascension_mode',
  'fp_servant_grail_mode',
]);

const FARMING_TASK_MODES = new Set(['Battle', 'Navigate']);
const TASK_DESCRIPTIONS: Readonly<Record<string, string>> = {
  ClaimMailbox: '$tasks.claimMailboxDetail',
  PresentBox: '$tasks.presentBoxDetail',
};

/** Standard MXU task/option definitions; server selection lives in the outer layer (Resource on PC, top bar on Android). */
export function createFgaInterface(): ProjectInterface {
  const option: Record<string, OptionDefinition> = {};
  const task = Object.entries(launcherDefaults).map(([mode, defaults]) => {
    const keys = Object.keys(defaults).map((field) => taskOptionKey(mode, field));
    for (const [field, value] of Object.entries(defaults)) {
      const key = taskOptionKey(mode, field);
      if (STRING_INPUT_FIELDS.has(field))
        option[key] = {
          type: 'input',
          label: `$tasks.${field}`,
          inputs: [
            { name: 'value', label: `$tasks.${field}`, default: '', pipeline_type: 'string' },
          ],
        };
      else if (typeof value === 'boolean')
        option[key] = {
          type: 'switch',
          label: `$tasks.${field}`,
          default_case: value ? 'Yes' : 'No',
          cases: [
            { name: 'No', label: '$tasks.off' },
            { name: 'Yes', label: '$tasks.on' },
          ],
        };
      else if (typeof value === 'number') {
        const [min, max] = parameterBounds(field);
        const verify =
          max - min <= 1000
            ? `^(?:${Array.from({ length: max - min + 1 }, (_, i) => i + min).join('|')})$`
            : '^\\d{1,8}$';
        option[key] = {
          type: 'input',
          label: `$tasks.${field}`,
          inputs: [
            {
              name: 'value',
              label: `$tasks.${field}`,
              default: String(value),
              pipeline_type: 'int',
              verify,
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
              : SERVANT_STEP_SELECT_FIELDS.has(field)
                ? servantAscensionModes.map((name) => ({
                    name,
                    label:
                      field === 'fp_servant_grail_mode'
                        ? `$servantGrail.modes.${name}`
                        : `$servantAscension.modes.${name}`,
                  }))
                : [{ name: '', label: '$tasks.chooseBattle' }],
        };
    }
    const dependent = new Set<string>();
    const gated: Record<string, string[]> = {
      should_limit_runs: ['limit_runs'],
      should_limit_mats: ['limit_mats'],
      should_limit_ces: ['limit_ces'],
      should_fp_limit: ['fp_limit'],
      fp_auto_ce_bomb: [
        'fp_ce_bomb_target_rarity',
        'fp_ce_bomb_include_exp',
        'fp_ce_bomb_auto_lock',
      ],
      fp_auto_servant_level: [
        'fp_target_servant_id',
        'fp_target_servant_name',
        'fp_servant_target_level',
        'fp_servant_ascension_mode',
        'fp_servant_grail_mode',
        'fp_servant_max_grails',
      ],
      fp_override_auto_burn: [
        'fp_auto_burn_ce_rarities',
        'fp_auto_burn_servant_rarities',
        'fp_auto_burn_exp_rarities',
      ],
      receive_embers_when_gift_box_full: ['max_gold_ember_set_size', 'max_gold_ember_total_count'],
    };
    for (const [flag, fields] of Object.entries(gated)) {
      const definition = option[taskOptionKey(mode, flag)];
      if (definition?.type !== 'switch') continue;
      definition.cases[1].option = fields.map((field) => taskOptionKey(mode, field));
      fields.forEach((field) => dependent.add(taskOptionKey(mode, field)));
    }
    const visibleOptions = keys.filter((key) => !dependent.has(key));
    const description = TASK_DESCRIPTIONS[mode];
    return {
      name: `FGAA.${mode}`,
      label: `$tasks.modes.${mode}`,
      ...(description ? { description } : {}),
      group: [FARMING_TASK_MODES.has(mode) ? 'farming' : 'utility'],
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
    group: [
      {
        name: 'farming',
        label: '$taskGroups.farming',
        default_expand: true,
      },
      {
        name: 'utility',
        label: '$taskGroups.utility',
        default_expand: true,
      },
    ],
    preset: [
      {
        name: 'FGAA.Preset.Battle',
        label: '$tasks.modes.Battle',
        description: '$taskPresets.battleDesc',
        task: [
          {
            name: 'FGAA.Battle',
            enabled: true,
          },
        ],
      },
    ],
    task: [
      ...task,
      {
        name: 'FGAA.StartGame',
        label: '$tasks.startGame',
        description: '$tasks.startGameDetail',
        group: ['farming'],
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
  if (STRING_INPUT_FIELDS.has(field) && value.type === 'input') return value.values.value ?? '';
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
  chaldea_data_dir?: string;
}

function sanitizeNavigationLauncherOverrides(
  overrides?: FgaNavigationLauncherOverrides | null,
): Record<string, string> {
  if (!overrides) return {};
  const out: Record<string, string> = {};
  if (typeof overrides.chaldea_data_dir === 'string' && overrides.chaldea_data_dir.length > 0) {
    if (overrides.chaldea_data_dir.length > 1024 || overrides.chaldea_data_dir.includes('\u0000')) {
      throw new Error('Invalid FGA task parameter: chaldea_data_dir');
    }
    out.chaldea_data_dir = overrides.chaldea_data_dir;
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
  if (mode === 'Navigate' || (mode === 'Battle' && launcher.navigate_quest)) {
    const target = readChaldeaConfig(battleConfig);
    if (target.kind !== 'ready' || !target.value.quest?.phase)
      throw new Error('Select a navigation quest and phase');
    if (target.value.region !== chaldeaRegionForFga(server))
      throw new Error('Navigation quest region does not match task server');
  }
  const navFields =
    mode === 'Navigate' || (mode === 'Battle' && launcher.navigate_quest)
      ? sanitizeNavigationLauncherOverrides(navigationOverrides)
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
