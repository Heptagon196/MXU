import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, type LucideIcon } from 'lucide-react';
import clsx from 'clsx';
import { SwitchButton, SwitchInput } from '@/components/FormControls';
import { useShellNavigationStore } from '@/fgaa/shellNavigationStore';

export const settingsInputClass =
  'w-full min-h-[40px] rounded-xl border border-border bg-bg-primary px-3 py-2 text-sm text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-60 transition-colors';

export const settingsSelectClass =
  'min-h-[40px] rounded-xl border border-border bg-bg-primary px-3 py-2 text-sm text-text-primary focus:border-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-60 transition-colors';

export const settingsSecondaryButtonClass =
  'inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl border border-border bg-bg-primary px-3.5 py-2 text-xs font-medium text-text-primary hover:bg-bg-hover active:bg-bg-active disabled:cursor-not-allowed disabled:opacity-50 transition-colors';

export const settingsPrimaryButtonClass =
  'inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl border border-transparent accent-action px-4 py-2 text-xs font-medium active:opacity-90 disabled:cursor-not-allowed disabled:opacity-50 transition-colors';

/**
 * Registers a nested settings header into ProductShell's SINGLE mobile top bar on Android
 * (avoiding stacked header bars), while rendering an inline breadcrumb header on desktop.
 */
export function useMobileTopBarHeader(
  id: string,
  active: boolean,
  title: string,
  onBack: () => void,
  rightAction?: { label: string; onClick: () => void; disabled?: boolean },
  depth = 1,
) {
  const android = typeof window !== 'undefined' && '__FGAA_ANDROID__' in window;
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  const rightClickRef = useRef(rightAction?.onClick);
  rightClickRef.current = rightAction?.onClick;
  const rightLabel = rightAction?.label;
  const rightDisabled = rightAction?.disabled;

  useEffect(() => {
    if (!android || !active) return;
    const store = useShellNavigationStore.getState();
    store.pushMobileSubHeader({
      id,
      depth,
      title,
      onBack: () => onBackRef.current(),
      rightAction: rightLabel
        ? {
            label: rightLabel,
            disabled: rightDisabled,
            onClick: () => rightClickRef.current?.(),
          }
        : undefined,
    });
    return () => {
      useShellNavigationStore.getState().removeMobileSubHeader(id);
    };
  }, [android, active, id, depth, title, rightLabel, rightDisabled]);
}

export function SettingsSubpageHeader({
  headerId,
  depth = 2,
  active,
  title,
  backLabel,
  onBack,
  right,
  mobileRightAction,
}: {
  headerId?: string;
  depth?: number;
  active?: boolean;
  title: string;
  backLabel: string;
  onBack: () => void;
  right?: ReactNode;
  mobileRightAction?: { label: string; onClick: () => void; disabled?: boolean };
}) {
  const android = typeof window !== 'undefined' && '__FGAA_ANDROID__' in window;
  const settingsPageActive = useShellNavigationStore((s) => s.page === 'settings');
  const isActive = active ?? settingsPageActive;
  useMobileTopBarHeader(
    headerId ?? `sub:${title}`,
    android && isActive,
    title,
    onBack,
    mobileRightAction,
    depth,
  );

  // On Android, the single fixed ProductShell TopBar owns the back button and title.
  if (android) return null;

  return (
    <div className="mb-2 flex items-center gap-2 border-b border-border pb-3">
      <button
        type="button"
        onClick={onBack}
        className="inline-flex min-h-[34px] items-center gap-1 rounded-lg px-2 py-1 text-sm font-medium text-accent hover:bg-bg-hover transition-colors"
      >
        <ChevronLeft className="h-4 w-4 shrink-0" />
        <span className="max-w-[120px] truncate">{backLabel}</span>
      </button>
      <h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-text-primary">{title}</h2>
      {right && <div className="shrink-0">{right}</div>}
    </div>
  );
}

/**
 * Full-height flex wrapper so scrollable settings body fills available height
 * and the save bar pins to the true bottom of the screen (never floating mid-screen).
 */
export function SettingsPaneLayout({
  children,
  footer,
}: {
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-3xl space-y-4 p-4 pb-6">{children}</div>
      </div>
      {footer}
    </div>
  );
}

export function SettingsSectionBlock({
  title,
  description,
  children,
}: {
  title?: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <section className="space-y-2">
      {(title || description) && (
        <div className="px-1 space-y-0.5">
          {title && (
            <h3 className="text-xs font-semibold uppercase tracking-wider text-text-secondary">
              {title}
            </h3>
          )}
          {description && <p className="text-xs text-text-muted">{description}</p>}
        </div>
      )}
      <div className="overflow-hidden rounded-2xl border border-border bg-bg-secondary divide-y divide-border/70">
        {children}
      </div>
    </section>
  );
}

export function SettingsNavRow({
  id,
  icon: Icon,
  iconTone = 'accent',
  title,
  subtitle,
  badge,
  onClick,
}: {
  id?: string;
  icon: LucideIcon;
  iconTone?: 'accent' | 'emerald' | 'amber' | 'slate' | 'rose';
  title: string;
  subtitle?: string;
  badge?: string;
  onClick: () => void;
}) {
  const toneClasses: Record<typeof iconTone, string> = {
    accent: 'bg-accent/12 text-accent',
    emerald: 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400',
    amber: 'bg-amber-500/12 text-amber-600 dark:text-amber-400',
    slate: 'bg-bg-tertiary text-text-secondary',
    rose: 'bg-rose-500/12 text-rose-600 dark:text-rose-400',
  };
  return (
    <button
      id={id}
      type="button"
      onClick={onClick}
      className="flex min-h-[58px] w-full items-center gap-3 px-4 py-3 text-left hover:bg-bg-hover/70 active:bg-bg-active/60 transition-colors"
    >
      <span
        className={clsx(
          'flex h-9 w-9 shrink-0 items-center justify-center rounded-xl',
          toneClasses[iconTone],
        )}
      >
        <Icon className="h-[18px] w-[18px]" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium text-text-primary">{title}</span>
        {subtitle && (
          <span className="mt-0.5 block truncate text-xs text-text-secondary">{subtitle}</span>
        )}
      </span>
      {badge && (
        <span className="shrink-0 rounded-full bg-bg-tertiary px-2 py-0.5 text-[11px] font-medium text-text-secondary">
          {badge}
        </span>
      )}
      <ChevronRight className="h-4 w-4 shrink-0 text-text-muted" />
    </button>
  );
}

export function SettingsSwitchRow({
  title,
  subtitle,
  checked,
  onChange,
  disabled,
  name,
}: {
  title: string;
  subtitle?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  name?: string;
}) {
  return (
    <div className="flex min-h-[52px] items-center justify-between gap-4 px-4 py-3">
      <div className="min-w-0 flex-1">
        <div className="text-sm text-text-primary">{title}</div>
        {subtitle && <p className="mt-0.5 text-xs text-text-secondary">{subtitle}</p>}
      </div>
      {name ? (
        <SwitchInput
          name={name}
          checked={checked}
          disabled={disabled}
          aria-label={title}
          onChange={(e) => onChange(e.target.checked)}
        />
      ) : (
        <SwitchButton value={checked} onChange={onChange} disabled={disabled} aria-label={title} />
      )}
    </div>
  );
}

export function SettingsControlRow({
  title,
  subtitle,
  control,
  stacked = false,
}: {
  title: string;
  subtitle?: string;
  control: ReactNode;
  stacked?: boolean;
}) {
  return (
    <div
      className={clsx(
        'px-4 py-3',
        stacked ? 'space-y-2' : 'flex min-h-[52px] items-center justify-between gap-4',
      )}
    >
      <div className="min-w-0 flex-1">
        <div className="text-sm text-text-primary">{title}</div>
        {subtitle && <p className="mt-0.5 text-xs text-text-secondary">{subtitle}</p>}
      </div>
      <div className={stacked ? 'w-full' : 'shrink-0'}>{control}</div>
    </div>
  );
}

export function SettingsCollapsibleCard({
  title,
  subtitle,
  defaultOpen = false,
  children,
}: {
  title: string;
  subtitle?: string;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="overflow-hidden rounded-2xl border border-border bg-bg-secondary">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex min-h-[52px] w-full items-center justify-between gap-3 px-4 py-3 text-left hover:bg-bg-hover/70 transition-colors"
      >
        <div className="min-w-0">
          <div className="text-sm font-medium text-text-primary">{title}</div>
          {subtitle && <div className="mt-0.5 text-xs text-text-secondary">{subtitle}</div>}
        </div>
        <ChevronDown
          className={clsx(
            'h-4 w-4 shrink-0 text-text-secondary transition-transform duration-150',
            open && 'rotate-180',
          )}
        />
      </button>
      {open && <div className="border-t border-border/70 divide-y divide-border/70">{children}</div>}
    </div>
  );
}

/**
 * Bottom-docked save bar (intended for SettingsPaneLayout's `footer` slot).
 * Only shows the save button when there are actual unsaved changes or an error;
 * shows a lightweight status strip briefly when saved.
 */
export function SettingsStickySaveBar({
  dirty,
  saving,
  statusText,
  isError = false,
  saveLabel,
  onSave,
  extraAction,
}: {
  dirty: boolean;
  saving?: boolean;
  statusText?: string;
  isError?: boolean;
  saveLabel: string;
  onSave?: () => void;
  extraAction?: ReactNode;
}) {
  const showSaveAction = dirty || isError || Boolean(saving);
  if (!showSaveAction && !statusText) return null;
  return (
    <div className="shrink-0 flex flex-wrap items-center justify-between gap-3 border-t border-border bg-bg-secondary/95 px-4 py-2.5 backdrop-blur">
      <span
        role="status"
        className={clsx(
          'text-xs font-medium',
          isError
            ? 'text-error'
            : dirty
              ? 'text-amber-600 dark:text-amber-400'
              : 'text-emerald-600 dark:text-emerald-400',
        )}
      >
        {statusText}
      </span>
      {showSaveAction && (
        <div className="flex items-center gap-2">
          {extraAction}
          <button
            type={onSave ? 'button' : 'submit'}
            disabled={saving}
            onClick={onSave}
            className={settingsPrimaryButtonClass}
          >
            {saveLabel}
          </button>
        </div>
      )}
    </div>
  );
}
