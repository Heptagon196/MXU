import type { Page } from '@playwright/test';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

/** Browser transport adapter only: validation still runs the actual built FGA JVM parser. */
export async function installRealFgaParser(page: Page) {
  await page.exposeFunction('validateWithOriginalFga', (command: string) => new Promise<void>((done, reject) => {
    const root = resolve('../..');
    const child = spawn(resolve(root, '.toolchains/jdk-21.0.9+10/bin/java.exe'), [
      '-Dfile.encoding=UTF-8', '-cp', resolve(root, 'engine/host/build/install/host/lib/*'), 'io.github.fgaa.host.MainKt',
    ], { windowsHide: true, stdio: ['pipe','pipe','pipe'] });
    let output = '';
    const timer = setTimeout(() => { child.kill(); reject(Error('Parser did not finish')); }, 15000);
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.stdout.on('data', data => { output += data.toString(); });
    child.on('close', code => {
      clearTimeout(timer);
      try {
        const value = JSON.parse(output);
        if (code !== 0 || value.protocol !== 1 || value.id !== 'browser-validation' || value.ok !== true || value.result?.valid !== true)
          throw Error(value.error ?? 'Invalid parser response');
        done();
      } catch (error) { reject(error); }
    });
    child.stdin.end(JSON.stringify({ protocol: 1, id: 'browser-validation', operation: 'validateSkill', command }) + '\n');
  }));
  await page.addInitScript(() => {
    // Do not claim isTauri: storage and other app services remain browser-local.
    (window as any).__TAURI_INTERNALS__ = { invoke: (command: string, args: { command: string }) => {
      if (command !== 'fgaa_validate_skill') return Promise.reject(Error('Native service unavailable in this test'));
      return (window as any).validateWithOriginalFga(args.command);
    } };
  });
}
