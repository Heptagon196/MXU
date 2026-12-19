import i18n from '@/i18n';
import zh from '@/i18n/locales/fgaa-zh-CN';
import en from '@/i18n/locales/fgaa-en-US';
import { partyEditorZhCN, partyEditorEnUS } from './partyEditorI18n';
i18n.addResourceBundle('zh-CN', 'fgaa', zh);
i18n.addResourceBundle('en-US', 'fgaa', en);
i18n.addResourceBundle('zh-CN', 'fgaa', partyEditorZhCN, true, true);
i18n.addResourceBundle('en-US', 'fgaa', partyEditorEnUS, true, true);
