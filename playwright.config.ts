import { defineConfig } from '@playwright/test';

const port = Number(process.env.TUNEFREE_E2E_PORT ?? 3101);
const android = process.env.TUNEFREE_E2E_ANDROID === '1';
const mode = android ? 'android' : 'production';

export default defineConfig({
  testDir: './e2e',
  // Keep browser tests separate from Vitest's *.test.* / *.spec.* discovery.
  testMatch: android ? '**/window-chrome.e2e.ts' : '**/*.e2e.ts',
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  workers: 2,
  retries: 0,
  reporter: 'list',
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    browserName: 'chromium',
    launchOptions: {
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  webServer: {
    // Exercise the same production chunks embedded by the native application.
    command: `npm run build -- --mode ${mode} && npx vite preview --mode ${mode} --host 127.0.0.1 --port ${port} --strictPort`,
    url: `http://127.0.0.1:${port}/`,
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
