import base from '@/i18n/locales/fgaa-ko-KR';
import { partyEditorKoKR } from './ko-KR/partyEditor';
import { conditionalBattleKoKR } from './ko-KR/conditionalBattle';
import { aiKoKR } from './ko-KR/ai';
import { aiRuntimeKoKR } from './ko-KR/aiRuntime';
import { aiToolsKoKR } from './ko-KR/aiTools';
import { syncKoKR } from './ko-KR/sync';
import { ugcKoKR } from './ko-KR/ugc';
import { voiceKoKR } from './ko-KR/voice';
import { wikiKoKR } from './ko-KR/wiki';
import { wikiLocKoKR } from './ko-KR/wikiLoc';
import { laplaceKoKR } from './ko-KR/laplace';
import { coreUiKoKR } from './ko-KR/coreUi';
import { updatesKoKR } from './ko-KR/updates';
import { stressTestKoKR } from './ko-KR/stressTest';
import { telemetryKoKR } from './ko-KR/telemetry';
import { agentConsoleKoKR } from './ko-KR/agentConsole';
import { navigationKoKR } from './ko-KR/navigation';

const bundles: readonly Record<string, unknown>[] = [
  base,
  partyEditorKoKR,
  conditionalBattleKoKR,
  aiKoKR,
  aiRuntimeKoKR,
  aiToolsKoKR,
  syncKoKR,
  ugcKoKR,
  voiceKoKR,
  wikiKoKR,
  wikiLocKoKR,
  laplaceKoKR,
  coreUiKoKR,
  updatesKoKR,
  stressTestKoKR,
  telemetryKoKR,
  agentConsoleKoKR,
  navigationKoKR,
];

export default bundles;
