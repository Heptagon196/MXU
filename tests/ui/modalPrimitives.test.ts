import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import {
  buildModalDialogClasses,
  createModalStackRegistry,
  ModalBody,
  ModalFooter,
  ModalHeader,
  parseModalZIndex,
  shouldDismissSheetSwipe,
} from '../../src/components/ui/Modal.tsx';

const here = dirname(fileURLToPath(import.meta.url));
const mxuRoot = resolve(here, '../..');

function collectTsxFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return collectTsxFiles(full);
    return entry.isFile() && full.endsWith('.tsx') ? [full] : [];
  });
}

function relativeLuminance(hex: string): number {
  const clean = hex.replace('#', '');
  const [r, g, b] = [0, 2, 4].map((offset) => {
    const channel = parseInt(clean.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.7152 * 0 + 0.0722 * b;
}

function contrastRatio(hexA: string, hexB: string): number {
  const lA = relativeLuminance(hexA) + 0.05;
  const lB = relativeLuminance(hexB) + 0.05;
  return Math.max(lA, lB) / Math.min(lA, lB);
}

test('parseModalZIndex extracts numeric layer from standard and arbitrary Tailwind classes', () => {
  assert.equal(parseModalZIndex(undefined), 50);
  assert.equal(parseModalZIndex(''), 50);
  assert.equal(parseModalZIndex('z-40'), 40);
  assert.equal(parseModalZIndex('z-50'), 50);
  assert.equal(parseModalZIndex('z-[150]'), 150);
  assert.equal(parseModalZIndex('z-[1200]'), 1200);
  assert.equal(parseModalZIndex('z-[1350]'), 1350);
  assert.equal(parseModalZIndex('z-[1450]'), 1450);
  assert.equal(parseModalZIndex('z-[1500]'), 1500);
  assert.equal(parseModalZIndex('fixed inset-0 z-[1320]'), 1320);
  assert.equal(parseModalZIndex('sm:z-50 z-[150]'), 150);
  assert.equal(parseModalZIndex('-z-10'), -10);
  assert.equal(parseModalZIndex('custom-class', 90), 90);
});

test('createModalStackRegistry orders modals by (zIndex, order) and prevents lower modals from stealing top status', () => {
  const registry = createModalStackRegistry();
  const drawer = Symbol('drawer-40');
  const editor = Symbol('editor-1300');
  const bgModal = Symbol('bg-modal-50');
  const subModal = Symbol('submodal-1350');
  const blockingFocus = Symbol('focus-1450');
  const lightbox = Symbol('lightbox-1500');
  const emptyRef = { current: null };

  assert.equal(registry.register(drawer, 40, emptyRef, null).isTopMost, true);
  assert.equal(registry.register(editor, 1300, emptyRef, null).isTopMost, true);
  assert.equal(registry.isTopMost(editor), true);
  assert.equal(registry.isTopMost(drawer), false);

  // Lower-z modal mounting AFTER higher-z editor MUST NOT become top or steal focus!
  assert.equal(registry.register(bgModal, 50, emptyRef, null).isTopMost, false);
  assert.equal(registry.isTopMost(editor), true);
  assert.equal(registry.isTopMost(bgModal), false);

  // Higher-z sub-modal, blocking FocusDialog, and lightbox stack above in strict z-order.
  assert.equal(registry.register(subModal, 1350, emptyRef, null).isTopMost, true);
  assert.equal(registry.register(blockingFocus, 1450, emptyRef, null).isTopMost, true);
  assert.equal(registry.register(lightbox, 1500, emptyRef, null).isTopMost, true);

  assert.deepEqual(
    registry.snapshot().map((entry) => entry.zIndex),
    [40, 50, 1300, 1350, 1450, 1500],
  );

  // Unregistering a lower modal while higher modals remain open reports wasTop=false.
  const bgRemoved = registry.unregister(bgModal);
  assert.equal(bgRemoved.wasTop, false);
  assert.equal(bgRemoved.nextTop?.id, lightbox);

  // Unregistering the top modal promotes the next highest visual layer (1450).
  const lightboxRemoved = registry.unregister(lightbox);
  assert.equal(lightboxRemoved.wasTop, true);
  assert.equal(lightboxRemoved.nextTop?.id, blockingFocus);

  // Same zIndex tie-breaks by registration order (LIFO).
  const secondFocus = Symbol('focus-1450-second');
  assert.equal(registry.register(secondFocus, 1450, emptyRef, null).isTopMost, true);
  assert.equal(registry.isTopMost(blockingFocus), false);
  const secondRemoved = registry.unregister(secondFocus);
  assert.equal(secondRemoved.wasTop, true);
  assert.equal(secondRemoved.nextTop?.id, blockingFocus);
});

test('shouldDismissSheetSwipe enforces >= 80px distance or fast downward flick >= 32px', () => {
  assert.equal(shouldDismissSheetSwipe(0, 0), false);
  assert.equal(shouldDismissSheetSwipe(45, 0.2), false);
  assert.equal(shouldDismissSheetSwipe(79, 0.3), false);
  assert.equal(shouldDismissSheetSwipe(80, 0.05), true);
  assert.equal(shouldDismissSheetSwipe(130, 0.1), true);
  assert.equal(shouldDismissSheetSwipe(32, 0.6), true);
  assert.equal(shouldDismissSheetSwipe(48, 0.9), true);
  // Tiny jitter even at high velocity should not accidentally dismiss
  assert.equal(shouldDismissSheetSwipe(18, 1.5), false);
});

test('ModalHeader, ModalBody, and ModalFooter support clean semantic props without conflicting utility classes', () => {
  const headerHtml = renderToStaticMarkup(
    React.createElement(ModalHeader, {
      title: 'Connection Settings',
      subtitle: 'Configure target device',
      titleId: 'modal-title-1',
      icon: React.createElement('span', { 'data-icon': 'true' }),
      badge: React.createElement('span', { 'data-badge': 'true' }, 'v2'),
      rightSlot: React.createElement('span', { 'data-slot': 'true' }, 'LIVE'),
      onClose: () => {},
      closeLabel: 'Close modal',
      closeTestId: 'modal-close-btn',
    }),
  );

  assert.match(headerHtml, /data-modal-header="true"/);
  assert.match(headerHtml, /id="modal-title-1"/);
  assert.match(headerHtml, /Connection Settings/);
  assert.match(headerHtml, /Configure target device/);
  assert.match(headerHtml, /bg-accent\/12 text-accent/);
  assert.match(headerHtml, /data-badge="true"/);
  assert.match(headerHtml, /data-slot="true"/);
  assert.match(headerHtml, /type="button"/);
  assert.match(headerHtml, /aria-label="Close modal"/);
  assert.match(headerHtml, /data-testid="modal-close-btn"/);
  assert.match(headerHtml, /min-h-\[40px\] min-w-\[40px\]/);
  assert.match(headerHtml, /sm:h-9/);

  // Compact density produces clean non-conflicting padding classes
  const compactHeaderHtml = renderToStaticMarkup(
    React.createElement(ModalHeader, {
      title: 'Web Viewer',
      density: 'compact',
    }),
  );
  const compactHeaderClasses = new Set(
    (/class="([^"]+)"/.exec(compactHeaderHtml)?.[1] ?? '').split(/\s+/),
  );
  assert.ok(compactHeaderClasses.has('px-3'));
  assert.ok(compactHeaderClasses.has('py-2.5'));
  assert.ok(compactHeaderClasses.has('sm:px-4'));
  assert.ok(!compactHeaderClasses.has('px-4'));
  assert.ok(!compactHeaderClasses.has('py-3'));
  assert.ok(!compactHeaderClasses.has('sm:px-5'));

  // Legacy className padding overrides also avoid conflicting defaults
  const legacyCompactHeaderHtml = renderToStaticMarkup(
    React.createElement(ModalHeader, {
      title: 'Legacy Viewer',
      className: 'px-3 py-2.5 sm:px-4',
    }),
  );
  const legacyCompactHeaderClasses = new Set(
    (/class="([^"]+)"/.exec(legacyCompactHeaderHtml)?.[1] ?? '').split(/\s+/),
  );
  assert.ok(legacyCompactHeaderClasses.has('px-3'));
  assert.ok(legacyCompactHeaderClasses.has('py-2.5'));
  assert.ok(legacyCompactHeaderClasses.has('sm:px-4'));
  assert.ok(!legacyCompactHeaderClasses.has('px-4'));
  assert.ok(!legacyCompactHeaderClasses.has('py-3'));
  assert.ok(!legacyCompactHeaderClasses.has('sm:px-5'));

  const customIconHeaderHtml = renderToStaticMarkup(
    React.createElement(ModalHeader, {
      title: 'Warning',
      icon: React.createElement('span'),
      iconClassName: 'bg-warning/15 text-warning',
    }),
  );
  assert.match(customIconHeaderHtml, /bg-warning\/15 text-warning/);
  assert.doesNotMatch(customIconHeaderHtml, /<button/);

  const bodyHtml = renderToStaticMarkup(
    React.createElement(ModalBody, { className: 'space-y-3' }, React.createElement('p', null, 'Body')),
  );
  assert.match(bodyHtml, /data-modal-body="true"/);
  assert.match(bodyHtml, /min-h-0 flex-1 overflow-y-auto px-4 sm:px-5 py-4 space-y-3/);

  // Semantic padding="none" & scroll="none" emit zero conflicting defaults
  const semanticBodyHtml = renderToStaticMarkup(
    React.createElement(
      ModalBody,
      { padding: 'none', scroll: 'none', surface: 'primary' },
      React.createElement('p', null, 'Embedded'),
    ),
  );
  assert.match(semanticBodyHtml, /\boverflow-hidden\b/);
  assert.match(semanticBodyHtml, /\bbg-bg-primary\b/);
  assert.doesNotMatch(semanticBodyHtml, /\boverflow-y-auto\b/);
  assert.doesNotMatch(semanticBodyHtml, /\bpx-4\b/);
  assert.doesNotMatch(semanticBodyHtml, /\bpy-4\b/);

  // Astra #26: overflow-x-auto must NOT strip default overflow-y-auto!
  const overflowXBodyHtml = renderToStaticMarkup(
    React.createElement(ModalBody, { className: 'overflow-x-auto' }, React.createElement('p', null, 'Wide')),
  );
  assert.match(overflowXBodyHtml, /\boverflow-y-auto\b/);
  assert.match(overflowXBodyHtml, /\boverflow-x-auto\b/);

  const customBodyHtml = renderToStaticMarkup(
    React.createElement(
      ModalBody,
      { className: 'flex flex-col overflow-hidden bg-bg-primary py-3.5' },
      React.createElement('p', null, 'Custom'),
    ),
  );
  assert.match(customBodyHtml, /overflow-hidden/);
  assert.doesNotMatch(customBodyHtml, /overflow-y-auto/);
  assert.doesNotMatch(customBodyHtml, /\bpy-4\b/);
  assert.match(customBodyHtml, /px-4 sm:px-5/);

  // Semantic ModalFooter align="between" & wrap
  const semanticFooterHtml = renderToStaticMarkup(
    React.createElement(
      ModalFooter,
      { align: 'between', wrap: true },
      React.createElement('button', { type: 'button' }, 'OK'),
    ),
  );
  assert.match(semanticFooterHtml, /\bflex-wrap\b/);
  assert.match(semanticFooterHtml, /\bjustify-between\b/);
  assert.doesNotMatch(semanticFooterHtml, /\bjustify-end\b/);

  const footerHtml = renderToStaticMarkup(
    React.createElement(
      ModalFooter,
      { className: 'justify-between' },
      React.createElement('button', { type: 'button' }, 'OK'),
    ),
  );
  assert.match(footerHtml, /border-t border-border px-4 py-3 sm:px-5 items-center bg-bg-tertiary\/40 justify-between/);
  assert.doesNotMatch(footerHtml, /\bjustify-end\b/);

  const customFooterHtml = renderToStaticMarkup(
    React.createElement(
      ModalFooter,
      { className: 'flex-col items-stretch justify-start bg-bg-secondary/95' },
      React.createElement('button', { type: 'button' }, 'Primary'),
    ),
  );
  assert.match(customFooterHtml, /bg-bg-secondary\/95/);
  assert.doesNotMatch(customFooterHtml, /bg-bg-tertiary\/40/);
  assert.doesNotMatch(customFooterHtml, /\bitems-center\b/);
  assert.doesNotMatch(customFooterHtml, /\bjustify-end\b/);
});

test('buildModalDialogClasses resolves semantic props and avoids fragile regex edge cases (Astra #26)', () => {
  const defaultClasses = buildModalDialogClasses({});
  const defaultBackdropTokens = new Set(defaultClasses.backdropClass.split(/\s+/));
  const defaultPanelTokens = new Set(defaultClasses.panelClass.split(/\s+/));
  assert.ok(defaultBackdropTokens.has('items-center'));
  assert.ok(defaultBackdropTokens.has('p-4'));
  assert.ok(defaultBackdropTokens.has('bg-black/50'));
  assert.ok(defaultPanelTokens.has('bg-bg-secondary'));
  assert.ok(defaultPanelTokens.has('rounded-2xl'));
  assert.ok(defaultPanelTokens.has('max-h-[85vh]'));
  assert.ok(defaultPanelTokens.has('border-border'));

  // Explicit semantic props
  const semanticSheet = buildModalDialogClasses({
    mobileVariant: 'sheet',
    surface: 'primary',
    size: '5xl',
  });
  const semanticTokens = new Set(semanticSheet.panelClass.split(/\s+/));
  assert.ok(semanticTokens.has('bg-bg-primary'));
  assert.ok(!semanticTokens.has('bg-bg-secondary'));
  assert.ok(semanticTokens.has('max-w-5xl'));

  // Astra #26: bg-gradient-* must NOT strip default bg-bg-secondary!
  const gradientPanel = buildModalDialogClasses({
    panelClassName: 'bg-gradient-to-b from-accent/10',
  });
  const gradientTokens = new Set(gradientPanel.panelClass.split(/\s+/));
  assert.ok(gradientTokens.has('bg-bg-secondary'));
  assert.ok(gradientTokens.has('bg-gradient-to-b'));

  // Astra #26: backdrop px-2 must preserve vertical py-4!
  const customPxBackdrop = buildModalDialogClasses({
    backdropClassName: 'px-2',
  });
  const pxBackdropTokens = new Set(customPxBackdrop.backdropClass.split(/\s+/));
  assert.ok(pxBackdropTokens.has('px-2'));
  assert.ok(pxBackdropTokens.has('py-4'));
  assert.ok(!pxBackdropTokens.has('p-4'));

  // Legacy panelClassName bg-bg-primary override still suppresses default bg-bg-secondary
  const customBgPanel = buildModalDialogClasses({
    mobileVariant: 'sheet',
    panelClassName: 'max-w-3xl bg-bg-primary',
  });
  const customBackdropTokens = new Set(customBgPanel.backdropClass.split(/\s+/));
  const customPanelTokens = new Set(customBgPanel.panelClass.split(/\s+/));
  assert.ok(customPanelTokens.has('bg-bg-primary'));
  assert.ok(!customPanelTokens.has('bg-bg-secondary'));
  assert.ok(customBackdropTokens.has('items-end'));
  assert.ok(customBackdropTokens.has('sm:items-center'));
  assert.ok(customBackdropTokens.has('p-0'));
  assert.ok(customBackdropTokens.has('sm:p-4'));
  assert.ok(customPanelTokens.has('rounded-t-2xl'));
  assert.ok(customPanelTokens.has('sm:rounded-2xl'));
  assert.ok(customPanelTokens.has('max-h-[90dvh]'));
  assert.ok(customPanelTokens.has('sm:max-h-[85vh]'));
  assert.ok(customPanelTokens.has('pb-[env(safe-area-inset-bottom)]'));
  assert.ok(customPanelTokens.has('sm:pb-0'));
});

test('OnboardingOverlay.hasActiveModal detects native dialog[open], visible [aria-modal="true"], and ignores hidden modals', async () => {
  const server = await createServer({
    root: mxuRoot,
    configFile: false,
    cacheDir: join(mxuRoot, '.cache', 'modal-primitives-tests'),
    optimizeDeps: { noDiscovery: true, include: [] },
    resolve: { alias: { '@': join(mxuRoot, 'src') } },
    server: { middlewareMode: true, hmr: false, watch: null },
    appType: 'custom',
  });

  try {
    const { hasActiveModal } = await server.ssrLoadModule(
      '/src/components/OnboardingOverlay.tsx',
    );
    let capturedSelector = '';
    const emptyRoot = {
      querySelectorAll(selector: string) {
        capturedSelector = selector;
        return [] as unknown as NodeListOf<Element>;
      },
    };
    assert.equal(hasActiveModal(emptyRoot), false);
    assert.ok(capturedSelector.includes('dialog[open]'));
    assert.ok(capturedSelector.includes('[aria-modal="true"]'));
    assert.ok(capturedSelector.includes('[role="dialog"][aria-modal="true"]'));
    assert.ok(capturedSelector.includes('[role="alertdialog"][aria-modal="true"]'));
    assert.ok(capturedSelector.includes('.fixed.inset-0.z-50'));

    const visibleDialogStub = {
      hasAttribute: () => false,
      getAttribute: () => null,
      matches: () => false,
      closest: () => null,
      getClientRects: () => [{ width: 320, height: 240 }],
    };
    assert.equal(
      hasActiveModal({ querySelectorAll: () => [visibleDialogStub] as unknown as NodeListOf<Element> }),
      true,
    );

    const hiddenDialogStub = {
      hasAttribute: (attr: string) => attr === 'hidden',
      getAttribute: () => null,
      matches: () => false,
      closest: () => null,
      getClientRects: () => [],
    };
    assert.equal(
      hasActiveModal({ querySelectorAll: () => [hiddenDialogStub] as unknown as NodeListOf<Element> }),
      false,
    );

    const ariaHiddenNonPlaceholderStub = {
      hasAttribute: () => false,
      getAttribute: (attr: string) => (attr === 'aria-hidden' ? 'true' : null),
      matches: () => false,
      closest: () => null,
      getClientRects: () => [{ width: 320, height: 240 }],
    };
    assert.equal(
      hasActiveModal({
        querySelectorAll: () => [ariaHiddenNonPlaceholderStub] as unknown as NodeListOf<Element>,
      }),
      false,
    );

    // WelcomeDialog Suspense fallback `.fixed.inset-0.z-50` with `aria-hidden` must still count as active!
    const welcomePlaceholderStub = {
      hasAttribute: () => false,
      getAttribute: (attr: string) => (attr === 'aria-hidden' ? 'true' : null),
      matches: (sel: string) => sel === '.fixed.inset-0.z-50',
      closest: () => null,
      getClientRects: () => [{ width: 1280, height: 720 }],
    };
    assert.equal(
      hasActiveModal({
        querySelectorAll: () => [welcomePlaceholderStub] as unknown as NodeListOf<Element>,
      }),
      true,
    );
  } finally {
    await server.close();
  }
});

test('Zero un-portaled bare fixed inset-0 modals remain under src/components/', () => {
  const componentsDir = resolve(mxuRoot, 'src/components');
  const files = collectTsxFiles(componentsDir);
  const allowedFixedInset0 = new Set([
    'src/components/ui/Modal.tsx',
    'src/components/WelcomeDialog.tsx',
  ]);

  for (const file of files) {
    const rel = relative(mxuRoot, file).replace(/\\/g, '/');
    const content = readFileSync(file, 'utf8');
    if (content.includes('fixed inset-0')) {
      assert.ok(
        allowedFixedInset0.has(rel),
        `Unexpected bare fixed inset-0 overlay in ${rel}; migrate to ModalDialog/ModalPortal`,
      );
      if (rel === 'src/components/WelcomeDialog.tsx') {
        assert.match(
          content,
          /<div className="fixed inset-0 z-50 pointer-events-none" aria-hidden \/>/,
          'WelcomeDialog should only keep the pointer-events-none loading placeholder for OnboardingOverlay',
        );
      }
    }
  }
});

test('Core modal primitives uphold P0 ConfirmDialog safety, P1 FocusDialogs layering, P2 wallpaper sync & Escape coordination', () => {
  const modalSource = readFileSync(resolve(mxuRoot, 'src/components/ui/Modal.tsx'), 'utf8');
  assert.match(modalSource, /export function isTopMostModal/);
  assert.match(modalSource, /export function parseModalZIndex/);
  assert.match(modalSource, /export function useBackdropPointerClose/);
  assert.match(modalSource, /export function useSheetSwipeToDismiss/);
  assert.match(modalSource, /event\.defaultPrevented \|\| event\.isComposing \|\| event\.repeat/);
  assert.doesNotMatch(modalSource, /onMouseDown=\{\(event\)/);

  // P0 #1: ConfirmDialog MUST NOT hijack Enter via document keydown listener; footer must wrap
  const confirmSource = readFileSync(resolve(mxuRoot, 'src/components/ConfirmDialog.tsx'), 'utf8');
  assert.match(confirmSource, /<ModalDialog\b/);
  assert.match(confirmSource, /initialFocusRef=\{cancelBtnRef\}/);
  assert.match(confirmSource, /<ModalFooter\s+wrap\b/);
  assert.doesNotMatch(confirmSource, /addEventListener\(\s*['"]keydown['"]/);
  assert.match(confirmSource, /bg-red-600 text-white hover:bg-red-700/);
  assert.doesNotMatch(confirmSource, /text-black/);
  assert.ok(contrastRatio('#dc2626', '#ffffff') >= 4.5);

  // P1 #17 & P2 #29: Blocking FocusDialog elevates to z-[1450] and disables Escape/backdrop close
  const focusSource = readFileSync(resolve(mxuRoot, 'src/components/FocusDialogs.tsx'), 'utf8');
  assert.match(focusSource, /<ModalDialog\b/);
  assert.match(focusSource, /z-\[1450\]/);
  assert.match(focusSource, /closeOnBackdrop=\{false\}/);
  assert.match(focusSource, /closeOnEscape=\{!dialog\.blocking && !busy\}/);

  // P2 #27: App.tsx syncs .has-background-image onto document.documentElement for ModalPortal surfaces
  const appSource = readFileSync(resolve(mxuRoot, 'src/App.tsx'), 'utf8');
  assert.match(
    appSource,
    /document\.documentElement\.classList\.toggle\(\s*'has-background-image'/,
  );

  const indexCss = readFileSync(resolve(mxuRoot, 'src/index.css'), 'utf8');
  assert.match(indexCss, /\.has-background-image\s+\.mxu-overlay-surface\s*\{/);
  assert.match(
    indexCss,
    /@media\s*\(prefers-reduced-transparency:\s*reduce\)\s*\{[\s\S]*?\.has-background-image\s+\.mxu-overlay-surface\s*\{[\s\S]*?backdrop-filter:\s*none;/,
  );

  // P1 #16 & P2 #29: OptionEditor capture-phase Escape + ScreenshotPanel/DashboardView context menu Esc order
  const optionEditorSource = readFileSync(
    resolve(mxuRoot, 'src/components/OptionEditor.tsx'),
    'utf8',
  );
  assert.match(optionEditorSource, /document\.addEventListener\(\s*'keydown',\s*handleDocumentEscape,\s*true\s*\)/);

  const screenshotSource = readFileSync(
    resolve(mxuRoot, 'src/components/ScreenshotPanel.tsx'),
    'utf8',
  );
  assert.match(screenshotSource, /id="fgaa-mobile-screenshot-modal"/);
  assert.match(screenshotSource, /mobileVariant="sheet"/);
  assert.match(screenshotSource, /zIndexClass="z-\[1500\]"/);
  assert.match(screenshotSource, /if\s*\(menuState\.isOpen\)\s*\{\s*hideMenu\(\);/);

  const dashboardSource = readFileSync(
    resolve(mxuRoot, 'src/components/DashboardView.tsx'),
    'utf8',
  );
  assert.match(dashboardSource, /<ModalDialog[\s\S]*?zIndexClass="z-\[1500\]"/);
  assert.match(dashboardSource, /if\s*\(menuState\.isOpen\)\s*\{\s*hideMenu\(\);/);

  const badPathSource = readFileSync(resolve(mxuRoot, 'src/components/BadPathModal.tsx'), 'utf8');
  assert.match(badPathSource, /role="alertdialog"/);
  assert.match(badPathSource, /closeOnBackdrop=\{false\}/);
  assert.match(badPathSource, /closeOnEscape=\{false\}/);

  const installSource = readFileSync(
    resolve(mxuRoot, 'src/components/InstallConfirmModal.tsx'),
    'utf8',
  );
  assert.match(installSource, /<ModalDialog\b/);
  assert.match(installSource, /mobileVariant="sheet"/);
  assert.match(installSource, /max-w-2xl/);
  assert.match(installSource, /closeOnBackdrop=\{!isInstalling\}/);
  assert.match(installSource, /closeOnEscape=\{!isInstalling\}/);
  assert.doesNotMatch(installSource, /min-w-\[500px\]/);
  assert.doesNotMatch(installSource, /w-\[50vw\]/);

  const vcRedistSource = readFileSync(resolve(mxuRoot, 'src/components/VCRedistModal.tsx'), 'utf8');
  assert.match(vcRedistSource, /<ModalDialog\b/);
  assert.match(vcRedistSource, /closeOnBackdrop=\{canClose\}/);
  assert.match(vcRedistSource, /closeOnEscape=\{canClose\}/);

  const versionWarningSource = readFileSync(
    resolve(mxuRoot, 'src/components/app/VersionWarningModal.tsx'),
    'utf8',
  );
  assert.match(versionWarningSource, /<ModalDialog\b/);
  assert.doesNotMatch(versionWarningSource, /aria-label="Close"/);

  const permissionSource = readFileSync(
    resolve(mxuRoot, 'src/components/toolbar/PermissionModal.tsx'),
    'utf8',
  );
  assert.match(permissionSource, /<ModalDialog\b/);
  assert.match(permissionSource, /closeOnBackdrop=\{!isRestarting\}/);
  assert.match(permissionSource, /closeOnEscape=\{!isRestarting\}/);

  const welcomeSource = readFileSync(resolve(mxuRoot, 'src/components/WelcomeDialog.tsx'), 'utf8');
  assert.match(welcomeSource, /<ModalDialog\b/);
  assert.match(welcomeSource, /mobileVariant="sheet"/);

  const customAccentSource = readFileSync(
    resolve(mxuRoot, 'src/components/settings/CustomAccentModal.tsx'),
    'utf8',
  );
  assert.match(customAccentSource, /<ModalDialog\b/);
  assert.match(customAccentSource, /mobileVariant="sheet"/);
  assert.match(customAccentSource, /onEscape=\{handleEscape\}/);
  assert.match(customAccentSource, /textOnFill\(/);

  const exportLogsSource = readFileSync(
    resolve(mxuRoot, 'src/components/settings/ExportLogsModal.tsx'),
    'utf8',
  );
  assert.match(exportLogsSource, /<ModalDialog\b/);
  assert.match(exportLogsSource, /panelTabIndex=\{-1\}/);
  assert.match(exportLogsSource, /initialFocusRef=\{panelRef\}/);
  assert.match(exportLogsSource, /closeOnBackdrop=\{canClose\}/);
  assert.match(exportLogsSource, /closeOnEscape=\{canClose\}/);

  const androidConnSource = readFileSync(
    resolve(mxuRoot, 'src/components/connection/AndroidConnectionModal.tsx'),
    'utf8',
  );
  assert.match(androidConnSource, /<ModalDialog\b/);
  assert.match(androidConnSource, /mobileVariant="sheet"/);
  assert.match(androidConnSource, /backdropId="fgaa-connection-modal-backdrop"/);
  assert.match(androidConnSource, /id="fgaa-connection-modal"/);
  assert.match(androidConnSource, /closeTestId="android-connection-modal-close"/);
  assert.doesNotMatch(androidConnSource, /h-7 w-7/);

  const migratedFiles = [
    'src/components/ui/Modal.tsx',
    'src/components/ConfirmDialog.tsx',
    'src/components/BadPathModal.tsx',
    'src/components/InstallConfirmModal.tsx',
    'src/components/VCRedistModal.tsx',
    'src/components/app/VersionWarningModal.tsx',
    'src/components/toolbar/PermissionModal.tsx',
    'src/components/FocusDialogs.tsx',
    'src/components/WelcomeDialog.tsx',
    'src/components/ScreenshotPanel.tsx',
    'src/components/settings/CustomAccentModal.tsx',
    'src/components/settings/ExportLogsModal.tsx',
    'src/components/connection/AndroidConnectionModal.tsx',
  ];

  for (const rel of migratedFiles) {
    const src = readFileSync(resolve(mxuRoot, rel), 'utf8');
    assert.doesNotMatch(
      src,
      /\b(?:bg-white|bg-gray-|bg-slate-|text-gray-|text-slate-|text-black)\b|bg-accent\s+text-white/,
      `Forbidden neutral or contrast-breaking color class found in ${rel}`,
    );
  }
});
