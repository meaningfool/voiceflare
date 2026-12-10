import { defineConfig, devices } from "@playwright/test";
import { fileURLToPath } from "node:url";

const origin = process.env.TEST_LAB_ORIGIN;

if (!origin) throw new Error("Run pnpm test:lab-smoke, whose runner starts Lab and Runtime.");

export default defineConfig({
  testDir: ".",
  testMatch: /lab-smoke\.pw\.ts/,
  outputDir: fileURLToPath(new URL("../../test-results/lab-smoke", import.meta.url)),
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 90_000,
  reporter: "list",
  use: {
    ...devices["Desktop Chrome"],
    baseURL: origin,
    // Full Chromium, as the live voice suite's testkit runs it, not the headless shell: it loads
    // the page as a browser does, the favicon included (#65).
    channel: "chromium",
    // A Gemini Live call on the stand-in: Chromium's fake microphone, granted, and playback that
    // starts without a gesture of its own.
    permissions: ["microphone"],
    launchOptions: {
      args: [
        "--use-fake-ui-for-media-stream",
        "--use-fake-device-for-media-stream",
        "--autoplay-policy=no-user-gesture-required",
      ],
    },
  },
});
