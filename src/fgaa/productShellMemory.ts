import type { ProductPage } from './shellNavigationStore';

export type MountedPagesMap = Record<ProductPage, boolean>;

export interface TrimMountedPagesInput {
  activePage: ProductPage;
  android: boolean;
  documentHidden: boolean;
  battleRunning: boolean;
  battleDirty: boolean;
  hasRecoveryDraft: boolean;
  drawerOpen: boolean;
  assistantStreaming: boolean;
}

/**
 * Computes which ProductShell tabs should stay mounted under background/battle/Android trim.
 *
 * Invariants:
 * - `automation` is NEVER unmounted once mounted (keeps task orchestration & callbacks alive).
 * - `battle` is NEVER unmounted while `battleDirty` or `hasRecoveryDraft` is true.
 * - `battle` and `settings` stay mounted on Android while `drawerOpen` is true (portal targets).
 * - `assistant` stays mounted while an AI response stream is actively running.
 * - On Desktop while visible, already-mounted tabs remain mounted for instant switching.
 * - On Desktop while hidden, inactive heavy tabs (`chaldea`, `logs`, `assistant`, `settings`) are unmounted.
 * - On Android while hidden, heavy non-essential tabs are unmounted (even if `activePage` was one of them;
 *   returning to `visible` immediately remounts `activePage`).
 * - On Android while visible, inactive heavy tabs (`chaldea`, `logs`, `assistant`, `settings`, and clean `battle`
 *   during active battle) are unmounted to keep WebView decoded bitmap memory bounded.
 */
export function computeTrimmedMountedPages(
  prev: MountedPagesMap,
  input: TrimMountedPagesInput,
): MountedPagesMap {
  const {
    activePage,
    android,
    documentHidden,
    battleRunning,
    battleDirty,
    hasRecoveryDraft,
    drawerOpen,
    assistantStreaming,
  } = input;

  // Desktop in the foreground keeps visited tabs mounted for smooth tab switching.
  if (!android && !documentHidden) {
    return prev;
  }

  const preserveBattle =
    battleDirty ||
    hasRecoveryDraft ||
    (android && drawerOpen) ||
    (!documentHidden && activePage === 'battle') ||
    (!android && activePage === 'battle') ||
    (!android && !battleRunning && prev.battle);

  // On Desktop, keep the currently selected page mounted while minimized so any in-progress local
  // form state (e.g. Settings) is never discarded; unmount all *inactive* heavy pages instead.
  // On Android, when backgrounded (`documentHidden`), also unmount non-essential active pages
  // (`chaldea`, `logs`, idle `assistant`, and `settings` during battle) so WebView releases decoded
  // bitmaps while FGO runs in the foreground; returning to `visible` immediately remounts `activePage`.
  const keepIfActive = (tab: ProductPage): boolean =>
    android ? !documentHidden && activePage === tab : activePage === tab;

  const next: MountedPagesMap = {
    // NEVER unmount automation once mounted.
    automation: prev.automation,
    // Keep battle mounted if dirty, has recovery draft, drawer portal active, or active/visible.
    battle: prev.battle && preserveBattle,
    // Heavy Wiki DOM with decoded FgoAssetImage bitmaps: drop when backgrounded or inactive on Android.
    chaldea: prev.chaldea && keepIfActive('chaldea'),
    // Android dedicated logs tab: drop when backgrounded or inactive.
    logs: prev.logs && keepIfActive('logs'),
    // AI Assistant: keep if actively streaming or active (and visible on Android).
    assistant: prev.assistant && (assistantStreaming || keepIfActive('assistant')),
    // Settings: keep if Android drawer portal needs it, or active (unless hidden during Android battle).
    settings:
      prev.settings &&
      ((android && drawerOpen) ||
        (!android && activePage === 'settings') ||
        (android && !documentHidden && activePage === 'settings') ||
        (android && documentHidden && !battleRunning && activePage === 'settings')),
  };

  if (
    next.automation === prev.automation &&
    next.battle === prev.battle &&
    next.chaldea === prev.chaldea &&
    next.logs === prev.logs &&
    next.assistant === prev.assistant &&
    next.settings === prev.settings
  ) {
    return prev;
  }
  return next;
}
