import base from '@/i18n/locales/fgaa-ja-JP';
import { partyEditorJaJP } from './ja-JP/partyEditor';
import { conditionalBattleJaJP } from './ja-JP/conditionalBattle';
import { aiJaJP } from './ja-JP/ai';
import { aiRuntimeJaJP } from './ja-JP/aiRuntime';
import { aiToolsJaJP } from './ja-JP/aiTools';
import { syncJaJP } from './ja-JP/sync';
import { ugcJaJP } from './ja-JP/ugc';
import { voiceJaJP } from './ja-JP/voice';
import { wikiJaJP } from './ja-JP/wiki';
import { wikiLocJaJP } from './ja-JP/wikiLoc';
import { laplaceJaJP } from './ja-JP/laplace';
import { coreUiJaJP } from './ja-JP/coreUi';
import { updatesJaJP } from './ja-JP/updates';
import { stressTestJaJP } from './ja-JP/stressTest';
import { telemetryJaJP } from './ja-JP/telemetry';
import { agentConsoleJaJP } from './ja-JP/agentConsole';
import { navigationJaJP } from './ja-JP/navigation';

const bundles: readonly Record<string, unknown>[] = [
  base,
  partyEditorJaJP,
  conditionalBattleJaJP,
  aiJaJP,
  aiRuntimeJaJP,
  aiToolsJaJP,
  syncJaJP,
  ugcJaJP,
  voiceJaJP,
  wikiJaJP,
  wikiLocJaJP,
  laplaceJaJP,
  coreUiJaJP,
  updatesJaJP,
  stressTestJaJP,
  telemetryJaJP,
  agentConsoleJaJP,
  navigationJaJP,
];

export default bundles;
