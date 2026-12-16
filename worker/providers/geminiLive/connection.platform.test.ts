// Gemini Live's connection (`connection.ts`) on workerd against Google's wire, with no key: the
// WebSocket upgrade with the key in `x-goog-api-key` and never in the URL, Gemini's binary frames
// read as its JSON, which only `ArrayBuffer` frames set before `accept()` allow; the three ways an
// opening fails (`gemini_upgrade_rejected`, `gemini_upgrade_failed`, `gemini_upgrade_timed_out`);
// a frame that does not read, and a close the owner did not ask for, each reported once; the
// owner's own close; and the model's resolved version.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { geminiPlatform, type GeminiPlatform } from "./testing/geminiPlatform.ts";

let platform: GeminiPlatform;

beforeAll(async () => {
  platform = await geminiPlatform();
}, 30_000);

afterAll(async () => {
  await platform?.dispose();
});

/** The upgrade a scenario's session sends, its key naming the scenario. */
const upgrade = (scenario: string) => ({
  path: "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent",
  method: "GET",
  apiKey: `probe-key-${scenario}`,
  upgrade: "websocket",
  keyInUrl: false,
});

/** The setup the probe sends, as Google receives it: its top-level kinds. */
const setupReceived = { message: ["setup"] };

describe("Gemini Live's connection on workerd", () => {
  it("upgrades with the key in its header, reads Gemini's binary frames, and closes as its owner asks", async () => {
    expect(await platform.probe({ probe: "session", scenario: "open" })).toEqual({
      sent: true,
      frames: [{ events: [{ kind: "setup_complete" }], kinds: ["setupComplete"] }],
      lost: [],
      sentAfterClose: false,
    });

    await vi.waitFor(async () =>
      expect(await platform.received("open")).toEqual([
        upgrade("open"),
        setupReceived,
        { closed: { code: 1000, reason: "run_ended" } },
      ]),
    );
  });

  it("reports a frame that does not read as the session's loss, once, and closes it", async () => {
    expect(await platform.probe({ probe: "session", scenario: "unreadable" })).toEqual({
      sent: true,
      frames: [],
      lost: [{ code: 0, reason: "unreadable_frame" }],
      sentAfterClose: false,
    });

    await vi.waitFor(async () =>
      expect(await platform.received("unreadable")).toEqual([
        upgrade("unreadable"),
        setupReceived,
        { closed: { code: 1003, reason: "unreadable_frame" } },
      ]),
    );
  });

  it("reports Google's close the owner did not ask for once, with its code and reason", async () => {
    expect(await platform.probe({ probe: "session", scenario: "closed" })).toEqual({
      sent: true,
      frames: [{ events: [{ kind: "setup_complete" }], kinds: ["setupComplete"] }],
      lost: [{ code: 1011, reason: "Internal error encountered." }],
      sentAfterClose: false,
    });
  });

  it.each([
    {
      scenario: "rejected",
      opening: { ok: false, code: "gemini_upgrade_rejected", status: 403 },
      deadlineMs: "5000",
    },
    {
      scenario: "broken",
      opening: { ok: false, code: "gemini_upgrade_failed", status: null },
      deadlineMs: "5000",
    },
    {
      scenario: "slow",
      opening: { ok: false, code: "gemini_upgrade_timed_out", status: null },
      deadlineMs: "300",
    },
  ])("fails the opening as $opening.code", async ({ scenario, opening, deadlineMs }) => {
    expect(await platform.probe({ probe: "session", scenario, deadlineMs })).toEqual({ opening });
    expect(await platform.received(scenario)).toEqual([upgrade(scenario)]);
  });

  it("reads the model's resolved version with the key in its header", async () => {
    expect(await platform.probe({ probe: "model", scenario: "versioned" })).toEqual({
      version: "gemini-4-live-001",
    });
    expect(await platform.received("versioned")).toEqual([
      {
        path: "/v1beta/models/gemini-4-live",
        method: "GET",
        apiKey: "probe-key-versioned",
        upgrade: null,
        keyInUrl: false,
      },
    ]);
  });

  it.each(["unversioned", "garbled"])(
    "reads no version from metadata that names none: %s",
    async (scenario) => {
      expect(await platform.probe({ probe: "model", scenario })).toEqual({ version: null });
    },
  );
});
