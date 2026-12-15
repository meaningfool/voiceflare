import { describe, expect, it } from "vitest";
import { Schema } from "effect";
import { createLifecycle } from "../lifecycle/lifecycle.ts";
import { LifecycleTimer } from "../lifecycle/timers.ts";
import type { RecordInput } from "../record/record.ts";
import {
  decodeStoredLifecycle,
  decodeStoredRecordChange,
  decodeStoredStart,
  encodeLifecycle,
  encodeRecordChange,
  encodeStart,
  refusalOf,
  type StoredStart,
} from "./storedState.ts";

/** A stored row's JSON, read as the test rewrites it: its kind, version and value's fields. */
const storedRow = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      kind: Schema.String,
      version: Schema.Number,
      value: Schema.Record(Schema.String, Schema.Json),
    }),
  ),
);

/** A stored Record change's JSON, read as the test rewrites its fact. */
const storedFactRow = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      kind: Schema.String,
      version: Schema.Number,
      value: Schema.StructWithRest(
        Schema.Struct({ fact: Schema.Record(Schema.String, Schema.Json) }),
        [Schema.Record(Schema.String, Schema.Json)],
      ),
    }),
  ),
);

const lifecycle = createLifecycle({ timeLimitMs: 60_000, closingAllowanceMs: 10_000 }, 1_000);

const change: RecordInput = {
  fact: {
    kind: "usage",
    usage: [
      {
        status: "satisfied",
        componentRole: "speech_to_speech",
        key: "response:resp-1",
        pendingKey: null,
        measurements: [
          {
            componentRole: "speech_to_speech",
            provider: "openai",
            model: "<model>",
            measure: "output_audio",
            unit: "token",
            quantity: 5,
          },
        ],
      },
    ],
    output: { outputId: "out-1", outputTokens: 5 },
  },
  cut: [{ outputId: "out-1", step: "conversation", text: "<cut>" }],
  warnings: ["closing_interrupted"],
  diagnostic: null,
  ended: { reason: "participant_stopped", outcome: "ended" },
};

describe("D30 · the host's stored shapes", () => {
  it("D30 · R12 · the Lifecycle is stored as its versioned shape, its timers in D26's encoded form", () => {
    expect(JSON.parse(encodeLifecycle(lifecycle))).toEqual({
      kind: "lifecycle",
      version: 11,
      value: {
        phase: "starting",
        readiness: { browserAudio: false, execution: false },
        executionRequested: true,
        limits: { timeLimitMs: 60_000, closingAllowanceMs: 10_000 },
        timers: [{ id: "Starting", at: 31_000, body: LifecycleTimer.cases.Starting.make({}) }],
        inputClosed: false,
        finalOutput: null,
        end: null,
        attempts: [],
        executionHandle: null,
        mediaPresent: null,
        delivery: null,
        liveAt: null,
        endingAt: null,
      },
    });
    // The row as stored: a timer's body is its type alone, as rows already written hold it.
    expect(encodeLifecycle(lifecycle)).toContain(
      '"timers":[{"id":"Starting","at":31000,"body":{"_tag":"Starting"}}]',
    );
  });

  it("D30 · a stored Lifecycle and a stored Record change decode to what was stored", () => {
    expect(decodeStoredLifecycle(encodeLifecycle(lifecycle))).toEqual(lifecycle);
    expect(decodeStoredRecordChange(encodeRecordChange(change))).toEqual(change);

    // An output's first words keep OpenAI's reply id, which its turn carries after a restart.
    const words: RecordInput = {
      fact: { kind: "agent_words", outputId: "out-1", replyId: "resp-1" },
      cut: [],
      warnings: [],
      diagnostic: null,
      ended: null,
    };

    expect(decodeStoredRecordChange(encodeRecordChange(words))).toEqual(words);
  });

  it("D30 · a stored row with a property its shape does not declare is refused at decode", () => {
    const stored = storedRow(encodeLifecycle(lifecycle));

    const extra = JSON.stringify({ ...stored, value: { ...stored.value, resumed: true } });
    expect(() => decodeStoredLifecycle(extra)).toThrow();
    expect(refusalOf("lifecycle", extra)).toContain("resumed");
  });

  it("D30 · a stored row of another version, the version before #108 included, is refused at decode, naming the version", () => {
    for (const version of ["10", "12"]) {
      const other = encodeRecordChange(change).replace('"version":11', `"version":${version}`);
      expect(() => decodeStoredRecordChange(other)).toThrow();
      expect(refusalOf("record_change", other)).toContain("version");
    }
  });

  it("D30 · a stored Start keeps the diagnostics context its Start named, and a context with a field its shape does not declare, or a field that is not text, is refused at decode", () => {
    const start: StoredStart = {
      runId: "run-1",
      exchangeId: "exchange-1",
      selection: {
        conversation: { id: "provider-led", version: 1 },
        execution: { id: "realtime", version: 1 },
      },
      contract: "provider-led-input/v1",
      input: { instructions: "<instructions>" },
      settings: {},
      interruption: "not_allowed",
      deliveryTarget: null,
      startupExpiresAt: 31_000,
      createdAt: 1_000,
      reply: null,
      workerVersion: null,
      diagnosticsContext: { surface: "lab", appResourceId: "run-1" },
    };

    expect(decodeStoredStart(encodeStart(start))).toEqual(start);

    const stored = storedRow(encodeStart(start));

    const withContext = (
      diagnosticsContext: Readonly<{ surface: string | number; tenant?: string }>,
    ) => JSON.stringify({ ...stored, value: { ...stored.value, diagnosticsContext } });

    expect(() => decodeStoredStart(withContext({ surface: "lab", tenant: "<tenant>" }))).toThrow();
    expect(refusalOf("start", withContext({ surface: "lab", tenant: "<tenant>" }))).toContain(
      "tenant",
    );
    expect(() => decodeStoredStart(withContext({ surface: 7 }))).toThrow();
  });

  it("D30 · D9 · a stored Start keeps its interruption setting, and refuses one missing or outside its two values; a stored participant commit keeps whether it was ignored, and refuses one that does not say", () => {
    const start: StoredStart = {
      runId: "run-1",
      exchangeId: "exchange-1",
      selection: {
        conversation: { id: "provider-led", version: 1 },
        execution: { id: "realtime", version: 1 },
      },
      contract: "provider-led-input/v1",
      input: { instructions: "<instructions>" },
      settings: {},
      interruption: "allowed",
      deliveryTarget: null,
      startupExpiresAt: 31_000,
      createdAt: 1_000,
      reply: null,
      workerVersion: null,
      diagnosticsContext: {},
    };

    expect(decodeStoredStart(encodeStart(start))).toEqual(start);

    const stored = storedRow(encodeStart(start));

    const { interruption: _interruption, ...withoutInterruption } = stored.value;
    expect(() =>
      decodeStoredStart(JSON.stringify({ ...stored, value: withoutInterruption })),
    ).toThrow();
    expect(() =>
      decodeStoredStart(
        JSON.stringify({ ...stored, value: { ...stored.value, interruption: "sometimes" } }),
      ),
    ).toThrow();

    const ignored: RecordInput = {
      fact: { kind: "participant_commit", commitId: "item-2", step: "question-1", ignored: true },
      cut: [],
      warnings: [],
      diagnostic: null,
      ended: null,
    };

    expect(decodeStoredRecordChange(encodeRecordChange(ignored))).toEqual(ignored);

    const row = storedFactRow(encodeRecordChange(ignored));

    const { ignored: _ignored, ...unmarked } = row.value.fact;
    expect(() =>
      decodeStoredRecordChange(JSON.stringify({ ...row, value: { ...row.value, fact: unmarked } })),
    ).toThrow();
  });

  it("D30 · a stored Start keeps its reply by connection profile, Realtime's answer or WebSocket media's formats, and refuses a reply that names no profile, as version 9 stored it", () => {
    const start: StoredStart = {
      runId: "run-1",
      exchangeId: "exchange-1",
      selection: {
        conversation: { id: "provider-led", version: 1 },
        execution: { id: "realtime", version: 1 },
      },
      contract: "provider-led-input/v1",
      input: { instructions: "<instructions>" },
      settings: {},
      interruption: "not_allowed",
      deliveryTarget: null,
      startupExpiresAt: 31_000,
      createdAt: 1_000,
      reply: {
        profile: "realtime-v1",
        sdp: "v=0 <answer>",
        diagnostics: { sessionId: "rtc_run_1" },
      },
      workerVersion: null,
      diagnosticsContext: {},
    };

    expect(decodeStoredStart(encodeStart(start))).toEqual(start);

    const media: StoredStart = {
      ...start,
      reply: {
        profile: "ws-media-v1",
        formats: {
          input: { encoding: "pcm16le", sampleRateHz: 16_000, channels: 1 },
          output: { encoding: "pcm16le", sampleRateHz: 24_000, channels: 1 },
        },
        diagnostics: {},
      },
    };

    expect(decodeStoredStart(encodeStart(media))).toEqual(media);

    const stored = storedRow(encodeStart(start));

    /** The stored Start with an answer to the offer as its reply, under `profile` if any. */
    const withAnswer = (profile?: string) =>
      JSON.stringify({
        ...stored,
        value: {
          ...stored.value,
          reply: { ...(profile === undefined ? {} : { profile }), sdp: "v=0", diagnostics: {} },
        },
      });

    // Version 9's reply: OpenAI's answer, naming no profile.
    expect(() => decodeStoredStart(withAnswer())).toThrow();
    expect(refusalOf("start", withAnswer())).toContain("profile");

    // A profile's reply with another profile's content.
    expect(() => decodeStoredStart(withAnswer("ws-media-v1"))).toThrow();
    expect(decodeStoredStart(withAnswer("realtime-v1")).reply).toEqual({
      profile: "realtime-v1",
      sdp: "v=0",
      diagnostics: {},
    });
  });
});
