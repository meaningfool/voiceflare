import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { providerLedInputBuilder } from "../data/conversationPresets";
import { createFetchRecorder } from "../testing/fetchRecorder";
import { sentRequest } from "../testing/sentRequest";

import { readVitestAsymmetricMatcher } from "@/test/asymmetricMatcher";

import {
  buildRuntimeEventsUrl,
  readLabStartup,
  requestRuntimeClose,
  RealtimeCallError,
  RUNTIME_WORKER_UNAVAILABLE_MESSAGE,
  sendRuntimePresence,
  sendRuntimeMediaReady,
  signalRealtimeCall,
} from "./realtimeSignaling";

/** The input the Lab page builds from its form (`providerLedInputBuilder`). */
const labInput = (
  instructions: string,
  finishToolDescription?: string,
  maxDurationMs = 300_000,
  maximumClosingDurationMs?: number,
  farewell?: string,
) =>
  providerLedInputBuilder.build({
    instructions,
    finishToolDescription,
    maxDurationMs,
    maximumClosingDurationMs,
    farewell,
  });

/** Realtime's settings, every one, and the language, as the page sends them with every Start. */
const realtimeChoices = {
  executionSettings: {
    model: "gpt-realtime-2.1",
    reasoningEffort: "low",
    voice: "marin",
    speed: 1,
    inputNoiseReduction: "far_field",
    semanticVadEagerness: "low",
    maxOutputTokens: 700,
    truncation: "auto",
  },
  language: "en",
};

/** The connection exchange the page sent with its start. */
const sentExchange = async (request: Request) =>
  Schema.decodeUnknownSync(
    Schema.Struct({ connection: Schema.Struct({ exchangeId: Schema.String }) }),
  )(await request.json()).connection.exchangeId;

/** Lab's headers naming the Run it allocated. */
const labRunHeaders = {
  "X-Lab-Run-Id": "lab_123",
  "X-Lab-Run-Started-At": "1700000000000",
};

/** Lab's answer to a start, echoing the exchange the page sent: `reply` overrides its fields. */
const startAnswer =
  <Fields>(reply?: Fields) =>
  async (request: Request) =>
    Response.json(
      {
        runId: "lab_123",
        exchangeId: await sentExchange(request),
        acceptance: "accepted",
        reply: { sdp: "answer-sdp" },
        diagnostics: { sessionId: "rtc_123" },
        ...reply,
      },
      { headers: labRunHeaders },
    );

describe("Realtime signaling helpers", () => {
  it("rejects a replacement experiment header before publishing allocation", async () => {
    const allocated: unknown[] = [];

    const lab = createFetchRecorder(
      new Response("answer", {
        headers: {
          "X-Lab-Run-Id": "lab_replacement",
          "X-Lab-Run-Started-At": "1700000000000",
        },
      }),
    );

    await expect(
      signalRealtimeCall({
        ...realtimeChoices,
        agentInput: labInput("  Ask why  "),
        endpointBaseUrl: "https://lab.test",
        offerSdp: "v=0",
        attemptId: "2e949a49-15d5-49c3-8d82-5e7fc0f71fb5",
        onRunAllocated: (identity) => allocated.push(identity),
        fetchImpl: lab.fetchImpl,
      }),
    ).rejects.toMatchObject({ code: "lab_connection_identity_mismatch", runIdentity: null });
    expect(allocated).toEqual([]);
  });
  it.each([
    [{ ok: true }, true],
    [{ ok: false }, false],
    [{}, false],
    [{ ok: "true" }, false],
  ])("accepts only a successful media readiness acknowledgment %j", async (ack, expected) => {
    const lab = createFetchRecorder(Response.json(ack));

    const ok = await sendRuntimeMediaReady({
      endpointBaseUrl: "https://lab.example",
      runId: "run/one",
      signal: new AbortController().signal,
      fetchImpl: lab.fetchImpl,
    });

    expect(ok).toBe(expected);
    await expect(sentRequest(lab.calls[0])).resolves.toEqual({
      url: "https://lab.example/_api/runtime/runs/run%2Fone/media-ready",
      method: "POST",
      contentType: "application/json",
      body: {},
    });
  });

  it("sends a start-time snapshot of Lab Realtime settings, every one, and the language, as they are", async () => {
    const settings = {
      model: "gpt-realtime-2.1",
      reasoningEffort: "high",
      voice: "cedar",
      speed: 1.25,
      inputNoiseReduction: "near_field",
      semanticVadEagerness: "high",
      maxOutputTokens: 1024,
      truncation: "disabled",
    };

    const lab = createFetchRecorder(startAnswer());

    const start = signalRealtimeCall({
      ...realtimeChoices,
      endpointBaseUrl: "http://127.0.0.1:8795",
      offerSdp: "v=0",
      agentInput: labInput("  Ask why  ", undefined, 60_000),
      executionSettings: settings,
      language: "fr",
      fetchImpl: lab.fetchImpl,
    });

    settings.speed = 0.5;
    await expect(start).resolves.toMatchObject({
      runIdentity: { runId: "lab_123", startedAt: 1700000000000 },
      answerSdp: "answer-sdp",
      sessionId: "rtc_123",
    });
    const sent = await sentRequest(lab.calls[0]);
    expect(sent).toMatchObject({
      url: "http://127.0.0.1:8795/_api/runtime/runs",
      method: "POST",
      contentType: "application/json",
    });
    expect(sent.body).toEqual({
      selection: {
        conversation: { id: "provider-led", version: 1 },
        execution: { id: "realtime", version: 1 },
      },
      agentInput: {
        contract: "provider-led-input/v1",
        instructions: "  Ask why  ",
        finishToolDescription: readVitestAsymmetricMatcher(expect.any(String)),
        durationMs: 60_000,
        maximumClosingDurationMs: 45_000,
      },
      profile: "realtime-v1",
      connection: {
        exchangeId: readVitestAsymmetricMatcher(expect.any(String)),
        input: { sdp: "v=0" },
      },
      executionSettings: {
        model: "gpt-realtime-2.1",
        reasoningEffort: "high",
        voice: "cedar",
        speed: 1.25,
        inputNoiseReduction: "near_field",
        semanticVadEagerness: "high",
        maxOutputTokens: 1024,
        truncation: "disabled",
      },
      language: "fr",
    });
  });

  it.each([
    { reply: { token: "not-native" }, diagnostics: { sessionId: "rtc_123" } },
    { reply: { sdp: "answer" }, diagnostics: { sessionId: 42 } },
    { reply: { sdp: "answer" }, diagnostics: undefined },
    { runId: "other-run", reply: { sdp: "answer" }, diagnostics: { sessionId: "rtc_123" } },
    {
      exchangeId: "other-exchange",
      reply: { sdp: "answer" },
      diagnostics: { sessionId: "rtc_123" },
    },
    {
      acceptance: "unresolved",
      reply: { sdp: "answer" },
      diagnostics: { sessionId: "rtc_123" },
    },
    // Another profile's accepted connection, which Lab's API declares: WebSocket media's formats.
    {
      reply: {
        formats: {
          input: { encoding: "pcm16le", sampleRateHz: 16_000, channels: 1 },
          output: { encoding: "pcm16le", sampleRateHz: 24_000, channels: 1 },
        },
      },
      diagnostics: { sessionId: "rtc_123" },
    },
  ])(
    "rejects JSON that cannot drive the native browser while retaining Lab run identity",
    async (reply) => {
      const lab = createFetchRecorder(startAnswer(reply));

      await expect(
        signalRealtimeCall({
          ...realtimeChoices,
          agentInput: labInput("  Ask why  "),
          endpointBaseUrl: "http://127.0.0.1:8795",
          offerSdp: "v=0",
          fetchImpl: lab.fetchImpl,
        }),
      ).rejects.toMatchObject({
        code: null,
        runIdentity: { runId: "lab_123", startedAt: 1700000000000 },
        message: "Realtime connection returned an invalid browser reply.",
      });
    },
  );

  it("retains the admitted Lab run when the connection response body fails", async () => {
    const lab = createFetchRecorder(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error("body_lost"));
          },
        }),
        { headers: labRunHeaders },
      ),
    );

    await expect(
      signalRealtimeCall({
        ...realtimeChoices,
        agentInput: labInput("  Ask why  "),
        endpointBaseUrl: "http://127.0.0.1:8795",
        offerSdp: "v=0",
        fetchImpl: lab.fetchImpl,
      }),
    ).rejects.toMatchObject({
      runIdentity: { runId: "lab_123", startedAt: 1700000000000 },
      message: "Realtime connection reply could not be read.",
    });
  });

  it("rejects a missing Lab Worker URL before signaling", async () => {
    const lab = createFetchRecorder();
    await expect(
      signalRealtimeCall({
        ...realtimeChoices,
        agentInput: labInput("  Ask why  "),
        endpointBaseUrl: "",
        offerSdp: "v=0",
        fetchImpl: lab.fetchImpl,
      }),
    ).rejects.toThrow("Set VITE_LAB_WORKER_URL before starting a live Interview.");
    expect(lab.calls).toEqual([]);
    expect(() =>
      buildRuntimeEventsUrl("", "abc123", "rtc_u1_Dm0cLlND6egD2Zfd19qs8", 60_000),
    ).toThrow("Set VITE_LAB_WORKER_URL before opening sideband control.");
  });

  it("rejects invalid sideband durations instead of falling back to a default", () => {
    expect(() => buildRuntimeEventsUrl("http://127.0.0.1:8795", "abc123", "rtc_123", 0)).toThrow(
      "Realtime sideband duration must be a positive finite integer.",
    );
  });

  it("reports Runtime Worker binding failures as actionable setup errors", async () => {
    const lab = createFetchRecorder(
      Response.json(
        {
          error: "runtime_worker_unavailable",
          reason: "service_binding_unavailable",
          message: "Runtime Worker is not reachable through the RUNTIME_WORKER service binding.",
        },
        { status: 503, headers: labRunHeaders },
      ),
    );

    await expect(
      signalRealtimeCall({
        ...realtimeChoices,
        agentInput: labInput("  Ask why  "),
        endpointBaseUrl: "http://127.0.0.1:8795",
        offerSdp: "offer-sdp",
        fetchImpl: lab.fetchImpl,
      }),
    ).rejects.toMatchObject({
      name: "RealtimeCallError",
      code: "runtime_worker_unavailable",
      reason: "service_binding_unavailable",
      runIdentity: {
        runId: "lab_123",
        startedAt: 1_700_000_000_000,
      },
      message: RUNTIME_WORKER_UNAVAILABLE_MESSAGE,
    } satisfies Partial<RealtimeCallError>);
  });

  /** Runtime's answer to a Stop it accepted, as Lab relays it. */
  const stopAnswer = {
    accepted: true,
    ending: true,
    idempotent: false,
    conflict: false,
    state: {},
  };

  it("requests Runtime Controller close through the Lab Worker runtime control path", async () => {
    const lab = createFetchRecorder(Response.json(stopAnswer, { status: 202 }));

    await expect(
      requestRuntimeClose({
        endpointBaseUrl: "http://127.0.0.1:8795",
        runId: "abc123",
        timeoutMs: 4_000,
        endReason: "participant_stopped",
        fetchImpl: lab.fetchImpl,
      }),
    ).resolves.toEqual({
      ok: true,
      status: 202,
      debugText: "Requested controller close for abc123.",
    });

    await expect(sentRequest(lab.calls[0])).resolves.toEqual({
      url: "http://127.0.0.1:8795/_api/runtime/runs/abc123/complete",
      method: "POST",
      contentType: "application/json",
      body: { endReason: "participant_stopped" },
    });
  });

  it("answers a close of a Run Runtime already completed with its status alone", async () => {
    const lab = createFetchRecorder(
      Response.json({
        ...stopAnswer,
        accepted: false,
        completion: {
          runId: "abc123",
          endedAt: 1_700_000_030_000,
          endReason: "participant_stopped",
          warnings: ["session_close_unconfirmed"],
        },
      }),
    );

    await expect(
      requestRuntimeClose({
        endpointBaseUrl: "http://127.0.0.1:8795",
        runId: "abc123",
        timeoutMs: 4_000,
        fetchImpl: lab.fetchImpl,
      }),
    ).resolves.toEqual({
      ok: true,
      status: 200,
      debugText: "Requested controller close for abc123.",
    });
  });

  it("keeps runtime close failures as warning-ready results", async () => {
    const lab = createFetchRecorder(
      Response.json({ error: "runtime_close_failed" }, { status: 502 }),
    );

    await expect(
      requestRuntimeClose({
        endpointBaseUrl: "http://127.0.0.1:8795",
        runId: "abc123",
        timeoutMs: 4_000,
        fetchImpl: lab.fetchImpl,
      }),
    ).resolves.toEqual({
      ok: false,
      status: 502,
      code: "runtime_close_failed",
      debugText: "Runtime close returned 502 (runtime_close_failed).",
    });
  });

  it("sends browser presence heartbeats to the Lab Worker runtime path", async () => {
    const lab = createFetchRecorder(Response.json({ accepted: true, state: {} }));

    await expect(
      sendRuntimePresence({
        endpointBaseUrl: "http://127.0.0.1:8795",
        runId: "abc123",
        mediaPresent: true,
        timeoutMs: 3_000,
        fetchImpl: lab.fetchImpl,
      }),
    ).resolves.toEqual({
      ok: true,
      status: 200,
    });

    await expect(sentRequest(lab.calls[0])).resolves.toEqual({
      url: "http://127.0.0.1:8795/_api/runtime/presence?runId=abc123",
      method: "POST",
      contentType: "application/json",
      body: { mediaPresent: true },
    });
  });
});

describe("Lab's verdict on a Run's start", () => {
  const verdict = {
    runId: "lab_run",
    disposition: "pending",
    decidedAt: null,
    reason: null,
    stopRequired: false,
  } as const;

  /** Lab's verdict, as the page reads it from Lab's answer. */
  const read = <Answer>(answer: Answer) => {
    const lab = createFetchRecorder(Response.json(answer));

    return {
      lab,
      verdict: readLabStartup({
        endpointBaseUrl: "https://lab.test",
        runId: "lab_run",
        signal: new AbortController().signal,
        fetchImpl: lab.fetchImpl,
      }),
    };
  };

  it("reads the app verdict fields from Lab's startup path", async () => {
    const reading = read(verdict);
    await expect(reading.verdict).resolves.toEqual(verdict);
    const { lab } = reading;
    await expect(sentRequest(lab.calls[0])).resolves.toEqual({
      url: "https://lab.test/_api/runtime/runs/lab_run/startup",
      method: "GET",
      contentType: null,
      body: null,
    });
  });

  it.each([
    { ...verdict, runId: 42 },
    { ...verdict, disposition: "live" },
    { ...verdict, decidedAt: "later" },
    { ...verdict, reason: 42 },
    { ...verdict, stopRequired: "yes" },
    { ...verdict, extra: true },
    ...Object.keys(verdict).map((key) =>
      Object.fromEntries(Object.entries(verdict).filter(([field]) => field !== key)),
    ),
  ])("rejects a verdict Lab's API does not declare: %j", async (invalid) => {
    await expect(read(invalid).verdict).rejects.toThrow("invalid response");
  });
});
