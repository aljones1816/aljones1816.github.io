import { defineConfig } from "vite";
import path from "node:path";
export default defineConfig({
  server: { port: 4173, strictPort: true, fs: { allow: [path.resolve(__dirname, "../../..")] } },
  build: { target: "es2022", sourcemap: false },
});
