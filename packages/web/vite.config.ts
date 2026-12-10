import { defineConfig } from "vite";

/** API server for `pnpm dev` (packages/server, default port 4747). */
const apiTarget = process.env.SOCRATES_API ?? `http://127.0.0.1:${process.env.PORT ?? 4747}`;

export default defineConfig({
  resolve: { conditions: ["source"] },
  oxc: { jsx: { runtime: "automatic", importSource: "preact" } },
  server: {
    port: Number(process.env.WEB_PORT ?? 5173),
    strictPort: true,
    proxy: { "/api": { target: apiTarget, ws: true } },
  },
  build: { outDir: "dist", emptyOutDir: true },
});
