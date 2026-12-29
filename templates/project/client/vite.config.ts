/// <reference types="vitest/config" />
import { defineConfig } from "vite";
import { configDefaults } from "vitest/config";
import react from "@vitejs/plugin-react";

// The SPA talks to the JSON API over relative /api (and /health) paths so the
// same code works in dev (Vite proxies to the backend) and in prod (the backend
// serves the built client from client/dist, so the paths are same-origin).
// run-dev.sh sets VITE_PROXY_TARGET to the backend it booted; default to the
// conventional local backend port when running Vite directly.
const proxyTarget = process.env.VITE_PROXY_TARGET ?? "http://localhost:8000";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/api": { target: proxyTarget, changeOrigin: true },
      "/health": { target: proxyTarget, changeOrigin: true },
    },
  },
  build: {
    outDir: "dist",
  },
  test: {
    // Component + hook tests run against the real DOM (jsdom), never a mock
    // renderer. Collect component tests from BOTH src/** (co-located) and
    // tests/** (the tests/pages/ layout this scaffold ships and the design lane
    // routes client component tests to) , EXCEPT tests/e2e/, which is Playwright's,
    // not Vitest's. (A prior include of only src/** silently dropped every
    // tests/pages/*.test.tsx, so a client RED test there could never be collected
    // and the build escalated with "no runner for the layer".)
    environment: "jsdom",
    globals: true,
    setupFiles: "./tests/setup.ts",
    // Boot a REAL backend (migrated, against the paired branch) for the whole component run, so
    // component tests hit the real `/api` service — never a mock (kit principle). The fetch shim in
    // tests/setup.ts routes relative `/api` to it. Torn down after. See vitest.globalSetup.ts.
    globalSetup: "./vitest.globalSetup.ts",
    // Real-backend component tests create and read rows over `/api` against a Lakebase branch whose
    // compute can be COLD (scale-to-zero, a freshly forked verify branch) or shared with the rest of the
    // verify. Vitest's 5s default per-test timeout then times out a CORRECT test under that load ("Test
    // timed out in 5000ms" on code whose full verify passed when replayed). Give each test and hook the
    // headroom of a real network round-trip.
    testTimeout: 20_000,
    hookTimeout: 30_000,
    // Keep Vitest's own `default` reporter for humans, and add the Consort per-test reporter:
    // it appends each `@T<id>`-named test to `.consort/test-run.jsonl` as it finishes, so the
    // dashboard lights client tests live alongside the backend (pytest) and E2E (Playwright) ones.
    reporters: ["default", "./consort-vitest-reporter.ts"],
    include: ["src/**/*.test.{ts,tsx}", "tests/**/*.test.{ts,tsx}"],
    exclude: [...configDefaults.exclude, "tests/e2e/**"],
    css: false,
  },
});
