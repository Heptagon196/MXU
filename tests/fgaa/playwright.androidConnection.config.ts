import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: /androidConnectionModal\.spec\.ts$/,
  workers: 1,
  use: {
    baseURL: 'http://127.0.0.1:1426',
    channel: process.platform === 'win32' ? 'msedge' : undefined,
    locale: 'zh-CN',
    viewport: { width: 390, height: 844 },
    headless: true,
  },
  webServer: {
    command: 'pnpm preview --host 127.0.0.1 --port 1426 --strictPort',
    url: 'http://127.0.0.1:1426',
    reuseExistingServer: false,
  },
});
