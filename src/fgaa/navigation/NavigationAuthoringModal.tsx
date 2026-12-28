import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  Compass,
  Download,
  FileArchive,
  FolderPlus,
  ImagePlus,
  Layers,
  Loader2,
  Play,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Upload,
} from 'lucide-react';
import { toast } from 'sonner';
import { CheckboxInput } from '@/components/FormControls';
import { ModalBody, ModalDialog, ModalFooter, ModalHeader } from '@/components/ui/Modal';
import { SelectInput } from '@/components/ui/SelectInput';
import {
  settingsInputClass,
  settingsPrimaryButtonClass,
  settingsSecondaryButtonClass,
} from '@/components/settings/SettingsPrimitives';
import { useAppStore } from '@/stores/appStore';
import {
  navAuthoringCalibrate,
  navAuthoringCaptureSessionFrame,
  navAuthoringCreateProject,
  navAuthoringExport,
  navAuthoringExportSanitizedProject,
  navAuthoringImportFrames,
  navAuthoringReplay,
  navAuthoringSeed,
} from './navigationPackBridge';
import { useNavigationCatalogStore } from './navigationCatalogStore';
import {
  NAV_PACK_ID_REGEX,
  type NavAuthoringCalibrateResult,
  type NavAuthoringExportResult,
  type NavAuthoringFrame,
  type NavAuthoringManualAnnotation,
  type NavAuthoringOcrBox,
  type NavAuthoringProjectDetail,
  type NavAuthoringReplayResult,
  type NavAuthoringSeedCandidate,
  type NavAuthoringSeedResult,
  type NavRegion,
} from './types';

type WizardStep = 'seed' | 'frames' | 'calibrate' | 'replay' | 'export';
const WIZARD_STEPS: readonly WizardStep[] = ['seed', 'frames', 'calibrate', 'replay', 'export'];
const REGIONS: readonly NavRegion[] = ['cn', 'jp', 'na', 'tw', 'kr'];
const SCENE_HINTS = ['terminal', 'chapter_select', 'map', 'quest_list', 'support'] as const;
const ANNOTATION_KINDS = [
  'row_title',
  'row_ap',
  'spot_label',
  'landmark',
  'entry_anchor',
  'floor_switch',
  'privacy_mask',
] as const;

export interface NavigationAuthoringModalProps {
  open: boolean;
  initialEntryMode?: 'current_party' | 'chapter_batch';
  initialRegion?: NavRegion;
  initialQuestKey?: string | null;
  initialWarId?: number | null;
  onClose(): void;
  onInstalledPack?(): void;
  onPublishExportedPack?(exported: NavAuthoringExportResult): void;
}

export function NavigationAuthoringModal({
  open,
  initialEntryMode = 'current_party',
  initialRegion = 'cn',
  initialQuestKey = null,
  initialWarId = null,
  onClose,
  onInstalledPack,
  onPublishExportedPack,
}: NavigationAuthoringModalProps) {
  const { t } = useTranslation('fgaa');
  const activeInstanceId = useAppStore((s) => s.activeInstanceId);
  const instances = useAppStore((s) => s.instances);
  const installFile = useNavigationCatalogStore((s) => s.installFile);

  const [step, setStep] = useState<WizardStep>('seed');
  const [entryMode, setEntryMode] = useState<'current_party' | 'chapter_batch'>(initialEntryMode);
  const [region, setRegion] = useState<NavRegion>(initialRegion);
  const [questKeyInput, setQuestKeyInput] = useState(initialQuestKey ?? '');
  const [warIdInput, setWarIdInput] = useState(initialWarId != null ? String(initialWarId) : '100');
  const [eventIdInput, setEventIdInput] = useState('');
  const [allowAtlasOnline, setAllowAtlasOnline] = useState(false);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  // Project & Seed state
  const [project, setProject] = useState<NavAuthoringProjectDetail | null>(null);
  const [seedResult, setSeedResult] = useState<NavAuthoringSeedResult | null>(null);
  const [selectedQuestKeys, setSelectedQuestKeys] = useState<string[]>(
    initialQuestKey ? [initialQuestKey] : [],
  );

  // Frame import & read-only recording session state
  const [framePathDraft, setFramePathDraft] = useState('');
  const [frameSceneHint, setFrameSceneHint] = useState<string>('quest_list');
  const [captureAuthorized, setCaptureAuthorized] = useState(false);
  const [frames, setFrames] = useState<NavAuthoringFrame[]>([]);
  const [activeFrameId, setActiveFrameId] = useState<string | null>(null);

  // Calibration, OCR bbox preview & manual fix state
  const [fitMapGeometry, setFitMapGeometry] = useState(false);
  const [calibrateResult, setCalibrateResult] = useState<NavAuthoringCalibrateResult | null>(null);
  const [selectedOcrIdx, setSelectedOcrIdx] = useState<number | null>(null);
  const [fixKind, setFixKind] = useState<string>('row_title');
  const [fixLabel, setFixLabel] = useState('');
  const [fixBox, setFixBox] = useState<[number, number, number, number]>([640, 200, 220, 40]);

  // Offline replay state
  const [replayResult, setReplayResult] = useState<NavAuthoringReplayResult | null>(null);

  // Export state
  const [packId, setPackId] = useState(() => {
    const cleanKey = (initialQuestKey ?? `${initialRegion}-custom-pack`)
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-');
    return NAV_PACK_ID_REGEX.test(cleanKey) ? cleanKey : `${initialRegion}-nav-pack`;
  });
  const [packVersion, setPackVersion] = useState('1.0.0');
  const [displayName, setDisplayName] = useState('');
  const [authorName, setAuthorName] = useState('');
  const [allowPartialStarts, setAllowPartialStarts] = useState(true);
  const [stripPrivacyRegions, setStripPrivacyRegions] = useState(true);
  const [exportResult, setExportResult] = useState<NavAuthoringExportResult | null>(null);

  const activeFrame = useMemo(
    () => frames.find((f) => f.frameId === activeFrameId) ?? frames[0] ?? null,
    [frames, activeFrameId],
  );

  const primaryQuestKey = selectedQuestKeys[0] ?? questKeyInput.trim().toUpperCase();
  const primaryCandidate: NavAuthoringSeedCandidate | null = useMemo(
    () =>
      seedResult?.candidates.find((c) => c.questKey.toUpperCase() === primaryQuestKey) ??
      seedResult?.candidates[0] ??
      null,
    [seedResult, primaryQuestKey],
  );

  const ensureProject = async (): Promise<NavAuthoringProjectDetail> => {
    if (project) return project;
    const created = await navAuthoringCreateProject({
      name:
        displayName.trim() ||
        primaryCandidate?.questTitle ||
        primaryQuestKey ||
        `nav-${region}-${Date.now().toString(36)}`,
      region,
      entryMode,
      questKey: primaryQuestKey || null,
      warId: entryMode === 'chapter_batch' && warIdInput.trim() ? Number(warIdInput) : null,
      eventId: eventIdInput.trim() || null,
    });
    setProject(created);
    if (created.frames?.length) {
      setFrames(created.frames);
      setActiveFrameId(created.frames[0].frameId);
    }
    return created;
  };

  const handleSeed = async () => {
    setBusy(true);
    setError(null);
    setStatusNotice(null);
    try {
      const warIdNum =
        entryMode === 'chapter_batch' && warIdInput.trim() && /^\d+$/.test(warIdInput.trim())
          ? Number(warIdInput.trim())
          : null;
      const res = await navAuthoringSeed({
        region,
        warId: warIdNum,
        eventId: eventIdInput.trim() || null,
        questKey: entryMode === 'current_party' && questKeyInput.trim() ? questKeyInput.trim() : null,
        allowAtlasOnline,
      });
      setSeedResult(res);
      if (res.candidates.length > 0) {
        const defaults =
          entryMode === 'chapter_batch'
            ? res.candidates.map((c) => c.questKey)
            : [res.candidates[0].questKey];
        setSelectedQuestKeys(defaults);
        if (!displayName.trim()) {
          const first = res.candidates[0];
          setDisplayName(
            first.spotName
              ? `${first.spotName} · ${first.questTitle}`
              : first.questTitle || first.questKey,
          );
        }
      }
      await ensureProject();
      setStatusNotice(
        t('nav.authoring.seedSuccess', {
          count: res.candidates.length,
          source: res.dataSource,
        }),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleImportFrames = async () => {
    const paths = framePathDraft
      .split(/[\r\n,]+/)
      .map((p) => p.trim())
      .filter(Boolean);
    if (paths.length === 0) {
      setError(t('nav.authoring.framePathsRequired'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const proj = await ensureProject();
      const updated = await navAuthoringImportFrames({
        projectId: proj.projectId,
        filePaths: paths,
        sceneHints: paths.map(() => frameSceneHint),
      });
      setProject(updated);
      setFrames(updated.frames);
      if (updated.frames.length > 0) {
        setActiveFrameId(updated.frames[updated.frames.length - 1].frameId);
      }
      setFramePathDraft('');
      setStatusNotice(t('nav.authoring.framesImported', { count: paths.length }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCaptureReadOnlyFrame = async () => {
    if (!captureAuthorized) {
      setError(t('nav.authoring.captureAuthRequired'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const proj = await ensureProject();
      const instanceId = activeInstanceId || instances[0]?.id || 'default';
      const captured = await navAuthoringCaptureSessionFrame({
        projectId: proj.projectId,
        instanceId,
        sceneHint: frameSceneHint,
        authorized: true,
      });
      const nextFrames = captured.project?.frames ?? [...frames, captured.frame];
      if (captured.project) setProject(captured.project);
      setFrames(nextFrames);
      setActiveFrameId(captured.frame.frameId);
      setStatusNotice(
        t('nav.authoring.frameCaptured', { frameId: captured.frame.frameId }),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSelectOcrBox = (box: NavAuthoringOcrBox, idx: number) => {
    setSelectedOcrIdx(idx);
    setFixLabel(box.text);
    setFixBox([...box.box]);
    if (/AP\s*\d+/i.test(box.text)) {
      setFixKind('row_ap');
    } else if (activeFrame?.sceneHint === 'map') {
      setFixKind('spot_label');
    } else {
      setFixKind('row_title');
    }
  };

  const handleAddManualFix = () => {
    if (!activeFrame || !fixLabel.trim()) return;
    const annotation: NavAuthoringManualAnnotation = {
      id: `fix-${Date.now().toString(36)}`,
      kind: fixKind,
      label: fixLabel.trim(),
      box: [...fixBox],
    };
    setFrames((prev) =>
      prev.map((f) =>
        f.frameId === activeFrame.frameId
          ? { ...f, manualAnnotations: [...(f.manualAnnotations ?? []), annotation] }
          : f,
      ),
    );
    toast.success(t('nav.authoring.manualFixAdded', { label: annotation.label }));
  };

  const handleCalibrate = async () => {
    if (!primaryQuestKey) {
      setError(t('nav.authoring.selectTargetFirst'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const proj = await ensureProject();
      const res = await navAuthoringCalibrate({
        projectId: proj.projectId,
        region,
        target: {
          questKey: primaryQuestKey,
          questId: primaryCandidate?.questId,
          phase: primaryCandidate?.phase,
          spotName: primaryCandidate?.spotName ?? null,
          questTitle: primaryCandidate?.questTitle ?? null,
          baseAp: primaryCandidate?.baseAp ?? null,
        },
        frames,
        fitMapGeometry,
      });
      setCalibrateResult(res);
      setStatusNotice(
        t('nav.authoring.calibrateDone', {
          starts: res.verifiedStarts.length,
          gaps: res.gaps.length,
        }),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleReplay = async () => {
    if (!primaryQuestKey) {
      setError(t('nav.authoring.selectTargetFirst'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const proj = await ensureProject();
      const res = await navAuthoringReplay({
        projectId: proj.projectId,
        questKey: primaryQuestKey,
      });
      setReplayResult(res);
      setStatusNotice(
        res.passed && res.zeroMistakeVerified
          ? t('nav.authoring.replayPassed')
          : t('nav.authoring.replayNeedsFixes'),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleExport = async () => {
    const keys = selectedQuestKeys.length > 0 ? selectedQuestKeys : primaryQuestKey ? [primaryQuestKey] : [];
    if (keys.length === 0) {
      setError(t('nav.authoring.selectTargetFirst'));
      return;
    }
    if (!NAV_PACK_ID_REGEX.test(packId.trim())) {
      setError(t('nav.authoring.invalidPackId'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const proj = await ensureProject();
      const res = await navAuthoringExport({
        projectId: proj.projectId,
        selectedQuestKeys: keys,
        packId: packId.trim(),
        packVersion: packVersion.trim() || '1.0.0',
        displayName: displayName.trim() || packId.trim(),
        author: authorName.trim() || null,
        allowPartialStarts,
        stripPrivacyRegions,
      });
      setExportResult(res);
      if (res.ok) {
        toast.success(t('nav.authoring.exportSuccessToast', { path: res.outputZipPath }));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleExportSanitizedProject = async () => {
    setBusy(true);
    setError(null);
    try {
      const proj = await ensureProject();
      const res = await navAuthoringExportSanitizedProject(proj.projectId);
      toast.success(
        t('nav.authoring.sanitizedProjectExported', {
          path: res.outputPath,
          stripped: res.strippedIssueCount,
        }),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleInstallExported = async () => {
    if (!exportResult?.outputZipPath) return;
    setBusy(true);
    setError(null);
    try {
      const res = await installFile(exportResult.outputZipPath, true);
      if (res.status === 'rejected') {
        setError(res.message);
      } else {
        toast.success(t('nav.settings.installSuccessToast', { pack: res.packId ?? packId }));
        onInstalledPack?.();
        onClose();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  if (!open) return null;

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      ariaLabel={t('nav.authoring.title')}
      mobileVariant="sheet"
      zIndexClass="z-50"
      panelClassName="h-[92dvh] max-h-[92dvh] max-w-5xl sm:h-[88vh] sm:max-h-[88vh]"
      data-testid="nav-authoring-modal"
    >
      <ModalHeader
        title={t('nav.authoring.title')}
        subtitle={t('nav.authoring.subtitle')}
        icon={<Sparkles className="h-4 w-4" />}
        onClose={onClose}
      />

      {/* Horizontal Stepper Bar */}
      <div
        role="tablist"
        aria-label={t('nav.authoring.stepperAria')}
        className="fgaa-no-scrollbar flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-border bg-bg-secondary/70 px-4 py-2"
      >
        {WIZARD_STEPS.map((s, idx) => {
          const active = step === s;
          return (
            <button
              key={s}
              type="button"
              role="tab"
              aria-selected={active}
              data-testid={`nav-authoring-step-${s}`}
              onClick={() => setStep(s)}
              className={`inline-flex min-h-[36px] shrink-0 items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                active
                  ? 'accent-action'
                  : 'border border-border bg-bg-primary text-text-secondary hover:bg-bg-hover'
              }`}
            >
              <span className="font-mono text-[11px]">{idx + 1}.</span>
              <span>{t(`nav.authoring.steps.${s}`)}</span>
            </button>
          );
        })}
      </div>

      <ModalBody className="space-y-4 text-xs">
        {error && (
          <div
            role="alert"
            data-testid="nav-authoring-error"
            className="flex items-start gap-2 rounded-xl border border-error/35 bg-error/10 p-3 text-error"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="min-w-0 break-words">{error}</span>
          </div>
        )}
        {statusNotice && (
          <div
            role="status"
            className="flex items-start gap-2 rounded-xl border border-accent/35 bg-accent/12 p-3 text-accent"
          >
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="min-w-0 break-words">{statusNotice}</span>
          </div>
        )}

        {/* STEP 1: SEED CANDIDATES */}
        {step === 'seed' && (
          <div className="space-y-4" data-testid="nav-authoring-panel-seed">
            <div className="flex flex-wrap gap-2" role="group" aria-label={t('nav.authoring.entryModeLabel')}>
              {(
                [
                  ['current_party', t('nav.authoring.entryCurrentParty')],
                  ['chapter_batch', t('nav.authoring.entryChapterBatch')],
                ] as const
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={entryMode === mode}
                  data-testid={`nav-authoring-mode-${mode}`}
                  onClick={() => setEntryMode(mode)}
                  className={`inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-medium transition-colors ${
                    entryMode === mode
                      ? 'accent-action border-transparent'
                      : 'border-border bg-bg-primary text-text-primary hover:bg-bg-hover'
                  }`}
                >
                  {mode === 'current_party' ? (
                    <Compass className="h-3.5 w-3.5" aria-hidden="true" />
                  ) : (
                    <Layers className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  <span>{label}</span>
                </button>
              ))}
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="space-y-1">
                <label className="block font-medium text-text-secondary">
                  {t('nav.common.region')}
                </label>
                <SelectInput
                  aria-label={t('nav.common.region')}
                  value={region}
                  onValueChange={(v) => setRegion(v as NavRegion)}
                >
                  {REGIONS.map((r) => (
                    <option key={r} value={r}>
                      {r.toUpperCase()}
                    </option>
                  ))}
                </SelectInput>
              </div>

              {entryMode === 'current_party' ? (
                <div className="space-y-1 sm:col-span-2">
                  <label className="block font-medium text-text-secondary">
                    {t('nav.authoring.questKeyLabel')}
                  </label>
                  <input
                    type="text"
                    data-testid="nav-authoring-questkey-input"
                    value={questKeyInput}
                    onChange={(e) => setQuestKeyInput(e.target.value)}
                    placeholder="CN/93000002/3"
                    className={settingsInputClass}
                  />
                </div>
              ) : (
                <>
                  <div className="space-y-1">
                    <label className="block font-medium text-text-secondary">
                      {t('nav.authoring.warIdLabel')}
                    </label>
                    <input
                      type="text"
                      data-testid="nav-authoring-warid-input"
                      value={warIdInput}
                      onChange={(e) => setWarIdInput(e.target.value)}
                      placeholder="100"
                      className={settingsInputClass}
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="block font-medium text-text-secondary">
                      {t('nav.authoring.eventIdLabel')}
                    </label>
                    <input
                      type="text"
                      value={eventIdInput}
                      onChange={(e) => setEventIdInput(e.target.value)}
                      placeholder={t('nav.authoring.optionalPlaceholder')}
                      className={settingsInputClass}
                    />
                  </div>
                </>
              )}
            </div>

            <label className="flex items-start gap-2 rounded-xl border border-border bg-bg-primary p-3">
              <CheckboxInput
                checked={allowAtlasOnline}
                onChange={(e) => setAllowAtlasOnline(e.target.checked)}
              />
              <span className="min-w-0 space-y-0.5">
                <span className="block font-medium text-text-primary">
                  {t('nav.authoring.allowAtlasOnline')}
                </span>
                <span className="block text-[11px] text-text-muted">
                  {t('nav.authoring.allowAtlasOnlineHint')}
                </span>
              </span>
            </label>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-testid="nav-authoring-run-seed-btn"
                disabled={busy}
                onClick={() => void handleSeed()}
                className={settingsPrimaryButtonClass}
              >
                {busy ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <FolderPlus className="h-4 w-4" aria-hidden="true" />
                )}
                <span>{t('nav.authoring.generateCandidates')}</span>
              </button>
            </div>

            {seedResult && (
              <div className="space-y-2" data-testid="nav-authoring-candidates">
                <div className="flex flex-wrap items-center justify-between gap-2 text-text-secondary">
                  <span>
                    {t('nav.authoring.candidateCount', { count: seedResult.candidates.length })}
                  </span>
                  <span className="font-mono text-[11px] text-text-muted">
                    {seedResult.dataSource} · {seedResult.dataVersion}
                  </span>
                </div>
                <div className="divide-y divide-border rounded-xl border border-border bg-bg-primary">
                  {seedResult.candidates.map((cand) => {
                    const checked = selectedQuestKeys.includes(cand.questKey);
                    return (
                      <label
                        key={cand.questKey}
                        className="flex items-start gap-2.5 px-3 py-2.5 cursor-pointer hover:bg-bg-hover/60"
                      >
                        <CheckboxInput
                          checked={checked}
                          onChange={(e) => {
                            setSelectedQuestKeys((prev) =>
                              e.target.checked
                                ? [...new Set([...prev, cand.questKey])]
                                : prev.filter((k) => k !== cand.questKey),
                            );
                          }}
                        />
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-medium text-text-primary">
                              {cand.spotName ? `${cand.spotName} · ` : ''}
                              {cand.questTitle}
                            </span>
                            <span className="font-mono text-[11px] text-text-secondary">
                              {cand.questKey} · AP{cand.baseAp}
                            </span>
                          </div>
                          {cand.conflicts.length > 0 && (
                            <div className="flex flex-wrap gap-1">
                              {cand.conflicts.map((conf) => (
                                <span
                                  key={conf}
                                  className="rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[10px] text-amber-700 dark:text-amber-300"
                                >
                                  {conf}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                      </label>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        )}

        {/* STEP 2: FRAMES (IMPORT & READ-ONLY RECORDING SESSION) */}
        {step === 'frames' && (
          <div className="space-y-4" data-testid="nav-authoring-panel-frames">
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              {/* Local frame import */}
              <div className="rounded-2xl border border-border bg-bg-primary p-3.5 space-y-2.5">
                <div className="flex items-center gap-2 font-semibold text-text-primary">
                  <ImagePlus className="h-4 w-4 text-accent" aria-hidden="true" />
                  <span>{t('nav.authoring.importFramesTitle')}</span>
                </div>
                <SelectInput
                  aria-label={t('nav.authoring.sceneHintLabel')}
                  value={frameSceneHint}
                  onValueChange={setFrameSceneHint}
                >
                  {SCENE_HINTS.map((hint) => (
                    <option key={hint} value={hint}>
                      {t(`nav.starts.${hint}`, { defaultValue: hint })}
                    </option>
                  ))}
                </SelectInput>
                <textarea
                  rows={2}
                  data-testid="nav-authoring-frame-paths-input"
                  value={framePathDraft}
                  onChange={(e) => setFramePathDraft(e.target.value)}
                  placeholder={t('nav.authoring.framePathsPlaceholder')}
                  className={`${settingsInputClass} min-h-[64px]`}
                />
                <button
                  type="button"
                  data-testid="nav-authoring-import-frames-btn"
                  disabled={busy || !framePathDraft.trim()}
                  onClick={() => void handleImportFrames()}
                  className={settingsSecondaryButtonClass}
                >
                  <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t('nav.authoring.importFramesBtn')}</span>
                </button>
              </div>

              {/* Read-only recording session capture */}
              <div className="rounded-2xl border border-border bg-bg-primary p-3.5 space-y-2.5">
                <div className="flex items-center gap-2 font-semibold text-text-primary">
                  <Camera className="h-4 w-4 text-accent" aria-hidden="true" />
                  <span>{t('nav.authoring.readOnlyCaptureTitle')}</span>
                </div>
                <p className="text-text-secondary">
                  {t('nav.authoring.readOnlyCaptureDesc')}
                </p>
                <label className="flex items-start gap-2 rounded-xl border border-border bg-bg-secondary p-2.5">
                  <CheckboxInput
                    data-testid="nav-authoring-capture-auth-checkbox"
                    checked={captureAuthorized}
                    onChange={(e) => setCaptureAuthorized(e.target.checked)}
                  />
                  <span className="text-text-primary">
                    {t('nav.authoring.captureAuthConfirm')}
                  </span>
                </label>
                <button
                  type="button"
                  data-testid="nav-authoring-capture-frame-btn"
                  disabled={busy || !captureAuthorized}
                  onClick={() => void handleCaptureReadOnlyFrame()}
                  className={settingsPrimaryButtonClass}
                >
                  {busy ? (
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <Camera className="h-4 w-4" aria-hidden="true" />
                  )}
                  <span>{t('nav.authoring.captureReadOnlyBtn')}</span>
                </button>
              </div>
            </div>

            {/* Recorded frames list */}
            <div className="space-y-1.5">
              <div className="font-semibold text-text-primary">
                {t('nav.authoring.recordedFrames', { count: frames.length })}
              </div>
              {frames.length === 0 ? (
                <div className="rounded-xl border border-border bg-bg-primary p-4 text-center text-text-muted">
                  {t('nav.authoring.noFramesYet')}
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {frames.map((frame) => (
                    <button
                      key={frame.frameId}
                      type="button"
                      onClick={() => setActiveFrameId(frame.frameId)}
                      className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left transition-colors ${
                        activeFrame?.frameId === frame.frameId
                          ? 'border-accent bg-accent/12 text-accent'
                          : 'border-border bg-bg-primary text-text-primary hover:bg-bg-hover'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="truncate font-mono font-medium">{frame.frameId}</div>
                        <div className="text-[11px] text-text-secondary">
                          {t(`nav.starts.${frame.sceneHint}`, { defaultValue: frame.sceneHint })} ·{' '}
                          {frame.width}×{frame.height} · OCR {frame.textBoxes.length}
                        </div>
                      </div>
                      <span className="shrink-0 rounded-full bg-bg-tertiary px-2 py-0.5 text-[10px] text-text-secondary">
                        {frame.sanitized
                          ? t('nav.authoring.frameSanitized')
                          : t('nav.authoring.frameNeedsSanitize')}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {/* STEP 3: OCR BBOX PREVIEW, AMBIGUITY HIGHLIGHT, MANUAL FIX & GAP CHECKLIST */}
        {step === 'calibrate' && (
          <div className="space-y-4" data-testid="nav-authoring-panel-calibrate">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="inline-flex items-center gap-2 text-text-primary">
                <CheckboxInput
                  checked={fitMapGeometry}
                  onChange={(e) => setFitMapGeometry(e.target.checked)}
                />
                <span>{t('nav.authoring.enableTwoPointFit')}</span>
              </label>
              <button
                type="button"
                data-testid="nav-authoring-run-calibrate-btn"
                disabled={busy}
                onClick={() => void handleCalibrate()}
                className={settingsPrimaryButtonClass}
              >
                {busy ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Compass className="h-4 w-4" aria-hidden="true" />
                )}
                <span>{t('nav.authoring.runCalibrateBtn')}</span>
              </button>
            </div>

            {/* Frame switcher + OCR BBox preview */}
            {activeFrame && (
              <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
                <div className="lg:col-span-2 rounded-2xl border border-border bg-bg-primary p-3 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-text-primary">
                      {t('nav.authoring.ocrPreviewTitle')} ·{' '}
                      <span className="font-mono">{activeFrame.frameId}</span>
                    </span>
                    <div className="flex flex-wrap gap-1">
                      {frames.map((f) => (
                        <button
                          key={f.frameId}
                          type="button"
                          onClick={() => setActiveFrameId(f.frameId)}
                          className={`rounded-full px-2 py-0.5 font-mono text-[11px] ${
                            f.frameId === activeFrame.frameId
                              ? 'accent-action'
                              : 'border border-border bg-bg-secondary text-text-secondary'
                          }`}
                        >
                          {f.frameId}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Interactive 1280x720 SVG bbox stage */}
                  <div
                    data-testid="nav-authoring-ocr-stage"
                    className="relative w-full overflow-hidden rounded-xl border border-border bg-bg-tertiary aspect-video"
                  >
                    {activeFrame.previewDataUrl && (
                      <img
                        src={activeFrame.previewDataUrl}
                        alt={activeFrame.frameId}
                        className="absolute inset-0 h-full w-full object-contain"
                      />
                    )}
                    <svg
                      viewBox={`0 0 ${activeFrame.width || 1280} ${activeFrame.height || 720}`}
                      className="relative z-10 h-full w-full"
                      role="img"
                      aria-label={t('nav.authoring.ocrPreviewTitle')}
                    >
                      {activeFrame.textBoxes.map((tb, idx) => {
                        const isAmbiguous = tb.ambiguous || tb.confidence < 0.85;
                        const isSelected = selectedOcrIdx === idx;
                        const [x, y, w, h] = tb.box;
                        return (
                          <g
                            key={`${tb.text}-${idx}`}
                            onClick={() => handleSelectOcrBox(tb, idx)}
                            className="cursor-pointer"
                            data-testid={`nav-ocr-box-${idx}`}
                            data-ambiguous={isAmbiguous ? 'true' : 'false'}
                          >
                            <rect
                              x={x}
                              y={y}
                              width={w}
                              height={h}
                              rx={6}
                              fill={
                                isAmbiguous
                                  ? 'rgba(245, 158, 11, 0.22)'
                                  : 'rgba(16, 185, 129, 0.16)'
                              }
                              stroke={
                                isSelected
                                  ? 'var(--color-accent)'
                                  : isAmbiguous
                                    ? '#f59e0b'
                                    : '#10b981'
                              }
                              strokeWidth={isSelected ? 4 : 2.5}
                              strokeDasharray={isAmbiguous ? '8 4' : undefined}
                            />
                            <text
                              x={x + 6}
                              y={Math.max(20, y - 6)}
                              fontSize={20}
                              fontWeight={600}
                              fill="currentColor"
                              className={
                                isAmbiguous
                                  ? 'text-amber-700 dark:text-amber-300'
                                  : 'text-text-primary'
                              }
                            >
                              {tb.text} ({Math.round(tb.confidence * 100)}%)
                            </text>
                          </g>
                        );
                      })}
                      {(activeFrame.manualAnnotations ?? []).map((ann, idx) => {
                        const [x, y, w, h] = ann.box;
                        return (
                          <g key={`ann-${idx}`}>
                            <rect
                              x={x}
                              y={y}
                              width={w}
                              height={h}
                              rx={6}
                              fill="rgba(59, 130, 246, 0.18)"
                              stroke="var(--color-accent)"
                              strokeWidth={3}
                            />
                          </g>
                        );
                      })}
                    </svg>
                  </div>
                </div>

                {/* Manual BBox & Label Fix Editor */}
                <div className="rounded-2xl border border-border bg-bg-primary p-3 space-y-2.5">
                  <div className="font-semibold text-text-primary">
                    {t('nav.authoring.manualFixTitle')}
                  </div>
                  <p className="text-[11px] text-text-muted">{t('nav.authoring.manualFixHint')}</p>
                  <div className="space-y-1">
                    <label className="block text-[11px] text-text-secondary">
                      {t('nav.authoring.annotationKind')}
                    </label>
                    <SelectInput
                      aria-label={t('nav.authoring.annotationKind')}
                      value={fixKind}
                      onValueChange={setFixKind}
                    >
                      {ANNOTATION_KINDS.map((k) => (
                        <option key={k} value={k}>
                          {t(`nav.authoring.annotationKinds.${k}`, { defaultValue: k })}
                        </option>
                      ))}
                    </SelectInput>
                  </div>
                  <div className="space-y-1">
                    <label className="block text-[11px] text-text-secondary">
                      {t('nav.authoring.annotationLabel')}
                    </label>
                    <input
                      type="text"
                      data-testid="nav-authoring-fix-label-input"
                      value={fixLabel}
                      onChange={(e) => setFixLabel(e.target.value)}
                      placeholder={t('nav.authoring.annotationLabelPlaceholder')}
                      className={settingsInputClass}
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-1.5">
                    {(['X', 'Y', 'W', 'H'] as const).map((axis, idx) => (
                      <label key={axis} className="space-y-0.5 text-[11px] text-text-secondary">
                        <span>{axis}</span>
                        <input
                          type="number"
                          value={fixBox[idx]}
                          onChange={(e) => {
                            const val = Number(e.target.value) || 0;
                            setFixBox((prev) => {
                              const next = [...prev] as [number, number, number, number];
                              next[idx] = val;
                              return next;
                            });
                          }}
                          className={`${settingsInputClass} font-mono`}
                        />
                      </label>
                    ))}
                  </div>
                  <button
                    type="button"
                    data-testid="nav-authoring-add-fix-btn"
                    disabled={!fixLabel.trim()}
                    onClick={handleAddManualFix}
                    className={`${settingsSecondaryButtonClass} w-full`}
                  >
                    <span>{t('nav.authoring.applyManualFix')}</span>
                  </button>
                </div>
              </div>
            )}

            {/* Geometry Fit & Concrete Gap Checklist */}
            {calibrateResult && (
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                <div className="rounded-2xl border border-border bg-bg-primary p-3.5 space-y-2">
                  <div className="font-semibold text-text-primary">
                    {t('nav.authoring.geometryFitTitle')}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="rounded-full bg-bg-tertiary px-2.5 py-0.5 font-mono text-text-primary">
                      {calibrateResult.geometryFit.mode}
                    </span>
                    <span className="text-text-secondary">
                      {t('nav.authoring.anchorCount', {
                        count: calibrateResult.geometryFit.anchorCount,
                      })}
                    </span>
                    {typeof calibrateResult.geometryFit.maxResidualPx === 'number' && (
                      <span className="font-mono text-text-secondary">
                        residual {calibrateResult.geometryFit.maxResidualPx.toFixed(1)}px
                      </span>
                    )}
                  </div>
                  {calibrateResult.geometryFit.downgradedReason && (
                    <p className="text-[11px] text-amber-700 dark:text-amber-300">
                      {calibrateResult.geometryFit.downgradedReason}
                    </p>
                  )}
                  <div className="flex flex-wrap items-center gap-1 pt-1">
                    <span className="text-text-secondary">{t('nav.common.supportedStarts')}:</span>
                    {calibrateResult.verifiedStarts.length > 0 ? (
                      calibrateResult.verifiedStarts.map((st) => (
                        <span
                          key={st}
                          className="rounded-full border border-emerald-500/30 bg-emerald-500/12 px-2 py-0.5 text-[11px] text-emerald-600 dark:text-emerald-400"
                        >
                          {t(`nav.starts.${st}`, { defaultValue: st })}
                        </span>
                      ))
                    ) : (
                      <span className="text-text-muted">{t('nav.common.none')}</span>
                    )}
                  </div>
                </div>

                {/* Concrete Gap Checklist */}
                <div
                  data-testid="nav-authoring-gap-checklist"
                  className="rounded-2xl border border-border bg-bg-primary p-3.5 space-y-2"
                >
                  <div className="font-semibold text-text-primary">
                    {t('nav.authoring.gapChecklistTitle', { count: calibrateResult.gaps.length })}
                  </div>
                  {calibrateResult.gaps.length === 0 ? (
                    <div className="inline-flex items-center gap-1.5 text-emerald-600 dark:text-emerald-400">
                      <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                      <span>{t('nav.authoring.noGaps')}</span>
                    </div>
                  ) : (
                    <ul className="space-y-1.5">
                      {calibrateResult.gaps.map((gap, idx) => (
                        <li
                          key={`${gap.code}-${idx}`}
                          className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-2 text-amber-700 dark:text-amber-300"
                        >
                          <div className="font-medium break-words">{gap.message}</div>
                          <div className="text-[11px] text-text-secondary break-words">
                            {gap.suggestedAction}
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        {/* STEP 4: OFFLINE SIMULATED REPLAY (ZERO DEVICE INPUT) */}
        {step === 'replay' && (
          <div className="space-y-4" data-testid="nav-authoring-panel-replay">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-border bg-bg-primary p-3.5">
              <div className="space-y-0.5">
                <div className="font-semibold text-text-primary">
                  {t('nav.authoring.replayTitle')}
                </div>
                <p className="text-text-secondary">{t('nav.authoring.replayZeroInputNotice')}</p>
              </div>
              <button
                type="button"
                data-testid="nav-authoring-run-replay-btn"
                disabled={busy}
                onClick={() => void handleReplay()}
                className={settingsPrimaryButtonClass}
              >
                {busy ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Play className="h-4 w-4" aria-hidden="true" />
                )}
                <span>{t('nav.authoring.runReplayBtn')}</span>
              </button>
            </div>

            {replayResult && (
              <div className="space-y-3" data-testid="nav-authoring-replay-report">
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  <div className="rounded-xl border border-border bg-bg-primary p-3">
                    <div className="text-[11px] text-text-muted">{t('nav.authoring.replayOverall')}</div>
                    <div
                      className={`mt-0.5 font-semibold ${
                        replayResult.passed
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : 'text-error'
                      }`}
                    >
                      {replayResult.passed
                        ? t('nav.authoring.replayStatusPassed')
                        : t('nav.authoring.replayStatusFailed')}
                    </div>
                  </div>
                  <div className="rounded-xl border border-border bg-bg-primary p-3">
                    <div className="text-[11px] text-text-muted">{t('nav.authoring.zeroMistakeLabel')}</div>
                    <div
                      className={`mt-0.5 font-semibold ${
                        replayResult.zeroMistakeVerified
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : 'text-error'
                      }`}
                    >
                      {replayResult.zeroMistakeVerified
                        ? t('nav.authoring.zeroMistakeYes')
                        : t('nav.authoring.zeroMistakeNo')}
                    </div>
                  </div>
                  <div className="rounded-xl border border-border bg-bg-primary p-3">
                    <div className="text-[11px] text-text-muted">{t('nav.common.supportedStarts')}</div>
                    <div className="mt-0.5 flex flex-wrap gap-1">
                      {replayResult.verifiedStarts.map((st) => (
                        <span
                          key={st}
                          className="rounded-full bg-bg-tertiary px-2 py-0.5 text-[11px] text-text-primary"
                        >
                          {t(`nav.starts.${st}`, { defaultValue: st })}
                        </span>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="divide-y divide-border rounded-xl border border-border bg-bg-primary">
                  {replayResult.caseResults.map((cr) => (
                    <div
                      key={cr.caseId}
                      className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono font-medium text-text-primary">
                            {cr.caseId}
                          </span>
                          <span className="rounded-full bg-bg-tertiary px-2 py-0.5 text-[10px] text-text-secondary">
                            {cr.kind} · {t(`nav.starts.${cr.startNode}`, { defaultValue: cr.startNode })}
                          </span>
                        </div>
                        {cr.failureMessage && (
                          <div className="text-[11px] text-error break-words">
                            {cr.failureMessage}
                          </div>
                        )}
                      </div>
                      <div className="flex shrink-0 items-center gap-2 font-mono text-[11px]">
                        <span className="text-text-secondary">
                          {cr.outcome}
                          {cr.stopReason ? ` (${cr.stopReason})` : ''} · {cr.emittedActions} act
                        </span>
                        <span
                          className={`rounded-full px-2 py-0.5 font-sans font-medium ${
                            cr.passed
                              ? 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400'
                              : 'bg-error/10 text-error'
                          }`}
                        >
                          {cr.passed ? t('nav.authoring.casePass') : t('nav.authoring.caseFail')}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* STEP 5: PRIVACY CHECK & SINGLE-FILE .FGAANAV EXPORT */}
        {step === 'export' && (
          <div className="space-y-4" data-testid="nav-authoring-panel-export">
            {/* Privacy Check Preview */}
            <div
              data-testid="nav-authoring-privacy-preview"
              className="rounded-2xl border border-border bg-bg-primary p-3.5 space-y-2"
            >
              <div className="flex items-center gap-2 font-semibold text-text-primary">
                {(calibrateResult?.privacyIssues.length ?? 0) > 0 ? (
                  <ShieldAlert className="h-4 w-4 text-warning" aria-hidden="true" />
                ) : (
                  <ShieldCheck className="h-4 w-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                )}
                <span>{t('nav.authoring.privacyCheckTitle')}</span>
              </div>
              {(calibrateResult?.privacyIssues.length ?? 0) === 0 ? (
                <p className="text-emerald-600 dark:text-emerald-400">
                  {t('nav.authoring.privacyClean')}
                </p>
              ) : (
                <ul className="list-disc pl-5 space-y-0.5 text-amber-700 dark:text-amber-300">
                  {calibrateResult!.privacyIssues.map((pi, idx) => (
                    <li key={`${pi.frameId}-${idx}`}>
                      <span className="font-mono">{pi.frameId}</span>: {pi.message}
                    </li>
                  ))}
                </ul>
              )}
              <label className="inline-flex items-center gap-2 pt-1 text-text-primary">
                <CheckboxInput
                  checked={stripPrivacyRegions}
                  onChange={(e) => setStripPrivacyRegions(e.target.checked)}
                />
                <span>{t('nav.authoring.stripPrivacyRegions')}</span>
              </label>
            </div>

            {/* Pack metadata & partial-start export toggle */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label className="block font-medium text-text-secondary">
                  {t('nav.authoring.packIdLabel')}
                </label>
                <input
                  type="text"
                  data-testid="nav-authoring-packid-input"
                  value={packId}
                  onChange={(e) => setPackId(e.target.value)}
                  placeholder="cn-fuyuki-xb"
                  className={`${settingsInputClass} font-mono`}
                />
              </div>
              <div className="space-y-1">
                <label className="block font-medium text-text-secondary">
                  {t('nav.authoring.packVersionLabel')}
                </label>
                <input
                  type="text"
                  value={packVersion}
                  onChange={(e) => setPackVersion(e.target.value)}
                  placeholder="1.0.0"
                  className={`${settingsInputClass} font-mono`}
                />
              </div>
              <div className="space-y-1">
                <label className="block font-medium text-text-secondary">
                  {t('nav.authoring.displayNameLabel')}
                </label>
                <input
                  type="text"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder={t('nav.authoring.displayNamePlaceholder')}
                  className={settingsInputClass}
                />
              </div>
              <div className="space-y-1">
                <label className="block font-medium text-text-secondary">
                  {t('nav.authoring.authorLabel')}
                </label>
                <input
                  type="text"
                  value={authorName}
                  onChange={(e) => setAuthorName(e.target.value)}
                  placeholder={t('nav.authoring.optionalPlaceholder')}
                  className={settingsInputClass}
                />
              </div>
            </div>

            <label className="flex items-start gap-2 rounded-xl border border-border bg-bg-primary p-3">
              <CheckboxInput
                data-testid="nav-authoring-partial-starts-checkbox"
                checked={allowPartialStarts}
                onChange={(e) => setAllowPartialStarts(e.target.checked)}
              />
              <span className="min-w-0 space-y-0.5">
                <span className="block font-medium text-text-primary">
                  {t('nav.authoring.allowPartialStarts')}
                </span>
                <span className="block text-[11px] text-text-muted">
                  {t('nav.authoring.allowPartialStartsHint')}
                </span>
              </span>
            </label>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-testid="nav-authoring-export-btn"
                disabled={busy}
                onClick={() => void handleExport()}
                className={settingsPrimaryButtonClass}
              >
                {busy ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <FileArchive className="h-4 w-4" aria-hidden="true" />
                )}
                <span>{t('nav.authoring.exportPackBtn')}</span>
              </button>
              <button
                type="button"
                disabled={busy || !project}
                onClick={() => void handleExportSanitizedProject()}
                className={settingsSecondaryButtonClass}
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t('nav.authoring.exportSanitizedProjectBtn')}</span>
              </button>
            </div>

            {exportResult && exportResult.ok && (
              <div
                role="status"
                data-testid="nav-authoring-export-result"
                className="rounded-2xl border border-emerald-500/30 bg-emerald-500/12 p-3.5 space-y-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 text-emerald-600 dark:text-emerald-400">
                  <span className="inline-flex items-center gap-1.5 font-semibold">
                    <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                    <span>{t('nav.authoring.exportReadyTitle')}</span>
                  </span>
                  <span className="font-mono text-[11px]">
                    {(exportResult.byteLength / 1024).toFixed(1)} KiB
                  </span>
                </div>
                <div className="font-mono text-[11px] text-text-primary break-all">
                  {exportResult.outputZipPath}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    data-testid="nav-authoring-install-exported-btn"
                    disabled={busy}
                    onClick={() => void handleInstallExported()}
                    className={settingsPrimaryButtonClass}
                  >
                    <Download className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t('nav.authoring.installExportedNow')}</span>
                  </button>
                  {onPublishExportedPack && (
                    <button
                      type="button"
                      onClick={() => onPublishExportedPack(exportResult)}
                      className={settingsSecondaryButtonClass}
                    >
                      <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{t('nav.authoring.publishExportedToPlaza')}</span>
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </ModalBody>

      <ModalFooter className="justify-between">
        <button
          type="button"
          className={settingsSecondaryButtonClass}
          onClick={() => {
            const idx = WIZARD_STEPS.indexOf(step);
            if (idx > 0) setStep(WIZARD_STEPS[idx - 1]);
            else onClose();
          }}
        >
          {step === 'seed' ? t('skill.cancel') : t('nav.authoring.prevStep')}
        </button>
        <div className="flex items-center gap-2">
          {step !== 'export' ? (
            <button
              type="button"
              data-testid="nav-authoring-next-step-btn"
              className={settingsPrimaryButtonClass}
              onClick={() => {
                const idx = WIZARD_STEPS.indexOf(step);
                if (idx < WIZARD_STEPS.length - 1) setStep(WIZARD_STEPS[idx + 1]);
              }}
            >
              {t('nav.authoring.nextStep')}
            </button>
          ) : (
            <button type="button" className={settingsSecondaryButtonClass} onClick={onClose}>
              {t('catalog.done')}
            </button>
          )}
        </div>
      </ModalFooter>
    </ModalDialog>
  );
}
