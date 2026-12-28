import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  Clock,
  Compass,
  FileCheck2,
  HelpCircle,
  ShieldCheck,
} from 'lucide-react';
import type { NavCatalogEntry, NavDisplayBadgeKind, NavVerificationTier } from './types';
import { resolveEntryPrimaryBadge } from './types';

export interface NavigationVerificationBadgeProps {
  entry?: NavCatalogEntry | null;
  badgeKind?: NavDisplayBadgeKind;
  verificationTier?: NavVerificationTier;
  compact?: boolean;
  'data-testid'?: string;
}

function resolveBadgeStyle(kind: NavDisplayBadgeKind): {
  className: string;
  Icon: typeof ShieldCheck;
  i18nKey: string;
} {
  switch (kind) {
    case 'local_device_verified':
      return {
        className: 'border-emerald-500/30 bg-emerald-500/12 text-emerald-600 dark:text-emerald-400',
        Icon: ShieldCheck,
        i18nKey: 'nav.badge.localDeviceVerified',
      };
    case 'author_reported_device':
      return {
        className: 'border-accent/35 bg-accent/12 text-accent',
        Icon: CheckCircle2,
        i18nKey: 'nav.badge.authorReportedDevice',
      };
    case 'rules_replayed':
      return {
        className: 'border-border bg-bg-tertiary text-text-secondary',
        Icon: FileCheck2,
        i18nKey: 'nav.badge.rulesReplayed',
      };
    case 'partial_start_only':
      return {
        className: 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300',
        Icon: Compass,
        i18nKey: 'nav.badge.partialStartOnly',
      };
    case 'candidate_only':
      return {
        className: 'border-border bg-bg-tertiary text-text-muted',
        Icon: HelpCircle,
        i18nKey: 'nav.badge.candidateOnly',
      };
    case 'expired':
      return {
        className: 'border-amber-500/35 bg-amber-500/12 text-amber-700 dark:text-amber-300',
        Icon: Clock,
        i18nKey: 'nav.badge.expired',
      };
    case 'incompatible':
      return {
        className: 'border-error/35 bg-error/10 text-error',
        Icon: Ban,
        i18nKey: 'nav.badge.incompatible',
      };
    case 'missing':
    default:
      return {
        className: 'border-border bg-bg-tertiary text-text-secondary',
        Icon: AlertTriangle,
        i18nKey: 'nav.badge.missing',
      };
  }
}

function tierToBadgeKind(tier: NavVerificationTier): NavDisplayBadgeKind {
  switch (tier) {
    case 'local_device_verified':
      return 'local_device_verified';
    case 'author_reported_device':
      return 'author_reported_device';
    case 'rules_replayed':
      return 'rules_replayed';
    case 'unverified':
    default:
      return 'candidate_only';
  }
}

export function NavigationVerificationBadge({
  entry,
  badgeKind,
  verificationTier,
  compact = false,
  'data-testid': dataTestId,
}: NavigationVerificationBadgeProps) {
  const { t } = useTranslation('fgaa');
  const resolvedKind: NavDisplayBadgeKind =
    badgeKind ??
    (entry !== undefined
      ? resolveEntryPrimaryBadge(entry)
      : verificationTier
        ? tierToBadgeKind(verificationTier)
        : 'missing');

  const { className, Icon, i18nKey } = resolveBadgeStyle(resolvedKind);

  return (
    <span
      data-testid={dataTestId}
      data-nav-badge-kind={resolvedKind}
      className={`inline-flex shrink-0 items-center gap-1 rounded-full border font-medium leading-none ${
        compact ? 'px-2 py-0.5 text-[11px]' : 'px-2.5 py-1 text-xs'
      } ${className}`}
    >
      <Icon className={compact ? 'h-3 w-3 shrink-0' : 'h-3.5 w-3.5 shrink-0'} aria-hidden="true" />
      <span>{t(i18nKey)}</span>
    </span>
  );
}
