import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import {
  AlertTriangle,
  Blocks,
  ChevronDown,
  ChevronRight,
  GitBranch,
  Globe,
  Loader2,
  MoreHorizontal,
  RefreshCw,
  Share2,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Upload,
} from 'lucide-react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import {
  CheckboxInput,
  SwitchButton,
  formButtonClass,
  formInputClass,
  primaryButtonClass,
} from '@/components/FormControls';
import { ConfigSubpage } from '../ConfigSubpage';
import { getSharedAiRuntime, refreshSharedExternalSkills } from '../ai/aiHostBridge';
import {
  EXTERNAL_SKILL_ALLOWED_EFFECTS,
  isForbiddenExternalSkillTool,
} from '../ai/skillCatalog';
import {
  ugcApplyExternalSkillUpdate,
  ugcCheckGitHubSkillUpdate,
  ugcFetchGitHubSkills,
  ugcInspectGitHubRepo,
  ugcInstallExternalSkill,
  ugcListExternalSkills,
  ugcSetExternalSkillEnabled,
  ugcUninstallExternalSkill,
} from './ugcBridge';
import { UgcPlazaModal } from './UgcPlazaModal';
import type {
  ExternalSkillDetail,
  ExternalSkillPackageInput,
  ExternalSkillSourceMetaInput,
  GitHubRepoInspectResult,
  GitHubRepoRef,
  SkillUpdateCheckResult,
} from './types';

/** Maps internal English AI tool IDs to existing player-friendly localized labels in `aiTools.ts`. */
export const AI_TOOL_FRIENDLY_LABEL_KEYS: Readonly<Record<string, string>> = {
  'memory.read': 'ai.tools.acct.memoryReadLabel',
  'memory.propose': 'ai.tools.acct.memoryProposeLabel',
  'constraints.resolve': 'ai.tools.acct.constraintsLabel',
  'account.coverage': 'ai.tools.acct.coverageLabel',
  'roster.search': 'ai.tools.acct.rosterLabel',
  'inventory.items': 'ai.tools.acct.inventoryLabel',
  'equipment.search': 'ai.tools.acct.equipLabel',
  'boards.inspect': 'ai.tools.acct.boardsLabel',
  'scan.propose': 'ai.tools.acct.scanProposeLabel',
  'web.search': 'ai.tools.web.searchLabel',
  'web.read': 'ai.tools.web.readLabel',
  'web.find': 'ai.tools.web.findLabel',
  'web.browser': 'ai.tools.web.browserLabel',
  'route.capabilities': 'ai.tools.daily.routeCapLabel',
  'task.preview': 'ai.tools.daily.taskPreviewLabel',
  'runs.review': 'ai.tools.daily.runsReviewLabel',
  'boards.compare': 'ai.tools.battle.boardsCompareLabel',
  'battle.validate': 'ai.tools.battle.validateLabel',
  'battle.simulate': 'ai.tools.battle.simulateLabel',
  'battle.explain': 'ai.tools.battle.explainLabel',
  'battle.traceDiff': 'ai.tools.rec.traceDiffLabel',
  'game.capture': 'ai.tools.rec.captureToolLabel',
  'game.click': 'ai.tools.rec.clickToolLabel',
  'calendar.search': 'ai.tools.plan.calendarLabel',
  'sources.search': 'ai.tools.plan.sourcesLabel',
  'quest.inspect': 'ai.tools.plan.questInspectLabel',
  'growth.cost': 'ai.tools.plan.growthCostLabel',
  'inventory.allocate': 'ai.tools.plan.invAllocLabel',
  'plans.conflicts': 'ai.tools.plan.conflictsLabel',
  'events.exchange': 'ai.tools.plan.exchangeLabel',
  'materials.sources': 'ai.tools.plan.matSourcesLabel',
  'farm.optimize': 'ai.tools.plan.farmOptimizeLabel',
  'farm.compare': 'ai.tools.plan.farmCompareLabel',
  'plans.list': 'ai.tools.plan.plansListLabel',
  'plans.read': 'ai.tools.plan.plansReadLabel',
  'plans.draft': 'ai.tools.plan.plansDraftLabel',
  'reminders.preview': 'ai.tools.plan.remindersPreviewLabel',
  'plans.recalculate': 'ai.tools.plan.recalcLabel',
  'schedule.list': 'ai.tools.plan.schedListLabel',
  'schedule.upsert': 'ai.tools.plan.schedUpsertLabel',
  'schedule.toggle': 'ai.tools.plan.schedToggleLabel',
  'schedule.delete': 'ai.tools.plan.schedDeleteLabel',
  'catalog.resolve': 'ai.tools.gen.resolveLabel',
  'catalog.effects': 'ai.tools.gen.effectsLabel',
  'guide.extract': 'ai.tools.gen.guideExtractLabel',
  'teams.search': 'ai.tools.gen.teamsSearchLabel',
  'teams.get': 'ai.tools.gen.teamsGetLabel',
  'teams.match': 'ai.tools.gen.teamsMatchLabel',
  'teams.substitute': 'ai.tools.gen.substituteLabel',
  'support.derive': 'ai.tools.gen.supportDeriveLabel',
  'battle.draft': 'ai.tools.gen.draftLabel',
  'battle.patch': 'ai.tools.gen.patchLabel',
  'battle.optimize': 'ai.tools.gen.optimizeLabel',
  'growth.breakpoint': 'ai.tools.gen.breakpointLabel',
  'wiki.traits': 'ai.tools.wiki.traitsLabel',
  'wiki.filter': 'ai.tools.wiki.filterLabel',
  'skills.find': 'ai.tools.extra.skillsFindLabel',
  'skills.open': 'ai.tools.extra.skillsOpenLabel',
  'user.ask': 'ai.tools.extra.userAskLabel',
  'permission.request': 'ai.tools.extra.permissionRequestLabel',
  'battle.rankCardOrders': 'ai.tools.extra.rankCardOrdersLabel',
  'battle.stressTest': 'ai.tools.extra.stressTestLabel',
  'battle.synthesizeGuard': 'ai.tools.extra.synthesizeGuardLabel',
  'recovery.recordEvent': 'ai.tools.extra.recoveryRecordLabel',
  'nav.seed': 'ai.tools.extra.navAuthoringLabel',
  'nav.inspectProjectFrame': 'ai.tools.extra.navAuthoringLabel',
  'nav.captureSessionFrame': 'ai.tools.extra.navAuthoringLabel',
  'nav.bind': 'ai.tools.extra.navAuthoringLabel',
  'nav.replay': 'ai.tools.extra.navAuthoringLabel',
  'nav.export': 'ai.tools.extra.navAuthoringLabel',
};

export function getFriendlyAiToolLabel(toolKey: string, t: TFunction): string {
  const i18nKey = AI_TOOL_FRIENDLY_LABEL_KEYS[toolKey];
  if (!i18nKey) return toolKey;
  return t(i18nKey, { defaultValue: toolKey });
}

interface PendingSkillAudit {
  mode: 'install' | 'update';
  qualifiedId: string;
  pkg: ExternalSkillPackageInput;
  sourceMeta?: ExternalSkillSourceMetaInput;
  unsupportedTools: string[];
  updateCheck?: SkillUpdateCheckResult;
}

export function ExternalSkillsPanel({ onClose }: { onClose?: () => void }) {
  const { t } = useTranslation('fgaa');
  const runtime = getSharedAiRuntime();
  const builtinSkills = runtime.orchestrator.catalog.listBuiltinPackages();

  const [externalSkills, setExternalSkills] = useState<ExternalSkillDetail[]>([]);
  const [loading, setLoading] = useState(false);
  const [checkingAll, setCheckingAll] = useState(false);
  const [checkingId, setCheckingId] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [uninstallingId, setUninstallingId] = useState<string | null>(null);
  const [pendingUninstall, setPendingUninstall] = useState<{
    qualifiedId: string;
    title: string;
  } | null>(null);
  const [updateMap, setUpdateMap] = useState<Record<string, SkillUpdateCheckResult>>({});
  const [notice, setNotice] = useState<{ text: string; isError: boolean } | null>(null);

  // Repo install modal state
  const [showRepoModal, setShowRepoModal] = useState(false);
  const [repoUrl, setRepoUrl] = useState('');
  const [repoDiscussionUrl, setRepoDiscussionUrl] = useState<string | null>(null);
  const [repoInspecting, setRepoInspecting] = useState(false);
  const [repoInspect, setRepoInspect] = useState<GitHubRepoInspectResult | null>(null);
  const [selectedSubpaths, setSelectedSubpaths] = useState<string[]>([]);
  const [repoFetching, setRepoFetching] = useState(false);

  // Plaza modal & progressive-disclosure UI state
  const [plazaTab, setPlazaTab] = useState<'browse' | 'publish' | null>(null);
  const [builtinExpanded, setBuiltinExpanded] = useState(false);
  const [moreInstallOpen, setMoreInstallOpen] = useState(false);
  const moreInstallRef = useRef<HTMLDivElement | null>(null);

  // Permission audit modal & multi-skill sequential audit queue state
  const [audit, setAudit] = useState<PendingSkillAudit | null>(null);
  const [auditQueue, setAuditQueue] = useState<PendingSkillAudit[]>([]);
  const [auditBatchTotal, setAuditBatchTotal] = useState(1);
  const [approvedTools, setApprovedTools] = useState<string[]>([]);
  const [approvedEffects, setApprovedEffects] = useState<string[]>([]);
  const [enableAfterInstall, setEnableAfterInstall] = useState(true);
  const [confirmExpansion, setConfirmExpansion] = useState(false);
  const [auditSubmitting, setAuditSubmitting] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const reloadExternal = async () => {
    setLoading(true);
    try {
      const list = await ugcListExternalSkills();
      setExternalSkills(list);
      await refreshSharedExternalSkills();
    } catch (err) {
      setNotice({ text: err instanceof Error ? err.message : String(err), isError: true });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void reloadExternal();
  }, []);

  useEffect(() => {
    if (!moreInstallOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (moreInstallRef.current && !moreInstallRef.current.contains(event.target as Node)) {
        setMoreInstallOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setMoreInstallOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [moreInstallOpen]);

  const openAuditModal = (
    next: PendingSkillAudit,
    options?: { remainingQueue?: PendingSkillAudit[]; preserveQueue?: boolean },
  ) => {
    const unsupportedSet = new Set(next.unsupportedTools);
    const safeTools = (next.pkg.manifest.tools ?? []).filter(
      (tool) => !unsupportedSet.has(tool) && !isForbiddenExternalSkillTool(tool),
    );
    const safeEffects = (next.pkg.manifest.effects ?? []).filter((ef) =>
      EXTERNAL_SKILL_ALLOWED_EFFECTS.has(ef),
    );
    setAudit(next);
    if (!options?.preserveQueue) {
      const remaining = options?.remainingQueue ?? [];
      setAuditQueue(remaining);
      setAuditBatchTotal(1 + remaining.length);
    }
    setApprovedTools(safeTools);
    setApprovedEffects(safeEffects);
    setEnableAfterInstall(true);
    setConfirmExpansion(false);
  };

  const advanceAuditQueue = () => {
    if (auditQueue.length > 0) {
      const [nextItem, ...rest] = auditQueue;
      setAuditQueue(rest);
      openAuditModal(nextItem, { preserveQueue: true });
    } else {
      setAudit(null);
      setAuditBatchTotal(1);
    }
  };

  const handleToggleEnabled = async (qualifiedId: string, enabled: boolean) => {
    if (togglingId) return;
    setTogglingId(qualifiedId);
    setNotice(null);
    try {
      await ugcSetExternalSkillEnabled({ qualifiedId, enabled });
      await reloadExternal();
    } catch (err) {
      setNotice({ text: err instanceof Error ? err.message : String(err), isError: true });
    } finally {
      setTogglingId(null);
    }
  };

  const handleUninstall = async (qualifiedId: string) => {
    if (uninstallingId) return;
    setUninstallingId(qualifiedId);
    setNotice(null);
    try {
      await ugcUninstallExternalSkill({ qualifiedId });
      setUpdateMap((prev) => {
        const next = { ...prev };
        delete next[qualifiedId];
        return next;
      });
      await reloadExternal();
      setNotice({ text: t('ugc.skills.uninstalledNotice', { id: qualifiedId }), isError: false });
      setPendingUninstall(null);
    } catch (err) {
      setNotice({ text: err instanceof Error ? err.message : String(err), isError: true });
    } finally {
      setUninstallingId(null);
    }
  };

  const handleCheckSingleUpdate = async (qualifiedId: string) => {
    setCheckingId(qualifiedId);
    setNotice(null);
    try {
      const results = await ugcCheckGitHubSkillUpdate({ qualifiedIds: [qualifiedId] });
      const res = results[0];
      if (res) {
        setUpdateMap((prev) => ({ ...prev, [qualifiedId]: res }));
        if (res.status === 'update_available' && res.preview) {
          openAuditModal({
            mode: 'update',
            qualifiedId,
            pkg: res.preview.newPackage,
            unsupportedTools: res.preview.unsupportedTools,
            updateCheck: res,
          });
        } else if (res.status === 'up_to_date') {
          setNotice({ text: t('ugc.skills.upToDateNotice', { id: qualifiedId }), isError: false });
        } else if (res.errorMessage) {
          setNotice({ text: res.errorMessage, isError: true });
        }
      }
    } catch (err) {
      setNotice({ text: err instanceof Error ? err.message : String(err), isError: true });
    } finally {
      setCheckingId(null);
    }
  };

  const handleCheckAllUpdates = async () => {
    const repoSkillIds = externalSkills
      .filter((s) => s.record.sourceKind === 'github_repo')
      .map((s) => s.record.qualifiedId);
    if (repoSkillIds.length === 0) {
      setNotice({ text: t('ugc.skills.noRepoTrackedNotice'), isError: false });
      return;
    }
    setCheckingAll(true);
    setNotice(null);
    try {
      const results = await ugcCheckGitHubSkillUpdate({ qualifiedIds: repoSkillIds });
      const nextMap: Record<string, SkillUpdateCheckResult> = { ...updateMap };
      let availableCount = 0;
      for (const r of results) {
        nextMap[r.qualifiedId] = r;
        if (r.hasUpdate) availableCount += 1;
      }
      setUpdateMap(nextMap);
      setNotice({
        text:
          availableCount > 0
            ? t('ugc.skills.updatesFoundNotice', { count: availableCount })
            : t('ugc.skills.allUpToDateNotice'),
        isError: false,
      });
    } catch (err) {
      setNotice({ text: err instanceof Error ? err.message : String(err), isError: true });
    } finally {
      setCheckingAll(false);
    }
  };

  const handleInspectRepo = async (overrideUrl?: string) => {
    const targetUrl = (overrideUrl ?? repoUrl).trim();
    if (!targetUrl) return;
    setRepoInspecting(true);
    setRepoInspect(null);
    setNotice(null);
    try {
      const res = await ugcInspectGitHubRepo({ url: targetUrl, expectedKind: 'ai_skill' });
      setRepoInspect(res);
      setSelectedSubpaths(res.skillItems.filter((s) => s.valid).map((s) => s.subpath));
    } catch (err) {
      setNotice({ text: err instanceof Error ? err.message : String(err), isError: true });
    } finally {
      setRepoInspecting(false);
    }
  };

  const handleFetchSelectedRepoSkills = async () => {
    if (!repoInspect || selectedSubpaths.length === 0) return;
    setRepoFetching(true);
    setNotice(null);
    try {
      const fetched = await ugcFetchGitHubSkills({
        repoRef: repoInspect.repoRef,
        selectedSubpaths,
      });
      const validSkills = fetched.filter((f) => f.validation.valid);
      const invalidSkills = fetched.filter((f) => !f.validation.valid);
      if (validSkills.length === 0) {
        const errors = fetched.flatMap((f) => f.validation.errors).join('; ');
        setNotice({ text: errors || t('ugc.skills.validationFailed'), isError: true });
        return;
      }
      if (invalidSkills.length > 0) {
        setNotice({
          text: t('ugc.skills.skippedInvalidNotice', {
            invalidCount: invalidSkills.length,
            validCount: validSkills.length,
          }),
          isError: false,
        });
      }
      const checkedAt = new Date().toISOString();
      const audits: PendingSkillAudit[] = validSkills.map((item) => ({
        mode: 'install',
        qualifiedId: item.qualifiedId,
        pkg: item.pkg,
        unsupportedTools: item.validation.unsupportedTools,
        sourceMeta: {
          sourceKind: 'github_repo',
          namespace: item.repoRef.owner.toLowerCase(),
          originUrl: repoDiscussionUrl ?? item.repoRef.canonicalUrl,
          repoTracking: {
            repoRef: item.repoRef,
            discussionUrl: repoDiscussionUrl,
            lastCommitSha: item.commitSha,
            lastTreeSha: item.treeSha,
            subtreeFingerprint: item.subtreeFingerprint,
            etag: item.etag,
            lastCheckedAt: checkedAt,
          },
        },
      }));
      setShowRepoModal(false);
      const [firstAudit, ...restAudits] = audits;
      openAuditModal(firstAudit, { remainingQueue: restAudits });
    } catch (err) {
      setNotice({ text: err instanceof Error ? err.message : String(err), isError: true });
    } finally {
      setRepoFetching(false);
    }
  };

  const handleLocalFileImport = async (file: File) => {
    setNotice(null);
    try {
      if (file.size > 512 * 1024) throw new Error(t('ugc.skills.fileTooLarge'));
      const raw = JSON.parse(await file.text()) as ExternalSkillPackageInput;
      if (!raw || !raw.manifest || typeof raw.instructions !== 'string') {
        throw new Error(t('ugc.skills.invalidSkillJson'));
      }
      const qualifiedId = `ext.local.${raw.manifest.id}`;
      openAuditModal({
        mode: 'install',
        qualifiedId,
        pkg: raw,
        unsupportedTools: [],
        sourceMeta: {
          sourceKind: 'local_import',
          namespace: 'local',
          originUrl: null,
          repoTracking: null,
        },
      });
    } catch (err) {
      setNotice({ text: err instanceof Error ? err.message : String(err), isError: true });
    }
  };

  const handleConfirmAudit = async () => {
    if (!audit || auditSubmitting) return;
    const requiresExpansionConfirm =
      audit.mode === 'update' && Boolean(audit.updateCheck?.requiresPermissionReapproval);
    if (requiresExpansionConfirm && !confirmExpansion) return;

    setAuditSubmitting(true);
    setNotice(null);
    try {
      if (audit.mode === 'install') {
        await ugcInstallExternalSkill({
          pkg: audit.pkg,
          sourceMeta: audit.sourceMeta ?? {
            sourceKind: 'local_import',
            namespace: 'local',
            originUrl: null,
            repoTracking: null,
          },
          approvedTools,
          approvedEffects,
          enableAfterInstall,
        });
        setNotice({ text: t('ugc.skills.installedNotice', { id: audit.qualifiedId }), isError: false });
      } else {
        await ugcApplyExternalSkillUpdate({
          qualifiedId: audit.qualifiedId,
          approvedTools,
          approvedEffects,
          confirmPrivilegeExpansion: requiresExpansionConfirm ? confirmExpansion : true,
        });
        setUpdateMap((prev) => {
          const next = { ...prev };
          delete next[audit.qualifiedId];
          return next;
        });
        setNotice({ text: t('ugc.skills.updatedNotice', { id: audit.qualifiedId }), isError: false });
      }
      await reloadExternal();
      advanceAuditQueue();
    } catch (err) {
      setNotice({ text: err instanceof Error ? err.message : String(err), isError: true });
    } finally {
      setAuditSubmitting(false);
    }
  };

  const repoTrackedCount = externalSkills.filter(
    (s) => s.record.sourceKind === 'github_repo',
  ).length;

  return (
    <div className="flex-1 min-h-0 overflow-y-auto p-4 sm:p-6">
      <div className="mx-auto max-w-4xl space-y-5">
        {/* Header & actions */}
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-base font-semibold text-text-primary">{t('ugc.skills.title')}</h2>
              <p className="text-xs text-text-secondary">
                {t('ugc.skills.summaryLine', {
                  builtin: builtinSkills.length,
                  external: externalSkills.length,
                  enabled: externalSkills.filter((s) => s.record.enabled).length,
                })}
              </p>
            </div>
            {onClose && (
              <button type="button" onClick={onClose} className={formButtonClass}>
                {t('ugc.skills.backToChat')}
              </button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="external-skills-plaza-btn"
              onClick={() => setPlazaTab('browse')}
              className={`${primaryButtonClass} min-h-[40px] sm:min-h-0 justify-center`}
            >
              <Globe size={14} className="shrink-0" />
              <span className="truncate">{t('ugc.skills.openPlaza')}</span>
            </button>

            <div ref={moreInstallRef} className="relative">
              <button
                type="button"
                data-testid="external-skills-more-install-btn"
                aria-haspopup="menu"
                aria-expanded={moreInstallOpen}
                onClick={() => setMoreInstallOpen((prev) => !prev)}
                className={`${formButtonClass} min-h-[40px] sm:min-h-0 justify-center`}
              >
                <MoreHorizontal size={14} className="shrink-0" />
                <span>{t('ugc.skills.moreInstallMethods')}</span>
                <ChevronDown size={13} className="shrink-0 text-text-muted" />
              </button>
              {moreInstallOpen && (
                <div
                  role="menu"
                  data-testid="external-skills-more-install-menu"
                  className="mxu-overlay-surface absolute left-0 top-full z-30 mt-1.5 w-60 rounded-xl border border-border bg-bg-secondary p-1.5 shadow-lg space-y-0.5 text-xs"
                >
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="external-skills-install-repo-item"
                    onClick={() => {
                      setMoreInstallOpen(false);
                      setRepoUrl('');
                      setRepoDiscussionUrl(null);
                      setRepoInspect(null);
                      setShowRepoModal(true);
                    }}
                    className="flex min-h-[38px] w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-text-primary hover:bg-bg-hover"
                  >
                    <GitBranch size={14} className="shrink-0 text-text-secondary" />
                    <span>{t('ugc.skills.installFromRepo')}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="external-skills-import-local-item"
                    onClick={() => {
                      setMoreInstallOpen(false);
                      fileInputRef.current?.click();
                    }}
                    className="flex min-h-[38px] w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-text-primary hover:bg-bg-hover"
                  >
                    <Upload size={14} className="shrink-0 text-text-secondary" />
                    <span>{t('ugc.skills.importLocal')}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={externalSkills.length === 0}
                    onClick={() => {
                      setMoreInstallOpen(false);
                      setPlazaTab('publish');
                    }}
                    className="flex min-h-[38px] w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-text-primary hover:bg-bg-hover disabled:opacity-45 disabled:cursor-not-allowed"
                  >
                    <Share2 size={14} className="shrink-0 text-text-secondary" />
                    <span>{t('ugc.skills.shareSkill')}</span>
                  </button>
                </div>
              )}
            </div>

            {repoTrackedCount > 0 && (
              <button
                type="button"
                disabled={checkingAll}
                onClick={() => void handleCheckAllUpdates()}
                className={`${formButtonClass} min-h-[40px] sm:min-h-0 justify-center`}
              >
                <RefreshCw size={14} className={checkingAll ? 'animate-spin shrink-0' : 'shrink-0'} />
                <span>{t('ugc.skills.checkAllUpdates')}</span>
              </button>
            )}
          </div>
        </div>

        <input
          ref={fileInputRef}
          type="file"
          accept=".json,.fgaa-skill.json"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file) void handleLocalFileImport(file);
          }}
        />

        {notice && (
          <div
            role={notice.isError ? 'alert' : 'status'}
            className={`rounded-xl border px-3.5 py-2.5 text-xs ${
              notice.isError
                ? 'border-error/30 bg-error/10 text-error'
                : 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
            }`}
          >
            {notice.text}
          </div>
        )}

        {/* External skills section */}
        <section className="space-y-2.5">
          <h3 className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-text-secondary">
            <span>{t('ugc.skills.externalSection')}</span>
            <span className="rounded-full bg-bg-tertiary px-2 py-0.5 text-[11px] font-medium text-text-secondary">
              {externalSkills.length}
            </span>
          </h3>
          {loading ? (
            <div role="status" className="py-6 text-center text-xs text-text-muted">
              <Loader2 size={16} className="mx-auto mb-1 animate-spin text-accent" />
              {t('ugc.skills.loadingExternal')}
            </div>
          ) : externalSkills.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border bg-bg-secondary/50 p-6 text-center text-xs text-text-muted space-y-3">
              <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-xl border border-border bg-bg-secondary text-accent">
                <Blocks size={18} />
              </div>
              <p className="mx-auto max-w-md text-text-secondary">{t('ugc.skills.externalEmpty')}</p>
              <div className="flex flex-wrap items-center justify-center gap-2">
                <button
                  type="button"
                  onClick={() => setPlazaTab('browse')}
                  className={primaryButtonClass}
                >
                  <Globe size={14} />
                  <span>{t('ugc.skills.openPlaza')}</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              {externalSkills.map(({ record, pkg, unsupportedTools }) => {
                const updateState = updateMap[record.qualifiedId];
                const isGitHubRepo = record.sourceKind === 'github_repo';
                return (
                  <div
                    key={record.qualifiedId}
                    className="rounded-xl border border-border bg-bg-secondary p-3.5 space-y-2 text-xs"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-semibold text-sm text-text-primary">
                            {record.title}
                          </span>
                          <span className="rounded-full border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">
                            {t('ugc.skills.externalBadge')}
                          </span>
                          <span className="rounded bg-bg-tertiary px-1.5 py-0.5 text-[11px] text-text-secondary">
                            v{record.version}
                          </span>
                          <span className="rounded bg-bg-tertiary px-1.5 py-0.5 text-[11px] text-text-secondary">
                            {isGitHubRepo
                              ? t('ugc.skills.repoTracked')
                              : t('ugc.skills.nonRepoNoUpdate')}
                          </span>
                        </div>
                        <p className="text-text-secondary">{pkg.manifest.when}</p>
                        <div className="flex flex-wrap gap-1 pt-0.5">
                          {record.approvedTools.map((tool) => (
                            <span
                              key={tool}
                              title={tool}
                              className="rounded border border-border bg-bg-primary px-1.5 py-0.5 text-[11px] text-text-secondary"
                            >
                              {getFriendlyAiToolLabel(tool, t)}
                            </span>
                          ))}
                        </div>
                        {unsupportedTools.length > 0 && (
                          <div className="text-[11px] text-amber-600 dark:text-amber-300">
                            {t('ugc.skills.unsupportedToolsWarning', {
                              tools: unsupportedTools
                                .map((tool) => getFriendlyAiToolLabel(tool, t))
                                .join('、'),
                            })}
                          </div>
                        )}
                        <details
                          data-testid={`external-skill-tech-${record.qualifiedId}`}
                          className="pt-0.5 text-[11px] text-text-muted"
                        >
                          <summary className="cursor-pointer select-none hover:text-text-primary">
                            {t('ugc.skills.techDetails')}
                          </summary>
                          <div className="mt-1 space-y-0.5 font-mono text-[10px] break-all">
                            <div>
                              {t('ugc.skills.idVersionLabel', {
                                id: record.qualifiedId,
                                version: record.version,
                              })}
                            </div>
                            {record.originUrl && (
                              <div>{t('ugc.skills.sourcePrefix', { url: record.originUrl })}</div>
                            )}
                            {record.approvedTools.length > 0 && (
                              <div>
                                {t('ugc.skills.rawToolsLabel')}: {record.approvedTools.join(', ')}
                              </div>
                            )}
                          </div>
                        </details>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <div className="inline-flex min-h-[40px] sm:min-h-0 items-center gap-1.5">
                          <span className="text-xs text-text-secondary">
                            {record.enabled ? t('ugc.skills.enable') : t('ugc.skills.disable')}
                          </span>
                          <SwitchButton
                            value={record.enabled}
                            disabled={togglingId === record.qualifiedId}
                            aria-label={`${record.enabled ? t('ugc.skills.disable') : t('ugc.skills.enable')} ${record.title}`}
                            onChange={(next) => void handleToggleEnabled(record.qualifiedId, next)}
                          />
                        </div>
                        {/* Strictly show Check Update ONLY for github_repo sourceKind */}
                        {isGitHubRepo && (
                          <button
                            type="button"
                            disabled={checkingId === record.qualifiedId}
                            onClick={() => void handleCheckSingleUpdate(record.qualifiedId)}
                            className={formButtonClass}
                          >
                            <RefreshCw
                              size={13}
                              className={
                                checkingId === record.qualifiedId ? 'animate-spin' : undefined
                              }
                            />
                            <span>{t('ugc.skills.checkUpdate')}</span>
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={uninstallingId === record.qualifiedId}
                          onClick={() =>
                            setPendingUninstall({
                              qualifiedId: record.qualifiedId,
                              title: record.title,
                            })
                          }
                          className="inline-flex min-h-[40px] sm:min-h-0 items-center gap-1 rounded-lg border border-error/30 px-2.5 py-1.5 text-xs text-error hover:bg-error/10 disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                          {uninstallingId === record.qualifiedId ? (
                            <Loader2 size={13} className="animate-spin" />
                          ) : (
                            <Trash2 size={13} />
                          )}
                          <span>{t('ugc.skills.uninstall')}</span>
                        </button>
                      </div>
                    </div>

                    {updateState?.hasUpdate && updateState.preview && (
                      <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 flex flex-wrap items-center justify-between gap-2">
                        <span className="text-amber-700 dark:text-amber-300">
                          {updateState.requiresPermissionReapproval
                            ? t('ugc.skills.newVersionWithExpansion', {
                                version: updateState.preview.newVersion,
                              })
                            : t('ugc.skills.newVersionFound', {
                                version: updateState.preview.newVersion,
                              })}
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            openAuditModal({
                              mode: 'update',
                              qualifiedId: record.qualifiedId,
                              pkg: updateState.preview!.newPackage,
                              unsupportedTools: updateState.preview!.unsupportedTools,
                              updateCheck: updateState,
                            })
                          }
                          className={primaryButtonClass}
                        >
                          {t('ugc.skills.reviewAndUpdate')}
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Built-in skills section (read-only, collapsed by default) */}
        <section className="rounded-xl border border-border bg-bg-secondary/50">
          <button
            type="button"
            data-testid="external-skills-builtin-toggle"
            aria-expanded={builtinExpanded}
            onClick={() => setBuiltinExpanded((prev) => !prev)}
            className="flex min-h-[44px] w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left transition-colors hover:bg-bg-hover/60 rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <div className="min-w-0 flex items-center gap-2">
              {builtinExpanded ? (
                <ChevronDown size={15} className="shrink-0 text-text-secondary" />
              ) : (
                <ChevronRight size={15} className="shrink-0 text-text-secondary" />
              )}
              <span className="text-xs font-semibold text-text-primary">
                {t('ugc.skills.builtinSection')}
              </span>
              <span className="rounded-full bg-bg-tertiary px-2 py-0.5 text-[11px] font-medium text-text-secondary">
                {builtinSkills.length}
              </span>
            </div>
            <span className="hidden sm:inline text-[11px] text-text-muted truncate">
              {t('ugc.skills.builtinCollapsedHint')}
            </span>
          </button>
          {builtinExpanded && (
            <div
              data-testid="external-skills-builtin-list"
              className="grid grid-cols-1 sm:grid-cols-2 gap-2 border-t border-border p-3"
            >
              {builtinSkills.map((skill) => (
                <div
                  key={skill.id}
                  className="rounded-xl border border-border bg-bg-primary/70 p-3 space-y-1 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-text-primary">{skill.title}</span>
                    <span className="font-mono text-[11px] text-text-muted">v{skill.version}</span>
                  </div>
                  <p className="text-text-secondary line-clamp-2">{skill.when}</p>
                  <div className="flex flex-wrap gap-1 pt-0.5">
                    {skill.tools.slice(0, 5).map((tool) => (
                      <span
                        key={tool}
                        title={tool}
                        className="rounded bg-bg-tertiary px-1.5 py-0.5 text-[11px] text-text-secondary"
                      >
                        {getFriendlyAiToolLabel(tool, t)}
                      </span>
                    ))}
                    {skill.tools.length > 5 && (
                      <span className="text-[11px] text-text-muted">+{skill.tools.length - 5}</span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      {/* GitHub Repo Skill Install Modal */}
      {showRepoModal && (
        <ConfigSubpage
          title={t('ugc.skills.installFromRepo')}
          onClose={() => setShowRepoModal(false)}
          footer={
            <>
              <button
                type="button"
                className={formButtonClass}
                onClick={() => setShowRepoModal(false)}
              >
                {t('skill.cancel')}
              </button>
              <button
                type="button"
                disabled={!repoInspect || selectedSubpaths.length === 0 || repoFetching}
                onClick={() => void handleFetchSelectedRepoSkills()}
                className={primaryButtonClass}
              >
                {repoFetching && <Loader2 size={14} className="animate-spin" />}
                <span>{t('ugc.skills.nextAudit')}</span>
              </button>
            </>
          }
        >
          <div className="p-4 max-w-2xl mx-auto space-y-3 text-xs">
            <div className="flex min-w-0 flex-wrap gap-2">
              <input
                type="url"
                aria-label={t('ugc.skills.installFromRepo')}
                value={repoUrl}
                onChange={(e) => setRepoUrl(e.target.value)}
                placeholder={t('ugc.skills.repoUrlPlaceholder')}
                className={`${formInputClass} min-w-0 flex-1 rounded-lg bg-bg-primary py-2 text-xs`}
              />
              <button
                type="button"
                disabled={!repoUrl.trim() || repoInspecting}
                onClick={() => void handleInspectRepo()}
                className={formButtonClass}
              >
                {repoInspecting && <Loader2 size={13} className="animate-spin text-accent" />}
                <span>{t('ugc.collections.inspectRepo')}</span>
              </button>
            </div>
            {repoInspect && (
              <div className="space-y-2">
                <div className="text-text-secondary">
                  {t('ugc.skills.detectedRepoSummary', {
                    kind: repoInspect.detectedKind,
                    count: repoInspect.skillItems.length,
                  })}
                </div>
                {repoInspect.skillItems.map((item) => (
                  <label
                    key={item.subpath || item.qualifiedId}
                    className={`flex items-start gap-2 rounded-lg border p-2.5 ${
                      item.valid
                        ? 'border-border bg-bg-secondary'
                        : 'border-error/30 bg-error/5 opacity-75'
                    }`}
                  >
                    <CheckboxInput
                      disabled={!item.valid}
                      checked={selectedSubpaths.includes(item.subpath)}
                      onChange={(e) =>
                        setSelectedSubpaths((prev) =>
                          e.target.checked
                            ? [...prev, item.subpath]
                            : prev.filter((p) => p !== item.subpath),
                        )
                      }
                    />
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="font-medium text-text-primary">
                        {item.title}{' '}
                        <span className="font-mono text-[11px] text-text-muted">
                          {item.qualifiedId} v{item.version}
                        </span>
                      </div>
                      <div className="text-text-secondary">{item.when}</div>
                      {!item.valid && (
                        <div className="text-error">
                          {t('ugc.skills.validationFailedPrefix', {
                            errors: item.validationErrors.join('; '),
                          })}
                        </div>
                      )}
                    </div>
                  </label>
                ))}
              </div>
            )}
          </div>
        </ConfigSubpage>
      )}

      {/* Permission Audit & Privilege-Expansion Re-approval Modal */}
      {audit && (
        <ConfigSubpage
          title={
            auditBatchTotal > 1
              ? `${t('ugc.skills.auditTitle')} (${auditBatchTotal - auditQueue.length}/${auditBatchTotal})`
              : t('ugc.skills.auditTitle')
          }
          onClose={advanceAuditQueue}
          footer={
            <>
              <button type="button" className={formButtonClass} onClick={advanceAuditQueue}>
                {auditQueue.length > 0 ? t('ugc.skills.skipToNext') : t('skill.cancel')}
              </button>
              <button
                type="button"
                disabled={
                  auditSubmitting ||
                  (audit.mode === 'update' &&
                    Boolean(audit.updateCheck?.requiresPermissionReapproval) &&
                    !confirmExpansion)
                }
                onClick={() => void handleConfirmAudit()}
                className={primaryButtonClass}
              >
                {auditSubmitting && <Loader2 size={14} className="animate-spin" />}
                <span>
                  {audit.mode === 'install'
                    ? t('ugc.skills.auditConfirmInstall')
                    : t('ugc.skills.auditConfirmUpdate')}
                </span>
              </button>
            </>
          }
        >
          <div className="p-4 max-w-2xl mx-auto space-y-3.5 text-xs">
            <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-amber-800 dark:text-amber-200 flex items-start gap-2">
              <ShieldAlert size={16} className="shrink-0 mt-0.5" />
              <span>{t('ugc.skills.auditRiskNotice')}</span>
            </div>

            <div className="rounded-xl border border-border bg-bg-secondary p-3 space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-sm text-text-primary">
                  {audit.pkg.manifest.title}
                </span>
                <span className="rounded bg-bg-tertiary px-1.5 py-0.5 font-mono text-[11px] text-text-secondary">
                  v{audit.pkg.manifest.version}
                </span>
              </div>
              <p className="text-text-secondary">{audit.pkg.manifest.when}</p>
            </div>

            {audit.mode === 'update' && audit.updateCheck?.preview && (
              <div className="rounded-xl border border-border bg-bg-secondary p-3 space-y-2">
                <div className="font-medium text-text-primary">
                  {t('ugc.skills.versionChange', {
                    oldVersion: audit.updateCheck.preview.oldVersion,
                    newVersion: audit.updateCheck.preview.newVersion,
                  })}
                </div>
                {audit.updateCheck.requiresPermissionReapproval && (
                  <div
                    role="alert"
                    className="rounded-lg border border-error/30 bg-error/10 p-2.5 text-error space-y-1.5"
                  >
                    <div className="font-semibold inline-flex items-center gap-1">
                      <AlertTriangle size={13} />
                      <span>{t('ugc.skills.auditPrivilegeExpansionTitle')}</span>
                    </div>
                    {audit.updateCheck.preview.addedTools.length > 0 && (
                      <div>
                        {t('ugc.skills.addedTools', {
                          tools: audit.updateCheck.preview.addedTools
                            .map((tool) => getFriendlyAiToolLabel(tool, t))
                            .join('、'),
                        })}
                      </div>
                    )}
                    {audit.updateCheck.preview.addedEffects.length > 0 && (
                      <div>
                        {t('ugc.skills.addedEffects', {
                          effects: audit.updateCheck.preview.addedEffects.join(', '),
                        })}
                      </div>
                    )}
                    <label className="flex items-center gap-2 pt-1 font-medium">
                      <CheckboxInput
                        checked={confirmExpansion}
                        onChange={(e) => setConfirmExpansion(e.target.checked)}
                      />
                      <span>{t('ugc.skills.auditPrivilegeExpansionConfirm')}</span>
                    </label>
                  </div>
                )}
                {audit.updateCheck.preview.instructionsDiff && (
                  <details className="rounded-lg border border-border bg-bg-primary px-2.5 py-1.5">
                    <summary className="cursor-pointer select-none text-[11px] font-medium text-text-secondary hover:text-text-primary">
                      {t('ugc.skills.techDetails')}
                    </summary>
                    <pre className="mt-1.5 max-h-40 overflow-auto font-mono text-[11px] whitespace-pre-wrap">
                      {audit.updateCheck.preview.instructionsDiff}
                    </pre>
                  </details>
                )}
              </div>
            )}

            <div className="space-y-1.5">
              <div className="font-medium text-text-primary">
                {t('ugc.skills.approvedToolsLabel')}
              </div>
              <div className="flex flex-wrap gap-2">
                {audit.pkg.manifest.tools.map((tool) => {
                  const blocked =
                    audit.unsupportedTools.includes(tool) || isForbiddenExternalSkillTool(tool);
                  return (
                    <label
                      key={tool}
                      title={tool}
                      className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 ${
                        blocked
                          ? 'border-error/30 bg-error/5 text-error line-through'
                          : 'border-border bg-bg-secondary text-text-primary'
                      }`}
                    >
                      <CheckboxInput
                        disabled={blocked}
                        checked={!blocked && approvedTools.includes(tool)}
                        onChange={(e) =>
                          setApprovedTools((prev) =>
                            e.target.checked ? [...prev, tool] : prev.filter((x) => x !== tool),
                          )
                        }
                      />
                      <span>{getFriendlyAiToolLabel(tool, t)}</span>
                    </label>
                  );
                })}
              </div>
              {audit.unsupportedTools.length > 0 && (
                <div className="text-amber-600 dark:text-amber-300">
                  {t('ugc.skills.unsupportedToolsWarning', {
                    tools: audit.unsupportedTools
                      .map((tool) => getFriendlyAiToolLabel(tool, t))
                      .join('、'),
                  })}
                </div>
              )}
            </div>

            <details
              data-testid="external-skill-audit-tech-details"
              className="rounded-xl border border-border bg-bg-secondary px-3 py-2 space-y-2"
            >
              <summary className="cursor-pointer select-none font-medium text-text-secondary hover:text-text-primary inline-flex items-center gap-1.5">
                <ShieldCheck size={13} className="text-emerald-500 shrink-0" />
                <span>{t('ugc.skills.auditTechDetails')}</span>
              </summary>
              <div className="mt-2 space-y-2 border-t border-border/70 pt-2">
                <div className="font-mono text-[11px] text-text-muted break-all">
                  {t('ugc.skills.idVersionLabel', {
                    id: audit.qualifiedId,
                    version: audit.pkg.manifest.version,
                  })}
                </div>
                {audit.pkg.manifest.tools.length > 0 && (
                  <div className="font-mono text-[11px] text-text-muted break-all">
                    {t('ugc.skills.rawToolsLabel')}: {audit.pkg.manifest.tools.join(', ')}
                  </div>
                )}
                <div className="space-y-1">
                  <div className="text-[11px] font-medium text-text-secondary">
                    {t('ugc.skills.instructionsPreview')}
                  </div>
                  <pre className="max-h-48 overflow-auto rounded-lg border border-border bg-bg-primary p-2.5 font-mono text-[11px] whitespace-pre-wrap">
                    {audit.pkg.instructions}
                  </pre>
                </div>
              </div>
            </details>

            {audit.mode === 'install' && (
              <label className="inline-flex items-center gap-2">
                <CheckboxInput
                  checked={enableAfterInstall}
                  onChange={(e) => setEnableAfterInstall(e.target.checked)}
                />
                <span>{t('ugc.skills.enableAfterInstall')}</span>
              </label>
            )}
          </div>
        </ConfigSubpage>
      )}

      {/* Skill Community Plaza Modal */}
      {plazaTab && (
        <UgcPlazaModal
          kind="skill"
          initialTab={plazaTab}
          onClose={() => setPlazaTab(null)}
          onImportDiscussionSkill={(pkg, originUrl, authorLogin) => {
            const ns = authorLogin.toLowerCase().replace(/[^a-z0-9_-]/g, '_') || 'community';
            openAuditModal({
              mode: 'install',
              qualifiedId: `ext.${ns}.${pkg.manifest.id}`,
              pkg,
              unsupportedTools: [],
              sourceMeta: {
                sourceKind: 'discussion',
                namespace: ns,
                originUrl,
                repoTracking: null,
              },
            });
          }}
          onInspectSkillRepo={(repoRef: GitHubRepoRef, discussionUrl: string) => {
            setRepoUrl(repoRef.canonicalUrl);
            setRepoDiscussionUrl(discussionUrl);
            setShowRepoModal(true);
            void handleInspectRepo(repoRef.canonicalUrl);
          }}
        />
      )}
      {/* Uninstall External Skill Confirmation */}
      <ConfirmDialog
        open={Boolean(pendingUninstall)}
        destructive
        title={t('ugc.skills.uninstallConfirmTitle')}
        message={t('ugc.skills.uninstallConfirmDesc', {
          name: pendingUninstall?.title ?? '',
        })}
        confirmText={t('ugc.skills.uninstall')}
        cancelText={t('skill.cancel')}
        confirmDisabled={Boolean(uninstallingId)}
        onConfirm={() => {
          if (pendingUninstall) {
            void handleUninstall(pendingUninstall.qualifiedId);
          }
        }}
        onCancel={() => {
          if (!uninstallingId) setPendingUninstall(null);
        }}
      />
    </div>
  );
}
