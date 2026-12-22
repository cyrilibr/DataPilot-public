import { defineConfig, devices } from '@playwright/test'

// Tests the built file itself: run `npm run build:offline` first. The standard build is served only for the parity checks.
export default defineConfig({
  testDir: '.',
  testMatch: '*.pw.ts', // Vitest claims *.test.ts and *.spec.ts
  outputDir: '../test-results',
  fullyParallel: true,
  timeout: process.env.CI ? 90_000 : 30_000, // the longest WebKit tests can pass 30 s on a slow CI runner
  forbidOnly: !!process.env.CI,
  workers: process.env.CI ? 4 : 6,
  reporter: [['list'], ['json', { outputFile: '../test-results/report.json' }]],
  use: { trace: process.env.CI ? 'retain-on-failure' : 'off' },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'], viewport: { width: 1440, height: 900 } } },
    { name: 'webkit', use: { ...devices['Desktop Safari'], viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 } },
  ],
  webServer: { command: 'npm run build && npm run preview -- --host 127.0.0.1 --port 4179 --strictPort', cwd: '..', url: 'http://127.0.0.1:4179', reuseExistingServer: false },
})
