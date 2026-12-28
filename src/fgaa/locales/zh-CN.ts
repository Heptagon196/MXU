import base from '@/i18n/locales/fgaa-zh-CN';
import { partyEditorZhCN } from './zh-CN/partyEditor';
import { conditionalBattleZhCN } from './zh-CN/conditionalBattle';
import { aiZhCN } from './zh-CN/ai';
import { aiRuntimeZhCN } from './zh-CN/aiRuntime';
import { aiToolsZhCN } from './zh-CN/aiTools';
import { syncZhCN } from './zh-CN/sync';
import { ugcZhCN } from './zh-CN/ugc';
import { voiceZhCN } from './zh-CN/voice';
import { wikiZhCN } from './zh-CN/wiki';
import { wikiLocZhCN } from './zh-CN/wikiLoc';
import { laplaceZhCN } from './zh-CN/laplace';
import { coreUiZhCN } from './zh-CN/coreUi';
import { updatesZhCN } from './zh-CN/updates';
import { stressTestZhCN } from './zh-CN/stressTest';
import { telemetryZhCN } from './zh-CN/telemetry';
import { agentConsoleZhCN } from './zh-CN/agentConsole';
import { navigationZhCN } from './zh-CN/navigation';

const bundles: readonly Record<string, unknown>[] = [
  base,
  partyEditorZhCN,
  conditionalBattleZhCN,
  aiZhCN,
  aiRuntimeZhCN,
  aiToolsZhCN,
  syncZhCN,
  ugcZhCN,
  voiceZhCN,
  wikiZhCN,
  wikiLocZhCN,
  laplaceZhCN,
  coreUiZhCN,
  updatesZhCN,
  stressTestZhCN,
  telemetryZhCN,
  agentConsoleZhCN,
  navigationZhCN,
];

export default bundles;
