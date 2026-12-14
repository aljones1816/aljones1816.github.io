import { defineConfig } from "vitest/config";
/**
 * Browser tests: run the real media pipeline in headless Chromium (Playwright). Separate from the
 * default suite because they need a Playwright browser on the machine: `npm run test:browser`.
 */
export default defineConfig({
  test: { include: ["test/browser/*.browser.ts"], environment: "node", testTimeout: 120_000, hookTimeout: 120_000 },
});
