import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTOMATION_STATUS_TIMEOUT_MS,
  DEFAULT_ACCELERATOR_CONFIG,
  evaluateAutomationComponentGate,
  formatAcceleratorModeLabel,
  formatBytesMiB,
  isAutomationComponentReadyForBoot,
  nextBootAcceleratorConfig,
  resolveUnifiedBootGate,
  summarizeComponentErrorMessage,
  useAutomationComponentStore,
  validateCustomProxyUrl,
  type AutomationComponentStatus,
  type ComponentActionResult,
  type GitHubAcceleratorConfig,
} from '../../src/fgaa/automationComponent.ts';
import { useChaldeaDataStore } from '../../src/fgaa/chaldea/chaldeaDataStore.ts';
import { useHostReadinessStore } from '../../src/fgaa/hostReadinessStore.ts';

test('validateCustomProxyUrl enforces HTTPS, rejects credentials/query, and appends trailing slash', () => {
  assert.deepEqual(validateCustomProxyUrl('https://gh-proxy.com'), {
    ok: true,
    normalized: 'https://gh-proxy.com/',
  });
  assert.deepEqual(validateCustomProxyUrl('https://mirror.example.org/gh/'), {
    ok: true,
    normalized: 'https://mirror.example.org/gh/',
  });
  assert.equal(validateCustomProxyUrl('').ok, false);
  assert.equal(validateCustomProxyUrl('http://gh-proxy.com/').ok, false);
  assert.equal(validateCustomProxyUrl('https://user:pass@gh-proxy.com/').ok, false);
  assert.equal(validateCustomProxyUrl('https://gh-proxy.com/?token=123').ok, false);
});

test('evaluateAutomationComponentGate prompts once interactively and defers scheduled fires', () => {
  assert.equal(evaluateAutomationComponentGate({ state: 'ready' }, 'connect'), 'ready');
  assert.equal(evaluateAutomationComponentGate({ state: 'installed' }, 'run'), 'ready');
  assert.equal(evaluateAutomationComponentGate({ state: 'missing' }, 'connect'), 'prompt_install');
  assert.equal(evaluateAutomationComponentGate({ state: 'needs_repair' }, 'run'), 'prompt_install');
  assert.equal(
    evaluateAutomationComponentGate({ state: 'missing' }, 'schedule_save'),
    'prompt_install',
  );
  // Scheduled task firing when component is missing must defer as pending rather than auto-downloading.
  assert.equal(
    evaluateAutomationComponentGate({ state: 'missing' }, 'scheduled_fire'),
    'defer_pending',
  );
  assert.equal(evaluateAutomationComponentGate(null, 'scheduled_fire'), 'defer_pending');
});

test('formatBytesMiB and prompt modal state behave deterministically', () => {
  useAutomationComponentStore.getState().resetForTests();
  assert.equal(formatBytesMiB(60_184_919 + 23_234_629), '79.56 MiB');
  assert.equal(formatBytesMiB(99_586_708 + 23_234_629), '117.13 MiB');
  assert.equal(useAutomationComponentStore.getState().promptOpen, false);
  useAutomationComponentStore.getState().openPrompt('需要先安装自动化组件');
  assert.equal(useAutomationComponentStore.getState().promptOpen, true);
  assert.equal(useAutomationComponentStore.getState().promptReason, '需要先安装自动化组件');
  useAutomationComponentStore.getState().closePrompt();
  assert.equal(useAutomationComponentStore.getState().promptOpen, false);
});

function makeMockStatus(
  overrides: Partial<AutomationComponentStatus> = {},
): AutomationComponentStatus {
  return {
    componentId: 'automation-core',
    state: 'missing',
    platform: 'windows',
    arch: 'x86_64',
    targetVersion: 'v6.1.0-rc.1-ocr-dabcd468',
    maaVersion: 'v6.1.0-rc.1',
    ocrRevision: 'dabcd468',
    installedVersion: null,
    previousVersion: null,
    canRollback: false,
    maaDir: null,
    ocrResourceDir: null,
    downloadTotalBytes: 99_586_708 + 23_234_629,
    installedDiskBytes: 0,
    maaLoaded: false,
    maaLoadedVersion: null,
    requiresRestart: false,
    activeRouteLabel: null,
    activeRouteThirdParty: false,
    missingFiles: [],
    corruptFiles: [],
    lastError: null,
    failures: [],
    accelerator: { ...DEFAULT_ACCELERATOR_CONFIG },
    hasResumableCache: false,
    ...overrides,
  };
}

function withMockTauriInvoke<T>(
  handler: (cmd: string, args?: Record<string, unknown>) => unknown | Promise<unknown>,
  run: () => Promise<T>,
): Promise<T> {
  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string, args?: Record<string, unknown>) => handler(cmd, args),
      transformCallback: () => 0,
      unregisterCallback: () => {},
    },
    __TAURI_EVENT_PLUGIN_INTERNALS__: {
      unregisterListener: () => {},
    },
  };
  return run().finally(() => {
    useAutomationComponentStore.getState().resetForTests();
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });
}

test('boot readiness helpers and accelerator cycling behave deterministically', () => {
  assert.equal(isAutomationComponentReadyForBoot(null), false);
  assert.equal(isAutomationComponentReadyForBoot({ state: 'missing' }), false);
  assert.equal(isAutomationComponentReadyForBoot({ state: 'needs_repair' }), false);
  assert.equal(isAutomationComponentReadyForBoot({ state: 'installed' }), true);
  assert.equal(isAutomationComponentReadyForBoot({ state: 'ready' }), true);

  assert.equal(
    resolveUnifiedBootGate({ chaldeaGateActive: false, automationGateActive: false }),
    false,
  );
  assert.equal(
    resolveUnifiedBootGate({ chaldeaGateActive: true, automationGateActive: false }),
    true,
  );
  assert.equal(
    resolveUnifiedBootGate({ chaldeaGateActive: false, automationGateActive: true }),
    true,
  );

  const step1 = nextBootAcceleratorConfig(DEFAULT_ACCELERATOR_CONFIG);
  assert.equal(step1.mode, 'proxy');
  assert.equal(formatAcceleratorModeLabel(step1), 'gh-proxy.com');
  const step2 = nextBootAcceleratorConfig(step1);
  assert.equal(step2.mode, 'direct');
  assert.equal(formatAcceleratorModeLabel(step2), 'Direct GitHub only');
  const step3 = nextBootAcceleratorConfig(step2);
  assert.equal(step3.mode, 'auto');
  assert.equal(formatAcceleratorModeLabel(step3), 'Auto (Direct -> Proxy)');
});

test('initAtAppBoot skips download immediately when component is already installed', async () => {
  const called: string[] = [];
  await withMockTauriInvoke(
    (cmd) => {
      called.push(cmd);
      if (cmd === 'automation_component_status') {
        return makeMockStatus({ state: 'installed', installedVersion: 'v6.1.0-rc.1-ocr-dabcd468' });
      }
      return null;
    },
    async () => {
      useAutomationComponentStore.getState().resetForTests();
      assert.equal(useAutomationComponentStore.getState().bootGateActive, true);
      await useAutomationComponentStore.getState().initAtAppBoot();
      const st = useAutomationComponentStore.getState();
      assert.equal(st.bootGateActive, false);
      assert.equal(st.bootPhase, 'ready');
      assert.equal(called.includes('automation_component_install'), false);
      // Ready fast-path must NOT wait on progress event listener registration.
      assert.equal(called.includes('plugin:event|listen'), false);
    },
  );
});

test('initAtAppBoot downloads missing component on startup and clears gate on success', async () => {
  const called: string[] = [];
  await withMockTauriInvoke(
    (cmd) => {
      called.push(cmd);
      if (cmd === 'automation_component_status') {
        return makeMockStatus({ state: 'missing' });
      }
      if (cmd === 'automation_component_install') {
        const result: ComponentActionResult = {
          ok: true,
          requiresRestart: false,
          message: '自动化组件安装并自检通过',
          status: makeMockStatus({
            state: 'ready',
            maaLoaded: true,
            installedVersion: 'v6.1.0-rc.1-ocr-dabcd468',
          }),
        };
        return result;
      }
      return null;
    },
    async () => {
      useAutomationComponentStore.getState().resetForTests();
      await useAutomationComponentStore.getState().initAtAppBoot();
      const st = useAutomationComponentStore.getState();
      assert.equal(called.includes('automation_component_install'), true);
      assert.equal(st.bootGateActive, false);
      assert.equal(st.bootPhase, 'ready');
      assert.equal(st.status?.state, 'ready');
    },
  );
});

test('per-item skip: skipping Chaldea leaves automation gate active; skipping automation cancels and enters app', async () => {
  let resolveInstall: ((v: ComponentActionResult) => void) | null = null;
  let cancelCalled = false;

  await withMockTauriInvoke(
    (cmd) => {
      if (cmd === 'automation_component_status') {
        return makeMockStatus({ state: 'missing' });
      }
      if (cmd === 'automation_component_install') {
        return new Promise<ComponentActionResult>((resolve) => {
          resolveInstall = resolve;
        });
      }
      if (cmd === 'automation_component_cancel') {
        cancelCalled = true;
        return true;
      }
      return null;
    },
    async () => {
      useAutomationComponentStore.getState().resetForTests();
      useChaldeaDataStore.setState({ bootGateActive: true, bootSkipped: false });

      const bootPromise = useAutomationComponentStore.getState().initAtAppBoot();
      await new Promise((r) => setTimeout(r, 10));

      // Both items are blocking startup.
      assert.equal(
        resolveUnifiedBootGate({
          chaldeaGateActive: useChaldeaDataStore.getState().bootGateActive,
          automationGateActive: useAutomationComponentStore.getState().bootGateActive,
        }),
        true,
      );

      // 1st click: skip Chaldea ONLY. Automation download remains active.
      useChaldeaDataStore.getState().skipBootDownload();
      assert.equal(useChaldeaDataStore.getState().bootGateActive, false);
      assert.equal(useAutomationComponentStore.getState().bootGateActive, true);
      assert.equal(
        resolveUnifiedBootGate({
          chaldeaGateActive: useChaldeaDataStore.getState().bootGateActive,
          automationGateActive: useAutomationComponentStore.getState().bootGateActive,
        }),
        true,
      );

      // 2nd click: skip Automation component. Cancels download and immediately opens the app.
      useAutomationComponentStore.getState().skipBootDownload();
      assert.equal(useAutomationComponentStore.getState().bootGateActive, false);
      assert.equal(useAutomationComponentStore.getState().bootPhase, 'skipped');
      assert.equal(cancelCalled, true);
      assert.equal(
        resolveUnifiedBootGate({
          chaldeaGateActive: useChaldeaDataStore.getState().bootGateActive,
          automationGateActive: useAutomationComponentStore.getState().bootGateActive,
        }),
        false,
      );

      // Late cancelled result must NEVER re-open the boot gate.
      resolveInstall?.({
        ok: false,
        requiresRestart: false,
        message: '已取消下载（已校验分块已保留）',
        status: makeMockStatus({ state: 'missing', hasResumableCache: true }),
      });
      await bootPromise;
      assert.equal(useAutomationComponentStore.getState().bootGateActive, false);
      assert.equal(useAutomationComponentStore.getState().bootPhase, 'skipped');
    },
  );
});

test('offline or download error surfaces failure and allows skipping into app or switching accelerator', async () => {
  let savedAccel: GitHubAcceleratorConfig | null = null;
  let installAttempt = 0;

  await withMockTauriInvoke(
    (cmd, args) => {
      if (cmd === 'automation_component_status') {
        return makeMockStatus({ state: 'missing' });
      }
      if (cmd === 'github_accelerator_set_config') {
        savedAccel = (args?.config as GitHubAcceleratorConfig) ?? null;
        return savedAccel;
      }
      if (cmd === 'automation_component_install') {
        installAttempt += 1;
        if (installAttempt === 1) {
          return {
            ok: false,
            requiresRestart: false,
            message: '网络连接失败：无法连接 GitHub',
            status: makeMockStatus({ state: 'error', lastError: '网络连接失败：无法连接 GitHub' }),
          } satisfies ComponentActionResult;
        }
        return {
          ok: true,
          requiresRestart: false,
          message: '安装成功',
          status: makeMockStatus({ state: 'ready', maaLoaded: true }),
        } satisfies ComponentActionResult;
      }
      return null;
    },
    async () => {
      useAutomationComponentStore.getState().resetForTests();
      await useAutomationComponentStore.getState().initAtAppBoot();

      // Offline failure keeps error visible so user can retry or skip.
      assert.equal(useAutomationComponentStore.getState().bootPhase, 'error');
      assert.equal(useAutomationComponentStore.getState().bootGateActive, true);
      assert.match(useAutomationComponentStore.getState().bootError ?? '', /网络连接失败/);

      // User can skip immediately on failure to enter app offline.
      useAutomationComponentStore.getState().skipBootDownload();
      assert.equal(useAutomationComponentStore.getState().bootGateActive, false);
      assert.equal(useAutomationComponentStore.getState().bootPhase, 'skipped');

      // Or if user instead switches accelerator & retries, it saves config and completes boot.
      useAutomationComponentStore.setState({ bootSkipped: false, bootGateActive: true, bootPhase: 'error' });
      await useAutomationComponentStore
        .getState()
        .switchBootAcceleratorAndRetry(nextBootAcceleratorConfig(DEFAULT_ACCELERATOR_CONFIG));
      assert.equal(savedAccel?.mode, 'proxy');
      assert.equal(useAutomationComponentStore.getState().bootPhase, 'ready');
      assert.equal(useAutomationComponentStore.getState().bootGateActive, false);
    },
  );
});

test('status watchdog uses >=5000ms safety margin and summarizeComponentErrorMessage caps 10-file offline URL walls', () => {
  assert(
    AUTOMATION_STATUS_TIMEOUT_MS >= 5000,
    `status timeout (${AUTOMATION_STATUS_TIMEOUT_MS}ms) should allow comfortable safety margin`,
  );

  // Short messages stay untouched
  const shortMsg = '网络连接失败：无法连接 GitHub';
  assert.equal(summarizeComponentErrorMessage(shortMsg), shortMsg);

  // 10-file verbose URL wall gets condensed to first 2 failures + remaining count within maxChars
  const tenFileWall = Array.from(
    { length: 10 },
    (_, i) =>
      `文件${i + 1} (file_${i + 1}.onnx): [gh-proxy.com] 网络请求失败: error sending request for url (https://gh-proxy.com/https://raw.githubusercontent.com/MaaXYZ/MaaCommonAssets/dabcd468/OCR/ppocr_v4/file_${i + 1}.onnx)`,
  ).join('；');
  const condensed = summarizeComponentErrorMessage(tenFileWall, 280);
  assert(condensed.length <= 280, `condensed length (${condensed.length}) must fit within 280 chars`);
  assert(condensed.includes('(+8)'), 'must report remaining failed file count (+8)');
  assert(condensed.includes('文件1'), 'must retain first failed item label');
});

test('initAtAppBoot defers cleanly before Android pathsReady and retries once pathsReady flips true', async () => {
  let pathsInitialized = false;
  let installCalls = 0;

  await withMockTauriInvoke(
    (cmd) => {
      if (cmd === 'automation_component_status') {
        if (!pathsInitialized) {
          throw new Error('Mobile paths not initialized');
        }
        return makeMockStatus({ state: 'missing' });
      }
      if (cmd === 'automation_component_install') {
        installCalls += 1;
        return {
          ok: true,
          requiresRestart: false,
          message: '安装成功',
          status: makeMockStatus({
            state: 'ready',
            maaLoaded: true,
            installedVersion: 'v6.1.0-rc.1-ocr-dabcd468',
          }),
        } satisfies ComponentActionResult;
      }
      return null;
    },
    async () => {
      useHostReadinessStore.getState().resetForTests({ pathsReady: false });
      useAutomationComponentStore.getState().resetForTests();

      await useAutomationComponentStore.getState().initAtAppBoot();
      assert.equal(useAutomationComponentStore.getState().bootStarted, false);
      assert.equal(useAutomationComponentStore.getState().bootPhase, 'checking');
      assert.equal(useAutomationComponentStore.getState().bootError, null);
      assert.equal(installCalls, 0);

      pathsInitialized = true;
      useHostReadinessStore.getState().applySnapshot({
        generation: 1,
        ipcReady: true,
        pathsReady: true,
        configReady: true,
        maaState: 'missing',
      });
      await useAutomationComponentStore.getState().initAtAppBoot();
      assert.equal(installCalls, 1);
      assert.equal(useAutomationComponentStore.getState().bootPhase, 'ready');
      assert.equal(useAutomationComponentStore.getState().bootGateActive, false);
      useHostReadinessStore.getState().resetForTests();
    },
  );
});

test('resuming automation download right after skip waits for cancelling install and starts a fresh download', async () => {
  let installAttempt = 0;
  let resolveFirstInstall: ((r: ComponentActionResult) => void) | null = null;
  let cancelCalled = 0;

  await withMockTauriInvoke(
    (cmd) => {
      if (cmd === 'automation_component_status') {
        return makeMockStatus({ state: 'missing' });
      }
      if (cmd === 'automation_component_cancel') {
        cancelCalled += 1;
        return true;
      }
      if (cmd === 'automation_component_install') {
        installAttempt += 1;
        if (installAttempt === 1) {
          return new Promise<ComponentActionResult>((resolve) => {
            resolveFirstInstall = resolve;
          });
        }
        return {
          ok: true,
          requiresRestart: false,
          message: '安装成功',
          status: makeMockStatus({
            state: 'ready',
            maaLoaded: true,
            installedVersion: 'v6.1.0-rc.1-ocr-dabcd468',
          }),
        } satisfies ComponentActionResult;
      }
      return null;
    },
    async () => {
      useHostReadinessStore.getState().resetForTests({ pathsReady: true });
      useAutomationComponentStore.getState().resetForTests();

      const firstBoot = useAutomationComponentStore.getState().initAtAppBoot();
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(installAttempt, 1);

      // User skips Maa while first install is still winding down.
      useAutomationComponentStore.getState().skipBootDownload();
      assert.equal(cancelCalled, 1);
      assert.equal(useAutomationComponentStore.getState().bootSkipped, true);
      assert.equal(useAutomationComponentStore.getState().bootGateActive, false);

      // User immediately clicks "Download Now" on the skipped card before the cancelled IPC resolves.
      const resumePromise = useAutomationComponentStore.getState().retryBootInstall();
      assert.equal(useAutomationComponentStore.getState().bootSkipped, false);
      assert.equal(useAutomationComponentStore.getState().bootGateActive, true);
      assert.equal(useAutomationComponentStore.getState().bootPhase, 'downloading');

      // First cancelled install settles after resume was requested; resume must launch attempt #2 cleanly.
      resolveFirstInstall?.({
        ok: false,
        requiresRestart: false,
        message: '已取消下载（已校验分块已保留）',
        status: makeMockStatus({ state: 'missing', hasResumableCache: true }),
      });

      await Promise.all([firstBoot, resumePromise]);
      assert.equal(installAttempt, 2, 'resume after skip must start a fresh install after cancel settles');
      assert.equal(useAutomationComponentStore.getState().bootPhase, 'ready');
      assert.equal(useAutomationComponentStore.getState().bootGateActive, false);
      useHostReadinessStore.getState().resetForTests();
    },
  );
});
