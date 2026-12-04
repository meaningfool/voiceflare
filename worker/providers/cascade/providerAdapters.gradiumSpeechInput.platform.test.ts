import { Schema } from "effect";
import { read, loose } from "../../shared/testing/schemaReads.ts";
import { describe, expect, it } from "vitest";
import {
  firstOpportunity,
  kinds,
  opportunities,
  opportunity,
  promptFor,
  providerAdaptersPlatform,
  sendAudio,
  settle,
  silence,
} from "./testing/providerAdaptersPlatform.ts";

/**
 * The Gradium STT adapter's protocol, on the real adapter, through the Runtime's interview host
 * on workerd, with the network controlled (`testing/providerAdaptersPlatform.ts`).
 */
const { platform, client, readState, fakes, attachLive, records, readResult, stop, waitPresent } =
  providerAdaptersPlatform();

describe("Cascade speech input on Gradium STT", () => {
  const gradiumSpeechInput = { speechInput: { provider: "gradium" } } as const;

  const gradiumRecognitionSchema = Schema.Array(
    Schema.Struct({
      scenario: Schema.String.pipe(Schema.NullOr),
      apiKey: Schema.String.pipe(Schema.NullOr),
      heldReady: Schema.Boolean,
      received: Schema.Array(loose({ type: Schema.String })),
      audioBytes: Schema.Number,
      stepsSent: Schema.Number,
      flushes: Schema.Array(Schema.Struct({ flushId: Schema.Number, stepsBefore: Schema.Number })),
      closed: Schema.Boolean,
    }),
  );

  /** Every Gradium STT connection, as the fake endpoint recorded it. */
  async function allGradiumRecognition() {
    const response = await platform.dispatchFetch("https://probe.test/gradium-stt");

    return gradiumRecognitionSchema.pipe(read)(await response.json());
  }

  /** The scenario's one Gradium STT connection. */
  async function gradiumRecognition(scenario: string) {
    const connections = (await allGradiumRecognition()).filter(
      (connection) => connection.scenario === scenario,
    );

    expect(connections).toHaveLength(1);
    const [connection] = connections;

    if (connection === undefined) throw new Error(`No Gradium STT connection for ${scenario}`);

    return connection;
  }

  /** Sends participant audio and returns how many bytes it was. */
  function speak(
    socket: { send(data: string): void },
    opportunityId: string,
    audio: Uint8Array | string,
  ) {
    sendAudio(socket, opportunityId, audio);

    return typeof audio === "string" ? new TextEncoder().encode(audio).length : audio.length;
  }

  it("sets up Cascade's format, joins words with a space, and ends the turn at the flush its rule sent, after the flushed text", async () => {
    const scenario = "gradium-stt-turn";

    const { received, socket } = await attachLive(scenario, {
      executionSettings: gradiumSpeechInput,
    });

    const first = await firstOpportunity(received);
    const say = (audio: Uint8Array | string) => speak(socket, first.opportunityId, audio);
    let audioBytes = 0;
    // Silence: the probability of having stopped is high, but no text is pending.
    audioBytes += say(silence);
    audioBytes += say(`cmd:steps:${scenario}:0.9,0.9,0.9,0.9`);
    // Speech, then a pause whose last step falls back to the threshold: the count restarts.
    audioBytes += say(`cmd:steps:${scenario}:0.2,0.1`);
    audioBytes += say(`cmd:words:${scenario}:The talks were`);
    audioBytes += say(`cmd:steps:${scenario}:0.6,0.6,0.5`);
    audioBytes += say(silence);
    await settle();
    expect((await gradiumRecognition(scenario)).flushes).toEqual([]);
    expect(kinds(received)).not.toContain("input.closed");
    // Three steps above the threshold: the adapter flushes, and the flush settles a last word.
    audioBytes += say(`cmd:tail:${scenario}:clear`);
    audioBytes += say(`cmd:steps:${scenario}:0.6,0.6,0.6,0.6`);
    await expect.poll(() => opportunities(received).length, { timeout: 15_000 }).toBe(2);

    const connection = await gradiumRecognition(scenario);
    expect(connection.apiKey).toBe("fake-gradium");
    expect(connection.received[0]).toEqual({
      type: "setup",
      model_name: "default",
      input_format: "pcm_16000",
      json_config: { language: "en", delay_in_frames: 10 },
    });
    // One flush, sent at the third step above the threshold after the reset, then the stream's
    // end once the turn closed it; nothing else but audio was sent: no keepalive.
    expect(connection.flushes.map(({ stepsBefore }) => stepsBefore)).toEqual([4 + 2 + 3 + 3]);
    expect(connection.received.slice(1).map(({ type }) => type)).toEqual([
      "flush",
      "end_of_stream",
    ]);
    // Every byte of the participant's audio reached Gradium, as base64 audio messages.
    expect(connection.audioBytes).toBe(audioBytes);
    // The admitted turn holds the words joined with spaces, and the word Gradium sent between
    // the flush and its flushed: the turn ended at the flushed.
    const seen = await fakes(scenario);
    expect(Schema.Struct({ input: Schema.Json }).pipe(read)(seen.openai[1]?.body).input).toEqual([
      { role: "developer", content: promptFor(scenario) },
      { role: "assistant", content: `Welcome. [${scenario}] What worked well at the event?` },
      { role: "user", content: "The talks were clear" },
    ]);
    expect(await records(scenario, "cascade.turn_admitted")).toHaveLength(1);
    expect(client.settingsSummary(scenario)?.speechInput).toEqual({
      provider: "gradium",
      model: "default",
      delayInFrames: 10,
      turnHorizon: 2,
      turnThreshold: 0.5,
      turnSteps: 3,
      language: "en",
    });

    await stop(scenario);
    // Gradium reports no usage: Cascade measures the participant audio it forwarded.
    const { result } = await readResult(scenario);
    expect(
      result.runtimeUsage.observations.filter(
        (entry) =>
          Schema.Struct({ componentRole: Schema.String }).pipe(read)(entry).componentRole ===
          "speech_to_text",
      ),
    ).toEqual([
      {
        componentRole: "speech_to_text",
        provider: "gradium",
        model: "default",
        measure: "input_audio",
        unit: "audio_millisecond",
        quantity: Math.round((audioBytes / 2 / 16_000) * 1_000),
      },
    ]);
    expect(result.runtimeUsage.completeness).toBe("complete");
  }, 60_000);

  it("applies the turn rule a Start gives, and ends a short answer whose words came after the pause was counted", async () => {
    const scenario = "gradium-stt-given";

    // The fake reports the 3 s horizon as the complement of the 2 s one: a listed probability p
    // is 1 - p at this rule's horizon.
    const given = {
      provider: "gradium",
      delayInFrames: 7,
      turnHorizon: 3,
      turnThreshold: 0.7,
      turnSteps: 2,
    } as const;

    const { received, socket } = await attachLive(scenario, {
      executionSettings: { speechInput: given },
    });

    const first = await firstOpportunity(received);
    // A short answer: Gradium commits its word after the pause has already exceeded the
    // threshold on more than the rule's steps. The next step above the threshold ends the turn.
    sendAudio(socket, first.opportunityId, `cmd:steps:${scenario}:0.1,0.1,0.1`);
    sendAudio(socket, first.opportunityId, `cmd:words:${scenario}:Yes`);
    sendAudio(socket, first.opportunityId, `cmd:steps:${scenario}:0.1`);
    const second = await opportunity(received, 2);
    // A step at the threshold does not count; two above it end the turn.
    const again = `${scenario}-again`;
    sendAudio(socket, second.opportunityId, `cmd:words:${again}:Mostly the talks`);
    sendAudio(socket, second.opportunityId, `cmd:steps:${again}:0.3,0.2,0.2`);
    await expect.poll(() => opportunities(received).length, { timeout: 15_000 }).toBe(3);

    for (const [name, stepsBefore] of [
      [scenario, 4],
      [again, 3],
    ] as const) {
      const connection = await gradiumRecognition(name);
      expect(connection.received[0]).toEqual({
        type: "setup",
        model_name: "default",
        input_format: "pcm_16000",
        json_config: { language: "en", delay_in_frames: 7 },
      });
      expect(connection.flushes.map((flush) => flush.stepsBefore)).toEqual([stepsBefore]);
    }

    expect(client.settingsSummary(scenario)?.speechInput).toEqual({
      ...given,
      model: "default",
      language: "en",
    });
    await stop(scenario);
    expect((await readResult(scenario)).turns.map(({ role, text }) => [role, text])).toEqual([
      ["conversationAgent", `Welcome. [${scenario}] What worked well at the event?`],
      ["participant", "Yes"],
      ["conversationAgent", `Welcome. [${scenario}] What worked well at the event?`],
      ["participant", "Mostly the talks"],
      ["conversationAgent", `Welcome. [${scenario}] What worked well at the event?`],
    ]);
  }, 60_000);

  it("sets Gradium up in the Run's language", async () => {
    const scenario = "gradium-stt-french";

    const { received, socket } = await attachLive(scenario, {
      executionSettings: gradiumSpeechInput,
      language: "fr",
    });

    const first = await firstOpportunity(received);
    speak(socket, first.opportunityId, `cmd:words:${scenario}:Oui`);
    await expect
      .poll(async () => (await allGradiumRecognition()).some((seen) => seen.scenario === scenario))
      .toBe(true);
    expect((await gradiumRecognition(scenario)).received[0]).toEqual({
      type: "setup",
      model_name: "default",
      input_format: "pcm_16000",
      json_config: { language: "fr", delay_in_frames: 10 },
    });
    await stop(scenario);
  }, 60_000);

  it("settles the answer in progress on its own flush when Stop closes input", async () => {
    const scenario = "gradium-stt-settle";

    const { received, socket } = await attachLive(scenario, {
      executionSettings: gradiumSpeechInput,
    });

    const first = await firstOpportunity(received);
    sendAudio(socket, first.opportunityId, `cmd:words:${scenario}:The talks were`);
    sendAudio(socket, first.opportunityId, `cmd:tail:${scenario}:clear and calm`);
    await settle();
    await stop(scenario);
    const saved = await readResult(scenario);
    expect(saved.turns).toEqual([
      { role: "conversationAgent", text: `Welcome. [${scenario}] What worked well at the event?` },
      { role: "participant", text: "The talks were clear and calm" },
    ]);
    expect(saved.result).toMatchObject({ transcriptCompleteness: "complete" });
    expect(await records(scenario, "cascade.input_settled")).toEqual([
      expect.objectContaining({ characters: "The talks were clear and calm".length }),
    ]);
    // Only finalization flushed: the turn rule saw no step. The stream then ended and closed.
    expect(
      (await gradiumRecognition(scenario)).flushes.map(({ stepsBefore }) => stepsBefore),
    ).toEqual([0]);
    await expect
      .poll(async () => (await gradiumRecognition(scenario)).closed, { timeout: 10_000 })
      .toBe(true);
    expect((await gradiumRecognition(scenario)).received.map(({ type }) => type)).toEqual([
      "setup",
      "flush",
      "end_of_stream",
    ]);
  }, 60_000);

  it("waits through silence of any length without a keepalive and admits no turn", async () => {
    const scenario = "gradium-stt-silence";

    const { received, socket } = await attachLive(scenario, {
      executionSettings: gradiumSpeechInput,
    });

    const first = await firstOpportunity(received);
    sendAudio(socket, first.opportunityId, `cmd:tag:${scenario}`);
    // No audio, then ordinary silence whose steps report the speaker stopped: together longer
    // than every provider step's time limit.
    await waitPresent(scenario, 16_000);

    for (let index = 0; index < 10; index += 1) sendAudio(socket, first.opportunityId, silence);
    sendAudio(socket, first.opportunityId, `cmd:steps:${scenario}:0.9,0.9,0.9,0.9,0.9`);
    await settle();
    const connection = await gradiumRecognition(scenario);
    expect(connection.closed).toBe(false);
    expect(connection.stepsSent).toBe(5);
    expect(connection.received.map(({ type }) => type)).toEqual(["setup"]);
    expect(kinds(received)).not.toContain("input.closed");
    expect((await readState(scenario)).phase).toBe("live");
    expect((await fakes(scenario)).openai).toHaveLength(1);
    await stop(scenario);
  }, 60_000);

  it.each([
    ["gradium-stt-error", "fail", "gradium_error_1011"],
    ["gradium-stt-dropped", "drop", "gradium_connection_closed"],
    ["gradium-stt-short-step", "short-step", "gradium_turn_horizon_missing"],
  ])(
    "ends the Run as a Runtime failure when Gradium fails the stream or its turn signal (%s)",
    async (scenario, verb, code) => {
      const { received, socket } = await attachLive(scenario, {
        executionSettings: gradiumSpeechInput,
      });

      const first = await firstOpportunity(received);
      sendAudio(socket, first.opportunityId, `cmd:words:${scenario}:The talks`);
      sendAudio(socket, first.opportunityId, `cmd:${verb}:${scenario}`);
      await expect
        .poll(async () => readState(scenario), { timeout: 20_000 })
        .toMatchObject({ phase: "ended", completion: { endReason: "runtime_failed" } });
      expect(await records(scenario, "cascade.input_failed")).toEqual([
        expect.objectContaining({ code }),
      ]);
      expect((await readResult(scenario)).result.outcome).toBe("interrupted");
    },
    60_000,
  );

  it("fails speech input when Gradium is not ready at the connection's limit", async () => {
    const scenario = "gradium-stt-ready-stall";
    expect(
      (await platform.dispatchFetch("https://probe.test/fakes/hold-next-gradium-stt-ready")).status,
    ).toBe(204);
    const { received } = await attachLive(scenario, { executionSettings: gradiumSpeechInput });
    await firstOpportunity(received);
    // Listening opened before speech input was requested: the Run is still Live before the limit.
    await waitPresent(scenario, 9_000);
    expect((await readState(scenario)).phase).toBe("live");
    const until = Date.now() + 30_000;

    while ((await readState(scenario)).phase !== "ended" && Date.now() < until)
      await waitPresent(scenario, 1_000);
    expect(await readState(scenario)).toMatchObject({
      phase: "ended",
      completion: { endReason: "runtime_failed" },
    });
    expect(await records(scenario, "cascade.input_failed")).toEqual([
      expect.objectContaining({ code: "gradium_connection_timeout" }),
    ]);
    expect((await readResult(scenario)).result.outcome).toBe("interrupted");
    // The connection that never became ready was set up, then closed.
    const held = (await allGradiumRecognition()).filter((connection) => connection.heldReady);
    expect(
      held.map(({ received: sent, closed }) => ({ sent: sent.map(({ type }) => type), closed })),
    ).toEqual([{ sent: ["setup", "end_of_stream"], closed: true }]);
  }, 60_000);
});
