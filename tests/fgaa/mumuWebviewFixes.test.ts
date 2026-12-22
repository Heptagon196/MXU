import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const here = dirname(fileURLToPath(import.meta.url));
const mxuRoot = resolve(here, '../..');

test('ScreenshotPanel modal Escape handler prevents default and stops propagation', async () => {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  });
  const server = await createServer({
    root: mxuRoot,
    server: { middlewareMode: true, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: 'custom',
  });

  try {
    const { handleScreenshotModalKeyDown } = await server.ssrLoadModule(
      '/src/components/ScreenshotPanel.tsx',
    );

    let prevented = false;
    let stopped = false;
    let closed = false;

    const handledEscape = handleScreenshotModalKeyDown(
      {
        key: 'Escape',
        preventDefault: () => {
          prevented = true;
        },
        stopPropagation: () => {
          stopped = true;
        },
      },
      () => {
        closed = true;
      },
    );

    assert.equal(handledEscape, true);
    assert.equal(prevented, true);
    assert.equal(stopped, true);
    assert.equal(closed, true);

    prevented = false;
    stopped = false;
    closed = false;

    const handledEnter = handleScreenshotModalKeyDown(
      {
        key: 'Enter',
        preventDefault: () => {
          prevented = true;
        },
        stopPropagation: () => {
          stopped = true;
        },
      },
      () => {
        closed = true;
      },
    );

    assert.equal(handledEnter, false);
    assert.equal(prevented, false);
    assert.equal(stopped, false);
    assert.equal(closed, false);
  } finally {
    await server.close();
  }
});

test('index.css provides WebView <=110 @supports not color-mix fallback for translucent accent pills', () => {
  const css = readFileSync(resolve(mxuRoot, 'src/index.css'), 'utf8');
  assert.match(css, /@supports\s+not\s*\(\s*color:\s*color-mix\(in lab,\s*red,\s*red\)\s*\)/);
  for (const token of [
    '.bg-accent\\/5',
    '.bg-accent\\/10',
    '.bg-accent\\/12',
    '.bg-accent\\/15',
    '.bg-accent\\/20',
    '.bg-accent\\/25',
    '.hover\\:bg-accent\\/10:hover',
    '.border-accent\\/30',
  ]) {
    assert.ok(css.includes(token), `Expected fallback selector ${token} in src/index.css`);
  }
  assert.ok(css.includes('background-color: var(--color-accent-light);'));
});

test('TaskList, AddTaskPanel, and Toolbar preserve flex shrink/min-h-0 contract for short viewports', () => {
  const addTaskPanel = readFileSync(resolve(mxuRoot, 'src/components/AddTaskPanel.tsx'), 'utf8');
  const taskList = readFileSync(resolve(mxuRoot, 'src/components/TaskList.tsx'), 'utf8');
  const toolbar = readFileSync(resolve(mxuRoot, 'src/components/Toolbar.tsx'), 'utf8');

  assert.match(
    addTaskPanel,
    /data-skin-slot="add-tasks"[\s\S]*?min-h-0[\s\S]*?flex-col/,
    'AddTaskPanel root must be a shrinkable min-h-0 flex column',
  );
  assert.match(
    addTaskPanel,
    /data-skin-slot="add-tasks-scroll"[\s\S]*?min-h-0 flex-1 overflow-y-auto/,
    'AddTaskPanel scroll region must be min-h-0 flex-1 overflow-y-auto',
  );
  assert.match(
    taskList,
    /data-skin-slot="task-list"[\s\S]*?min-h-0 flex-1 overflow-y-auto/,
    'Empty-state TaskList must include min-h-0',
  );
  assert.match(
    toolbar,
    /fgaa-task-toolbar\s+shrink-0/,
    'Toolbar must include shrink-0 so it is never pushed off-screen',
  );
});
