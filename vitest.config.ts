import { defineConfig } from "vitest/config";

// The browser-host suites spawn a real Chromium process. Running them in
// parallel with each other (and with the rest of the suite) starves the CI
// runner and makes the CDP round-trips time out, so files run one at a time.
// The per-test timeout stays above the browser host's own DevTools-endpoint
// wait (60s default, RECODE_BROWSER_START_TIMEOUT_MS) so a slow cold start
// fails with the host's diagnostic instead of a bare test timeout.
export default defineConfig({
  test: {
    fileParallelism: false,
    testTimeout: 150_000,
    hookTimeout: 60_000,
  },
});
