import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const mxuRoot = resolve(here, '../..');
const fgaaDir = resolve(mxuRoot, 'src/fgaa');

function listFiles(dir: string, suffix: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFiles(full, suffix));
    } else if (entry.isFile() && entry.name.endsWith(suffix)) {
      out.push(full);
    }
  }
  return out;
}

test('ConfigSubpage integrates layered modal stack, real sheet swipe-to-dismiss, and four-edge safe-area tokens', () => {
  const tsx = readFileSync(resolve(fgaaDir, 'ConfigSubpage.tsx'), 'utf8');
  const css = readFileSync(resolve(fgaaDir, 'battlePreferences.css'), 'utf8');

  // TSX structure: layered stack at zIndex 150, topmost right-click guard, pointer backdrop close & sheet swipe
  assert.match(tsx, /import\s*\{\s*ArrowLeft,\s*X\s*\}\s*from\s*'lucide-react'/);
  assert.match(tsx, /isTopMostModal/);
  assert.match(tsx, /useBackdropPointerClose/);
  assert.match(tsx, /useSheetSwipeToDismiss/);
  assert.match(tsx, /zIndex:\s*150/);
  assert.match(tsx, /if\s*\(!isTopMostModal\(modalId\)\)\s*return;/);
  assert.match(tsx, /!root\.current\.contains\(event\.target\)/);
  assert.match(tsx, /fga-config-dialog-handle/);
  assert.match(tsx, /data-modal-mobile-handle="true"/);
  assert.match(tsx, /aria-label=\{\`\$\{t\('battleLibrary\.close'\)\} \$\{title\}\`\}/);
  assert.doesNotMatch(tsx, /aria-label=\{t\('battleLibrary\.close'\)\}/);
  assert.match(tsx, /aria-label=\{t\('skill\.back'\)\}/);
  assert.match(tsx, /role="dialog"/);
  assert.match(tsx, /aria-modal="true"/);
  assert.match(tsx, /mxu-overlay-surface/);
  assert.match(tsx, /data-native-insets/);

  // CSS compact dialog backdrop & card tokens
  assert.match(css, /\.fga-config-dialog-backdrop\s*\{[\s\S]*?background:\s*rgb\(0 0 0 \/ 0\.5\);/);
  assert.match(css, /\.fga-config-dialog-backdrop\s*\{[\s\S]*?backdrop-filter:\s*blur\(4px\);/);
  assert.doesNotMatch(css, /background:\s*#0005;/);
  assert.match(
    css,
    /\.fga-config-subpage\.fga-config-dialog\s*\{[\s\S]*?border-radius:\s*16px;[\s\S]*?border:\s*1px solid var\(--color-border\);[\s\S]*?background:\s*var\(--color-bg-secondary\);[\s\S]*?box-shadow:\s*var\(--shadow-lg\);/,
  );

  // Mobile bottom-sheet presentation for compact dialogs
  assert.match(
    css,
    /@media\s*\(max-width:\s*639px\)\s*\{[\s\S]*?\.fga-config-dialog-backdrop[\s\S]*?align-items:\s*flex-end;[\s\S]*?padding:\s*0;[\s\S]*?\.fga-config-subpage\.fga-config-dialog\s*\{[\s\S]*?border-radius:\s*16px 16px 0 0;[\s\S]*?padding-bottom:\s*var\(--fga-safe-bottom\);/,
  );

  // Fullscreen 4-edge safe-area variables (including landscape left/right notches) with native-insets zeroing to avoid double padding
  assert.match(css, /--fga-safe-top:\s*env\(safe-area-inset-top,\s*0px\);/);
  assert.match(css, /--fga-safe-right:\s*env\(safe-area-inset-right,\s*0px\);/);
  assert.match(css, /--fga-safe-bottom:\s*env\(safe-area-inset-bottom,\s*0px\);/);
  assert.match(css, /--fga-safe-left:\s*env\(safe-area-inset-left,\s*0px\);/);
  assert.match(
    css,
    /\.fga-config-subpage\[data-native-insets='true'\]\s*\{[\s\S]*?--fga-safe-left:\s*0px;[\s\S]*?\}/,
  );
  assert.match(
    css,
    /\.fga-config-subpage\s*>\s*header,[\s\S]*?padding:\s*calc\(12px \+ var\(--fga-safe-top\)\)\s+calc\(16px \+ var\(--fga-safe-right\)\)\s+12px\s+calc\(16px \+ var\(--fga-safe-left\)\);/,
  );
  assert.match(
    css,
    /\.fga-config-subpage:not\(\.fga-config-dialog\)\s*>\s*\.fga-config-subpage-content\s*\{[\s\S]*?padding-left:\s*calc\(16px \+ var\(--fga-safe-left\)\);[\s\S]*?padding-right:\s*calc\(16px \+ var\(--fga-safe-right\)\);/,
  );
  assert.match(
    css,
    /\.fga-config-subpage\s*>\s*header button,[\s\S]*?min-width:\s*36px;[\s\S]*?min-height:\s*36px;[\s\S]*?border-radius:\s*10px;/,
  );
  assert.match(
    css,
    /\.fga-config-subpage-footer\s*\{[\s\S]*?var\(--fga-safe-bottom\)[\s\S]*?var\(--fga-safe-left\)[\s\S]*?background:\s*var\(--color-bg-secondary\);/,
  );
});

test('NavigationDrawer uses unified ModalPortal + focus trap at z-40 instead of native <dialog>.showModal()', () => {
  const tsx = readFileSync(resolve(fgaaDir, 'NavigationDrawer.tsx'), 'utf8');
  assert.doesNotMatch(tsx, /<dialog\b/, 'NavigationDrawer must not use native <dialog> Top Layer');
  assert.doesNotMatch(tsx, /\.showModal\s*\(/, 'NavigationDrawer must not call showModal()');
  assert.match(tsx, /<ModalPortal>/);
  assert.match(tsx, /useModalFocusTrap\(/);
  assert.match(tsx, /zIndex:\s*40/);
  assert.match(tsx, /\bz-40\b/);
  assert.match(tsx, /useBackdropPointerClose/);
  assert.match(tsx, /role="dialog"/);
  assert.match(tsx, /aria-modal="true"/);
  assert.match(tsx, /mxu-overlay-surface/);
  assert.match(tsx, /text-sm font-semibold text-text-primary/);
  assert.match(tsx, /h-9 w-9[\s\S]*?rounded-xl border border-border\/80 bg-bg-primary\/80/);
  assert.match(tsx, /env\(safe-area-inset-top,\s*0px\)/);
  assert.match(tsx, /env\(safe-area-inset-bottom,\s*0px\)/);
  assert.match(tsx, /env\(safe-area-inset-left,\s*0px\)/);

  // BattleLibraryPage closes mobile drawer before opening business modals
  const battleLib = readFileSync(resolve(fgaaDir, 'BattleLibraryPage.tsx'), 'utf8');
  assert.match(battleLib, /const closeDrawerThenOpen\s*=/);
  assert.match(battleLib, /closeDrawerThenOpen\(\(\) =>\s*setDeleting\(/);
  assert.match(battleLib, /closeDrawerThenOpen\(\(\) =>\s*\{[\s\S]*?setShowCreateCollection\(true\)/);
  assert.match(battleLib, /closeDrawerThenOpen\(\(\) =>\s*setRepoModalState\(/);
  assert.match(battleLib, /closeDrawerThenOpen\(\(\) =>\s*setPlazaState\(/);
});

test('InAppWebViewerModal, MaterialListModal, and FGAA modals adopt clean semantic Modal props', () => {
  const webViewer = readFileSync(resolve(fgaaDir, 'InAppWebViewerModal.tsx'), 'utf8');
  const materialStrip = readFileSync(resolve(fgaaDir, 'ai/MaterialStripWidget.tsx'), 'utf8');
  const traitPicker = readFileSync(resolve(fgaaDir, 'chaldea/TraitPickerModal.tsx'), 'utf8');
  const traitFilterView = readFileSync(resolve(fgaaDir, 'chaldea/WikiTraitFilterView.tsx'), 'utf8');
  const pareto = readFileSync(resolve(fgaaDir, 'telemetry/ParetoComparisonModal.tsx'), 'utf8');

  for (const [name, src] of [
    ['InAppWebViewerModal.tsx', webViewer],
    ['MaterialStripWidget.tsx', materialStrip],
  ] as const) {
    assert.doesNotMatch(src, /\bModalPortal\b/, `${name} must use ModalDialog instead of raw ModalPortal`);
    assert.doesNotMatch(src, /\bfixed inset-0\b/, `${name} must not hand-roll fixed inset-0 backdrop`);
    assert.match(src, /<ModalDialog\b/, `${name} must render ModalDialog`);
    assert.match(src, /mobileVariant="sheet"/, `${name} must enable mobileVariant="sheet"`);
    assert.match(src, /<ModalHeader\b/, `${name} must use ModalHeader`);
  }

  // Semantic props replace conflicting class overrides
  assert.match(webViewer, /size="5xl"/);
  assert.match(webViewer, /density="compact"/);
  assert.doesNotMatch(webViewer, /className="px-3 py-2\.5 sm:px-4"/);

  assert.match(traitPicker, /surface="primary"/);
  assert.match(traitPicker, /size="2xl"/);
  assert.match(traitPicker, /<ModalFooter\s+align="between"\s+wrap/);

  assert.match(traitFilterView, /surface="primary"/);
  assert.match(traitFilterView, /size="lg"/);

  assert.match(pareto, /surface="primary"/);
  assert.match(pareto, /size="6xl"/);
  assert.doesNotMatch(pareto, /panelClassName="[^"]*bg-bg-primary/);

  // Preserved testids
  assert.match(webViewer, /data-testid="in-app-web-viewer-modal"/);
  assert.match(webViewer, /data-testid="in-app-web-viewer-iframe"/);
  assert.match(webViewer, /data-testid="in-app-web-viewer-external-btn"/);
  assert.match(materialStrip, /data-testid="ai-material-list-modal"/);
});

test('mobile-heavy FGAA modals, Escape consumption, and FormationEditor sub-modals preserve clean z-index stacking', () => {
  const sheetModals = [
    'updates/BackgroundUpdateCenterModal.tsx',
    'AutomationComponentPromptModal.tsx',
    'ai/AiModelPickerModal.tsx',
    'ai/AiProviderPresetModal.tsx',
    'laplace/ChaldeaAccountSyncModal.tsx',
    'telemetry/ParetoComparisonModal.tsx',
    'chaldea/TraitPickerModal.tsx',
    'chaldea/ServantTraitFilterModal.tsx',
    'chaldea/ServantDetailToc.tsx',
    'chaldea/ChaldeaWikiPage.tsx',
    'chaldea/WikiTraitFilterView.tsx',
    'chaldea/WikiDetailViews.tsx',
    'chaldea/voice/VoiceLineAsrControls.tsx',
    'laplace/ChaldeaTeamsSearchPage.tsx',
    'BattleLibraryPage.tsx',
    'BranchSynthReviewModal.tsx',
  ];

  for (const rel of sheetModals) {
    const src = readFileSync(resolve(fgaaDir, rel), 'utf8');
    assert.match(src, /mobileVariant="sheet"/, `${rel} should use mobileVariant="sheet"`);
  }

  // Landscape-aware conditional editor modals switch to sheet outside compact landscape
  for (const rel of [
    'BranchConvergeModal.tsx',
    'BranchRouterModal.tsx',
    'CardPickProgramModal.tsx',
  ]) {
    const src = readFileSync(resolve(fgaaDir, rel), 'utf8');
    assert.match(
      src,
      /mobileVariant=\{compactLandscape \? 'center' : 'sheet'\}/,
      `${rel} should use sheet outside compact landscape`,
    );
  }

  // BranchRouterModal inline Escape handler calls preventDefault() alongside stopPropagation() for Android Back
  const branchRouter = readFileSync(resolve(fgaaDir, 'BranchRouterModal.tsx'), 'utf8');
  assert.match(
    branchRouter,
    /e\.key === 'Escape'[\s\S]*?e\.preventDefault\(\);[\s\S]*?e\.stopPropagation\(\);/,
  );

  // FormationEditor sub-modals migrated to independent ModalDialog at z-[1350] with layered editor zIndex
  const formationEditor = readFileSync(resolve(fgaaDir, 'FormationEditor.tsx'), 'utf8');
  assert.doesNotMatch(
    formationEditor,
    /formation-submodal-backdrop/,
    'FormationEditor inner sub-modals must migrate to independent ModalDialog',
  );
  assert.match(formationEditor, /zIndex:\s*1200/);
  const formationSubModalCount = (formationEditor.match(/zIndexClass="z-\[1350\]"/g) ?? []).length;
  assert.equal(
    formationSubModalCount,
    3,
    'FormationEditor must render its 3 sub-modals (form switch, mystic code clear, clear party ConfirmDialog) at z-[1350]',
  );

  // FgoBattleStageEditor registers explicit zIndex: 1300
  const stageEditor = readFileSync(resolve(fgaaDir, 'FgoBattleStageEditor.tsx'), 'utf8');
  assert.match(stageEditor, /zIndex:\s*1300/);

  // Editor stacking order invariants
  assert.match(branchRouter, /zIndexClass\s*=\s*'z-\[1320\]'/);
  assert.match(
    readFileSync(resolve(fgaaDir, 'BranchConvergeModal.tsx'), 'utf8'),
    /zIndexClass\s*=\s*'z-\[1320\]'/,
  );
  assert.match(
    readFileSync(resolve(fgaaDir, 'BranchSynthReviewModal.tsx'), 'utf8'),
    /zIndexClass\s*=\s*'z-\[1320\]'/,
  );
  assert.match(
    readFileSync(resolve(fgaaDir, 'CardPickProgramModal.tsx'), 'utf8'),
    /zIndexClass\s*=\s*'z-\[1330\]'/,
  );
  assert.match(
    readFileSync(resolve(fgaaDir, 'SkillEditor.tsx'), 'utf8'),
    /zIndexClass="z-\[1340\]"/,
  );
});

test('src/fgaa has zero un-portaled fixed inset-0 modals and zero hardcoded theme-violating colors in harmonized modals', () => {
  const allowedFixedInset0 = new Set([
    resolve(fgaaDir, 'NavigationDrawer.tsx'),
    resolve(fgaaDir, 'chaldea/WikiDetailViews.tsx'),
    resolve(fgaaDir, 'laplace/LaplaceVerticalEditor.tsx'),
  ]);

  for (const file of listFiles(fgaaDir, '.tsx')) {
    const src = readFileSync(file, 'utf8');
    if (/\bfixed inset-0\b/.test(src)) {
      assert.ok(
        allowedFixedInset0.has(file),
        `Unexpected fixed inset-0 overlay in ${file}; migrate to ModalDialog or verify ModalPortal + focus trap`,
      );
      assert.match(src, /<ModalPortal>/);
      assert.match(src, /useModalFocusTrap/);
    }
  }

  const ownedModalFiles = [
    'ConfigSubpage.tsx',
    'NavigationDrawer.tsx',
    'InAppWebViewerModal.tsx',
    'ai/MaterialStripWidget.tsx',
    'updates/BackgroundUpdateCenterModal.tsx',
    'AutomationComponentPromptModal.tsx',
    'ai/AiModelPickerModal.tsx',
    'ai/AiProviderPresetModal.tsx',
    'laplace/ChaldeaAccountSyncModal.tsx',
    'telemetry/ParetoComparisonModal.tsx',
    'chaldea/TraitPickerModal.tsx',
    'chaldea/ServantTraitFilterModal.tsx',
    'chaldea/ServantDetailToc.tsx',
    'chaldea/WikiTraitFilterView.tsx',
    'chaldea/voice/VoiceLineAsrControls.tsx',
    'laplace/ChaldeaTeamsSearchPage.tsx',
    'BranchConvergeModal.tsx',
    'BranchRouterModal.tsx',
    'BranchSynthReviewModal.tsx',
    'CardPickProgramModal.tsx',
    'SkillEditor.tsx',
  ];

  const forbiddenColorPattern =
    /\b(?:bg-white|bg-gray-\d+|bg-slate-\d+|text-gray-\d+|bg-accent\s+text-white)\b/;
  for (const rel of ownedModalFiles) {
    const src = readFileSync(resolve(fgaaDir, rel), 'utf8');
    assert.doesNotMatch(
      src,
      forbiddenColorPattern,
      `${rel} must not use hardcoded neutral colors or bg-accent text-white`,
    );
  }
});
