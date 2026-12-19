import { invoke, isTauri } from '@tauri-apps/api/core';
import { open, save } from '@tauri-apps/plugin-dialog';
import { writeTextFile } from '@tauri-apps/plugin-fs';

function exportFilename(name: string): string {
  let stem =
    Array.from(name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_'))
      .slice(0, 55)
      .join('')
      .replace(/^\.+|[. ]+$/g, '') || 'battle';
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(stem)) stem = `_${stem}`;
  return `${stem}.fga`;
}

export interface BatchExportResult {
  saved: number;
  failed: string[];
  cancelled: boolean;
}

export async function exportBattleFiles(
  files: { name: string; content: string }[],
): Promise<BatchExportResult> {
  const output = files.map((file) => ({ ...file, name: exportFilename(file.name) }));
  if (!isTauri()) throw new Error('Directory export requires the native application');
  const directory =
    '__FGAA_ANDROID__' in window ? null : await open({ directory: true, multiple: false });
  if (!('__FGAA_ANDROID__' in window) && !directory)
    return { saved: 0, failed: [], cancelled: true };
  return invoke<BatchExportResult>('fgaa_export_battles', { directory, files: output });
}

export async function exportBattleFile(
  name: string,
  content: string,
): Promise<'saved' | 'cancelled' | 'download'> {
  const filename = exportFilename(name);
  if (isTauri()) {
    const path = await save({
      defaultPath: filename,
      filters: [{ name: 'FGA', extensions: ['fga'] }],
    });
    if (!path) return 'cancelled';
    await writeTextFile(path, content);
    return 'saved';
  }
  const url = URL.createObjectURL(new Blob([content], { type: 'application/json' }));
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return 'download';
}
