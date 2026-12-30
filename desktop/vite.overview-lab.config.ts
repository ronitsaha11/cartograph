/**
 * The overview renderer's development harness and B4 benchmark (R-7).
 *
 * Separate from `vite.browser.config.ts` so the browser explorer's bundle is
 * unchanged: a different entry (`overview-lab.html`) and a different output
 * (`dist-overview-lab/`, git-ignored). Serve it with
 * `cartograph-serve --assets desktop/dist-overview-lab REPOSITORY` and open
 * `/overview-lab.html#token=…`.
 */
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  build: {
    target: "es2022",
    outDir: "dist-overview-lab",
    emptyOutDir: true,
    rollupOptions: {
      input: "overview-lab.html",
    },
  },
});
