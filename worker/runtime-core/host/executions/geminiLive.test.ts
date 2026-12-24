/**
 * How Gemini Live's part folds the fragments of Gemini's transcripts into the messages that close
 * them, message by message. Each test opens a real host in Node over an in-memory storage
 * (`memoryState.testing.ts`), with Gemini a session the test plays (`scriptedSession.ts`), and reads
 * what the Run's local log kept of its messages. A whole conversation, live and stopped, is
 * `host.platform.test.ts`'s, on workerd.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Redacted, Schema } from "effect";
import { TestClock } from "effect/testing";
import { geminiLiveDiagnostics } from "../../../providers/geminiLive/diagnostics.ts";
import { geminiLiveRecommendedSettings } from "../../../providers/geminiLive/settings.ts";
import {
  scriptedGemini,
  type ScriptedMessage,
} from "../../../providers/geminiLive/testing/scriptedSession.ts";
import { createProviderLedInput } from "../../../runtime/testing/providerLedSamples.ts";
import { storingDelivery } from "../../../runtime/testing/storingDelivery.ts";
import {
  applicationDeliveryTarget,
  type HostedStartRequest,
} from "../../../shared/contracts/runtimeDelivery.ts";
import { declareRuntime } from "../declaration.ts";
import { RunDiagnosticLog } from "../diagnosticLog.ts";
import { hostDiagnostics } from "../hostDiagnostics.ts";
import { hostLayer, openHost } from "../hostLayer.ts";
import { memoryHostState } from "../memoryState.testing.ts";
import { HostDelivery } from "../services.ts";
import { hostedGeminiLiveOn } from "./geminiLive.ts";

const startedAt = Date.UTC(2040, 0, 1);

const runId = "run-gemini-fragments";

const startBody: HostedStartRequest = {
  runId,
  profile: "ws-media-v1",
  selection: {
    conversation: { id: "provider-led", version: 1 },
    execution: { id: "gemini-live", version: 1 },
  },
  connection: { exchangeId: `exchange-${runId}` },
  // Instructions no model receives: Gemini is the test's.
  execution: { agentInput: createProviderLedInput("<agent instructions>", "<finish>") },
  startupExpiresAt: startedAt + 30_000,
  deliveryTarget: applicationDeliveryTarget(runId),
  executionSettings: geminiLiveRecommendedSettings,
  language: "en",
};

const starts = { voiceActivity: { type: "ACTIVITY_START" } } as const;
const ends = { voiceActivity: { type: "ACTIVITY_END" } } as const;
const heard = { inputTranscription: { text: "<heard>" } };
const spoken = { outputTranscription: { text: "<spoken>" } };

const readMessage = Schema.decodeUnknownSync(geminiLiveDiagnostics["gemini_live.provider_message"]);

const readSummary = Schema.decodeUnknownSync(hostDiagnostics["run.summary"]);

/**
 * What the log kept of a Run whose Gemini said `messages`, one a second from the Start on, and which
 * was then stopped: each message's events and the fragments it closed, their first one's time in
 * seconds from the Start, and those the summary says nothing closed.
 */
const loggedOf = (messages: readonly ScriptedMessage[]) =>
  Effect.gen(function* () {
    const gemini = scriptedGemini();
    const state = memoryHostState();
    yield* TestClock.setTime(startedAt);

    const host = yield* openHost(
      state,
      hostLayer(
        state,
        { GEMINI_API_KEY: Redacted.make("test-key") },
        declareRuntime({ "provider-led": [hostedGeminiLiveOn(gemini)] }),
        {
          delivery: Layer.succeed(HostDelivery, storingDelivery()),
          diagnosticLog: RunDiagnosticLog.readable,
        },
      ),
    );

    yield* host.methods.startRun(startBody);

    for (const [second, message] of messages.entries()) {
      yield* TestClock.setTime(startedAt + second * 1_000);
      gemini.say(message);
    }

    yield* host.methods.stopFailedStart(runId);
    yield* Effect.promise(() => state.retained.settledTo(0));
    const { records } = yield* host.methods.readDiagnostics(runId, null);

    const seconds = (fragments: { firstFragmentAt: number; fragmentCount: number } | undefined) =>
      fragments === undefined
        ? null
        : { from: (fragments.firstFragmentAt - startedAt) / 1_000, count: fragments.fragmentCount };

    const messagesKept = records.flatMap(({ kind, payload }) => {
      if (kind !== "gemini_live.provider_message") return [];

      const { events, inputFragments, outputFragments } = readMessage(JSON.parse(payload));

      return [{ events, input: seconds(inputFragments), output: seconds(outputFragments) }];
    });

    const unclosed = records.flatMap(({ kind, payload }) =>
      kind === "run.summary"
        ? [
            readSummary(JSON.parse(payload)).unclosedFragments?.map(
              ({ providerEventType, ...fragments }) => ({
                of: providerEventType,
                ...seconds(fragments),
              }),
            ) ?? null,
          ]
        : [],
    );

    return { messages: messagesKept, unclosed };
  });

/** A message with no fragment to close. */
const plain = (...events: string[]) => ({ events, input: null, output: null });

describe("Gemini Live's transcript fragments", () => {
  it.effect.each<{
    when: string;
    says: ScriptedMessage[];
    keeps: Effect.Success<ReturnType<typeof loggedOf>>;
  }>([
    {
      when: "a message that brings the last fragment and closes the transcript counts it",
      says: [
        starts,
        { serverContent: heard },
        { ...ends, serverContent: heard },
        { serverContent: spoken },
        { serverContent: { ...spoken, turnComplete: true } },
      ],
      keeps: {
        messages: [
          plain("activity_start"),
          {
            events: ["input_transcript", "activity_end"],
            input: { from: 1, count: 2 },
            output: null,
          },
          {
            events: ["output_transcript", "turn_complete"],
            input: null,
            output: { from: 3, count: 2 },
          },
        ],
        unclosed: [null],
      },
    },
    {
      when: "a turn's end closes both transcripts, each with its own fragments",
      says: [
        starts,
        { serverContent: { ...heard, ...spoken } },
        { serverContent: spoken },
        { serverContent: { turnComplete: true } },
        ends,
      ],
      keeps: {
        messages: [
          plain("activity_start"),
          {
            events: ["turn_complete"],
            input: { from: 1, count: 1 },
            output: { from: 1, count: 2 },
          },
          plain("activity_end"),
        ],
        unclosed: [null],
      },
    },
    {
      when: "a cut closes the agent's transcript and not the participant's, which goes on",
      says: [
        { serverContent: spoken },
        { ...starts, serverContent: { ...heard, interrupted: true } },
        { serverContent: heard },
        { serverContent: { turnComplete: true } },
      ],
      keeps: {
        messages: [
          {
            events: ["activity_start", "input_transcript", "interrupted"],
            input: null,
            output: { from: 0, count: 1 },
          },
          { events: ["turn_complete"], input: { from: 1, count: 2 }, output: null },
        ],
        unclosed: [null],
      },
    },
    {
      when: "the end of generation closes nothing",
      says: [
        { serverContent: spoken },
        { serverContent: { generationComplete: true } },
        { serverContent: spoken },
      ],
      keeps: {
        messages: [plain("generation_complete")],
        unclosed: [[{ of: "output_transcript", from: 0, count: 2 }]],
      },
    },
    {
      when: "a transcript of the participant outside their speech is a message of its own, though a fragment of the agent's comes with it",
      says: [
        { serverContent: heard },
        starts,
        ends,
        { serverContent: { ...heard, ...spoken } },
        { serverContent: { turnComplete: true } },
      ],
      keeps: {
        messages: [
          plain("input_transcript"),
          plain("activity_start"),
          plain("activity_end"),
          plain("input_transcript", "output_transcript"),
          { events: ["turn_complete"], input: null, output: { from: 3, count: 1 } },
        ],
        unclosed: [null],
      },
    },
  ])("Gemini Live · $when", ({ says, keeps }) =>
    Effect.gen(function* () {
      expect(yield* loggedOf(says)).toEqual(keeps);
    }),
  );
});
