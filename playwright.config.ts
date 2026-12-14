import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "tests/e2e",
  timeout: 45_000,
  retries: 0,
  workers: 1,
  use: {
    baseURL: process.env.DASHBOARD_E2E_URL ?? "http://127.0.0.1:8789",
    headless: true,
    viewport: { width: 1360, height: 900 },
  },
  projects: [{ name: "chromium", use: { browserName: "chromium" } }],
});
