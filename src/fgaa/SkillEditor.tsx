import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle } from 'lucide-react';
import { ModalBody, ModalDialog, ModalFooter, ModalHeader } from '@/components/ui/Modal';
import type { FgaConfig } from './battleLibrary';
import { useEditorPreferences } from './editorPreferences';
import { FgoBattleStageEditor, type LiveSimulationHookProps } from './FgoBattleStageEditor';
import {
  evaluateFgaaToChaldeaConversion,
  type FgaaToChaldeaConversionCheck,
} from './laplace/battleDraftBridge';
import { LaplaceVerticalEditor } from './laplace/LaplaceVerticalEditor';
import type { BattleEditorViewMode } from './laplace/types';
import { useLiveBattleSimulation } from './useLiveBattleSimulation';

export interface SkillEditorProps {
  command: string;
  name: string;
  onChanged(command: string): void;
  onClose(): void;
  onUndo(): void;
  onRedo(): void;
  canUndo: boolean;
  canRedo: boolean;
  configuration?: FgaConfig;
  onUpdateConfig?: (changes: FgaConfig) => void;
  initialConditionalWaveTurn?: { wave: number; turn: number };
  liveSim?: LiveSimulationHookProps;
}

export function SkillEditor(props: SkillEditorProps) {
  const { t } = useTranslation('fgaa');
  const [editorPrefs, updateEditorPrefs] = useEditorPreferences();
  const [blockedCheck, setBlockedCheck] = useState<FgaaToChaldeaConversionCheck | null>(null);
  const autoLiveSim = useLiveBattleSimulation({
    configuration: props.configuration,
  });

  // Gate initial entry into Chaldea mode by FGAA-to-Chaldea convertibility,
  // while keeping an active Chaldea session stable while the user edits (auto-syncing straight to unified FGAA storage).
  const [activeView, setActiveView] = useState<BattleEditorViewMode>(() =>
    editorPrefs.battleEditorView === 'laplace' &&
    evaluateFgaaToChaldeaConversion(props.configuration).canConvert
      ? 'laplace'
      : 'stage',
  );

  const handleSwitchView = (next: BattleEditorViewMode) => {
    if (next === 'laplace') {
      const check = evaluateFgaaToChaldeaConversion(props.configuration);
      if (!check.canConvert) {
        setBlockedCheck(check);
        return;
      }
    }
    setActiveView(next);
    updateEditorPrefs({ battleEditorView: next });
  };

  if (activeView === 'laplace') {
    return (
      <LaplaceVerticalEditor
        asModal
        name={props.name}
        configuration={props.configuration}
        onUpdateConfig={props.onUpdateConfig}
        onClose={props.onClose}
        onSwitchView={handleSwitchView}
        onWriteBackCommand={props.onChanged}
      />
    );
  }

  return (
    <>
      <FgoBattleStageEditor
        {...props}
        stageTheme={editorPrefs.stageTheme}
        liveSim={props.liveSim ?? autoLiveSim}
        onSwitchView={handleSwitchView}
      />
      <ModalDialog
        open={blockedCheck !== null}
        onClose={() => setBlockedCheck(null)}
        role="alertdialog"
        ariaLabel={t('conditionalBattle.chaldeaSwitchBlocked.title')}
        zIndexClass="z-[1340]"
        size="md"
        data-testid="fgaa-to-chaldea-blocked-modal"
      >
        {blockedCheck && (
          <>
            <ModalHeader
              icon={<AlertTriangle size={16} aria-hidden="true" />}
              iconClassName="border border-warning/35 bg-warning/12 text-warning"
              title={t('conditionalBattle.chaldeaSwitchBlocked.title')}
              subtitle={t('conditionalBattle.chaldeaSwitchBlocked.description')}
              onClose={() => setBlockedCheck(null)}
              closeLabel={t('conditionalBattle.actions.close')}
            />

            <ModalBody className="space-y-3">
              <ul
                data-testid="fgaa-to-chaldea-blocked-reasons"
                className="space-y-1.5 rounded-xl border border-border bg-bg-primary/70 p-3 text-xs text-text-primary"
              >
                {blockedCheck.blockers.map((code) => (
                  <li key={code} className="flex items-start gap-2">
                    <span
                      aria-hidden="true"
                      className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-warning"
                    />
                    <span>
                      {code === 'extended_flow_control'
                        ? t('conditionalBattle.chaldeaSwitchBlocked.reasonFlowControl', {
                            branches: blockedCheck.branchCount,
                            merges: blockedCheck.mergeCount,
                          })
                        : code === 'extended_card_pick'
                          ? t('conditionalBattle.chaldeaSwitchBlocked.reasonCardPick', {
                              count: blockedCheck.cardPickCount,
                            })
                          : code === 'extended_conditional_invalid'
                            ? t('conditionalBattle.chaldeaSwitchBlocked.reasonInvalid')
                            : t('conditionalBattle.chaldeaSwitchBlocked.reasonOther')}
                    </span>
                  </li>
                ))}
              </ul>

              <p className="text-xs leading-relaxed text-text-secondary">
                {t('conditionalBattle.chaldeaSwitchBlocked.hint')}
              </p>
            </ModalBody>

            <ModalFooter>
              <button
                type="button"
                data-testid="fgaa-to-chaldea-blocked-ok"
                className="inline-flex min-h-[36px] items-center justify-center rounded-xl accent-action px-4 py-1.5 text-xs font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                onClick={() => setBlockedCheck(null)}
              >
                {t('conditionalBattle.chaldeaSwitchBlocked.confirm')}
              </button>
            </ModalFooter>
          </>
        )}
      </ModalDialog>
    </>
  );
}
