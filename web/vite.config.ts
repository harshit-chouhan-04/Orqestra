import path from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// The server normally serves this app (Vite middleware in dev, `dist` in
// production) on the hosts in `server.apps.web`. Standalone `pnpm dev` here
// proxies the API to a local server instead.
const apiTarget = process.env.PAPERCLIP_API_TARGET ?? "http://127.0.0.1:3100";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { alias: { "@": path.resolve(import.meta.dirname, "./src") } },
  server: { port: 5174, proxy: { "/api": { target: apiTarget, changeOrigin: false } } },
  build: { minify: "esbuild" },
});
