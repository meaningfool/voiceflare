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
    // A fake microphone, granted without a prompt: the Cascade interview streams its audio.
    permissions: ["microphone"],
    launchOptions: {
      args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
    },
  },
});
