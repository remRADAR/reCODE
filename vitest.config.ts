import { defineConfig } from "vitest/config";

// The browser-host suites spawn a real Chromium process. Running them in
// parallel with each other (and with the rest of the suite) starves the CI
// runner and makes the CDP round-trips time out, so files run one at a time
// and the default per-test timeout is raised.
export default defineConfig({
  test: {
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
