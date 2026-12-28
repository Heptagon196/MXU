import base from '@/i18n/locales/fgaa-zh-TW';
import { partyEditorZhTW } from './zh-TW/partyEditor';
import { conditionalBattleZhTW } from './zh-TW/conditionalBattle';
import { aiZhTW } from './zh-TW/ai';
import { aiRuntimeZhTW } from './zh-TW/aiRuntime';
import { aiToolsZhTW } from './zh-TW/aiTools';
import { syncZhTW } from './zh-TW/sync';
import { ugcZhTW } from './zh-TW/ugc';
import { voiceZhTW } from './zh-TW/voice';
import { wikiZhTW } from './zh-TW/wiki';
import { wikiLocZhTW } from './zh-TW/wikiLoc';
import { laplaceZhTW } from './zh-TW/laplace';
import { coreUiZhTW } from './zh-TW/coreUi';
import { updatesZhTW } from './zh-TW/updates';
import { stressTestZhTW } from './zh-TW/stressTest';
import { telemetryZhTW } from './zh-TW/telemetry';
import { agentConsoleZhTW } from './zh-TW/agentConsole';
import { navigationZhTW } from './zh-TW/navigation';

const bundles: readonly Record<string, unknown>[] = [
  base,
  partyEditorZhTW,
  conditionalBattleZhTW,
  aiZhTW,
  aiRuntimeZhTW,
  aiToolsZhTW,
  syncZhTW,
  ugcZhTW,
  voiceZhTW,
  wikiZhTW,
  wikiLocZhTW,
  laplaceZhTW,
  coreUiZhTW,
  updatesZhTW,
  stressTestZhTW,
  telemetryZhTW,
  agentConsoleZhTW,
  navigationZhTW,
];

export default bundles;
