// Phase C adversarial review tests. Deliberately NOT part of `npm test`: several of these FAIL on
// commit 6411f54 to demonstrate bugs (see studio/docs/REVIEW_PHASE_C.md).
//   cd studio && npx vitest run --config review/vitest.config.ts
import { defineConfig } from "vitest/config";
import path from "node:path";
import { fileURLToPath } from "node:url";
export default defineConfig({
  test: { root: path.dirname(fileURLToPath(import.meta.url)), include: ["**/*.review.test.ts"], environment: "node", testTimeout: 60_000, hookTimeout: 60_000, fileParallelism: false },
});
