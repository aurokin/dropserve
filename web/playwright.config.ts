import { defineConfig } from "@playwright/test";
import { PUBLIC_PORT } from "./e2e/ports";

// E2E regression suite for AUR-32. Runs against the real built binary (the same
// `dropserve serve` users run locally), driving the browser through Chrome only.
// The webServer step rebuilds the web assets, embeds them into the Go binary,
// and starts the server before tests run.
const PORT = PUBLIC_PORT;

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false, // single shared server instance; keep disk assertions deterministic
  workers: 1,
  reporter: [["list"]],
  timeout: 30_000,
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    channel: "chrome", // system Google Chrome, no chromium download
    trace: "retain-on-failure"
  },
  webServer: {
    command: `mkdir -p e2e/.bin && bun run build && (cd .. && go build -o web/e2e/.bin/dropserve ./cmd/dropserve) && ./e2e/.bin/dropserve serve --port ${PORT}`,
    url: `http://127.0.0.1:${PORT}/`,
    reuseExistingServer: false,
    timeout: 120_000
  }
});
