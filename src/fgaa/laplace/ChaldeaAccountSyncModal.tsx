import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  CloudDownload,
  CloudUpload,
  Download,
  FileUp,
  LogIn,
  LogOut,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import { CheckboxInput, formInputClass } from '@/components/FormControls';
import { settingsSelectClass } from '@/components/settings/SettingsPrimitives';
import { ModalDialog, ModalHeader } from '@/components/ui/Modal';
import type {
  PartialScanPatch,
  ProfileAccountSnapshot,
  ReviewConflictItem,
} from '../ai/accountSnapshot';
import {
  chaldeaAccountExportLocalUserdata,
  chaldeaAccountImportLocalUserdata,
  chaldeaAccountListBackups,
  chaldeaAccountLogin,
  chaldeaAccountLogout,
  chaldeaAccountPreviewPatch,
  chaldeaAccountPullBackup,
  chaldeaAccountPushBackup,
  chaldeaAccountStatus,
} from './laplaceWorkerClient';
import type {
  ChaldeaAccountStatus,
  ChaldeaBackupMeta,
  ChaldeaPatchPreview,
  ChaldeaPulledUserDataSummary,
} from './types';

export interface AccountSyncConflictDecision {
  conflict: ReviewConflictItem;
  resolution: 'keep_local' | 'use_chaldea';
}

type SyncTranslateFn = (key: string, params?: Record<string, string | number>) => string;

export function resolveSyncEntityTypeLabel(
  entityType: string | undefined,
  t: SyncTranslateFn,
): string {
  switch (entityType) {
    case 'inventory':
    case 'material':
    case 'materials':
      return t('laplace.account.conflictEntity.inventory');
    case 'servant':
    case 'servants':
      return t('laplace.account.conflictEntity.servant');
    case 'craft_essence':
    case 'ce':
    case 'ces':
      return t('laplace.account.conflictEntity.craftEssence');
    case 'mystic_code':
    case 'mystic_codes':
      return t('laplace.account.conflictEntity.mysticCode');
    case 'class_board':
    case 'grand_board':
    case 'board':
    case 'boards':
      return t('laplace.account.conflictEntity.board');
    default:
      return t('laplace.account.conflictEntity.other');
  }
}

export function formatSyncFieldValue(
  value: unknown,
  field: string | undefined,
  t: SyncTranslateFn,
): string {
  if (value === null || value === undefined) {
    return t('laplace.account.valueUnset');
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value.toLocaleString() : String(value);
  }
  if (typeof value === 'boolean') {
    return value ? t('laplace.upload.yes') : t('laplace.upload.no');
  }
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === null || item === undefined ? '-' : String(item))).join('/');
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (field === 'growth' || 'level' in obj || 'npLevel' in obj || 'skills' in obj) {
      const parts: string[] = [];
      if (typeof obj.level === 'number') {
        parts.push(`Lv.${obj.level}`);
      }
      if (typeof obj.npLevel === 'number') {
        parts.push(t('laplace.account.growthNpShort', { np: obj.npLevel }));
      }
      if (Array.isArray(obj.skills)) {
        const skillsStr = obj.skills
          .map((s) => (s === null || s === undefined ? '-' : String(s)))
          .join('/');
        parts.push(t('laplace.account.growthSkillsPrefix', { skills: skillsStr }));
      }
      if (parts.length > 0) {
        return parts.join(' · ');
      }
    }
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

export interface ConflictDisplayInfo {
  entityTypeLabel: string;
  entityName: string;
  fieldLabel: string;
  localText: string;
  chaldeaText: string;
}

export function resolveConflictDisplayInfo(
  conflict: ReviewConflictItem,
  snapshot: ProfileAccountSnapshot,
  pulled: ChaldeaPulledUserDataSummary | null,
  t: SyncTranslateFn,
): ConflictDisplayInfo {
  const entityTypeLabel = resolveSyncEntityTypeLabel(conflict.entityType, t);
  let entityName = conflict.entityKey;

  if (conflict.entityType === 'inventory') {
    const fromLocal = snapshot.inventory[conflict.entityKey]?.name;
    const fromMapped = pulled?.mappedSnapshot?.inventory.find(
      (i) => i.itemId === conflict.entityKey,
    )?.name;
    const patchInv = (
      pulled?.partialPatch as { inventory?: Array<{ itemId?: string; name?: string }> } | undefined
    )?.inventory;
    const fromPatch = patchInv?.find((i) => i.itemId === conflict.entityKey)?.name;
    entityName =
      fromLocal ||
      fromMapped ||
      fromPatch ||
      t('laplace.account.conflictFallbackItem', { id: conflict.entityKey });
  } else if (conflict.entityType === 'servant') {
    const fromLocal = snapshot.servants[conflict.entityKey]?.name;
    const fromMapped = pulled?.mappedSnapshot?.servants.find(
      (s) => s.instanceId === conflict.entityKey,
    )?.name;
    const patchSvt = (
      pulled?.partialPatch as
        | { servants?: Array<{ instanceId?: string; name?: string }> }
        | undefined
    )?.servants;
    const fromPatch = patchSvt?.find((s) => s.instanceId === conflict.entityKey)?.name;
    entityName =
      fromLocal ||
      fromMapped ||
      fromPatch ||
      t('laplace.account.conflictFallbackServant', { id: conflict.entityKey });
  }

  const fieldLabel =
    conflict.field === 'quantity'
      ? t('laplace.account.conflictField.quantity')
      : conflict.field === 'growth'
        ? t('laplace.account.conflictField.growth')
        : conflict.field;

  return {
    entityTypeLabel,
    entityName,
    fieldLabel,
    localText: formatSyncFieldValue(conflict.previousValue, conflict.field, t),
    chaldeaText: formatSyncFieldValue(conflict.observedValue, conflict.field, t),
  };
}

/**
 * Pure conflict detector matching §4.5: flags any field where FGAA has `manuallyCorrected === true`
 * or a newer Maa scan observation than the pulled Chaldea backup. Never silently overwrites!
 */
export function detectAccountImportConflicts(
  current: ProfileAccountSnapshot,
  pulled: ChaldeaPulledUserDataSummary,
  pulledObservedAt: string,
): ReviewConflictItem[] {
  const conflicts: ReviewConflictItem[] = [];
  let seq = 0;

  const invList =
    pulled.mappedSnapshot?.inventory ??
    (Array.isArray((pulled.partialPatch as { inventory?: unknown } | undefined)?.inventory)
      ? ((pulled.partialPatch as { inventory: Array<{ itemId: string; quantity: number | null }> }).inventory)
      : []);

  for (const item of invList) {
    const existing = current.inventory[item.itemId];
    if (!existing || existing.quantity === item.quantity) continue;
    const isManual = Boolean(existing.meta?.manuallyCorrected);
    const isNewerMaa =
      existing.meta?.source === 'maa_scan' && existing.meta.observedAt > pulledObservedAt;
    if (isManual || isNewerMaa) {
      conflicts.push({
        reviewId: `chaldea_conf_${++seq}`,
        entityType: 'inventory',
        entityKey: item.itemId,
        field: 'quantity',
        reason: 'manual_correction_conflict',
        previousValue: existing.quantity,
        observedValue: item.quantity,
        confidence: 1,
        resolved: false,
      });
    }
  }

  const svtList =
    pulled.mappedSnapshot?.servants ??
    (Array.isArray((pulled.partialPatch as { servants?: unknown } | undefined)?.servants)
      ? ((pulled.partialPatch as { servants: Array<{ instanceId: string; level: number | null; npLevel: number | null; skills: [number | null, number | null, number | null] }> }).servants)
      : []);

  for (const svt of svtList) {
    const existing = current.servants[svt.instanceId];
    if (!existing) continue;
    const diff =
      existing.level !== svt.level ||
      existing.npLevel !== svt.npLevel ||
      JSON.stringify(existing.skills) !== JSON.stringify(svt.skills);
    if (!diff) continue;
    const isManual = Boolean(existing.meta?.manuallyCorrected);
    const isNewerMaa =
      existing.meta?.source === 'maa_scan' && existing.meta.observedAt > pulledObservedAt;
    if (isManual || isNewerMaa) {
      conflicts.push({
        reviewId: `chaldea_conf_${++seq}`,
        entityType: 'servant',
        entityKey: svt.instanceId,
        field: 'growth',
        reason: 'manual_correction_conflict',
        previousValue: { level: existing.level, npLevel: existing.npLevel, skills: existing.skills },
        observedValue: { level: svt.level, npLevel: svt.npLevel, skills: svt.skills },
        confidence: 1,
        resolved: false,
      });
    }
  }

  return conflicts;
}

/**
 * Builds a `PartialScanPatch` (source: `'chaldea_import'`) honoring explicit user conflict choices.
 */
export function buildChaldeaImportPatch(params: {
  pulled: ChaldeaPulledUserDataSummary;
  decisions: Record<string, 'keep_local' | 'use_chaldea'>;
  conflicts: ReviewConflictItem[];
  observedAt?: string;
}): PartialScanPatch {
  const observedAt = params.observedAt ?? new Date().toISOString();
  const skipInventory = new Set<string>();
  const skipServants = new Set<string>();

  for (const c of params.conflicts) {
    const choice = params.decisions[c.reviewId] ?? 'keep_local';
    if (choice === 'keep_local') {
      if (c.entityType === 'inventory') skipInventory.add(c.entityKey);
      if (c.entityType === 'servant') skipServants.add(c.entityKey);
    }
  }

  // If Rust returned a ready PartialScanPatch directly, filter conflicted entries and return!
  const rustPatch = params.pulled.partialPatch as PartialScanPatch | undefined;
  if (rustPatch && !params.pulled.mappedSnapshot) {
    return {
      ...structuredClone(rustPatch),
      source: 'chaldea_import',
      observedAt,
      inventory: (rustPatch.inventory ?? []).filter((i) => !skipInventory.has(i.itemId)),
      servants: (rustPatch.servants ?? []).filter((s) => !skipServants.has(s.instanceId)),
    };
  }

  const mapped = params.pulled.mappedSnapshot ?? {
    inventory: [],
    servants: [],
    craftEssences: [],
    mysticCodes: [],
    classBoards: {},
    grandClassBoards: {},
  };

  const meta = {
    source: 'chaldea_import' as const,
    observedAt,
    confidence: 1,
  };

  return {
    scanBatchId: `chaldea-import-${Date.now()}`,
    observedAt,
    source: 'chaldea_import',
    inventory: mapped.inventory
      .filter((i) => !skipInventory.has(i.itemId))
      .map((i) => ({
        itemId: i.itemId,
        name: i.name,
        category: 'material' as const,
        quantity: i.quantity,
        coverage: i.quantity === 0 ? ('confirmed_zero' as const) : ('confirmed' as const),
        meta,
      })),
    servants: mapped.servants
      .filter((s) => !skipServants.has(s.instanceId))
      .map((s) => ({
        instanceId: s.instanceId,
        servantId: s.servantId,
        name: s.name,
        level: s.level,
        ascension: s.ascension ?? null,
        npLevel: s.npLevel,
        skills: s.skills,
        appendSkills: s.appendSkills,
        fouAtk: s.fouAtk,
        fouHp: s.fouHp,
        meta,
      })),
    craftEssences: mapped.craftEssences.map((ce) => ({
      instanceId: ce.instanceId,
      ceId: ce.ceId,
      name: ce.name,
      level: ce.level,
      mlb: ce.mlb,
      count: ce.count,
      meta,
    })),
    mysticCodes: mapped.mysticCodes.map((mc) => ({
      mcId: mc.mcId,
      name: mc.name,
      level: mc.level,
      meta,
    })),
    classBoards: Object.entries(mapped.classBoards).map(([boardKey, nodes]) => ({
      boardKind: 'class' as const,
      boardKey,
      coverage: 'confirmed' as const,
      nodes: nodes.map((nodeId) => ({
        nodeId,
        effectType: 'np_damage' as const,
        bonusPercent: 0,
        status: 'enhanced' as const,
      })),
      meta,
    })),
    grandClassBoards: Object.entries(mapped.grandClassBoards).map(
      ([boardKey, nodes]) => ({
        boardKind: 'grand' as const,
        boardKey,
        coverage: 'confirmed' as const,
        nodes: nodes.map((nodeId) => ({
          nodeId,
          effectType: 'np_damage' as const,
          bonusPercent: 0,
          status: 'enhanced' as const,
        })),
        meta,
      }),
    ),
  };
}

export interface ChaldeaAccountSyncModalProps {
  profileId?: string;
  region?: string;
  currentSnapshot?: ProfileAccountSnapshot | null;
  zIndexClass?: string;
  onApplyImportPatch?: (patch: PartialScanPatch, summary: ChaldeaPulledUserDataSummary) => void;
  onStatusChanged?: (status: ChaldeaAccountStatus) => void;
  onClose: () => void;
}

export function ChaldeaAccountSyncModal({
  profileId = 'default',
  region = 'cn',
  currentSnapshot,
  zIndexClass = 'z-50',
  onApplyImportPatch,
  onStatusChanged,
  onClose,
}: ChaldeaAccountSyncModalProps) {
  const { t } = useTranslation('fgaa');

  const [tab, setTab] = useState<'login' | 'pull' | 'push'>('login');
  const [status, setStatus] = useState<ChaldeaAccountStatus>({ loggedIn: false });
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [server, setServer] = useState<'cn' | 'global'>('cn');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Pull state
  const [backups, setBackups] = useState<ChaldeaBackupMeta[]>([]);
  const [selectedBackupId, setSelectedBackupId] = useState<string | number | undefined>();
  const [pulled, setPulled] = useState<ChaldeaPulledUserDataSummary | null>(null);
  const [selectedUserKey, setSelectedUserKey] = useState('');
  const [conflictDecisions, setConflictDecisions] = useState<
    Record<string, 'keep_local' | 'use_chaldea'>
  >({});
  const localFileRef = useRef<HTMLInputElement>(null);

  // Push state
  const [patchPreview, setPatchPreview] = useState<ChaldeaPatchPreview | null>(null);
  const [diffConfirmed, setDiffConfirmed] = useState(false);
  const [techDetailsOpen, setTechDetailsOpen] = useState(false);

  const effectiveSnapshot = useMemo<ProfileAccountSnapshot>(
    () =>
      currentSnapshot ?? {
        profileId,
        region,
        version: 1,
        updatedAt: new Date(0).toISOString(),
        inventory: {},
        servants: {},
        craftEssences: {},
        mysticCodes: {},
        classBoards: {},
        grandClassBoards: {},
        questUnlocks: {},
        coverageByDomain: {
          inventory: { state: 'unscanned' },
          servants_skill_list: { state: 'unscanned' },
          servants_detail: { state: 'unscanned' },
          class_boards: { state: 'unscanned' },
          grand_boards: { state: 'unscanned' },
          craft_essences: { state: 'unscanned' },
          mystic_codes: { state: 'unscanned' },
        },
        reviewQueue: [],
      },
    [currentSnapshot, profileId, region],
  );

  useEffect(() => {
    let alive = true;
    void chaldeaAccountStatus()
      .then((res) => {
        if (!alive) return;
        setStatus(res);
        if (res.server === 'cn' || res.server === 'global') {
          setServer(res.server);
        } else if (typeof res.apiMirrorCn === 'boolean') {
          setServer(res.apiMirrorCn ? 'cn' : 'global');
        }
        onStatusChanged?.(res);
        if (res.loggedIn) {
          void chaldeaAccountListBackups()
            .then((list) => {
              if (!alive) return;
              setBackups(list);
              if (list[0]) setSelectedBackupId(list[0].id);
            })
            .catch(() => {});
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const conflicts = useMemo(() => {
    if (!pulled) return [];
    return detectAccountImportConflicts(
      effectiveSnapshot,
      pulled,
      new Date().toISOString(),
    );
  }, [effectiveSnapshot, pulled]);

  const handleError = (reason: unknown) => {
    const msg = reason instanceof Error ? reason.message : String(reason);
    if (msg.includes('401') || msg.toLowerCase().includes('unauthorized')) {
      setStatus((prev) => ({ ...prev, loggedIn: false, expired: true }));
      setError(t('laplace.account.expired401'));
    } else {
      setError(msg);
    }
  };

  const handleLogin = async () => {
    if (!username.trim() || !password) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const next = await chaldeaAccountLogin({
        username: username.trim(),
        password,
        server,
      });
      setPassword('');
      setStatus(next);
      onStatusChanged?.(next);
      const list = await chaldeaAccountListBackups().catch(() => []);
      setBackups(list);
      if (list[0]) setSelectedBackupId(list[0].id);
      setTab('pull');
    } catch (reason) {
      handleError(reason);
    } finally {
      setBusy(false);
    }
  };

  const handleLogout = async () => {
    setBusy(true);
    setError(null);
    try {
      await chaldeaAccountLogout();
      const next: ChaldeaAccountStatus = { loggedIn: false };
      setStatus(next);
      setBackups([]);
      onStatusChanged?.(next);
    } catch (reason) {
      handleError(reason);
    } finally {
      setBusy(false);
    }
  };

  const handleRefreshBackups = async () => {
    setBusy(true);
    setError(null);
    try {
      const list = await chaldeaAccountListBackups();
      setBackups(list);
      if (list[0]) setSelectedBackupId(list[0].id);
    } catch (reason) {
      handleError(reason);
    } finally {
      setBusy(false);
    }
  };

  const handlePullCloud = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const numericId =
        selectedBackupId !== undefined && Number.isFinite(Number(selectedBackupId))
          ? Number(selectedBackupId)
          : undefined;
      const res = await chaldeaAccountPullBackup({
        backupId: numericId,
        profileId,
        region,
      });
      setPulled(res);
      setSelectedUserKey(res.selectedUserKey ?? String(res.selectedUserIndex ?? 0));
      setConflictDecisions({});
    } catch (reason) {
      handleError(reason);
    } finally {
      setBusy(false);
    }
  };

  const handleLocalJsonFile = async (file: File) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const rawJson = await file.text();
      const res = await chaldeaAccountImportLocalUserdata({
        rawJson,
        profileId,
        region,
      });
      setPulled(res);
      setSelectedUserKey(res.selectedUserKey ?? String(res.selectedUserIndex ?? 0));
      setConflictDecisions({});
    } catch (reason) {
      handleError(reason);
    } finally {
      setBusy(false);
    }
  };

  const handleApplyImport = () => {
    if (!pulled) return;
    const patch = buildChaldeaImportPatch({
      pulled,
      conflicts,
      decisions: conflictDecisions,
    });
    onApplyImportPatch?.(patch, pulled);
    setNotice(t('laplace.account.importApplied'));
  };

  const handlePreviewPatch = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    setDiffConfirmed(false);
    setTechDetailsOpen(false);
    try {
      const userIdx = /^\d+$/.test(selectedUserKey) ? Number(selectedUserKey) : undefined;
      const preview = await chaldeaAccountPreviewPatch({
        profileId,
        accountSnapshot: effectiveSnapshot,
        chaldeaUserIndex: userIdx,
      });
      setPatchPreview(preview);
    } catch (reason) {
      handleError(reason);
    } finally {
      setBusy(false);
    }
  };

  const handlePushCloud = async () => {
    const isSupported =
      patchPreview && (patchPreview.supported ?? (patchPreview.schemaVersion ?? patchPreview.baselineVersion ?? 4) === 4);
    if (!isSupported || !diffConfirmed) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await chaldeaAccountPushBackup({
        profileId,
        accountSnapshot: effectiveSnapshot,
        chaldeaUserIndex: patchPreview.userIndex,
        confirmDiff: true,
      });
      setNotice(t('laplace.account.pushSuccess', { backupId: String(res.backupId) }));
    } catch (reason) {
      handleError(reason);
    } finally {
      setBusy(false);
    }
  };

  const handleExportLocal = async () => {
    const isSupported =
      patchPreview && (patchPreview.supported ?? (patchPreview.schemaVersion ?? patchPreview.baselineVersion ?? 4) === 4);
    if (!isSupported || !diffConfirmed) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await chaldeaAccountExportLocalUserdata({
        profileId,
        accountSnapshot: effectiveSnapshot,
        chaldeaUserIndex: patchPreview.userIndex,
      });
      const filename = res.filename || res.path?.split(/[\\/]/).pop() || `chaldea-userdata-fgaa-${Date.now()}.json`;
      if (res.jsonContent && typeof document !== 'undefined') {
        const blob = new Blob([res.jsonContent], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        a.click();
        URL.revokeObjectURL(url);
      }
      setNotice(t('laplace.account.exportSuccess', { filename }));
    } catch (reason) {
      handleError(reason);
    } finally {
      setBusy(false);
    }
  };

  return (
    <ModalDialog
      open
      onClose={onClose}
      ariaLabel={t('laplace.account.title')}
      zIndexClass={zIndexClass}
      mobileVariant="sheet"
      panelClassName="max-w-2xl text-text-primary"
      data-testid="chaldea-account-sync-modal"
    >
      {/* Header */}
      <ModalHeader
        icon={<ShieldCheck size={16} aria-hidden="true" />}
        title={t('laplace.account.title')}
        subtitle={t('laplace.account.subtitle')}
        onClose={onClose}
        closeLabel={t('laplace.common.close')}
      />

      {/* Tabs */}
      <div
        role="tablist"
        aria-label={t('laplace.account.title')}
        className="flex shrink-0 gap-1 border-b border-border bg-bg-secondary/50 px-4 py-2 text-xs"
      >
        {(
          [
            ['login', 'laplace.account.tab.login'],
            ['pull', 'laplace.account.tab.pull'],
            ['push', 'laplace.account.tab.push'],
          ] as const
        ).map(([id, key]) => (
          <button
            key={id}
            type="button"
            role="tab"
            data-testid={`chaldea-sync-tab-${id}`}
            aria-selected={tab === id}
            onClick={() => setTab(id)}
            className={`rounded-lg px-3 py-1.5 font-semibold transition ${
              tab === id
                ? 'accent-action'
                : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary'
            }`}
          >
            {t(key)}
          </button>
        ))}
      </div>

      {/* Body */}
      <div
        role="tabpanel"
        className="min-h-0 flex-1 overflow-y-auto bg-bg-primary p-4 space-y-4 text-xs"
      >
        {error && (
          <div
            role="alert"
            className="flex items-center gap-2 rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 text-rose-600 dark:text-rose-300"
          >
            <AlertTriangle size={14} className="shrink-0" />
            <span>{error}</span>
          </div>
        )}
        {notice && (
          <div
            role="status"
            className="flex items-center gap-2 rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-3 text-emerald-700 dark:text-emerald-300"
          >
            <CheckCircle2 size={14} className="shrink-0" />
            <span>{notice}</span>
          </div>
        )}

        {/* TAB 1: Optional Login */}
        {tab === 'login' && (
          <div className="space-y-3">
            <div className="rounded-xl border border-border bg-bg-secondary p-3.5 space-y-2">
              <div className="flex items-center gap-2 font-semibold">
                <ShieldCheck size={15} className="text-accent" />
                <span>
                  {status.loggedIn
                    ? t('laplace.teams.connectedAs', {
                        username: status.username ?? t('laplace.account.defaultUser'),
                      })
                    : t('laplace.teams.connectAccount')}
                </span>
              </div>
              <p className="text-[11px] leading-relaxed text-text-secondary">
                {t('laplace.account.authNotice')}
              </p>
            </div>

            {status.loggedIn ? (
              <button
                type="button"
                data-testid="chaldea-logout-btn"
                disabled={busy}
                onClick={() => void handleLogout()}
                className="inline-flex items-center gap-1.5 rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-2 font-semibold text-rose-600 dark:text-rose-300"
              >
                <LogOut size={14} />
                <span>{t('laplace.account.logoutBtn')}</span>
              </button>
            ) : (
              <div className="space-y-2.5 rounded-xl border border-border bg-bg-secondary p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[11px] font-medium text-text-secondary">
                    {t('laplace.account.serverLabel')}
                  </span>
                  <div className="flex flex-wrap gap-2" role="group" aria-label={t('laplace.account.serverLabel')}>
                    {(['cn', 'global'] as const).map((srv) => (
                      <button
                        key={srv}
                        type="button"
                        data-testid={`chaldea-login-server-${srv}`}
                        aria-pressed={server === srv}
                        onClick={() => setServer(srv)}
                        className={`min-h-[36px] rounded-lg border px-3 py-1.5 text-xs font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                          server === srv
                            ? 'border-accent bg-accent/15 text-accent'
                            : 'border-border bg-bg-primary text-text-secondary hover:bg-bg-hover hover:text-text-primary'
                        }`}
                      >
                        {srv === 'cn'
                          ? t('laplace.account.serverCn')
                          : t('laplace.account.serverGlobal')}
                      </button>
                    ))}
                  </div>
                </div>
                <input
                  type="text"
                  data-testid="chaldea-login-username"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder={t('laplace.account.username')}
                  className={clsx(formInputClass, 'w-full rounded-lg bg-bg-primary py-2 text-xs')}
                />
                <input
                  type="password"
                  data-testid="chaldea-login-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={t('laplace.account.password')}
                  className={clsx(formInputClass, 'w-full rounded-lg bg-bg-primary py-2 text-xs')}
                />
                <button
                  type="button"
                  data-testid="chaldea-login-submit"
                  disabled={busy || !username.trim() || !password}
                  onClick={() => void handleLogin()}
                  className="inline-flex items-center gap-1.5 rounded-xl accent-action px-4 py-2 font-semibold disabled:opacity-40"
                >
                  <LogIn size={14} />
                  <span>{t('laplace.account.loginBtn')}</span>
                </button>
              </div>
            )}
          </div>
        )}

        {/* TAB 2: Pull Cloud / Import Local JSON -> Review Conflicts -> Merge */}
        {tab === 'pull' && (
          <div className="space-y-4">
            <div className="rounded-xl border border-border bg-bg-secondary p-3.5 space-y-2.5">
              <div className="flex items-center justify-between">
                <h3 className="font-bold">{t('laplace.account.pullCloudTitle')}</h3>
                <button
                  type="button"
                  disabled={!status.loggedIn || busy}
                  onClick={() => void handleRefreshBackups()}
                  className="inline-flex items-center gap-1 rounded-lg border border-border bg-bg-primary px-2.5 py-1 disabled:opacity-40"
                >
                  <RefreshCw size={12} />
                  <span>{t('laplace.account.refreshBackups')}</span>
                </button>
              </div>
              {status.loggedIn ? (
                <>
                  {backups.length > 0 && (
                    <select
                      aria-label={t('laplace.account.pullCloudTitle')}
                      value={String(selectedBackupId ?? '')}
                      onChange={(e) => setSelectedBackupId(e.target.value)}
                      className={clsx(settingsSelectClass, 'w-full min-h-[36px] rounded-lg px-2.5 py-1.5 text-xs')}
                    >
                      {backups.map((b) => (
                        <option key={String(b.id)} value={String(b.id)}>
                          {`#${b.id} · ${b.createdAt}${b.os ? ` (${b.os})` : ''}`}
                        </option>
                      ))}
                    </select>
                  )}
                  <button
                    type="button"
                    data-testid="chaldea-pull-cloud-btn"
                    disabled={busy}
                    onClick={() => void handlePullCloud()}
                    className="inline-flex items-center gap-1.5 rounded-xl accent-action px-3.5 py-2 font-semibold disabled:opacity-40"
                  >
                    <CloudDownload size={14} />
                    <span>{t('laplace.account.pullSelected')}</span>
                  </button>
                </>
              ) : (
                <p className="text-text-muted">{t('laplace.teams.loginNeededForMine')}</p>
              )}
            </div>

            {/* Offline Local JSON Import */}
            <div className="rounded-xl border border-border bg-bg-secondary p-3.5 space-y-2">
              <h3 className="font-bold">{t('laplace.account.importLocalTitle')}</h3>
              <input
                ref={localFileRef}
                type="file"
                accept=".json,application/json"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (file) void handleLocalJsonFile(file);
                }}
              />
              <button
                type="button"
                data-testid="chaldea-import-local-btn"
                disabled={busy}
                onClick={() => localFileRef.current?.click()}
                className="inline-flex items-center gap-1.5 rounded-xl border border-border bg-bg-primary px-3.5 py-2 font-semibold hover:bg-bg-hover"
              >
                <FileUp size={14} />
                <span>{t('laplace.account.importLocalBtn')}</span>
              </button>
            </div>

            {/* Pulled Diff & Conflict Review */}
            {pulled && (
              <div
                className="rounded-xl border border-border bg-bg-secondary p-3.5 space-y-3"
                data-testid="chaldea-pull-review-panel"
              >
                {pulled.users.length > 1 && (
                  <label className="flex items-center justify-between gap-2">
                    <span className="font-semibold">{t('laplace.account.selectUserSlot')}</span>
                    <select
                      aria-label={t('laplace.account.selectUserSlot')}
                      value={selectedUserKey}
                      onChange={(e) => setSelectedUserKey(e.target.value)}
                      className={clsx(settingsSelectClass, 'min-h-[34px] rounded-lg px-2 py-1 text-xs')}
                    >
                      {pulled.users.map((u, uIdx) => {
                        const keyVal = u.userKey ?? String(u.index ?? uIdx);
                        return (
                          <option key={keyVal} value={keyVal}>
                            {`${u.name} (${t('laplace.account.slotServantCount', { count: u.servantCount })})`}
                          </option>
                        );
                      })}
                    </select>
                  </label>
                )}

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-center">
                  <div className="rounded-lg bg-bg-primary p-2">
                    <div className="font-mono text-sm font-bold">
                      {pulled.summary?.servants ?? pulled.mappedSnapshot?.servants.length ?? 0}
                    </div>
                    <div className="text-[11px] text-text-secondary">
                      {t('laplace.account.summary.servants')}
                    </div>
                  </div>
                  <div className="rounded-lg bg-bg-primary p-2">
                    <div className="font-mono text-sm font-bold">
                      {pulled.summary?.craftEssences ?? pulled.mappedSnapshot?.craftEssences.length ?? 0}
                    </div>
                    <div className="text-[11px] text-text-secondary">
                      {t('laplace.account.summary.ces')}
                    </div>
                  </div>
                  <div className="rounded-lg bg-bg-primary p-2">
                    <div className="font-mono text-sm font-bold">
                      {pulled.summary?.items ?? pulled.mappedSnapshot?.inventory.length ?? 0}
                    </div>
                    <div className="text-[11px] text-text-secondary">
                      {t('laplace.account.summary.materials')}
                    </div>
                  </div>
                  <div className="rounded-lg bg-bg-primary p-2">
                    <div className="font-mono text-sm font-bold">
                      {pulled.summary
                        ? pulled.summary.classBoards + pulled.summary.grandBoards
                        : Object.values(pulled.mappedSnapshot?.classBoards ?? {}).reduce(
                            (acc, arr) => acc + arr.length,
                            0,
                          ) +
                          Object.values(pulled.mappedSnapshot?.grandClassBoards ?? {}).reduce(
                            (acc, arr) => acc + arr.length,
                            0,
                          )}
                    </div>
                    <div className="text-[11px] text-text-secondary">
                      {t('laplace.account.summary.boardNodes')}
                    </div>
                  </div>
                </div>

                {conflicts.length > 0 && (
                  <div
                    className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 space-y-2"
                    data-testid="chaldea-conflict-list"
                  >
                    <div className="font-bold text-amber-700 dark:text-amber-300">
                      {t('laplace.account.conflictTitle', { count: conflicts.length })}
                    </div>
                    <p className="text-[11px] text-text-secondary">
                      {t('laplace.account.conflictHint')}
                    </p>
                    <ul className="space-y-1.5">
                      {conflicts.map((c) => {
                        const decision = conflictDecisions[c.reviewId] ?? 'keep_local';
                        const info = resolveConflictDisplayInfo(
                          c,
                          effectiveSnapshot,
                          pulled,
                          (key, params) => t(key, params),
                        );
                        return (
                          <li
                            key={c.reviewId}
                            data-testid={`chaldea-conflict-item-${c.entityKey}`}
                            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-bg-primary p-2.5"
                          >
                            <div className="min-w-0 flex-1 space-y-0.5">
                              <div className="flex flex-wrap items-center gap-1.5 font-semibold text-text-primary">
                                <span className="rounded-full bg-bg-tertiary px-2 py-0.5 text-[11px] font-medium text-text-secondary">
                                  {info.entityTypeLabel}
                                </span>
                                <span className="truncate">{info.entityName}</span>
                                <span className="text-[11px] font-normal text-text-muted">
                                  · {info.fieldLabel}
                                </span>
                              </div>
                              <div className="text-[11px] text-text-secondary">
                                {t('laplace.account.conflictValues', {
                                  local: info.localText,
                                  chaldea: info.chaldeaText,
                                })}
                              </div>
                            </div>
                            <div className="flex shrink-0 gap-1.5">
                              <button
                                type="button"
                                aria-pressed={decision === 'keep_local'}
                                onClick={() =>
                                  setConflictDecisions((prev) => ({
                                    ...prev,
                                    [c.reviewId]: 'keep_local',
                                  }))
                                }
                                className={`min-h-[34px] rounded-lg px-2.5 py-1 text-[11px] transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                                  decision === 'keep_local'
                                    ? 'accent-action font-semibold'
                                    : 'border border-border bg-bg-secondary text-text-secondary hover:bg-bg-hover hover:text-text-primary'
                                }`}
                              >
                                {t('laplace.account.keepLocal')}
                              </button>
                              <button
                                type="button"
                                aria-pressed={decision === 'use_chaldea'}
                                onClick={() =>
                                  setConflictDecisions((prev) => ({
                                    ...prev,
                                    [c.reviewId]: 'use_chaldea',
                                  }))
                                }
                                className={`min-h-[34px] rounded-lg px-2.5 py-1 text-[11px] transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                                  decision === 'use_chaldea'
                                    ? 'accent-action font-semibold'
                                    : 'border border-border bg-bg-secondary text-text-secondary hover:bg-bg-hover hover:text-text-primary'
                                }`}
                              >
                                {t('laplace.account.useChaldea')}
                              </button>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                )}

                <button
                  type="button"
                  data-testid="chaldea-apply-import-btn"
                  onClick={handleApplyImport}
                  className="inline-flex items-center gap-1.5 rounded-xl accent-action px-4 py-2 font-semibold"
                >
                  <CheckCircle2 size={14} />
                  <span>{t('laplace.account.applyImport')}</span>
                </button>
              </div>
            )}
          </div>
        )}

        {/* TAB 3: Push to Chaldea (Manual Baseline-Passthrough Patch + Diff Confirmation) */}
        {tab === 'push' && (
          <div className="space-y-3">
            <div className="rounded-xl border border-border bg-bg-secondary p-3.5 space-y-2">
              <h3 className="font-bold">{t('laplace.account.pushTitle')}</h3>
              <p className="text-text-secondary">{t('laplace.account.pushDesc')}</p>
              <button
                type="button"
                data-testid="chaldea-preview-patch-btn"
                disabled={busy}
                onClick={() => void handlePreviewPatch()}
                className="inline-flex items-center gap-1.5 rounded-xl accent-action px-3.5 py-2 font-semibold disabled:opacity-40"
              >
                <RefreshCw size={13} />
                <span>{t('laplace.account.previewPatchBtn')}</span>
              </button>
            </div>

            {patchPreview && (() => {
              const version = patchPreview.schemaVersion ?? patchPreview.baselineVersion ?? 4;
              const supported = patchPreview.supported ?? version === 4;
              const preservedKeys = patchPreview.preservedKeys ?? patchPreview.preservedProprietaryKeys ?? [];
              const entries = patchPreview.changes ?? patchPreview.entries ?? [];
              const materials = patchPreview.summary?.itemsUpdated ?? patchPreview.materialUpdates ?? 0;
              const servants = patchPreview.summary?.servantsUpdated ?? patchPreview.servantUpdates ?? 0;
              const ces = patchPreview.summary?.cesUpdated ?? patchPreview.ceUpdates ?? 0;
              const boards = patchPreview.summary?.boardsUpdated ?? patchPreview.boardNodeUpdates ?? 0;
              return (
              <div
                className="rounded-xl border border-border bg-bg-secondary p-3.5 space-y-3"
                data-testid="chaldea-patch-preview"
              >
                {!supported ? (
                  <div
                    role="alert"
                    className="rounded-lg border border-rose-500/40 bg-rose-500/10 p-3 text-rose-600 dark:text-rose-300"
                  >
                    {patchPreview.unsupportedReason ||
                      t('laplace.account.unknownVersionBlocked', { version })}
                  </div>
                ) : (
                  <>
                    <p className="font-medium text-text-primary">
                      {t('laplace.account.previewSummary', {
                        materials,
                        servants,
                        ces,
                        boards,
                        preserved: preservedKeys.length,
                      })}
                    </p>

                    {entries.length > 0 && (
                      <div className="space-y-1.5">
                        <div className="text-[11px] font-semibold text-text-secondary">
                          {t('laplace.account.changesListTitle', { count: entries.length })}
                        </div>
                        <ul
                          data-testid="chaldea-readable-changes-list"
                          className="max-h-40 space-y-1 overflow-y-auto rounded-lg border border-border bg-bg-primary p-2"
                        >
                          {entries.map((ent, idx) => {
                            const catLabel = resolveSyncEntityTypeLabel(
                              ent.category ?? ent.domain,
                              (key, params) => t(key, params),
                            );
                            const beforeStr = formatSyncFieldValue(
                              ent.before,
                              ent.field,
                              (key, params) => t(key, params),
                            );
                            const afterStr = formatSyncFieldValue(
                              ent.after,
                              ent.field,
                              (key, params) => t(key, params),
                            );
                            return (
                              <li
                                key={`readable-${ent.key}-${idx}`}
                                className="flex items-center justify-between gap-2 rounded-md px-1.5 py-1 text-xs"
                              >
                                <span className="flex min-w-0 items-center gap-1.5">
                                  <span className="shrink-0 rounded-full bg-bg-tertiary px-1.5 py-0.5 text-[11px] text-text-secondary">
                                    {catLabel}
                                  </span>
                                  <span className="truncate font-medium text-text-primary">
                                    {ent.label || `#${ent.key}`}
                                  </span>
                                </span>
                                <span className="shrink-0 font-mono text-[11px] text-text-secondary">
                                  {beforeStr} → {afterStr}
                                </span>
                              </li>
                            );
                          })}
                        </ul>
                      </div>
                    )}

                    {(preservedKeys.length > 0 || entries.length > 0) && (
                      <details
                        data-testid="chaldea-tech-details"
                        open={techDetailsOpen}
                        onToggle={(e) => setTechDetailsOpen(e.currentTarget.open)}
                        className="overflow-hidden rounded-xl border border-border bg-bg-primary"
                      >
                        <summary className="flex min-h-[42px] cursor-pointer list-none items-center justify-between gap-2 px-3 py-2 text-xs font-medium text-text-secondary transition-colors hover:bg-bg-hover/70 hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">
                          <div className="min-w-0">
                            <div className="font-semibold text-text-primary">
                              {t('laplace.account.techDetailsTitle')}
                            </div>
                            <div className="text-[11px] text-text-muted">
                              {t('laplace.account.techDetailsSubtitle', {
                                preserved: preservedKeys.length,
                              })}
                            </div>
                          </div>
                          <ChevronDown
                            size={15}
                            aria-hidden="true"
                            className={clsx(
                              'shrink-0 text-text-secondary transition-transform duration-150',
                              techDetailsOpen && 'rotate-180',
                            )}
                          />
                        </summary>
                        <div className="space-y-3 border-t border-border/70 p-3">
                          {preservedKeys.length > 0 && (
                            <div className="space-y-1.5">
                              <div className="text-[11px] font-semibold text-text-secondary">
                                {t('laplace.account.techPreservedKeysTitle', {
                                  count: preservedKeys.length,
                                })}
                              </div>
                              <div className="flex flex-wrap gap-1">
                                {preservedKeys.map((k) => (
                                  <span
                                    key={k}
                                    className="rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 font-mono text-[11px] text-emerald-700 dark:text-emerald-300"
                                  >
                                    {k}
                                  </span>
                                ))}
                              </div>
                            </div>
                          )}
                          {entries.length > 0 && (
                            <div className="space-y-1.5">
                              <div className="text-[11px] font-semibold text-text-secondary">
                                {t('laplace.account.techRawDiffTitle', { version })}
                              </div>
                              <ul className="max-h-40 space-y-1 overflow-y-auto rounded-lg border border-border bg-bg-secondary p-2">
                                {entries.map((ent, idx) => (
                                  <li
                                    key={`raw-${ent.key}-${idx}`}
                                    className="flex justify-between gap-2 font-mono text-[11px]"
                                  >
                                    <span className="truncate">
                                      {`${ent.domain ?? ent.category ?? 'field'} · ${ent.key}${ent.field ? `.${ent.field}` : ''}`}
                                    </span>
                                    <span className="shrink-0 text-text-secondary">
                                      {JSON.stringify(ent.before)} → {JSON.stringify(ent.after)}
                                    </span>
                                  </li>
                                ))}
                              </ul>
                            </div>
                          )}
                        </div>
                      </details>
                    )}

                    <label className="flex items-center gap-2 font-medium cursor-pointer">
                      <CheckboxInput
                        data-testid="chaldea-diff-confirm-checkbox"
                        checked={diffConfirmed}
                        onChange={(e) => setDiffConfirmed(e.target.checked)}
                      />
                      <span>{t('laplace.account.confirmDiffCheck')}</span>
                    </label>

                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        data-testid="chaldea-push-cloud-btn"
                        disabled={!status.loggedIn || !diffConfirmed || busy}
                        onClick={() => void handlePushCloud()}
                        className="inline-flex items-center gap-1.5 rounded-xl accent-action px-3.5 py-2 font-semibold disabled:opacity-40"
                      >
                        <CloudUpload size={14} />
                        <span>{t('laplace.account.pushCloudBtn')}</span>
                      </button>
                      <button
                        type="button"
                        data-testid="chaldea-export-local-btn"
                        disabled={!diffConfirmed || busy}
                        onClick={() => void handleExportLocal()}
                        className="inline-flex items-center gap-1.5 rounded-xl border border-border bg-bg-primary px-3.5 py-2 font-semibold hover:bg-bg-hover disabled:opacity-40"
                      >
                        <Download size={14} />
                        <span>{t('laplace.account.exportLocalBtn')}</span>
                      </button>
                    </div>
                  </>
                )}
              </div>
              );
            })()}
          </div>
        )}
      </div>
    </ModalDialog>
  );
}
