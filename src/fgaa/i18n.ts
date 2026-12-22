import i18n from '@/i18n';
import zhCN from '@/i18n/locales/fgaa-zh-CN';
import zhTW from '@/i18n/locales/fgaa-zh-TW';
import enUS from '@/i18n/locales/fgaa-en-US';
import jaJP from '@/i18n/locales/fgaa-ja-JP';
import koKR from '@/i18n/locales/fgaa-ko-KR';
import {
  partyEditorZhCN,
  partyEditorZhTW,
  partyEditorEnUS,
  partyEditorJaJP,
  partyEditorKoKR,
} from './partyEditorI18n';
import {
  conditionalBattleZhCN,
  conditionalBattleZhTW,
  conditionalBattleEnUS,
  conditionalBattleJaJP,
  conditionalBattleKoKR,
} from './conditionalBattleI18n';
import { aiZhCN, aiZhTW, aiEnUS, aiJaJP, aiKoKR } from './ai/aiI18n';
import {
  aiRuntimeZhCN,
  aiRuntimeZhTW,
  aiRuntimeEnUS,
  aiRuntimeJaJP,
  aiRuntimeKoKR,
} from './ai/aiRuntimeI18n';
import {
  aiToolsZhCN,
  aiToolsZhTW,
  aiToolsEnUS,
  aiToolsJaJP,
  aiToolsKoKR,
} from './ai/aiToolsI18n';
import { syncZhCN, syncZhTW, syncEnUS, syncJaJP, syncKoKR } from './sync/syncI18n';
import { ugcZhCN, ugcZhTW, ugcEnUS, ugcJaJP, ugcKoKR } from './ugc/ugcI18n';
import { voiceZhCN, voiceZhTW, voiceEnUS, voiceJaJP, voiceKoKR } from './chaldea/voice/voiceI18n';
import { wikiZhCN, wikiZhTW, wikiEnUS, wikiJaJP, wikiKoKR } from './chaldea/wikiI18n';
import {
  wikiLocZhCN,
  wikiLocZhTW,
  wikiLocEnUS,
  wikiLocJaJP,
  wikiLocKoKR,
} from './chaldea/localization/wikiLocI18n';
import {
  laplaceZhCN,
  laplaceZhTW,
  laplaceEnUS,
  laplaceJaJP,
  laplaceKoKR,
} from './laplace/laplaceI18n';
import { coreUiZhCN, coreUiZhTW, coreUiEnUS, coreUiJaJP, coreUiKoKR } from './coreUiI18n';
import {
  updatesZhCN,
  updatesZhTW,
  updatesEnUS,
  updatesJaJP,
  updatesKoKR,
} from './updates/updatesI18n';

const fgaaBundles = {
  'zh-CN': [
    zhCN,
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
  ],
  'zh-TW': [
    zhTW,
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
  ],
  'en-US': [
    enUS,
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
  ],
  'ja-JP': [
    jaJP,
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
  ],
  'ko-KR': [
    koKR,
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
  ],
} as const;

for (const [locale, modules] of Object.entries(fgaaBundles)) {
  modules.forEach((bundle, index) => {
    i18n.addResourceBundle(locale, 'fgaa', bundle, index > 0, true);
  });
}
