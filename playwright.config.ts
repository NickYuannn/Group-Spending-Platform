import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.e2e.ts',
  testIgnore: process.env.VITE_ENABLE_DISCOVERY === 'false' ? undefined : '**/launchpad.e2e.ts',
  timeout: 120_000,
  workers: 1,
  use: {
    baseURL: 'http://127.0.0.1:5179',
    browserName: 'chromium',
    actionTimeout: 10_000,
    launchOptions: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {},
  },
  webServer: [
    { command: 'npm run dev:api', url: 'http://127.0.0.1:3019/api/health', reuseExistingServer: false,
      env: { PORT: '3019', HOST: '127.0.0.1', TRUST_PROXY_ADDRESSES: '127.0.0.1', AUTH_BASE_URL: 'http://127.0.0.1:5179', AUTH_SECRET: 'browser-test-only-secret-12345678901234567890', ENABLE_SANDBOX: process.env.ENABLE_SANDBOX ?? 'true' } },
    { command: 'npm run dev:web -- --host 127.0.0.1 --port 5179 --strictPort --bypass-lock', url: 'http://127.0.0.1:5179', reuseExistingServer: false,
      env: { PORT: '3019', HOST: '127.0.0.1', VITE_RECEIPT_PILOT: 'true', VITE_ENABLE_DISCOVERY: process.env.VITE_ENABLE_DISCOVERY ?? 'true',
        VITE_ENABLE_LINK_AUTOFILL: process.env.VITE_ENABLE_LINK_AUTOFILL ?? 'false',
        VITE_ENABLE_SANDBOX: process.env.VITE_ENABLE_SANDBOX ?? 'true' } },
  ],
});
