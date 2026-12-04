import { Schema } from "effect";
import { read } from "../../shared/testing/schemaReads.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createInterviewConversationInput } from "../../runtime/testing/interviewConversationPreset.ts";
import type { Platform } from "../../shared/testing/localPlatform.ts";
import { cascadeRunClient } from "./testing/cascadeRunClient.ts";
import {
  createPlatform,
  fakesSchema,
  finishDescription,
  firstOpportunity,
  kinds,
  originalCascadeSelection,
  promptFor,
} from "./testing/providerAdaptersPlatform.ts";

/**
 * The Runtime's choice of Cascade's adapters from the keys it holds, on the real adapters,
 * through the Runtime's interview host on workerd, with the network controlled
 * (`testing/providerAdaptersPlatform.ts`).
 */
describe("Cascade on a Runtime holding only the Gradium and OpenAI keys", () => {
  let keysPersistence = "";
  let keysPlatform: Platform | undefined;
  beforeAll(async () => {
    keysPersistence = await mkdtemp(join(tmpdir(), "cascade-gradium-openai-"));
    keysPlatform = await createPlatform(
      { OPENAI_API_KEY: "sk-fake-openai", GRADIUM_API_KEY: "fake-gradium" },
      keysPersistence,
    );
  }, 30_000);
  afterAll(async () => {
    await keysPlatform?.dispose();

    if (keysPersistence !== "") await rm(keysPersistence, { recursive: true, force: true });
  });

  const started = () => {
    if (keysPlatform === undefined) throw new Error("The platform did not start");

    return keysPlatform;
  };

  const probe = async (path: string) =>
    Schema.Json.pipe(read)(
      await (await started().dispatchFetch(`https://probe.test${path}`)).json(),
    );

  it("runs a Start naming Gradium, OpenAI and Gradium: speaks the opening and listens, needing no Soniox or Cerebras key", async () => {
    const scenario = "only-gradium-openai";
    const keysClient = cascadeRunClient(started);

    const { received } = await keysClient.goLive(scenario, {
      selection: originalCascadeSelection,
      agentInput: createInterviewConversationInput(promptFor(scenario), finishDescription),
      executionSettings: {
        speechInput: { provider: "gradium" },
        languageModel: { provider: "openai" },
        speechOutput: { provider: "gradium" },
      },
    });

    await firstOpportunity(received);
    expect(kinds(received)).toContain("output.ended");
    const keyed = Schema.Array(Schema.Struct({ apiKey: Schema.String.pipe(Schema.NullOr) }));
    expect(
      keyed
        .pipe(read)(await probe("/gradium"))
        .map(({ apiKey }) => apiKey),
    ).toEqual(["fake-gradium"]);
    expect(
      keyed
        .pipe(read)(await probe("/gradium-stt"))
        .map(({ apiKey }) => apiKey),
    ).toEqual(["fake-gradium"]);
    const seen = fakesSchema.pipe(read)(await probe("/fakes"))[scenario];
    expect(seen?.openai.map(({ authorization }) => authorization)).toEqual([
      "Bearer sk-fake-openai",
    ]);
    expect(seen?.soniox).toEqual([]);

    const stopped = await keysClient.post(scenario, "/complete", {
      endReason: "participant_stopped",
    });

    expect(stopped.ok).toBe(true);
    await expect
      .poll(async () => keysClient.state(scenario), { timeout: 20_000 })
      .toMatchObject({ phase: "ended", completion: { endReason: "participant_stopped" } });
  }, 60_000);
});
