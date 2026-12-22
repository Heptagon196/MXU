import base from '@/i18n/locales/fgaa-en-US';
import { partyEditorEnUS } from './en-US/partyEditor';
import { conditionalBattleEnUS } from './en-US/conditionalBattle';
import { aiEnUS } from './en-US/ai';
import { aiRuntimeEnUS } from './en-US/aiRuntime';
import { aiToolsEnUS } from './en-US/aiTools';
import { syncEnUS } from './en-US/sync';
import { ugcEnUS } from './en-US/ugc';
import { voiceEnUS } from './en-US/voice';
import { wikiEnUS } from './en-US/wiki';
import { wikiLocEnUS } from './en-US/wikiLoc';
import { laplaceEnUS } from './en-US/laplace';
import { coreUiEnUS } from './en-US/coreUi';
import { updatesEnUS } from './en-US/updates';

const bundles: readonly Record<string, unknown>[] = [
  base,
  partyEditorEnUS,
  conditionalBattleEnUS,
  aiEnUS,
  aiRuntimeEnUS,
  aiToolsEnUS,
  syncEnUS,
  ugcEnUS,
  voiceEnUS,
  wikiEnUS,
  wikiLocEnUS,
  laplaceEnUS,
  coreUiEnUS,
  updatesEnUS,
];

export default bundles;
