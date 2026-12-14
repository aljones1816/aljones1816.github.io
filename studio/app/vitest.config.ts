import { defineConfig, mergeConfig } from "vitest/config";
import base from "./vite.config.ts";
export default mergeConfig(
  base,
  defineConfig({
    test: {
      include: ["test/**/*.test.ts"],
      environment: "happy-dom",
      environmentOptions: { happyDOM: { settings: { disableIframePageLoading: true, disableJavaScriptFileLoading: true, disableCSSFileLoading: true, handleDisabledFileLoadingAsSuccess: true } } },
    },
  }),
);
