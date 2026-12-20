import { invoke } from '@tauri-apps/api/core';
import { waitForNativeHost } from './fgaa/nativeStartup';
import './index.css';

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
    // Load and parse the main app bundle IN PARALLEL with native host IPC handshake
    // so mobile cold start eliminates the sequential waterfall.
    const appModulePromise = import('./mountApp');
    if ('__FGAA_ANDROID__' in window && '__TAURI_INTERNALS__' in window) {
      setBootStatus('正在连接本地服务…');
      await waitForNativeHost(() => invoke<string>('get_data_dir'));
    }
    setBootStatus('正在载入工作区…');
    const { mountApp } = await appModulePromise;
    mountApp();
  } catch (error) {
    showBootError(error instanceof Error ? error.message : String(error));
  }
}
void start();
