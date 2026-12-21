import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import {
  startHostReadinessHandshake,
  type HostReadinessPayload,
} from './fgaa/hostReadinessStore';
import { useChaldeaDataStore } from './fgaa/chaldea/chaldeaDataStore';
import { markStartup } from './fgaa/startupMetrics';
import './index.css';

markStartup('first_js', { once: true });

function setBootStatus(text: string) {
  const statusEl = document.getElementById('fgaa-boot-status');
  if (statusEl) statusEl.textContent = text;
}

function showBootError(messageText: string) {
  const trackEl = document.getElementById('fgaa-boot-track');
  const statusEl = document.getElementById('fgaa-boot-status');
  const errorBox = document.getElementById('fgaa-boot-error');
  const errorText = document.getElementById('fgaa-boot-error-text');
  const retryBtn = document.getElementById('fgaa-boot-retry');
  if (errorBox && errorText && retryBtn) {
    if (trackEl) trackEl.style.display = 'none';
    if (statusEl) statusEl.textContent = '启动未完成';
    errorText.textContent = messageText;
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
  retry.textContent = '重新启动';
  retry.onclick = () => location.reload();
  root.append(message, retry);
}

async function start() {
  try {
    // On Tauri (Android + Desktop), start phased host readiness handshake (subscribe-first + bounded query)
    // in parallel with mounting the shell so navigation, Chaldea, and read-only views open at t=0ms.
    const isTauriEnv = '__TAURI_INTERNALS__' in window;
    const isAndroidTauri = '__FGAA_ANDROID__' in window && isTauriEnv;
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
    // Start native Rust Chaldea disk-index check / initial sync right at App boot in parallel
    // with bundle import so cached launches enter the Wiki already populated (~10-20ms).
    const chaldeaBootPromise = useChaldeaDataStore.getState().initAtAppBoot();
    void chaldeaBootPromise.catch(() => {});
    setBootStatus('正在载入工作区…');
    const importStart = performance.now();
    const { mountApp } = await import('./mountApp');
    markStartup('mount_app_import_done', { durationMs: performance.now() - importStart, once: true });
    // If local cache is hot, wait up to 80ms so the very first React render lands straight on the populated Wiki
    // without flashing the boot gate. If cache is missing (downloading), mount AppBootScreen immediately!
    if (isTauriEnv && useChaldeaDataStore.getState().bootGateActive) {
      await Promise.race([chaldeaBootPromise, new Promise((r) => setTimeout(r, 80))]);
    }
    markStartup('react_mount_call', { once: true });
    mountApp(hostReadyPromise);
  } catch (error) {
    showBootError(error instanceof Error ? error.message : String(error));
  }
}
void start();
