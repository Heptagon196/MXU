import assert from 'node:assert/strict';
import test from 'node:test';
import { useShellNavigationStore } from '../../src/fgaa/shellNavigationStore';

test('openInAppWebViewer falls back to modal state when not running in Tauri', () => {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevIsTauri = (globalThis as Record<string, unknown>).isTauri;
  (globalThis as Record<string, unknown>).window = {};
  (globalThis as Record<string, unknown>).isTauri = false;
  useShellNavigationStore.setState({ inAppWebViewer: null, drawerOpen: true });

  try {
    useShellNavigationStore
      .getState()
      .openInAppWebViewer('https://fgo.wiki/w/%E9%A6%96%E9%A1%B5', 'Mooncell');

    const state = useShellNavigationStore.getState();
    assert.equal(state.drawerOpen, false);
    assert.equal(state.inAppWebViewer?.url, 'https://fgo.wiki/w/%E9%A6%96%E9%A1%B5');
    assert.equal(state.inAppWebViewer?.title, 'Mooncell');

    // Non-http schemes are ignored
    useShellNavigationStore.getState().openInAppWebViewer('javascript:alert(1)', 'Bad');
    assert.equal(
      useShellNavigationStore.getState().inAppWebViewer?.url,
      'https://fgo.wiki/w/%E9%A6%96%E9%A1%B5',
    );
  } finally {
    useShellNavigationStore.setState({ inAppWebViewer: null });
    (globalThis as Record<string, unknown>).window = prevWindow;
    (globalThis as Record<string, unknown>).isTauri = prevIsTauri;
  }
});

test('openInAppWebViewer invokes native fgaa_open_in_app_web_viewer in Tauri runtime instead of iframe modal', async () => {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevIsTauri = (globalThis as Record<string, unknown>).isTauri;
  const prevInternals = (globalThis as Record<string, unknown>).__TAURI_INTERNALS__;
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const internals = {
    invoke: async (cmd: string, args: Record<string, unknown>) => {
      calls.push({ cmd, args });
      return null;
    },
  };
  (globalThis as Record<string, unknown>).isTauri = true;
  (globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = internals;
  (globalThis as Record<string, unknown>).window = {
    isTauri: true,
    __TAURI_INTERNALS__: internals,
  };
  useShellNavigationStore.setState({ inAppWebViewer: null, drawerOpen: true });

  try {
    useShellNavigationStore
      .getState()
      .openInAppWebViewer('https://fgo.wiki/w/%E8%8A%B1%E7%A5%9E%E8%8A%82', '花神节');

    await Promise.resolve();
    const state = useShellNavigationStore.getState();
    assert.equal(state.drawerOpen, false);
    assert.equal(state.inAppWebViewer, null);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, 'fgaa_open_in_app_web_viewer');
    assert.deepEqual(calls[0].args, {
      url: 'https://fgo.wiki/w/%E8%8A%B1%E7%A5%9E%E8%8A%82',
      title: '花神节',
    });
  } finally {
    useShellNavigationStore.setState({ inAppWebViewer: null });
    (globalThis as Record<string, unknown>).window = prevWindow;
    (globalThis as Record<string, unknown>).isTauri = prevIsTauri;
    (globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = prevInternals;
  }
});

test('openInAppWebViewer falls back to modal if native command rejects', async () => {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevIsTauri = (globalThis as Record<string, unknown>).isTauri;
  const prevInternals = (globalThis as Record<string, unknown>).__TAURI_INTERNALS__;
  const internals = {
    invoke: async () => {
      throw new Error('native unavailable');
    },
  };
  (globalThis as Record<string, unknown>).isTauri = true;
  (globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = internals;
  (globalThis as Record<string, unknown>).window = {
    isTauri: true,
    __TAURI_INTERNALS__: internals,
  };
  useShellNavigationStore.setState({ inAppWebViewer: null });

  try {
    useShellNavigationStore
      .getState()
      .openInAppWebViewer('https://fgo.wiki/w/Test', 'Test');

    await new Promise((r) => setTimeout(r, 10));
    const state = useShellNavigationStore.getState();
    assert.equal(state.inAppWebViewer?.url, 'https://fgo.wiki/w/Test');
    assert.equal(state.inAppWebViewer?.title, 'Test');
  } finally {
    useShellNavigationStore.setState({ inAppWebViewer: null });
    (globalThis as Record<string, unknown>).window = prevWindow;
    (globalThis as Record<string, unknown>).isTauri = prevIsTauri;
    (globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = prevInternals;
  }
});
