import { useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import clsx from 'clsx';
import {
  ChevronDown,
  ChevronRight,
  Crown,
  SlidersHorizontal,
  Users,
} from 'lucide-react';
import { SwitchButton, SwitchInput } from '@/components/FormControls';
import { settingsSelectClass } from '@/components/settings/SettingsPrimitives';
import { useAppStore } from '@/stores/appStore';
import { resolveActiveProfileScope } from './ai/profileScopeResolver';
import type { FgaConfig } from './battleLibrary';
import { BattleNameNotesRows, BattleSkillCard } from './BattleIdentity';
import { ConfigSubpage } from './ConfigSubpage';
import { MaterialPicker, MaterialIcon } from './MaterialPicker';
import { ShuffleSettings } from './ShuffleSettings';
import { CardSettings } from './CardSettings';
import { SpamSettings } from './SpamSettings';
import { SupportImagePicker } from './SupportImagePicker';
import {
  ChaldeaBattleSettings,
  SelectionSummary,
  type FormationOpenRequest,
} from './ChaldeaBattleSettings';
import { CatalogPicker } from './CatalogPicker';
import { useChaldeaDataStore } from './chaldea/chaldeaDataStore';
import { pickLocalizedEntityName, rarityFrameClass } from './chaldea/wikiHelpers';
import { FgoAssetImage } from './FgoAssetImage';
import {
  chaldeaRegionForFga,
  chaldeaRegions,
  editChaldeaConfig,
  missingChaldeaBindings,
  readChaldeaConfig,
  type ChaldeaRegion,
} from './chaldeaConfig';
import { readPartyEditorConfig } from './partyEditorConfig';
import { decodeSpam } from './spamPolicy';
import { defaultCards, priorityRows } from './cardPolicy';
import catalog from '@/i18n/locales/fgaa-materials.json';
import { pickLocalizedLookup, supportName, type LocalizedLookupEntry } from './supportNames';

type Section = 'materials' | 'spam' | 'party' | 'raid' | 'cards';

const SUPPORT_CLASSES = [
  'All',
  'Saber',
  'Archer',
  'Lancer',
  'Rider',
  'Caster',
  'Assassin',
  'Berserker',
  'Extra',
  'Mix',
] as const;

export function fgaServerForRegion(region: ChaldeaRegion | null, bfgo = false): string {
  if (!region) return '';
  if (region === 'cn') return 'Cn';
  if (region === 'jp') return bfgo ? 'Jp BFGO' : 'Jp';
  if (region === 'na') return bfgo ? 'En BFGO' : 'En';
  if (region === 'tw') return 'Tw';
  if (region === 'kr') return 'Kr';
  return '';
}

export function isBfgoServer(server: string): boolean {
  return server === 'En BFGO' || server === 'Jp BFGO';
}

export function supportsBfgoRegion(region: ChaldeaRegion | null): boolean {
  return region === 'jp' || region === 'na';
}

export function resolveUnifiedServerState(data: FgaConfig): {
  region: ChaldeaRegion | null;
  bfgo: boolean;
  unknownServer: string | null;
} {
  const rawServer = String(data.battle_config_server ?? '');
  const fgaRegion = chaldeaRegionForFga(rawServer);
  const chaldeaState = readChaldeaConfig(data);
  const chaldeaRegion = chaldeaState.kind === 'ready' ? chaldeaState.value.region : null;
  const region = chaldeaRegion ?? fgaRegion;
  const bfgo = supportsBfgoRegion(region) && isBfgoServer(rawServer);
  const unknownServer = rawServer && fgaRegion === null ? rawServer : null;
  return { region, bfgo, unknownServer };
}

export function applyUnifiedServerChange(
  data: FgaConfig,
  nextRegion: ChaldeaRegion | null,
  nextBfgo: boolean,
): FgaConfig {
  const effectiveBfgo = supportsBfgoRegion(nextRegion) && nextBfgo;
  const nextServer = fgaServerForRegion(nextRegion, effectiveBfgo);
  const chaldeaState = readChaldeaConfig(data);

  if (chaldeaState.kind === 'invalid' || chaldeaState.kind === 'unsupported') {
    return { ...data, battle_config_server: nextServer };
  }

  const prevRegion = chaldeaState.kind === 'ready' ? chaldeaState.value.region : null;
  const regionChanged = prevRegion !== nextRegion;

  if (nextRegion === null && chaldeaState.kind === 'absent') {
    return { ...data, battle_config_server: '' };
  }

  const withChaldea = editChaldeaConfig(data, (draft) => {
    draft.region = nextRegion;
    if (regionChanged && draft.quest) {
      delete draft.quest.enemyHash;
    }
  });
  return { ...withChaldea, battle_config_server: nextServer };
}

export interface StrategySummaryBadge {
  key: 'cards' | 'shuffle' | 'spam' | 'raid' | 'materials';
  label: string;
}

export function collectAdvancedStrategyBadges(
  data: FgaConfig,
  t: TFunction<'fgaa'>,
): StrategySummaryBadge[] {
  const badges: StrategySummaryBadge[] = [];

  // 1. Card priority / brave chain / rearrange / servant priority
  let cardsCustom = data.use_servant_priority === true;
  if (!cardsCustom) {
    try {
      const rows = priorityRows(String(data.card_priority ?? ''));
      if (rows.length > 1 || rows[0].join(',') !== defaultCards.join(',')) {
        cardsCustom = true;
      }
    } catch {
      cardsCustom = true;
    }
  }
  if (!cardsCustom) {
    const braveTokens = String(data.auto_skill_brave_chains ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (braveTokens.some((tok) => tok !== 'None')) {
      cardsCustom = true;
    }
  }
  if (!cardsCustom) {
    const rearrangeTokens = String(data.auto_skill_rearrange_cards ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (rearrangeTokens.some((tok) => tok !== 'F')) {
      cardsCustom = true;
    }
  }
  if (cardsCustom) {
    badges.push({
      key: 'cards',
      label: t('battleDetail.strategyBadges.cardsCustom'),
    });
  }

  // 2. Shuffle cards
  const shuffleCondition = String(data.shuffle_cards ?? 'None');
  if (shuffleCondition && shuffleCondition !== 'None') {
    const wave = Number(data.shuffle_cards_wave ?? 3);
    badges.push({
      key: 'shuffle',
      label: t('battleDetail.strategyBadges.shuffle', {
        condition: t(`cards.options.${shuffleCondition}`, { defaultValue: shuffleCondition }),
        wave: Number.isFinite(wave) ? wave : 3,
      }),
    });
  }

  // 3. Skill / NP spam & auto choose target
  let spamEnabled = data.auto_choose_target === true;
  if (!spamEnabled) {
    try {
      spamEnabled = decodeSpam(data.spam_x as string | undefined).some(
        (slot) => slot.np.spam !== 'None' || slot.skills.some((skill) => skill.spam !== 'None'),
      );
    } catch {
      spamEnabled = true;
    }
  }
  if (spamEnabled) {
    badges.push({
      key: 'spam',
      label: t('battleDetail.strategyBadges.spam'),
    });
  }

  // 4. Raid delay
  if (data.add_raid_delay === true) {
    badges.push({
      key: 'raid',
      label: t('battleDetail.strategyBadges.raid', {
        seconds: String(data.raid_delay_seconds ?? '3'),
      }),
    });
  }

  // 5. Materials (Chaldea itemIds or legacy battle_config_mat)
  const chaldeaState = readChaldeaConfig(data);
  const catalogItems =
    chaldeaState.kind === 'ready' ? (chaldeaState.value.itemIds ?? []) : [];
  const legacyMaterials = Array.isArray(data.battle_config_mat)
    ? (data.battle_config_mat as string[])
    : [];
  const materialCount = catalogItems.length > 0 ? catalogItems.length : legacyMaterials.length;
  if (materialCount > 0) {
    badges.push({
      key: 'materials',
      label: t('battleDetail.strategyBadges.materials', { count: materialCount }),
    });
  }

  return badges;
}

export function countLegacySupportItems(data: FgaConfig): number {
  let count = 0;
  const servantPngs = (data.support_pref_servant_list as string[] | undefined) ?? [];
  const cePngs = (data.support_pref_ce_list as string[] | undefined) ?? [];
  const friendPngs = (data.support_friend_names_list as string[] | undefined) ?? [];
  count += servantPngs.length + cePngs.length + friendPngs.length;
  if (data.support_max_ascended === true) count += 1;
  if (data.support_grand_servant === true) count += 1;
  if (data.support_skill_max_1 === true) count += 1;
  if (data.support_skill_max_2 === true) count += 1;
  if (data.support_skill_max_3 === true) count += 1;
  if (String(data.support_bond_ce_effect ?? 'Ignore') !== 'Ignore') count += 1;
  if (data.support_require_both_normal_and_reward_match === true) count += 1;
  return count;
}

function StepBadge({ step }: { step: number }) {
  return (
    <span
      aria-hidden="true"
      className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-accent/15 font-mono text-[11px] font-bold text-accent"
    >
      {step}
    </span>
  );
}

export function BattleSettings({
  data,
  onChanged,
  onOpenSkills,
  includeIdentityBasics = false,
  navigationSlot,
  basicsClassName,
  contentClassName,
}: {
  data: FgaConfig;
  onChanged(changes: FgaConfig): void;
  onOpenSkills?: () => void;
  includeIdentityBasics?: boolean;
  navigationSlot?: ReactNode;
  basicsClassName?: string;
  contentClassName?: string;
}) {
  const { t, i18n } = useTranslation('fgaa');
  const instances = useAppStore((s) => s.instances);
  const activeInstanceId = useAppStore((s) => s.activeInstanceId);
  const wikiIndex = useChaldeaDataStore((s) => s.wikiIndex);
  const serverSelectRef = useRef<HTMLSelectElement>(null);

  const [section, setSection] = useState<Section | null>(null);
  const [catalogPicker, setCatalogPicker] = useState<'servant' | 'craftEssence' | 'item' | null>(
    null,
  );
  const [legacyPickerField, setLegacyPickerField] = useState<
    'support_pref_servant_list' | 'support_pref_ce_list' | 'support_friend_names_list' | null
  >(null);
  const [legacySupportOpen, setLegacySupportOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [formationRequest, setFormationRequest] = useState<FormationOpenRequest | null>(null);

  const titles: Record<Section, string> = {
    materials: t('materials.title'),
    spam: t('spam.title'),
    party: t('party'),
    raid: t('settings.add_raid_delay'),
    cards: t('cards.title'),
  };

  // Unified server state
  const unifiedServer = resolveUnifiedServerState(data);
  const chaldeaState = readChaldeaConfig(data);
  const chaldeaConfig = chaldeaState.kind === 'ready' ? chaldeaState.value : null;
  const canEditChaldea = chaldeaState.kind === 'ready' || chaldeaState.kind === 'absent';
  const fallbackRegion: ChaldeaRegion =
    chaldeaRegionForFga(String(data.battle_config_server ?? '')) ??
    ((resolveActiveProfileScope({ instances, activeInstanceId }).detectedRegion.toLowerCase() ||
      'cn') as ChaldeaRegion);
  const effectiveCatalogRegion: ChaldeaRegion | null =
    unifiedServer.region ?? (chaldeaState.kind === 'absent' ? fallbackRegion : null);

  // Party number
  const party = String(data.autoskill_party ?? '-1');
  const partyLabel = (value: string) =>
    value === '-1'
      ? t('currentParty')
      : /^(?:[0-9]|1[0-4])$/.test(value)
        ? t('partyNumber', { number: Number(value) + 1 })
        : value;

  // Support state & single-path source resolution
  const supportMode = String(data.support_mode ?? 'Preferred');
  const supportFallback = String(data.support_fallback ?? 'Manual');
  const selectedClass = String(data.autoskill_support_class ?? 'None');
  const partyEditorState = readPartyEditorConfig(data);
  const activeSupportSource =
    partyEditorState.kind === 'ready' ? (partyEditorState.value.supportSource ?? 'legacy') : 'legacy';
  const hasExtendedFormationSupport =
    activeSupportSource === 'formation' || activeSupportSource === 'custom';
  const formationSupportSlotIndex = chaldeaConfig?.formation?.supportSlot ?? 2;
  const formationSupportSlot = chaldeaConfig?.formation?.slots?.[formationSupportSlotIndex] ?? null;
  const hasFormationSlotTarget = Boolean(
    formationSupportSlot &&
      ((typeof formationSupportSlot.svtId === 'number' && formationSupportSlot.svtId > 0) ||
        (typeof formationSupportSlot.ceId === 'number' && formationSupportSlot.ceId > 0)),
  );
  const hasFormationSupport = hasExtendedFormationSupport || hasFormationSlotTarget;

  const formationSupportSvtMeta = useMemo(() => {
    const svtId = formationSupportSlot?.svtId;
    if (!svtId || !wikiIndex) return null;
    const found = wikiIndex.servants.find((s) => s.id === svtId);
    if (!found) return null;
    return {
      name: pickLocalizedEntityName(found, i18n.language),
      icon: found.icon,
      rarity: found.rarity,
    };
  }, [formationSupportSlot?.svtId, wikiIndex, i18n.language]);

  const formationSupportCeMeta = useMemo(() => {
    const ceId = formationSupportSlot?.ceId;
    if (!ceId || !wikiIndex) return null;
    const found = wikiIndex.craftEssences.find((c) => c.id === ceId);
    if (!found) return null;
    return {
      name: pickLocalizedEntityName(found, i18n.language),
      icon: found.icon,
    };
  }, [formationSupportSlot?.ceId, wikiIndex, i18n.language]);

  const supportServantIds = chaldeaConfig?.support?.servantIds ?? [];
  const supportCeIds = chaldeaConfig?.support?.craftEssenceIds ?? [];
  const catalogSupportCount = supportServantIds.length + supportCeIds.length;
  const missingSupportBindings = [
    ...missingChaldeaBindings('servants', supportServantIds),
    ...missingChaldeaBindings('craftEssences', supportCeIds),
  ];
  const legacyServantPngs = (data.support_pref_servant_list ?? []) as string[];
  const legacyCePngs = (data.support_pref_ce_list ?? []) as string[];
  const legacyFriendPngs = (data.support_friend_names_list ?? []) as string[];
  const legacySupportCount = countLegacySupportItems(data);

  const activeSupportBadgeLabel =
    supportMode === 'Manual'
      ? t('settings.options.Manual')
      : supportMode === 'First'
        ? t('settings.options.First')
        : hasFormationSupport
          ? t('battleDetail.supportSourceFormation')
          : catalogSupportCount > 0
            ? t('battleDetail.supportSourceCatalog')
            : legacySupportCount > 0
              ? t('battleDetail.supportSourceLegacy')
              : t('battleDetail.supportSourceClassOnly');

  // Advanced strategy state
  const strategyBadges = collectAdvancedStrategyBadges(data, t);
  const catalogItemIds = chaldeaConfig?.itemIds ?? [];
  const missingMaterialBindings = missingChaldeaBindings('materials', catalogItemIds);
  const legacyMaterials = (data.battle_config_mat ?? []) as string[];
  const materialEntries = catalog as Record<string, LocalizedLookupEntry>;
  const materialName = (id: string) => pickLocalizedLookup(materialEntries[id], i18n.language, id);

  let spamState: string;
  try {
    spamState =
      data.auto_choose_target === true ||
      decodeSpam(data.spam_x as string | undefined).some(
        (slot) => slot.np.spam !== 'None' || slot.skills.some((skill) => skill.spam !== 'None'),
      )
        ? t('preferences.enabled')
        : t('preferences.disabled');
  } catch {
    spamState = t('preferences.unknown');
  }

  let cards: string[][] | null;
  try {
    cards = priorityRows(String(data.card_priority ?? ''));
  } catch {
    cards = null;
  }

  const applyCatalogPick = (
    kind: 'servant' | 'craftEssence' | 'item',
    values: number[],
    dataVersion: number,
  ) => {
    if (!canEditChaldea) return;
    onChanged(
      editChaldeaConfig(data, (draft) => {
        draft.region ??= effectiveCatalogRegion;
        draft.dataVersion = dataVersion;
        if (kind === 'item') {
          draft.itemIds = values;
        } else {
          draft.support ??= { servantIds: [], craftEssenceIds: [] };
          draft.support[kind === 'servant' ? 'servantIds' : 'craftEssenceIds'] = values;
        }
      }),
    );
    setCatalogPicker(null);
  };

  const openFormationSupportTab = () => {
    setFormationRequest({
      seq: Date.now(),
      slotIndex: formationSupportSlotIndex,
      tab: 'supportFilter',
    });
  };

  const formatLegacyPngSummary = (field: string) =>
    ((data[field] ?? []) as string[])
      .map((value) => supportName(field, value, i18n.language))
      .join('、') || t('settings.anySupport');

  const showStepNumbers = Boolean(onOpenSkills || includeIdentityBasics);

  return (
    <>
      {/* STEP 1: Unified Basics (Name / Notes / Server / BFGO / In-Game Party Slot) */}
      <section
        className={clsx('fga-config-card p-4 space-y-3', basicsClassName)}
        aria-label={includeIdentityBasics ? t('name') : t('battleDetail.basicsTitle')}
        data-testid="battle-basics-card"
      >
        {showStepNumbers && (
          <div className="flex items-center gap-2">
            <StepBadge step={1} />
            <h2 className="text-sm font-semibold text-text-primary">
              {t('battleDetail.basicsTitle')}
            </h2>
          </div>
        )}

        {includeIdentityBasics && (
          <BattleNameNotesRows data={data} onChanged={onChanged} />
        )}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="flex min-w-0 flex-col gap-1.5">
            <span className="text-xs font-medium text-text-secondary">
              {t('battleDetail.serverLabel')}
            </span>
            <select
              ref={serverSelectRef}
              aria-label={t('battleDetail.serverLabel')}
              data-testid="battle-unified-server-select"
              className={`${settingsSelectClass} min-h-[40px] w-full text-sm`}
              value={unifiedServer.unknownServer ? `raw:${unifiedServer.unknownServer}` : (unifiedServer.region ?? '')}
              onChange={(event) => {
                const rawVal = event.target.value;
                if (rawVal.startsWith('raw:')) return;
                const nextRegion = rawVal ? (rawVal as ChaldeaRegion) : null;
                onChanged(applyUnifiedServerChange(data, nextRegion, false));
              }}
            >
              <option value="">{t('settings.options.Any')}</option>
              {chaldeaRegions.map((value) => (
                <option key={value} value={value}>
                  {t(`catalog.regions.${value}`)}
                </option>
              ))}
              {unifiedServer.unknownServer && (
                <option value={`raw:${unifiedServer.unknownServer}`}>
                  {unifiedServer.unknownServer}
                </option>
              )}
            </select>
          </label>

          <div className="flex min-w-0 flex-col gap-1.5">
            <span className="text-xs font-medium text-text-secondary">
              {t('preferences.party')}
            </span>
            <button
              type="button"
              aria-label={titles.party}
              onClick={() => setSection('party')}
              className="flex min-h-[40px] w-full items-center justify-between gap-2 rounded-xl border border-border bg-bg-primary px-3 py-2 text-sm text-text-primary transition-colors hover:border-accent/50 hover:bg-bg-hover/40"
            >
              <span className="truncate font-medium">{partyLabel(party)}</span>
              <ChevronRight size={15} className="shrink-0 text-text-muted" aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Secondary BFGO toggle shown only for JP / Global (NA) */}
        {supportsBfgoRegion(unifiedServer.region) && (
          <div
            className="flex items-center justify-between gap-3 rounded-xl border border-border/80 bg-bg-primary/70 px-3 py-2"
            data-testid="battle-bfgo-toggle-row"
          >
            <div className="min-w-0">
              <div className="text-xs font-medium text-text-primary">
                {t('battleDetail.bfgoChannel')}
              </div>
              <div className="text-[11px] text-text-muted">
                {t('battleDetail.bfgoChannelHint')}
              </div>
            </div>
            <SwitchButton
              aria-label={t('battleDetail.bfgoChannel')}
              value={unifiedServer.bfgo}
              onChange={(checked) =>
                onChanged(applyUnifiedServerChange(data, unifiedServer.region, checked))
              }
            />
          </div>
        )}
      </section>

      {/* STEPS 2 → 5 IN NATURAL PLAYER ORDER */}
      <div className={clsx('space-y-4', contentClassName)}>
        {/* STEP 2: 6-Slot Formation Preview & Target Quest */}
        <ChaldeaBattleSettings
          data={data}
          onChanged={onChanged}
          effectiveRegion={effectiveCatalogRegion}
          onFocusServer={() => serverSelectRef.current?.focus()}
          openFormationRequest={formationRequest}
          stepNumber={showStepNumbers ? 2 : undefined}
        />

        {/* STEP 3: Skill Flow & Raw Script */}
        {onOpenSkills && (
          <BattleSkillCard
            data={data}
            onChanged={onChanged}
            onOpenSkills={onOpenSkills}
            stepNumber={showStepNumbers ? 3 : undefined}
          />
        )}

        {/* STEP 4: Unified Support Matching (Single Primary Path) */}
        <section
          className="fga-config-card p-4 space-y-3.5"
          aria-label={t('battleDetail.supportTitle')}
          data-testid="unified-support-card"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              {showStepNumbers && <StepBadge step={4} />}
              <h2 className="text-sm font-semibold text-text-primary">
                {t('battleDetail.supportTitle')}
              </h2>
            </div>
            <span
              data-testid="support-active-source-badge"
              className={clsx(
                'inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium',
                supportMode === 'Preferred' && (hasFormationSupport || catalogSupportCount > 0)
                  ? 'border border-accent/30 bg-accent/10 text-accent'
                  : 'bg-bg-tertiary text-text-secondary',
              )}
            >
              {supportMode === 'Preferred' && hasFormationSupport && (
                <Crown size={11} aria-hidden="true" />
              )}
              <span>{activeSupportBadgeLabel}</span>
            </span>
          </div>

          {/* Support Mode Segmented Tray: Preferred / First / Manual */}
          <div className="space-y-1.5">
            <div className="text-xs font-medium text-text-secondary">
              {t('settings.support_mode')}
            </div>
            <div
              className="grid grid-cols-3 gap-1 rounded-xl bg-bg-tertiary/65 p-1"
              role="group"
              aria-label={t('settings.support_mode')}
            >
              {(['Preferred', 'First', 'Manual'] as const).map((modeOption) => {
                const active = supportMode === modeOption;
                return (
                  <button
                    key={modeOption}
                    type="button"
                    aria-pressed={active}
                    onClick={() => onChanged({ support_mode: modeOption })}
                    className={clsx(
                      'min-h-[38px] rounded-lg px-2.5 py-1.5 text-xs font-semibold transition-colors',
                      active
                        ? 'accent-action shadow-xs'
                        : 'text-text-secondary hover:bg-bg-hover/80 hover:text-text-primary',
                    )}
                  >
                    {t(`settings.options.${modeOption}`)}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Fallback when Preferred */}
          {supportMode === 'Preferred' && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-bg-tertiary/45 px-3 py-2">
              <span className="text-xs font-medium text-text-secondary">
                {t('settings.support_fallback')}
              </span>
              <div
                className="inline-flex items-center gap-1 rounded-lg bg-bg-primary/70 p-0.5"
                role="group"
                aria-label={t('settings.support_fallback')}
              >
                {(['Manual', 'First'] as const).map((fb) => {
                  const active = supportFallback === fb;
                  return (
                    <button
                      key={fb}
                      type="button"
                      aria-pressed={active}
                      onClick={() => onChanged({ support_fallback: fb })}
                      className={clsx(
                        'min-h-[32px] rounded-md px-2.5 py-1 text-xs font-medium transition-colors',
                        active
                          ? 'accent-action shadow-xs'
                          : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                      )}
                    >
                      {t(`settings.options.${fb}`)}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Support Class Row */}
          {supportMode !== 'Manual' && (
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-medium text-text-secondary">
                  {t('settings.autoskill_support_class')}
                </span>
                <span className="font-medium text-text-muted">
                  {t(`settings.options.${selectedClass}`, { defaultValue: selectedClass })}
                </span>
              </div>
              <div
                className="fga-support-classes !mx-0"
                role="group"
                aria-label={t('settings.autoskill_support_class')}
              >
                {SUPPORT_CLASSES.map((item) => (
                  <button
                    type="button"
                    key={item}
                    aria-label={t(`settings.options.${item}`)}
                    title={t(`settings.options.${item}`)}
                    aria-pressed={selectedClass === item}
                    onClick={() =>
                      onChanged({
                        autoskill_support_class: selectedClass === item ? 'None' : item,
                      })
                    }
                  >
                    <img src={`/fga/support/${item.toLowerCase()}.png`} alt="" />
                  </button>
                ))}
              </div>
              {!['None', 'All', 'Mix'].includes(selectedClass) && (
                <div className="flex min-h-[40px] items-center justify-between gap-3 rounded-xl border border-border/75 bg-bg-primary/60 px-3 py-2">
                  <span className="text-xs text-text-primary">
                    {t('settings.also_check_all')}
                  </span>
                  <SwitchButton
                    aria-label={t('settings.also_check_all')}
                    value={data.also_check_all === true}
                    onChange={(checked) => onChanged({ also_check_all: checked })}
                  />
                </div>
              )}
            </div>
          )}

          {/* Preferred Support Target: Single Clear Primary Path */}
          {supportMode === 'Preferred' && (
            <div className="space-y-3">
              {hasFormationSupport ? (
                /* Path A: Formation Support Active — single unified card, no duplicate external Servant/CE pickers */
                <div
                  data-testid="support-formation-primary-card"
                  className="space-y-2.5 rounded-xl border border-accent/35 bg-accent/8 p-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2.5">
                    <div className="flex min-w-0 flex-1 items-center gap-2.5">
                      {formationSupportSvtMeta?.icon && (
                        <FgoAssetImage
                          src={formationSupportSvtMeta.icon}
                          alt={formationSupportSvtMeta.name}
                          className={`h-10 w-10 shrink-0 rounded-xl border-2 object-cover ${rarityFrameClass(formationSupportSvtMeta.rarity)}`}
                        />
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5 text-xs font-semibold text-text-primary">
                          <span>
                            {formationSupportSvtMeta?.name ||
                              (formationSupportSlot?.svtId
                                ? `#${formationSupportSlot.svtId}`
                                : t('battleDetail.supportFormationLinked'))}
                          </span>
                          {formationSupportCeMeta?.name && (
                            <span className="rounded-md bg-bg-primary/85 px-1.5 py-0.5 text-[10px] font-medium text-text-secondary">
                              {formationSupportCeMeta.name}
                            </span>
                          )}
                        </div>
                        <p className="mt-0.5 text-[11px] text-text-secondary">
                          {t('battleDetail.supportFormationPrimaryDesc')}
                        </p>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={openFormationSupportTab}
                      className="accent-action inline-flex min-h-[36px] shrink-0 items-center gap-1 rounded-xl px-3 py-1.5 text-xs font-semibold transition-colors"
                    >
                      <span>{t('battleDetail.editFormationSupport')}</span>
                      <ChevronRight size={13} aria-hidden="true" />
                    </button>
                  </div>

                  {canEditChaldea && catalogSupportCount > 0 && (
                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-accent/20 pt-2 text-[11px] text-text-secondary">
                      <span>
                        {t('battleDetail.supportFormationExtraCatalogHint', {
                          count: catalogSupportCount,
                        })}
                      </span>
                      <button
                        type="button"
                        className="font-medium text-accent hover:underline"
                        onClick={() =>
                          onChanged(
                            editChaldeaConfig(data, (draft) => {
                              delete draft.support;
                            }),
                          )
                        }
                      >
                        {t('battleDetail.clearCatalogSupport')}
                      </button>
                    </div>
                  )}
                </div>
              ) : (
                /* Path B: No Formation Support configured — clean Catalog Pickers + direct Formation link */
                <>
                  {canEditChaldea && (
                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                      {(['servant', 'craftEssence'] as const).map((kind) => {
                        const selectedIds = kind === 'servant' ? supportServantIds : supportCeIds;
                        const labelText =
                          kind === 'servant'
                            ? t('battleDetail.supportServant')
                            : t('battleDetail.supportCe');
                        return (
                          <button
                            key={kind}
                            type="button"
                            disabled={!effectiveCatalogRegion}
                            onClick={() => setCatalogPicker(kind)}
                            aria-label={t('catalog.choose', { kind: t(`catalog.kinds.${kind}`) })}
                            className="flex min-h-[52px] flex-col items-start gap-1 rounded-xl border border-border/80 bg-bg-primary/85 p-3 text-left transition-colors enabled:hover:border-accent/50 enabled:hover:bg-bg-hover/40 disabled:opacity-50"
                          >
                            <span className="flex w-full items-center justify-between gap-1 text-xs font-semibold text-accent">
                              <span>{labelText}</span>
                              <ChevronRight size={13} className="shrink-0 opacity-70" aria-hidden="true" />
                            </span>
                            <SelectionSummary
                              kind={kind}
                              ids={selectedIds}
                              region={effectiveCatalogRegion}
                            />
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {canEditChaldea && (
                    <button
                      type="button"
                      disabled={
                        !effectiveCatalogRegion ||
                        partyEditorState.kind === 'invalid' ||
                        partyEditorState.kind === 'unsupported'
                      }
                      onClick={openFormationSupportTab}
                      className="flex min-h-[40px] w-full items-center justify-between gap-2 rounded-xl bg-bg-tertiary/55 px-3 py-2 text-xs font-medium text-text-secondary transition-colors enabled:hover:bg-bg-hover enabled:hover:text-text-primary disabled:opacity-50"
                    >
                      <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
                        <Users size={14} className="shrink-0 text-accent" aria-hidden="true" />
                        <span className="truncate">{t('battleDetail.tuneFormationSupport')}</span>
                      </span>
                      <ChevronRight size={14} className="shrink-0 text-text-muted" aria-hidden="true" />
                    </button>
                  )}
                </>
              )}

              {missingSupportBindings.length > 0 && (
                <p role="alert" className="text-xs text-error">
                  {t('catalog.missingBindings', { ids: missingSupportBindings.join(', ') })}
                </p>
              )}

              {/* Common quick toggles: MLB & Friends only */}
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div className="flex min-h-[42px] items-center justify-between gap-2 rounded-xl border border-border/75 bg-bg-primary/60 px-3 py-2">
                  <span className="text-xs text-text-primary">
                    {t('settings.support_pref_ce_mlb')}
                  </span>
                  <SwitchButton
                    aria-label={t('settings.support_pref_ce_mlb')}
                    value={data.support_pref_ce_mlb === true}
                    onChange={(checked) => onChanged({ support_pref_ce_mlb: checked })}
                  />
                </div>
                <div className="flex min-h-[42px] items-center justify-between gap-2 rounded-xl border border-border/75 bg-bg-primary/60 px-3 py-2">
                  <span className="text-xs text-text-primary">
                    {t('settings.support_friends_only')}
                  </span>
                  <SwitchButton
                    aria-label={t('settings.support_friends_only')}
                    value={data.support_friends_only === true}
                    onChange={(checked) => onChanged({ support_friends_only: checked })}
                  />
                </div>
              </div>

              {/* Default-Collapsed Legacy FGA PNG Image Matching Section */}
              <div
                className="overflow-hidden rounded-xl border border-border/70 bg-bg-primary/45"
                data-testid="legacy-fga-support-compat"
              >
                <button
                  type="button"
                  aria-expanded={legacySupportOpen}
                  data-testid="legacy-fga-support-toggle"
                  onClick={() => setLegacySupportOpen((v) => !v)}
                  className="flex min-h-[46px] w-full items-center justify-between gap-2 px-3 py-2.5 text-left transition-colors hover:bg-bg-hover/60"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs font-medium text-text-primary">
                        {t('battleDetail.legacySupportTitle')}
                      </span>
                      {legacySupportCount > 0 && (
                        <span className="rounded-full bg-bg-tertiary px-2 py-0.5 text-[11px] font-medium text-text-secondary">
                          {t('battleDetail.legacySupportConfiguredCount', {
                            count: legacySupportCount,
                          })}
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 text-[11px] text-text-muted">
                      {t('battleDetail.legacySupportSubtitle')}
                    </div>
                  </div>
                  <ChevronDown
                    size={15}
                    className={clsx(
                      'shrink-0 text-text-muted transition-transform duration-150',
                      legacySupportOpen && 'rotate-180',
                    )}
                    aria-hidden="true"
                  />
                </button>

                {legacySupportOpen && (
                  <div className="space-y-3 border-t border-border/70 p-3 text-xs">
                    {/* Servant PNG references */}
                    <div className="space-y-2 rounded-xl border border-border/70 bg-bg-secondary p-2.5">
                      <button
                        type="button"
                        className="flex w-full items-center justify-between gap-2 text-left hover:text-accent"
                        onClick={() => setLegacyPickerField('support_pref_servant_list')}
                      >
                        <div className="min-w-0">
                          <div className="font-medium text-text-primary">
                            {t('settings.support_pref_servant_list')}
                          </div>
                          <div className="truncate text-text-secondary">
                            {formatLegacyPngSummary('support_pref_servant_list')}
                          </div>
                        </div>
                        <ChevronRight size={14} className="shrink-0 text-text-muted" aria-hidden="true" />
                      </button>

                      {legacyServantPngs.length > 0 && (
                        <div className="space-y-2 border-t border-border/60 pt-2">
                          <label className="flex items-center justify-between gap-2">
                            <span className="text-text-secondary">
                              {t('settings.support_max_ascended')}
                            </span>
                            <SwitchInput
                              checked={data.support_max_ascended === true}
                              onChange={(e) =>
                                onChanged({ support_max_ascended: e.target.checked })
                              }
                            />
                          </label>
                          <label className="flex items-center justify-between gap-2">
                            <span className="text-text-secondary">
                              {t('settings.support_grand_servant')}
                            </span>
                            <SwitchInput
                              checked={data.support_grand_servant === true}
                              onChange={(e) =>
                                onChanged({ support_grand_servant: e.target.checked })
                              }
                            />
                          </label>
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-text-secondary">{t('settings.maxSkills')}</span>
                            <div className="flex items-center gap-1.5">
                              {[1, 2, 3].map((idx) => {
                                const pressed = data[`support_skill_max_${idx}`] === true;
                                return (
                                  <button
                                    key={idx}
                                    type="button"
                                    aria-label={t(`settings.support_skill_max_${idx}`)}
                                    aria-pressed={pressed}
                                    onClick={() =>
                                      onChanged({
                                        [`support_skill_max_${idx}`]: !pressed,
                                      })
                                    }
                                    className={clsx(
                                      'min-h-[32px] min-w-[38px] rounded-lg px-2 py-1 text-xs font-medium',
                                      pressed
                                        ? 'accent-action'
                                        : 'border border-border bg-bg-primary text-text-secondary hover:bg-bg-hover',
                                    )}
                                  >
                                    S{idx}: {pressed ? '10' : '×'}
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        </div>
                      )}
                    </div>

                    {/* CE PNG references */}
                    <div className="space-y-2 rounded-xl border border-border/70 bg-bg-secondary p-2.5">
                      <button
                        type="button"
                        className="flex w-full items-center justify-between gap-2 text-left hover:text-accent"
                        onClick={() => setLegacyPickerField('support_pref_ce_list')}
                      >
                        <div className="min-w-0">
                          <div className="font-medium text-text-primary">
                            {t('settings.support_pref_ce_list')}
                          </div>
                          <div className="truncate text-text-secondary">
                            {formatLegacyPngSummary('support_pref_ce_list')}
                          </div>
                        </div>
                        <ChevronRight size={14} className="shrink-0 text-text-muted" aria-hidden="true" />
                      </button>

                      {legacyCePngs.length > 0 && data.support_grand_servant === true && (
                        <div className="space-y-2 border-t border-border/60 pt-2">
                          <label className="flex items-center justify-between gap-2">
                            <span className="text-text-secondary">
                              {t('settings.support_bond_ce_effect')}
                            </span>
                            <select
                              aria-label={t('settings.support_bond_ce_effect')}
                              className={`${settingsSelectClass} min-h-[34px] py-1 text-xs`}
                              value={String(data.support_bond_ce_effect ?? 'Ignore')}
                              onChange={(e) =>
                                onChanged({ support_bond_ce_effect: e.target.value })
                              }
                            >
                              {(['Ignore', 'Default', 'NP'] as const).map((opt) => (
                                <option key={opt} value={opt}>
                                  {t(`settings.options.${opt}`, { defaultValue: opt })}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label className="flex items-center justify-between gap-2">
                            <span className="text-text-secondary">
                              {t('settings.support_require_both_normal_and_reward_match')}
                            </span>
                            <SwitchInput
                              checked={data.support_require_both_normal_and_reward_match === true}
                              onChange={(e) =>
                                onChanged({
                                  support_require_both_normal_and_reward_match: e.target.checked,
                                })
                              }
                            />
                          </label>
                        </div>
                      )}
                    </div>

                    {/* Friend Name PNG references (always preserved!) */}
                    <div className="space-y-2 rounded-xl border border-border/70 bg-bg-secondary p-2.5">
                      <button
                        type="button"
                        className="flex w-full items-center justify-between gap-2 text-left hover:text-accent"
                        onClick={() => setLegacyPickerField('support_friend_names_list')}
                      >
                        <div className="min-w-0">
                          <div className="font-medium text-text-primary">
                            {t('settings.support_friend_names_list')}
                          </div>
                          <div className="truncate text-text-secondary">
                            {formatLegacyPngSummary('support_friend_names_list')}
                          </div>
                        </div>
                        <ChevronRight size={14} className="shrink-0 text-text-muted" aria-hidden="true" />
                      </button>
                      {legacyFriendPngs.length > 0 && data.support_friends_only !== true && (
                        <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-2">
                          <span className="text-text-secondary">
                            {t('settings.support_friends_only')}
                          </span>
                          <SwitchInput
                            checked={false}
                            onChange={(e) => onChanged({ support_friends_only: e.target.checked })}
                          />
                        </div>
                      )}
                    </div>

                    {canEditChaldea && chaldeaConfig?.support !== undefined && (
                      <div className="flex justify-end">
                        <button
                          type="button"
                          className="text-xs font-medium text-accent hover:underline"
                          onClick={() =>
                            onChanged(
                              editChaldeaConfig(data, (draft) => {
                                delete draft.support;
                              }),
                            )
                          }
                        >
                          {t('battleDetail.clearCatalogSupport')}
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}
        </section>

        {/* AUTO NAVIGATION PANEL SLOT */}
        {navigationSlot}

        {/* STEP 5: Default-Collapsed Advanced Battle Strategy (grouped cleanly inside) */}
        <section
          className="overflow-hidden rounded-2xl border border-border bg-bg-secondary"
          aria-label={t('battleDetail.advancedStrategyTitle')}
          data-testid="advanced-battle-strategy-card"
        >
          <button
            type="button"
            aria-expanded={advancedOpen}
            data-testid="advanced-battle-strategy-toggle"
            onClick={() => setAdvancedOpen((v) => !v)}
            className="flex min-h-[54px] w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-bg-hover/70"
          >
            <div className="min-w-0 flex-1 space-y-1.5">
              <div className="flex items-center gap-2">
                {showStepNumbers ? (
                  <StepBadge step={5} />
                ) : (
                  <SlidersHorizontal size={15} className="shrink-0 text-accent" aria-hidden="true" />
                )}
                <span className="text-sm font-semibold text-text-primary">
                  {t('battleDetail.advancedStrategyTitle')}
                </span>
              </div>
              {strategyBadges.length > 0 ? (
                <div className="flex flex-wrap gap-1.5" data-testid="advanced-strategy-badges">
                  {strategyBadges.map((badge) => (
                    <span
                      key={badge.key}
                      className="inline-flex items-center rounded-full border border-accent/30 bg-accent/10 px-2 py-0.5 text-[11px] font-medium text-accent"
                    >
                      {badge.label}
                    </span>
                  ))}
                </div>
              ) : (
                <div className="text-xs text-text-secondary">
                  {t('battleDetail.advancedStrategyDefaultHint')}
                </div>
              )}
            </div>
            <ChevronDown
              size={16}
              className={clsx(
                'shrink-0 text-text-secondary transition-transform duration-150',
                advancedOpen && 'rotate-180',
              )}
              aria-hidden="true"
            />
          </button>

          {advancedOpen && (
            <div className="space-y-4 border-t border-border/70 p-4">
              {/* Group A: Cards & Shuffle */}
              <div className="space-y-2.5">
                <div className="px-0.5 text-[11px] font-semibold uppercase tracking-wider text-text-muted">
                  {t('battleDetail.advancedGroupCards')}
                </div>
                <div className="overflow-hidden rounded-xl border border-border bg-bg-primary">
                  <button
                    type="button"
                    className="fga-config-preference"
                    aria-label={t('cards.title')}
                    onClick={() => setSection('cards')}
                  >
                    <span className="fga-config-label">{t('cards.priority')}</span>
                    {cards ? (
                      cards.map((row, index) => (
                        <span className="fga-card-summary" key={index}>
                          <span>W{index + 1}:</span>
                          <span>
                            {row.map((token, i) => (
                              <span
                                key={i}
                                className={
                                  token.endsWith('B')
                                    ? 'text-red-600 dark:text-red-400'
                                    : token.endsWith('A')
                                      ? 'text-blue-600 dark:text-blue-400'
                                      : 'text-emerald-700 dark:text-emerald-400'
                                }
                              >
                                {token}
                                {i < row.length - 1 ? ', ' : ''}
                              </span>
                            ))}
                          </span>
                        </span>
                      ))
                    ) : (
                      <span className="fga-config-value">{String(data.card_priority)}</span>
                    )}
                  </button>
                </div>
                <ShuffleSettings data={data} onChanged={onChanged} />
              </div>

              {/* Group B: Spam & Raid Delay */}
              <div className="space-y-2.5 border-t border-border/60 pt-3">
                <div className="px-0.5 text-[11px] font-semibold uppercase tracking-wider text-text-muted">
                  {t('battleDetail.advancedGroupAutomation')}
                </div>
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <button
                    type="button"
                    aria-label={titles.spam}
                    onClick={() => setSection('spam')}
                    className="flex min-h-[52px] items-center justify-between gap-2 rounded-xl border border-border bg-bg-primary px-3.5 py-2.5 text-left transition-colors hover:border-accent/50 hover:bg-bg-hover/40"
                  >
                    <span className="min-w-0">
                      <span className="block text-xs text-text-secondary">
                        {t('preferences.spam')}
                      </span>
                      <strong className="block text-sm font-semibold text-text-primary">
                        {spamState}
                      </strong>
                    </span>
                    <ChevronRight size={15} className="shrink-0 text-text-muted" aria-hidden="true" />
                  </button>

                  <button
                    type="button"
                    aria-label={titles.raid}
                    onClick={() => setSection('raid')}
                    className="flex min-h-[52px] items-center justify-between gap-2 rounded-xl border border-border bg-bg-primary px-3.5 py-2.5 text-left transition-colors hover:border-accent/50 hover:bg-bg-hover/40"
                  >
                    <span className="min-w-0">
                      <span className="block text-xs text-text-secondary">
                        {t('battleStage.raidSummaryLabel')}
                      </span>
                      <strong className="block text-sm font-semibold text-text-primary">
                        {data.add_raid_delay === true
                          ? `${String(data.raid_delay_seconds ?? '3')}s`
                          : t('preferences.disabled')}
                      </strong>
                    </span>
                    <ChevronRight size={15} className="shrink-0 text-text-muted" aria-hidden="true" />
                  </button>
                </div>
              </div>

              {/* Group C: Material Tracking (Primary Catalog + Subordinated Legacy FGA) */}
              <div className="space-y-2 border-t border-border/60 pt-3">
                <div className="px-0.5 text-[11px] font-semibold uppercase tracking-wider text-text-muted">
                  {t('battleDetail.advancedGroupMaterials')}
                </div>
                {canEditChaldea && (
                  <button
                    type="button"
                    disabled={!effectiveCatalogRegion}
                    onClick={() => setCatalogPicker('item')}
                    aria-label={t('catalog.choose', { kind: t('catalog.kinds.item') })}
                    className="flex min-h-[52px] w-full flex-col items-start gap-1 rounded-xl border border-border bg-bg-primary p-3 text-left transition-colors enabled:hover:border-accent/50 enabled:hover:bg-bg-hover/40 disabled:opacity-50"
                  >
                    <span className="flex w-full items-center justify-between gap-1 text-xs font-semibold text-accent">
                      <span>{t('battleDetail.catalogMaterials')}</span>
                      <ChevronRight size={13} className="shrink-0 opacity-70" aria-hidden="true" />
                    </span>
                    <SelectionSummary
                      kind="item"
                      ids={catalogItemIds}
                      region={effectiveCatalogRegion}
                    />
                  </button>
                )}

                {missingMaterialBindings.length > 0 && (
                  <p role="alert" className="text-xs text-error">
                    {t('catalog.missingBindings', { ids: missingMaterialBindings.join(', ') })}
                  </p>
                )}

                <button
                  type="button"
                  aria-label={titles.materials}
                  onClick={() => setSection('materials')}
                  className="flex min-h-[44px] w-full items-center justify-between gap-3 rounded-xl border border-border/70 bg-bg-primary/55 px-3.5 py-2 text-left transition-colors hover:border-accent/45 hover:bg-bg-hover/40"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <span className="block text-[11px] text-text-muted">
                      {t('battleDetail.legacyMaterials')}
                    </span>
                    <div className="text-xs font-medium text-text-primary">
                      {legacyMaterials.length ? (
                        <span className="fga-material-summary">
                          {legacyMaterials.map((id, index) => (
                            <MaterialIcon
                              key={`${id}:${index}`}
                              id={id}
                              label={materialName(id)}
                            />
                          ))}
                        </span>
                      ) : (
                        <span className="font-normal text-text-muted">
                          {t('materials.empty')}
                        </span>
                      )}
                    </div>
                  </div>
                  <ChevronRight size={14} className="shrink-0 text-text-muted" aria-hidden="true" />
                </button>
              </div>
            </div>
          )}
        </section>
      </div>

      {/* ConfigSubpages */}
      {section && (
        <ConfigSubpage
          compact={['party', 'raid', 'materials'].includes(section)}
          title={titles[section]}
          onClose={() => setSection(null)}
        >
          {section === 'materials' && (
            <MaterialPicker
              selected={legacyMaterials}
              onClose={() => setSection(null)}
              onChanged={(values) => onChanged({ battle_config_mat: values })}
            />
          )}
          {section === 'spam' && (
            <SpamSettings
              source={data.spam_x as string | undefined}
              autoChooseTarget={data.auto_choose_target === true}
              onTargetChanged={(value) => onChanged({ auto_choose_target: value })}
              onChanged={(value) => onChanged({ spam_x: value })}
            />
          )}
          {section === 'cards' && <CardSettings data={data} onChanged={onChanged} />}
          {section === 'party' && (
            <>
              <div className="fga-party-grid">
                {Array.from({ length: 15 }, (_, i) => (
                  <button
                    type="button"
                    key={i}
                    aria-label={partyLabel(String(i))}
                    aria-pressed={party === String(i)}
                    onClick={() => {
                      onChanged({ autoskill_party: String(i) });
                      setSection(null);
                    }}
                  >
                    {i + 1}
                  </button>
                ))}
              </div>
              {!Array.from({ length: 16 }, (_, i) => String(i - 1)).includes(party) && (
                <p>{party}</p>
              )}
              <div className="fga-dialog-actions">
                <button
                  type="button"
                  onClick={() => {
                    onChanged({ autoskill_party: '-1' });
                    setSection(null);
                  }}
                >
                  {t('currentParty')}
                </button>
              </div>
            </>
          )}
          {section === 'raid' && (
            <RaidSettings data={data} onChanged={onChanged} onClose={() => setSection(null)} />
          )}
        </ConfigSubpage>
      )}

      {/* Catalog Picker for Support Servant / CE / Materials */}
      {catalogPicker && effectiveCatalogRegion && (
        <CatalogPicker
          key={`${catalogPicker}:${effectiveCatalogRegion}`}
          kind={catalogPicker}
          region={effectiveCatalogRegion}
          selected={
            catalogPicker === 'item'
              ? catalogItemIds
              : catalogPicker === 'servant'
                ? supportServantIds
                : supportCeIds
          }
          multiple
          onClose={() => setCatalogPicker(null)}
          onApply={(values, version) => applyCatalogPick(catalogPicker, values, version)}
        />
      )}

      {/* Legacy FGA PNG Image Picker */}
      {legacyPickerField && (
        <SupportImagePicker
          field={legacyPickerField}
          selected={(data[legacyPickerField] ?? []) as string[]}
          onClose={() => setLegacyPickerField(null)}
          onApply={(values) => {
            onChanged({ [legacyPickerField]: values });
            setLegacyPickerField(null);
          }}
        />
      )}
    </>
  );
}

function RaidSettings({
  data,
  onChanged,
  onClose,
}: {
  data: FgaConfig;
  onChanged(changes: FgaConfig): void;
  onClose(): void;
}) {
  const { t } = useTranslation('fgaa');
  const [enabled, setEnabled] = useState(data.add_raid_delay === true);
  const [seconds, setSeconds] = useState(String(data.raid_delay_seconds ?? '3'));
  const number = Number(seconds);
  return (
    <>
      <p className="fga-config-value">{t('preferences.raidHint')}</p>
      <div className="fga-raid-modes">
        {[true, false].map((value) => (
          <button
            type="button"
            key={String(value)}
            aria-pressed={enabled === value}
            onClick={() => setEnabled(value)}
          >
            {t(value ? 'preferences.enabled' : 'preferences.disabled')}
          </button>
        ))}
      </div>
      {enabled && (
        <div
          className="fga-config-stepper fga-raid-stepper"
          role="group"
          aria-label={t('settings.raid_delay_seconds')}
        >
          <button
            type="button"
            aria-label={t('preferences.decreaseDelay')}
            disabled={!Number.isFinite(number) || number <= 1}
            onClick={() => setSeconds(String(Math.max(1, number - 1)))}
          >
            −
          </button>
          <output>{seconds}s</output>
          <button
            type="button"
            aria-label={t('preferences.increaseDelay')}
            disabled={!Number.isFinite(number) || number >= 10}
            onClick={() => setSeconds(String(Math.min(10, number + 1)))}
          >
            +
          </button>
        </div>
      )}
      <div className="fga-dialog-actions">
        <button
          type="button"
          onClick={() => {
            setEnabled(false);
            setSeconds('3');
          }}
        >
          {t('skill.reset')}
        </button>
        <button type="button" onClick={onClose}>
          {t('skill.cancel')}
        </button>
        <button
          type="button"
          onClick={() => {
            onChanged({ add_raid_delay: enabled, raid_delay_seconds: seconds });
            onClose();
          }}
        >
          {t('preferences.confirm')}
        </button>
      </div>
    </>
  );
}
