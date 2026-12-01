import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

/**
 * A Content-Security-Policy for the built site (GitHub Pages can't send headers, so it goes in a
 * <meta>; frame-ancestors is ignored there). Build only: the dev server injects an inline script
 * for React refresh. connect-src stays open to https/wss for the `?api=` live mode.
 */
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https: http://127.0.0.1:8790 http://localhost:8790",
  "font-src 'self' data:",
  "connect-src 'self' https: wss: http://127.0.0.1:8790 http://localhost:8790",
  "media-src 'self' blob: https: http://127.0.0.1:8790 http://localhost:8790",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");
const csp = {
  name: "rootcause-csp",
  apply: "build" as const,
  transformIndexHtml: (html: string) =>
    html.replace(`<meta charset="UTF-8" />`, `<meta charset="UTF-8" />\n    <meta http-equiv="Content-Security-Policy" content="${CSP}" />\n    <meta name="referrer" content="strict-origin-when-cross-origin" />`),
};

export default defineConfig({
  plugins: [react(), csp],
  build: {
    target: "es2020",
    // three.js is ~600 kB minified: keep it in its own chunk so pages that lazy-load 3D never pay
    // for it up front, and a UI-only redeploy doesn't make phones download it again
    chunkSizeWarningLimit: 700,
    rollupOptions: {
      output: {
        manualChunks(id: string) {
          if (/node_modules\/three\//.test(id)) return "three";
          if (/node_modules\/(react|react-dom|scheduler)\//.test(id)) return "react";
        },
      },
    },
  },
  test: { environment: "jsdom", include: ["tests/*.test.ts"] },
} as never);
