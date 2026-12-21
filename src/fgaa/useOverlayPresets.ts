import { useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useAppStore } from '@/stores/appStore';
import { useBattleStore } from './battleStore';
import { snapshotGlobalsDocument, useFgaaSettingsStore } from '@/stores/fgaaSettingsStore';
import { useAndroidServerStore } from '@/stores/androidServerStore';
import { isAndroidNativeHost, useAndroidConnectionStore } from './androidConnection';
import { currentFgaTaskSnapshot } from './taskSnapshot';
import i18n from '@/i18n';
import { collectOverlayPresets } from './overlayPresets';
import { collectOverlayLaunchers } from './overlayLaunchers';

/** Publish immutable launch data while editing; native clicks do not wake the WebView. */
export function useOverlayPresets() {
  useEffect(() => {
    if (!isAndroidNativeHost()) return;
    let stopped = false;
    let desired = '';
    let sent = '';
    let sending = false;
    const publish = async () => {
      if (sending) return;
      sending = true;
      try {
        while (!stopped && desired !== sent) {
          const next = desired;
          await invoke('fgaa_set_overlay_presets', JSON.parse(next));
          sent = next;
        }
      } catch (error) { console.warn('Could not publish overlay tasks', error); }
      finally { sending = false; }
    };
    const update = () => {
      const state = useAppStore.getState();
      const project = state.projectInterface;
      const ownerId = useAndroidConnectionStore.getState().ownerId;
      const presets = collectOverlayPresets(state.instances, ownerId, project, currentFgaTaskSnapshot,
        (key, fallback) => i18n.t(key, { ns: 'fgaa', defaultValue: fallback }));
      let context = null;
      if (project?.name === 'FGAA' && ownerId && state.instances.some(item => item.id === ownerId)) {
        try {
          const { values: globals, serverOverrides } = snapshotGlobalsDocument();
          const battles = useBattleStore.getState();
          if (battles.blocked || battles.loading) throw new Error('Battle library is not ready');
          context = { instanceId: ownerId, globals, launchers: collectOverlayLaunchers(project, battles.library,
            globals, key => i18n.t(key, { ns: 'fgaa' }), serverOverrides) };
        }
        catch { /* Unreadable settings must not silently fall back to defaults. */ }
      }
      desired = JSON.stringify({ presets, context });
      void publish();
    };
    const off = [useAppStore.subscribe(update), useBattleStore.subscribe(update),
      useFgaaSettingsStore.subscribe(update), useAndroidConnectionStore.subscribe(update),
      useAndroidServerStore.subscribe(update)];
    i18n.on('languageChanged', update);
    update();
    return () => { stopped = true; off.forEach(unsubscribe => unsubscribe()); i18n.off('languageChanged', update); };
  }, []);
}
