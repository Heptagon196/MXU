import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  CheckCircle2,
  CloudOff,
  Compass,
  Download,
  FileArchive,
  Loader2,
  ShieldAlert,
} from 'lucide-react';
import { ModalBody, ModalDialog, ModalFooter, ModalHeader } from '@/components/ui/Modal';
import {
  settingsPrimaryButtonClass,
  settingsSecondaryButtonClass,
} from '@/components/settings/SettingsPrimitives';
import { NavigationVerificationBadge } from './NavigationVerificationBadge';
import type { NavPackPreviewResult } from './types';

export interface NavigationPackPreviewModalProps {
  open: boolean;
  preview: NavPackPreviewResult | null;
  filePath?: string | null;
  installing?: boolean;
  onConfirmInstall(): void;
  onClose(): void;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function NavigationPackPreviewModal({
  open,
  preview,
  filePath,
  installing = false,
  onConfirmInstall,
  onClose,
}: NavigationPackPreviewModalProps) {
  const { t } = useTranslation('fgaa');
  if (!open || !preview) return null;

  const canInstall = preview.valid && preview.compatible && preview.installable;

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      ariaLabel={t('nav.preview.title')}
      mobileVariant="sheet"
      zIndexClass="z-[150]"
      panelClassName="max-w-2xl"
      data-testid="nav-pack-preview-modal"
    >
      <ModalHeader
        title={preview.displayName || preview.packId || t('nav.preview.title')}
        subtitle={
          preview.packId
            ? `${preview.packId} · v${preview.packVersion ?? '—'} · ${formatBytes(preview.byteLength)}`
            : filePath ?? undefined
        }
        icon={<FileArchive className="h-4 w-4" />}
        badge={<NavigationVerificationBadge verificationTier={preview.verificationTier} compact />}
        onClose={onClose}
      />

      <ModalBody className="space-y-3 text-xs">
        {preview.description && (
          <p className="text-text-secondary break-words">{preview.description}</p>
        )}

        <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <div className="flex items-center justify-between gap-2 rounded-xl border border-border bg-bg-primary px-3 py-2">
            <dt className="shrink-0 text-text-secondary">{t('nav.common.region')}</dt>
            <dd className="font-mono font-medium text-text-primary">
              {(preview.region ?? '—').toUpperCase()}
            </dd>
          </div>
          <div className="flex items-center justify-between gap-2 rounded-xl border border-border bg-bg-primary px-3 py-2">
            <dt className="shrink-0 text-text-secondary">{t('nav.common.scopeKind')}</dt>
            <dd className="font-medium text-text-primary">
              {preview.scopeKind
                ? t(`nav.scopeKind.${preview.scopeKind}`, { defaultValue: preview.scopeKind })
                : '—'}
            </dd>
          </div>
          <div className="flex items-center justify-between gap-2 rounded-xl border border-border bg-bg-primary px-3 py-2">
            <dt className="shrink-0 text-text-secondary">{t('nav.preview.sha256')}</dt>
            <dd className="min-w-0 truncate font-mono text-text-primary" title={preview.sha256}>
              {preview.sha256 ? `${preview.sha256.slice(0, 14)}…` : '—'}
            </dd>
          </div>
          <div className="flex items-center justify-between gap-2 rounded-xl border border-border bg-bg-primary px-3 py-2">
            <dt className="shrink-0 text-text-secondary">{t('nav.preview.caseReplay')}</dt>
            <dd className="font-mono text-text-primary">
              {preview.caseSummary
                ? t('nav.preview.caseSummaryValue', {
                    passed: preview.caseSummary.passed,
                    total: preview.caseSummary.total,
                  })
                : '—'}
            </dd>
          </div>
        </dl>

        {/* Covered quest keys & verified starts */}
        <div className="space-y-1.5">
          <div className="font-semibold text-text-primary">
            {t('nav.preview.coveredQuests', { count: preview.questKeys.length })}
          </div>
          {preview.questKeys.length === 0 ? (
            <div className="rounded-xl border border-border bg-bg-primary p-3 text-text-muted">
              {t('nav.preview.noQuestKeys')}
            </div>
          ) : (
            <div className="divide-y divide-border rounded-xl border border-border bg-bg-primary">
              {preview.questKeys.map((qk) => {
                const starts = preview.verifiedStartsByQuest[qk] ?? [];
                const status = preview.statusByQuest[qk];
                return (
                  <div
                    key={qk}
                    className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="font-mono font-medium text-text-primary break-all">{qk}</div>
                      <div className="flex flex-wrap items-center gap-1 text-[11px] text-text-secondary">
                        <Compass className="h-3 w-3 shrink-0 text-accent" aria-hidden="true" />
                        <span>{t('nav.common.supportedStarts')}:</span>
                        {starts.length > 0 ? (
                          starts.map((st) => (
                            <span
                              key={st}
                              className="rounded-full bg-bg-tertiary px-2 py-0.5 text-[11px] text-text-primary"
                            >
                              {t(`nav.starts.${st}`, { defaultValue: st })}
                            </span>
                          ))
                        ) : (
                          <span className="text-text-muted">{t('nav.common.none')}</span>
                        )}
                      </div>
                    </div>
                    {status && (
                      <NavigationVerificationBadge
                        badgeKind={
                          status === 'ready_to_locate'
                            ? preview.verificationTier === 'local_device_verified'
                              ? 'local_device_verified'
                              : preview.verificationTier === 'author_reported_device'
                                ? 'author_reported_device'
                                : 'rules_replayed'
                            : status
                        }
                        compact
                      />
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Validation errors */}
        {preview.errors.length > 0 && (
          <div
            role="alert"
            data-testid="nav-pack-preview-errors"
            className="rounded-xl border border-error/35 bg-error/10 p-3 space-y-1 text-error"
          >
            <div className="inline-flex items-center gap-1.5 font-semibold">
              <ShieldAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{t('nav.preview.validationFailed')}</span>
            </div>
            <ul className="list-disc pl-5 space-y-0.5">
              {preview.errors.map((err, idx) => (
                <li key={`${err.code}-${idx}`} className="break-words">
                  <span className="font-mono">{err.code}</span>
                  {err.path ? ` (${err.path})` : ''}: {err.message}
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* Warnings */}
        {preview.warnings.length > 0 && (
          <div
            role="status"
            className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 space-y-1 text-amber-700 dark:text-amber-300"
          >
            <div className="inline-flex items-center gap-1.5 font-semibold">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{t('nav.preview.warningsTitle')}</span>
            </div>
            <ul className="list-disc pl-5 space-y-0.5">
              {preview.warnings.map((w, idx) => (
                <li key={idx} className="break-words">
                  {w}
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* Validation passed banner */}
        {canInstall && (
          <div
            role="status"
            className="flex items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/12 px-3 py-2 text-emerald-600 dark:text-emerald-400"
          >
            <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{t('nav.preview.readyToInstall')}</span>
          </div>
        )}

        {/* Mandatory WebDAV local-only notice (§3.1) */}
        <div
          role="status"
          data-testid="nav-preview-webdav-notice"
          className="flex items-start gap-2 rounded-xl border border-border bg-bg-tertiary/60 px-3 py-2 text-text-secondary"
        >
          <CloudOff className="mt-0.5 h-3.5 w-3.5 shrink-0 text-text-muted" aria-hidden="true" />
          <span className="min-w-0 break-words">{t('nav.webdavLocalOnlyNotice')}</span>
        </div>
      </ModalBody>

      <ModalFooter>
        <button type="button" className={settingsSecondaryButtonClass} onClick={onClose}>
          {t('skill.cancel')}
        </button>
        <button
          type="button"
          data-testid="nav-pack-preview-confirm-install"
          disabled={!canInstall || installing}
          onClick={onConfirmInstall}
          className={settingsPrimaryButtonClass}
        >
          {installing ? (
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          ) : (
            <Download className="h-4 w-4" aria-hidden="true" />
          )}
          <span>{t('nav.preview.confirmInstall')}</span>
        </button>
      </ModalFooter>
    </ModalDialog>
  );
}
