// Phase F security review PoCs. NOT part of `npm test`; tests named SEC-xx FAIL on 169a8c6 by design
// (studio/docs/REVIEW_SECURITY.md).
//   cd studio && npx vitest run --config review/security/vitest.config.ts
import { defineConfig } from "vitest/config";
import path from "node:path";
import { fileURLToPath } from "node:url";
export default defineConfig({
  test: { root: path.dirname(fileURLToPath(import.meta.url)), include: ["**/*.review.test.ts"], environment: "node", testTimeout: 60_000, hookTimeout: 60_000, fileParallelism: false },
});
