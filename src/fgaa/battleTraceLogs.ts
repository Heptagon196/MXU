import { invoke, isTauri } from '@tauri-apps/api/core';

export interface BattleTraceStats {
  traceFileCount: number;
  screenshotCount: number;
  totalBytes: number;
  directory: string;
  usingCustomDirectory?: boolean;
}

export interface BattleTraceClearResult {
  deletedFiles: number;
  freedBytes: number;
}

export function formatBattleTraceBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(2)} GB`;
}

export function isBattleTraceNativeAvailable(): boolean {
  return isTauri();
}

export async function getBattleTraceStats(): Promise<BattleTraceStats | null> {
  if (!isBattleTraceNativeAvailable()) return null;
  return invoke<BattleTraceStats>('fgaa_get_battle_trace_stats');
}

export async function clearBattleTraceLogs(): Promise<BattleTraceClearResult> {
  return invoke<BattleTraceClearResult>('fgaa_clear_battle_trace_logs');
}

export async function chooseBattleTraceDirectory(reset = false): Promise<boolean> {
  if (!isBattleTraceNativeAvailable()) return false;
  return invoke<boolean>('fgaa_choose_data_directory', { reset });
}
