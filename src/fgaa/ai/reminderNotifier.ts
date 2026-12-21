import { invoke } from '@tauri-apps/api/core';
import { toast } from 'sonner';
import { isTauri } from '@/utils/paths';
import { tai } from './aiLocaleText';

export const FGAA_REMINDER_POPUP_EVENT = 'fgaa:reminder-popup';

export interface ReminderPopupPayload {
  id: string;
  title: string;
  body: string;
  source: 'schedule_policy' | 'long_term_plan';
  timestamp: string;
  instanceId?: string;
  policyId?: string;
  planId?: string;
}

/**
 * Deliver a scheduled reminder via BOTH OS system notification and in-app popup toast/event.
 * Returns whether the OS system notification channel succeeded.
 */
export async function deliverReminderNotification(
  payload: Omit<ReminderPopupPayload, 'id' | 'timestamp'> & { id?: string; timestamp?: string },
): Promise<{ systemNotified: boolean; inAppNotified: boolean }> {
  const full: ReminderPopupPayload = {
    id: payload.id ?? `rem_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    title: payload.title.trim() || tai('ai.rt.reminder.defaultTitle', 'FGAA 定时提醒'),
    body: payload.body.trim() || tai('ai.rt.reminder.defaultBody', '到达预定时间，请查看相关事项。'),
    source: payload.source,
    timestamp: payload.timestamp ?? new Date().toISOString(),
    instanceId: payload.instanceId,
    policyId: payload.policyId,
    planId: payload.planId,
  };

  let inAppNotified = false;
  try {
    toast.info(full.title, {
      description: full.body,
      duration: 15_000,
    });
    inAppNotified = true;
  } catch {
    // Non-DOM / Node test environment
  }

  try {
    if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
      window.dispatchEvent(new CustomEvent<ReminderPopupPayload>(FGAA_REMINDER_POPUP_EVENT, { detail: full }));
    }
  } catch {
    // Ignore dispatch errors in headless test envs
  }

  let systemNotified = false;
  if (isTauri()) {
    try {
      await invoke('send_system_notification', {
        title: full.title,
        body: full.body,
      });
      systemNotified = true;
    } catch {
      systemNotified = false;
    }
  } else if (typeof Notification !== 'undefined') {
    try {
      if (Notification.permission === 'granted') {
        new Notification(full.title, { body: full.body });
        systemNotified = true;
      }
    } catch {
      systemNotified = false;
    }
  }

  return { systemNotified, inAppNotified };
}
