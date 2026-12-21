import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: /wikiLocalization\.spec\.ts$/,
  workers: 1,
  use: {
    baseURL: 'http://127.0.0.1:1428',
    channel: process.platform === 'win32' ? 'msedge' : undefined,
    locale: 'zh-CN',
    viewport: { width: 1366, height: 860 },
    headless: true,
  },
  webServer: {
    command: 'pnpm preview --host 127.0.0.1 --port 1428 --strictPort',
    url: 'http://127.0.0.1:1428',
    reuseExistingServer: false,
  },
});
