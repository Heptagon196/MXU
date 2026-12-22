import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import {
  startHostReadinessHandshake,
  type HostReadinessPayload,
} from './fgaa/hostReadinessStore';
import { useChaldeaDataStore } from './fgaa/chaldea/chaldeaDataStore';
import { useAutomationComponentStore } from './fgaa/automationComponent';
import { markStartup } from './fgaa/startupMetrics';
import './index.css';

markStartup('first_js', { once: true });

type PreBootLocale = 'zh-CN' | 'zh-TW' | 'en-US' | 'ja-JP' | 'ko-KR';

const PRE_BOOT_STRINGS: Record<
  PreBootLocale,
  { loadingWorkspace: string; bootIncomplete: string; restartApp: string }
> = {
  'zh-CN': {
    loadingWorkspace: '正在载入工作区…',
    bootIncomplete: '启动未完成',
    restartApp: '重新启动',
  },
  'zh-TW': {
    loadingWorkspace: '正在載入工作區…',
    bootIncomplete: '啟動未完成',
    restartApp: '重新啟動',
  },
  'en-US': {
    loadingWorkspace: 'Loading workspace…',
    bootIncomplete: 'Startup incomplete',
    restartApp: 'Restart',
  },
  'ja-JP': {
    loadingWorkspace: 'ワークスペースを読み込み中…',
    bootIncomplete: '起動を完了できませんでした',
    restartApp: '再起動',
  },
  'ko-KR': {
    loadingWorkspace: '작업 공간을 불러오는 중…',
    bootIncomplete: '시작을 완료하지 못했습니다',
    restartApp: '다시 시작',
  },
};

function resolvePreBootLocale(): PreBootLocale {
  const candidates: string[] = [];
  try {
    const stored = localStorage.getItem('mxu-language');
    if (stored && stored !== 'system') candidates.push(stored);
  } catch {
    /* ignore storage errors */
  }
  if (typeof navigator !== 'undefined') {
    if (Array.isArray(navigator.languages)) candidates.push(...navigator.languages);
    if (navigator.language) candidates.push(navigator.language);
  }
  for (const raw of candidates) {
    const lower = raw.toLowerCase();
    if (lower === 'zh-tw' || lower === 'zh-hk' || lower.startsWith('zh-hant')) return 'zh-TW';
    if (lower.startsWith('zh')) return 'zh-CN';
    if (lower.startsWith('ja')) return 'ja-JP';
    if (lower.startsWith('ko')) return 'ko-KR';
    if (lower.startsWith('en')) return 'en-US';
  }
  return 'en-US';
}

const preBootText = PRE_BOOT_STRINGS[resolvePreBootLocale()];

function setBootStatus(text: string) {
  const statusEl = document.getElementById('fgaa-boot-status');
  if (statusEl) statusEl.textContent = text;
}

function showBootError(messageText: string) {
  const screenEl = document.getElementById('fgaa-boot-screen');
  const trackEl = document.getElementById('fgaa-boot-track');
  const statusEl = document.getElementById('fgaa-boot-status');
  const errorBox = document.getElementById('fgaa-boot-error');
  const errorText = document.getElementById('fgaa-boot-error-text');
  const retryBtn = document.getElementById('fgaa-boot-retry');
  if (errorBox && errorText && retryBtn) {
    if (screenEl) screenEl.classList.add('is-error');
    if (trackEl) trackEl.style.display = 'none';
    if (statusEl) statusEl.textContent = preBootText.bootIncomplete;
    errorText.textContent = messageText;
    retryBtn.textContent = preBootText.restartApp;
    errorBox.style.display = 'block';
    retryBtn.onclick = () => location.reload();
    return;
  }
  const root = document.getElementById('root');
  if (!root) return;
  root.replaceChildren();
  const message = document.createElement('p');
  message.textContent = messageText;
  const retry = document.createElement('button');
  retry.textContent = preBootText.restartApp;
  retry.onclick = () => location.reload();
  root.append(message, retry);
}

async function start() {
  try {
    // On Tauri (Android + Desktop), start phased host readiness handshake (subscribe-first + bounded query)
    // in parallel with mounting the shell so navigation, Chaldea, and read-only views open at t=0ms.
    const isTauriEnv = '__TAURI_INTERNALS__' in window;
    const isAndroid = '__FGAA_ANDROID__' in window;
    const isAndroidTauri = isAndroid && isTauriEnv;
    const hostReadyPromise = isTauriEnv
      ? startHostReadinessHandshake({
          subscribe: async (handler) =>
            listen<HostReadinessPayload>('fgaa-host-readiness', (event) => {
              if (event.payload) handler(event.payload);
            }),
          queryReadiness: () => invoke<HostReadinessPayload>('get_host_readiness'),
          fallbackDataDirProbe: () => invoke<string>('get_data_dir'),
          attemptMs: isAndroidTauri ? 120 : 250,
          maxAttempts: isAndroidTauri ? 80 : 40,
          slowHintGraceMs: 450,
        })
      : undefined;
    // Errors are surfaced locally inside host-dependent panels via useHostReadinessStore.
    void hostReadyPromise?.catch(() => {});
    // 3-way parallel boot: Chaldea disk-index check, Automation component status check,
    // and main bundle import run concurrently so cached launches land straight in the shell.
    const chaldeaBootPromise = useChaldeaDataStore.getState().initAtAppBoot();
    void chaldeaBootPromise.catch(() => {});
    const automationBootPromise =
      isAndroidTauri && hostReadyPromise
        ? hostReadyPromise
            .then(() => useAutomationComponentStore.getState().initAtAppBoot())
            .catch(() => {})
        : useAutomationComponentStore
            .getState()
            .initAtAppBoot()
            .catch(() => {});
    // On Android, Chaldea Wiki is the default landing page: prewarm its lazy chunk right
    // alongside mountApp so there is zero extra RTT after shell mount.
    if (isAndroid) {
      void import('./fgaa/ChaldeaPage').catch(() => {});
    }
    setBootStatus(preBootText.loadingWorkspace);
    const importStart = performance.now();
    const { mountApp } = await import('./mountApp');
    markStartup('mount_app_import_done', { durationMs: performance.now() - importStart, once: true });
    // If local caches are hot, wait up to 120ms for BOTH boot gates so the very first React
    // render lands straight on the main shell without flashing AppBootScreen.
    if (
      isTauriEnv &&
      (useChaldeaDataStore.getState().bootGateActive ||
        useAutomationComponentStore.getState().bootGateActive)
    ) {
      await Promise.race([
        Promise.all([chaldeaBootPromise, automationBootPromise]),
        new Promise((r) => setTimeout(r, 120)),
      ]);
    }
    markStartup('react_mount_call', { once: true });
    mountApp(hostReadyPromise);
  } catch (error) {
    showBootError(error instanceof Error ? error.message : String(error));
  }
}
void start();
