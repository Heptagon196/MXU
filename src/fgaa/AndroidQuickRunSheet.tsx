import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import {
  Check,
  Monitor,
  Play,
  Plus,
  PowerOff,
  Search,
  Swords,
  X,
} from 'lucide-react';
import { ModalBody, ModalDialog, ModalFooter, ModalHeader } from '@/components/ui/Modal';
import { useFgaaSettingsStore } from '@/stores/fgaaSettingsStore';
import { useBattleStore } from './battleStore';
import { formatSkillCommandSummary } from './BattleIdentity';
import { summarizeConditionalBattle } from './conditionalBattleSummary';
import { useOuterFgaServer } from './outerServer';
import { resolveOverlayRefillShortLabel } from './overlayLaunchers';
import { useShellNavigationStore } from './shellNavigationStore';
import { refillResources } from './taskInterface';
import type { AndroidScreenMode } from './androidConnection';

export interface AndroidQuickRunSelection {
  battleConfigId: string;
  refillResource: string;
  runLimit: number | null;
}

const RUN_LIMIT_OPTIONS: ReadonlyArray<number | null> = [null, 3, 10, 30];

export function AndroidQuickRunSheet({
  open,
  instanceId,
  source,
  onClose,
  onQuickRun,
  onDisconnect,
  onOpenLiveView,
  onOpenAddTask,
}: {
  open: boolean;
  instanceId: string;
  source: AndroidScreenMode;
  onClose: () => void;
  onQuickRun: (selection: AndroidQuickRunSelection) => void;
  onDisconnect?: () => void;
  onOpenLiveView?: () => void;
  onOpenAddTask?: () => void;
}) {
  const { t } = useTranslation('fgaa');
  const library = useBattleStore((s) => s.library);
  const selectedBattleId = useBattleStore((s) => s.selectedId);
  const hideSQ = useFgaaSettingsStore((s) => s.values.hide_sq_in_ap_resources);
  const server = useOuterFgaServer(instanceId);

  const [query, setQuery] = useState('');
  const [chosenId, setChosenId] = useState<string>('');
  const [refillResource, setRefillResource] = useState<string>('none');
  const [runLimit, setRunLimit] = useState<number | null>(null);

  const serverConfigs = useMemo(
    () =>
      library.entries.filter(
        (entry) =>
          !entry.data.battle_config_server ||
          String(entry.data.battle_config_server).replace(' BFGO', '') ===
            server.replace(' BFGO', ''),
      ),
    [library.entries, server],
  );

  const visibleConfigs = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return serverConfigs;
    return serverConfigs.filter((entry) => {
      const name = String(entry.data.autoskill_name ?? '').toLowerCase();
      const notes = String(entry.data.autoskill_notes ?? '').toLowerCase();
      return name.includes(q) || notes.includes(q);
    });
  }, [serverConfigs, query]);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    const preferred =
      (selectedBattleId && serverConfigs.some((e) => e.id === selectedBattleId)
        ? selectedBattleId
        : serverConfigs[0]?.id) ?? '';
    setChosenId(preferred);
  }, [open, selectedBattleId, serverConfigs]);

  const availableRefills = useMemo(
    () => refillResources.filter((r) => !(hideSQ && r === 'SQ')),
    [hideSQ],
  );

  const canStart = Boolean(chosenId && serverConfigs.some((e) => e.id === chosenId));

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      ariaLabel={t('androidSmartStart.sheetTitle')}
      zIndexClass="z-50"
      mobileVariant="sheet"
      size="md"
      panelClassName="max-h-[85dvh]"
    >
      <div data-testid="android-quick-run-sheet" className="flex min-h-0 flex-1 flex-col">
        <ModalHeader
          title={t('androidSmartStart.sheetTitle')}
          subtitle={
            source === 'virtual'
              ? t('androidSmartStart.sheetSubtitleVirtual')
              : t('androidSmartStart.sheetSubtitleOverlay')
          }
          onClose={onClose}
        />

        <ModalBody className="space-y-4">
          {/* Section 1: Battle Config Picker */}
          {serverConfigs.length === 0 ? (
            <div className="rounded-2xl border border-border/80 bg-bg-primary/65 p-5 text-center space-y-3">
              <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-xl bg-bg-tertiary text-text-muted">
                <Swords size={18} aria-hidden="true" />
              </div>
              <p className="text-xs text-text-secondary">{t('androidSmartStart.emptyConfigs')}</p>
              <button
                type="button"
                data-testid="quick-run-go-create-btn"
                onClick={() => {
                  onClose();
                  useShellNavigationStore.getState().setPage('battle');
                }}
                className="accent-action inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold"
              >
                <Plus size={14} aria-hidden="true" />
                <span>{t('androidSmartStart.goCreateConfig')}</span>
              </button>
            </div>
          ) : (
            <div className="space-y-3">
              {serverConfigs.length >= 5 && (
                <div className="relative">
                  <Search
                    size={14}
                    aria-hidden="true"
                    className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-text-muted"
                  />
                  <input
                    type="text"
                    inputMode="search"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder={t('androidSmartStart.searchPlaceholder')}
                    aria-label={t('androidSmartStart.searchPlaceholder')}
                    className="h-10 w-full rounded-xl border border-transparent bg-bg-tertiary/70 pl-9 pr-9 text-xs text-text-primary placeholder:text-text-muted focus:border-accent/55 focus:bg-bg-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                  />
                  {query && (
                    <button
                      type="button"
                      aria-label={t('wiki.actions.clearSearch', '清空搜索')}
                      onClick={() => setQuery('')}
                      className="absolute right-1 top-1/2 inline-flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-lg text-text-muted hover:text-text-primary"
                    >
                      <X size={14} aria-hidden="true" />
                    </button>
                  )}
                </div>
              )}

              <div
                role="listbox"
                aria-label={t('tasks.battle_config')}
                className="max-h-52 space-y-1.5 overflow-y-auto pr-0.5"
              >
                {visibleConfigs.map((entry) => {
                  const selected = chosenId === entry.id;
                  const name = String(entry.data.autoskill_name || t('newName'));
                  const rawCmd = String(entry.data.autoskill_cmd ?? '');
                  const readable = rawCmd.trim() ? formatSkillCommandSummary(rawCmd, t) : null;
                  const cond = summarizeConditionalBattle(entry.data);
                  const subtitle =
                    readable ||
                    (cond.state === 'ready' && cond.turnCount > 0
                      ? t('conditionalBattle.badgeTurns', { count: cond.turnCount })
                      : rawCmd.trim() || t('noCommand'));
                  return (
                    <button
                      key={entry.id}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      data-testid={`quick-run-config-${entry.id}`}
                      onClick={() => setChosenId(entry.id)}
                      className={clsx(
                        'flex min-h-[48px] w-full items-center justify-between gap-2.5 rounded-xl border px-3 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                        selected
                          ? 'border-accent/60 bg-accent/10 text-accent'
                          : 'border-border/70 bg-bg-primary/70 text-text-primary hover:bg-bg-hover/70',
                      )}
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-xs font-semibold">{name}</span>
                        <span className="block truncate text-[11px] text-text-muted">
                          {subtitle}
                        </span>
                      </span>
                      {selected && <Check size={16} className="shrink-0 text-accent" aria-hidden="true" />}
                    </button>
                  );
                })}
              </div>

              {/* Compact AP Refill Pills */}
              <div className="space-y-1.5">
                <div className="text-[11px] font-medium text-text-secondary">
                  {t('androidSmartStart.refillLabel')}
                </div>
                <div className="fgaa-no-scrollbar flex items-center gap-1 overflow-x-auto rounded-xl bg-bg-tertiary/65 p-1">
                  {availableRefills.map((res) => {
                    const active = refillResource === res;
                    const verbose = t(`tasks.refill.${res}`, { defaultValue: res });
                    const label = resolveOverlayRefillShortLabel(res, verbose);
                    return (
                      <button
                        key={res}
                        type="button"
                        aria-pressed={active}
                        onClick={() => setRefillResource(res)}
                        className={clsx(
                          'min-h-[36px] shrink-0 flex-1 whitespace-nowrap rounded-lg px-2.5 py-1 text-xs font-semibold transition-colors',
                          active
                            ? 'accent-action shadow-xs'
                            : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                        )}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Compact Run Limit Pills */}
              <div className="space-y-1.5">
                <div className="text-[11px] font-medium text-text-secondary">
                  {t('androidSmartStart.runLimitLabel')}
                </div>
                <div className="grid grid-cols-4 gap-1 rounded-xl bg-bg-tertiary/65 p-1">
                  {RUN_LIMIT_OPTIONS.map((limit) => {
                    const active = runLimit === limit;
                    const label =
                      limit === null
                        ? t('androidSmartStart.unlimitedRuns')
                        : t('androidSmartStart.runsUnit', { count: limit });
                    return (
                      <button
                        key={String(limit)}
                        type="button"
                        aria-pressed={active}
                        onClick={() => setRunLimit(limit)}
                        className={clsx(
                          'min-h-[36px] rounded-lg px-2 py-1 text-xs font-semibold transition-colors',
                          active
                            ? 'accent-action shadow-xs'
                            : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                        )}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}

          {/* Section 2: Connected Session Quick Controls */}
          <div className="space-y-2 border-t border-border/70 pt-3">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-text-muted">
              {t('androidSmartStart.controlsTitle')}
            </div>
            <div className="grid grid-cols-2 gap-2">
              {onOpenLiveView && (
                <button
                  type="button"
                  data-testid="quick-run-live-view-btn"
                  onClick={() => {
                    onClose();
                    onOpenLiveView();
                  }}
                  className="inline-flex min-h-[42px] items-center justify-center gap-1.5 rounded-xl border border-border/80 bg-bg-primary/80 px-3 py-2 text-xs font-medium text-text-primary transition-colors hover:bg-bg-hover"
                >
                  <Monitor size={14} className="shrink-0 text-accent" aria-hidden="true" />
                  <span className="truncate">{t('androidSmartStart.openLiveView')}</span>
                </button>
              )}
              {onOpenAddTask && (
                <button
                  type="button"
                  data-testid="quick-run-add-task-btn"
                  onClick={() => {
                    onClose();
                    onOpenAddTask();
                  }}
                  className="inline-flex min-h-[42px] items-center justify-center gap-1.5 rounded-xl border border-border/80 bg-bg-primary/80 px-3 py-2 text-xs font-medium text-text-primary transition-colors hover:bg-bg-hover"
                >
                  <Plus size={14} className="shrink-0 text-text-secondary" aria-hidden="true" />
                  <span className="truncate">{t('androidSmartStart.addOtherTask')}</span>
                </button>
              )}
              {onDisconnect && (
                <button
                  type="button"
                  data-testid="quick-run-disconnect-btn"
                  onClick={() => {
                    onClose();
                    onDisconnect();
                  }}
                  className="col-span-2 inline-flex min-h-[42px] items-center justify-center gap-1.5 rounded-xl border border-error/30 bg-error/8 px-3 py-2 text-xs font-medium text-error transition-colors hover:bg-error/15"
                >
                  <PowerOff size={14} className="shrink-0" aria-hidden="true" />
                  <span>
                    {source === 'virtual'
                      ? t('androidSmartStart.closeVirtual')
                      : t('androidSmartStart.closeOverlay')}
                  </span>
                </button>
              )}
            </div>
          </div>
        </ModalBody>

        {serverConfigs.length > 0 && (
          <ModalFooter>
            <button
              type="button"
              data-testid="quick-run-start-now-btn"
              disabled={!canStart}
              onClick={() => {
                if (!canStart) return;
                onQuickRun({
                  battleConfigId: chosenId,
                  refillResource,
                  runLimit,
                });
              }}
              className="accent-action inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold shadow-xs transition-colors disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Play size={16} aria-hidden="true" />
              <span>{t('androidSmartStart.startNow')}</span>
            </button>
          </ModalFooter>
        )}
      </div>
    </ModalDialog>
  );
}
