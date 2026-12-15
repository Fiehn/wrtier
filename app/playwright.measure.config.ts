// The keystroke measurement (e2e/keys.measure.ts, .scratch/editor-fields issue 01): what a typed
// character, a Backspace and an arrow key cost in the editor, by Work, view and place. Not a test:
// it never asserts a time, and `npm run e2e` never runs it. Run with `npm run measure:keys`; it
// prints a table at the end (e2e/keys.report.ts). MEASURE_REPS, MEASURE_WARM, MEASURE_PROFILED
// and MEASURE_WORKS (e.g. "novella,novel") change what it does; `-- --project=webkit` runs one browser.
//
// Chromium (Playwright's, the closest to Windows' WebView2) is measured and profiled; WebKit
// (WebKitGTK on Linux is the engine most likely to differ) is measured only.

import { defineConfig, devices } from "@playwright/test";

// Not the WebKit tests' port, so the two never share (or stop) each other's server.
const PORT = 1497;

export default defineConfig({
  testDir: "e2e",
  testMatch: "*.measure.ts",
  outputDir: "test-results/keys",
  // One page at a time: pages measured side by side would slow each other down.
  workers: 1,
  fullyParallel: false,
  reporter: "list",
  globalTeardown: "./e2e/keys.report.ts",
  use: {
    baseURL: `http://localhost:${PORT}`,
    viewport: { width: 1280, height: 800 },
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 } } },
    { name: "webkit", use: { ...devices["Desktop Safari"], viewport: { width: 1280, height: 800 } } },
  ],
  webServer: {
    command: `npx vite --port ${PORT} --strictPort --mode e2e`,
    url: `http://localhost:${PORT}`,
    reuseExistingServer: false,
  },
});
