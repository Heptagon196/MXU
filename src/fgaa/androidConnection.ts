import { create } from 'zustand';
import { invoke } from '@tauri-apps/api/core';
import i18n from '@/i18n';
import type { ControllerConfig } from '@/types/maa';

export const useAndroidConnectionStore = create<{ ownerId: string | null }>(() => ({ ownerId: null }));

export const isAndroidNativeHost = () => '__FGAA_ANDROID__' in window;
export type NativeCapture = { active: boolean; requesting: boolean; session: number; width: number; height: number };
export type NativeInput = { enabled: boolean; pending?: boolean; heldContacts?: number; fault?: string };
export type VirtualCapture = NativeCapture & { display_id: number; draining: boolean; error: string };

export async function androidControllerConfig(shortSide?: number): Promise<ControllerConfig> {
  const virtual = await invoke<VirtualCapture>('fgaa_android_virtual_capture_status');
  if (virtual.active && !virtual.draining && virtual.session >= 0 && virtual.display_id > 0 && virtual.width > 0 && virtual.height > 0)
    return { type: 'AndroidNative', capture_session: virtual.session, display_short_side: shortSide };
  const [capture, input] = await Promise.all([
    invoke<NativeCapture>('fgaa_android_capture_status'),
    invoke<NativeInput>('fgaa_android_input_status'),
  ]);
  const reason = !input.enabled ? 'inputRequired'
    : input.pending || input.heldContacts || input.fault ? 'inputBusy'
      : !capture.active || capture.requesting || capture.width <= 0 || capture.height <= 0 || capture.session < 0
        ? 'captureRequired' : null;
  if (reason) throw new Error(i18n.t(`nativeConnection.${reason}`, { ns: 'fgaa' }));
  return { type: 'AndroidNative', capture_session: capture.session, display_short_side: shortSide };
}
