/**
 * The stored shapes (`storedState.ts`) and the codec that moves each table's version on its own
 * (`rollingCodec.ts`). Every table's rows are pinned here at version 1, as JSON written out by
 * hand: each value a stored field may hold, and each member of each union, under types that name
 * them all, so that a shape that changes without moving its table's version fails a test or the
 * type check. Once a table moves, its rows here become its next version's, and the version they are
 * pinned at now becomes its `previous`, as a frozen schema of its own.
 */
import { describe, expect, it } from "vitest";
import { Schema } from "effect";
import {
  applicationDeliveryTarget,
  decodeRetainedDeliveryTarget,
} from "../../shared/contracts/runtimeDelivery.ts";
import type { LifecycleState } from "../lifecycle/lifecycle.ts";
import type { RecordFact, RecordInput } from "../record/record.ts";
import { rollingCodec } from "./rollingCodec.ts";
import {
  defaultStoredCodecs,
  encodeFence,
  type StoredCall,
  type StoredEnvelope,
  type StoredFailure,
  type StoredKind,
  type StoredStart,
} from "./storedState.ts";

/**
 * A shape with every key it may leave out, at any depth: a key added to it must be pinned here.
 * What a shape holds as any JSON stays as it is: its own contract reads it.
 */
type Whole<Shape> = Schema.Json extends Shape
  ? Shape
  : Shape extends object
    ? { readonly [Key in keyof Shape]-?: Whole<Shape[Key]> }
    : Shape;

/** Every member of a union of literals, each named once. */
type Every<Literal extends string> = Readonly<Record<Literal, true>>;

/** Every member of a tagged union, by its tag. */
type EveryOf<Member, Tag extends keyof Member> = Readonly<{
  [Name in Member[Tag] & string]: Whole<Extract<Member, Record<Tag, Name>>>;
}>;

const namesOf = <Name extends string>(every: Every<Name>): readonly string[] => Object.keys(every);

const envelope = {
  runId: "run-1",
  executionId: "realtime",
  deliveryTarget: { integration: "application", context: { runId: "run-1" } },
  workerVersion: "version-1",
  createdAt: 1_000,
} satisfies Whole<StoredEnvelope>;

const start = {
  runId: "run-1",
  exchangeId: "exchange-1",
  selection: {
    conversation: { id: "provider-led", version: 1 },
    execution: { id: "realtime", version: 1 },
  },
  contract: "provider-led-input/v1",
  input: { instructions: "<instructions>" },
  settings: { model: "<model>" },
  interruption: "not_allowed",
  deliveryTarget: { integration: "application", context: { runId: "run-1" } },
  startupExpiresAt: 31_000,
  createdAt: 1_000,
  reply: {
    profile: "realtime-v1",
    sdp: "v=0 <answer>",
    diagnostics: { sessionId: "rtc_run_1" },
  },
  workerVersion: "version-1",
  diagnosticsContext: {
    surface: "lab",
    environment: "production",
    appResourceKind: "interview",
    appResourceId: "run-1",
  },
} satisfies Whole<StoredStart>;

const replies = {
  "realtime-v1": start.reply,
  "ws-media-v1": {
    profile: "ws-media-v1",
    formats: {
      input: { encoding: "pcm16le", sampleRateHz: 16_000, channels: 1 },
      output: { encoding: "pcm16le", sampleRateHz: 24_000, channels: 1 },
    },
    diagnostics: {},
  },
} satisfies EveryOf<NonNullable<StoredStart["reply"]>, "profile">;

const interruptions: Every<StoredStart["interruption"]> = { allowed: true, not_allowed: true };

const lifecycle = {
  phase: "live",
  readiness: { browserAudio: true, execution: true },
  executionRequested: true,
  limits: { timeLimitMs: 60_000, closingAllowanceMs: 10_000, silenceLimitMs: 20_000 },
  timers: [{ id: "TimeLimit", at: 62_000, body: { _tag: "TimeLimit" } }],
  inputClosed: false,
  finalOutput: { outputId: "out-1", played: true, retainedReply: false },
  end: { reason: "participant_stopped", outcome: "ended", cause: "stop", interrupted: false },
  attempts: [{ operation: "stop_output", outputId: "out-1", status: "sent", attempts: 1 }],
  executionHandle: '{"callId":"rtc_run_1"}',
  mediaPresent: true,
  delivery: { status: "pending", attempts: 1, frozenAt: 9_000 },
  liveAt: 2_000,
  endingAt: 8_000,
} satisfies Whole<LifecycleState>;

type Timer = LifecycleState["timers"][number]["body"];

type Attempt = LifecycleState["attempts"][number];

const timers = {
  Starting: { _tag: "Starting" },
  PresenceGrace: { _tag: "PresenceGrace" },
  SilenceLimit: { _tag: "SilenceLimit" },
  TimeLimit: { _tag: "TimeLimit" },
  ClosingCutoff: { _tag: "ClosingCutoff" },
  MarginEnd: { _tag: "MarginEnd" },
  EndingCutoff: { _tag: "EndingCutoff" },
  DeliveryRetry: { _tag: "DeliveryRetry", attempt: 2 },
} satisfies EveryOf<Timer, "_tag">;

const phases: Every<LifecycleState["phase"]> = {
  starting: true,
  live: true,
  closing: true,
  ending: true,
  ended: true,
  delivered: true,
};

const endReasons: Every<NonNullable<LifecycleState["end"]>["reason"]> = {
  participant_stopped: true,
  timebox_reached: true,
  agent_requested_end: true,
  participant_disconnected: true,
  runtime_failed: true,
  participant_silent: true,
};

const outcomes: Every<NonNullable<LifecycleState["end"]>["outcome"]> = {
  ended: true,
  failed: true,
};

const operations: Every<Attempt["operation"]> = {
  cancel_reply: true,
  stop_output: true,
  settle_last_answer: true,
  discard_later_input: true,
  release_session: true,
};

const attemptStatuses: Every<Attempt["status"]> = { sent: true, done: true, failed: true };

const deliveryStatuses: Every<NonNullable<LifecycleState["delivery"]>["status"]> = {
  pending: true,
  delivered: true,
  blocked: true,
  expired: true,
};

type Evidence = Extract<RecordFact, { kind: "usage" }>["usage"][number];

type Measurement = Extract<Evidence, { status: "satisfied" }>["measurements"][number];

const measurement = {
  componentRole: "speech_to_speech",
  provider: "openai",
  model: "<model>",
  measure: "output_audio",
  unit: "token",
  quantity: 5,
} satisfies Whole<Measurement>;

const units: Every<Measurement["unit"]> = {
  token: true,
  character: true,
  audio_millisecond: true,
};

const evidences = {
  expected: { status: "expected", componentRole: "speech_to_speech", key: "response:resp-1" },
  satisfied: {
    status: "satisfied",
    componentRole: "speech_to_speech",
    key: "response:resp-1",
    pendingKey: "response:pending-1",
    measurements: [measurement],
  },
  unavailable: {
    status: "unavailable",
    componentRole: "speech_to_speech",
    key: "response:resp-1",
    pendingKey: null,
  },
  uncertain: { status: "uncertain" },
} satisfies EveryOf<Evidence, "status">;

const facts = {
  participant_commit: {
    kind: "participant_commit",
    commitId: "item-1",
    step: "conversation",
    ignored: true,
  },
  participant_text: {
    kind: "participant_text",
    commitId: "item-1",
    step: "conversation",
    text: "<answer>",
    ignored: false,
  },
  agent_words: { kind: "agent_words", outputId: "out-1", replyId: "resp-1" },
  agent_text: { kind: "agent_text", outputId: "out-1", step: "conversation", text: "<question>" },
  tool_call: {
    kind: "tool_call",
    callId: "call-1",
    name: "finish",
    outputId: "out-1",
    step: "conversation",
    disposition: "to_design",
  },
  usage: {
    kind: "usage",
    usage: Object.values(evidences),
    output: { outputId: "out-1", outputTokens: 5 },
  },
  restart: { kind: "restart" },
  final_input: {
    kind: "final_input",
    outcome: "done",
    settlement: "settled",
    timedOut: false,
    commitId: "item-1",
  },
} satisfies EveryOf<RecordFact, "kind">;

const dispositions: Every<Extract<RecordFact, { kind: "tool_call" }>["disposition"]> = {
  to_design: true,
  not_offered: true,
  cut_output: true,
  not_live: true,
};

type FinalInput = Extract<RecordFact, { kind: "final_input" }>;

const finalOutcomes: Every<FinalInput["outcome"]> = { done: true, failed: true, uncertain: true };

const settlements: Every<NonNullable<FinalInput["settlement"]>> = {
  settled: true,
  nothing_to_settle: true,
  ambiguous: true,
  transcription_failed: true,
};

const change = {
  fact: facts.participant_text,
  cut: [{ outputId: "out-1", step: "conversation", text: "<cut>" }],
  warnings: ["closing_interrupted"],
  diagnostic: { kind: "design_fault", stage: "design", message: "<message>" },
  ended: { reason: "participant_stopped", outcome: "ended" },
} satisfies Whole<RecordInput>;

const call = { callId: "rtc_run_1" } satisfies Whole<StoredCall>;

const failure = {
  kind: "lifecycle",
  version: "3",
  reason: "<reason>",
  at: 5_000,
} satisfies Whole<StoredFailure>;

/** What a table's rows hold at version 1, as JSON: one value for each thing a field may say. */
const pinned: Readonly<Record<StoredKind, readonly Readonly<Record<string, Schema.Json>>[]>> = {
  envelope: [envelope, { ...envelope, deliveryTarget: null, workerVersion: null }],
  start: [
    start,
    { ...start, deliveryTarget: null, reply: null, workerVersion: null, diagnosticsContext: {} },
    ...Object.values(replies).map((reply) => ({ ...start, reply })),
    ...namesOf(interruptions).map((interruption) => ({ ...start, interruption })),
  ],
  lifecycle: [
    lifecycle,
    {
      ...lifecycle,
      limits: { ...lifecycle.limits, silenceLimitMs: null },
      timers: Object.values(timers).map((body) => ({ id: body._tag, at: 31_000, body })),
      finalOutput: null,
      end: null,
      attempts: [],
      executionHandle: null,
      mediaPresent: null,
      delivery: null,
      liveAt: null,
      endingAt: null,
    },
    { ...lifecycle, finalOutput: { ...lifecycle.finalOutput, outputId: null } },
    ...namesOf(phases).map((phase) => ({ ...lifecycle, phase })),
    ...namesOf(endReasons).map((reason) => ({ ...lifecycle, end: { ...lifecycle.end, reason } })),
    ...namesOf(outcomes).map((outcome) => ({ ...lifecycle, end: { ...lifecycle.end, outcome } })),
    ...namesOf(operations).map((operation) => ({
      ...lifecycle,
      attempts: [{ operation, outputId: null, status: "done", attempts: 2 }],
    })),
    ...namesOf(attemptStatuses).map((status) => ({
      ...lifecycle,
      attempts: [{ operation: "release_session", outputId: null, status, attempts: 1 }],
    })),
    ...namesOf(deliveryStatuses).map((status) => ({
      ...lifecycle,
      delivery: { ...lifecycle.delivery, status },
    })),
  ],
  record_change: [
    change,
    { fact: null, cut: [], warnings: [], diagnostic: null, ended: null },
    ...Object.values(facts).map((fact) => ({ ...change, fact })),
    { ...change, fact: { ...facts.agent_words, replyId: null } },
    { ...change, fact: { ...facts.usage, output: null } },
    { ...change, fact: { ...facts.usage, output: { outputId: "out-1", outputTokens: null } } },
    ...namesOf(units).map((unit) => ({
      ...change,
      fact: {
        ...facts.usage,
        usage: [
          { ...evidences.satisfied, pendingKey: null, measurements: [{ ...measurement, unit }] },
          { ...evidences.unavailable, pendingKey: "response:pending-1" },
        ],
      },
    })),
    ...namesOf(dispositions).map((disposition) => ({
      ...change,
      fact: { ...facts.tool_call, disposition },
    })),
    ...namesOf(finalOutcomes).map((outcome) => ({
      ...change,
      fact: { ...facts.final_input, outcome, settlement: null, commitId: null },
    })),
    ...namesOf(settlements).map((settlement) => ({
      ...change,
      fact: { ...facts.final_input, settlement },
    })),
    ...namesOf(endReasons).map((reason) => ({ ...change, ended: { reason, outcome: "failed" } })),
  ],
  call: [call],
  failure: [failure],
};

/** Every decoded table, with a row of it at version 1, as its JSON. */
const tables = [
  ["envelope", envelope],
  ["start", start],
  ["lifecycle", lifecycle],
  ["record_change", change],
  ["call", call],
  ["failure", failure],
] as const satisfies readonly (readonly [StoredKind, Readonly<Record<string, Schema.Json>>])[];

/** What a row holds, and the JSON its content is written back as. */
function readAndWritten<Kind extends StoredKind>(kind: Kind, row: string) {
  const codec = defaultStoredCodecs[kind];
  const held = codec.decode(row);
  const written: unknown = JSON.parse(codec.encode(held));

  return { held, written };
}

describe("the host's stored shapes", () => {
  it.each(tables)(
    "the rows a %s table holds at version 1 are pinned: each is read as it is, and written back the same",
    (kind) => {
      for (const value of pinned[kind]) {
        const row = { kind, version: 1, value };

        expect(readAndWritten(kind, JSON.stringify(row))).toEqual({ held: value, written: row });
      }
    },
  );

  it("a fence is stored at version 1, naming the run id refused", () => {
    expect(JSON.parse(encodeFence({ runId: "run-1" }))).toEqual({
      kind: "fence",
      version: 1,
      value: { runId: "run-1" },
    });
  });

  it("the delivery target an envelope keeps is pinned, and read back strictly", () => {
    const kept = '{"integration":"application","context":{"runId":"run-1"}}';

    expect(JSON.stringify(applicationDeliveryTarget("run-1"))).toBe(kept);
    expect(decodeRetainedDeliveryTarget(kept)).toEqual({
      integration: "application",
      context: { runId: "run-1" },
    });
    expect(decodeRetainedDeliveryTarget(null)).toBeNull();

    for (const refused of [
      '{"integration":"application"}',
      '{"integration":"","context":{}}',
      '{"integration":"application","context":{},"url":"<url>"}',
    ])
      expect(() => decodeRetainedDeliveryTarget(refused)).toThrow();
  });

  it.each(tables)(
    "a %s row with a property its shape does not declare, of another version or of another kind is refused, saying which",
    (kind, value) => {
      const codec = defaultStoredCodecs[kind];
      const row = { kind, version: 1, value };

      const refused = {
        "in the content": { row: { ...row, value: { ...value, resumed: true } }, names: "resumed" },
        "beside the content": { row: { ...row, resumed: true }, names: "resumed" },
        "version 0": { row: { ...row, version: 0 }, names: "version" },
        "version 2": { row: { ...row, version: 2 }, names: "version" },
        "a version that is text": { row: { ...row, version: "1" }, names: "version" },
        "another kind": { row: { ...row, kind: "fence" }, names: "kind" },
      };

      for (const [what, { row: other, names }] of Object.entries(refused)) {
        const stored = JSON.stringify(other);

        expect(() => codec.decode(stored), what).toThrow(names);
        expect(codec.refusalOf(stored), what).toContain(names);
      }

      expect(() => codec.decode("{")).toThrow();
    },
  );

  it("a stored Start refuses a diagnostics context with a field its shape does not declare or one that is not text, and an interruption setting missing or outside its two values", () => {
    const { interruption: _interruption, ...unset } = start;

    const refused = [
      [{ ...start, diagnosticsContext: { surface: "lab", tenant: "<tenant>" } }, "tenant"],
      [{ ...start, diagnosticsContext: { surface: 7 } }, "surface"],
      [unset, "interruption"],
      [{ ...start, interruption: "sometimes" }, "interruption"],
    ] as const;

    for (const [value, names] of refused)
      expect(
        defaultStoredCodecs.start.refusalOf(JSON.stringify({ kind: "start", version: 1, value })),
      ).toContain(names);
  });

  it("a stored Start refuses a reply that names no connection profile, or holds another profile's content", () => {
    const answered = { sdp: "v=0", diagnostics: {} };

    const refusals = [
      answered,
      { profile: "ws-media-v1", ...answered },
      { profile: "realtime-v1", ...answered },
    ].map((reply) =>
      defaultStoredCodecs.start.refusalOf(
        JSON.stringify({ kind: "start", version: 1, value: { ...start, reply } }),
      ),
    );

    expect(refusals).toEqual([
      expect.stringContaining("profile"),
      expect.stringContaining("reply"),
      "accepted",
    ]);
  });

  it("a stored participant commit that does not say whether it was ignored is refused", () => {
    const { ignored: _ignored, ...unmarked } = facts.participant_commit;

    expect(
      defaultStoredCodecs.record_change.refusalOf(
        JSON.stringify({ kind: "record_change", version: 1, value: { ...change, fact: unmarked } }),
      ),
    ).toContain("ignored");
  });
});

describe("a rolling codec", () => {
  const Note = Schema.Struct({ text: Schema.String, language: Schema.String });
  const NoteBefore = Schema.Struct({ words: Schema.String });

  /** A table at its third version, whose second held its text as `words`, with no language. */
  const notes = rollingCodec({
    name: "note",
    current: { version: 3, schema: Note },
    previous: {
      version: 2,
      schema: NoteBefore,
      upcast: ({ words }) => ({ text: words, language: "en" }),
    },
  });

  const row = (version: number, value: Schema.Json, kind = "note") =>
    JSON.stringify({ kind, version, value });

  it("writes its current version, and reads the one before it too, upcast to the same content", () => {
    const held = { text: "<text>", language: "en" };

    expect(JSON.parse(notes.encode(held))).toEqual({ kind: "note", version: 3, value: held });
    expect(notes.decode(row(3, held))).toEqual(held);
    expect(notes.decode(row(2, { words: "<text>" }))).toEqual(held);
  });

  it("refuses a property neither version declares, in the terms of the version the row claims", () => {
    const refused = {
      current: row(3, { text: "<text>", language: "en", extra: 1 }),
      previous: row(2, { words: "<text>", extra: 1 }),
    };

    for (const [version, stored] of Object.entries(refused)) {
      expect(() => notes.decode(stored), version).toThrow("extra");
      expect(notes.refusalOf(stored), version).toContain('["value"]["extra"]');
    }
  });

  it("says what is wrong with a malformed row of the version before by that version's own fields", () => {
    const refusal = notes.refusalOf(row(2, { words: 7 }));

    expect(refusal).toContain('["value"]["words"]');
    expect(refusal).not.toContain('["text"]');
    // A row of either version never holds the other's fields.
    expect(() => notes.decode(row(2, { text: "<text>", language: "en" }))).toThrow("text");
    expect(() => notes.decode(row(3, { words: "<text>" }))).toThrow("words");
  });

  it("refuses the version two before, the one after and another kind's rows of either version it reads", () => {
    const held = { text: "<text>", language: "en" };

    for (const version of [1, 4]) {
      expect(() => notes.decode(row(version, held))).toThrow("version");
      expect(() => notes.decode(row(version, { words: "<text>" }))).toThrow("version");
      // It names the version it should have been at, the current one.
      expect(notes.refusalOf(row(version, held))).toContain("Expected 3");
    }

    expect(() => notes.decode(row(3, held, "call"))).toThrow("kind");
    expect(() => notes.decode(row(2, { words: "<text>" }, "call"))).toThrow("kind");
  });

  it("refuses a row its upcast cannot turn into the current content, saying why", () => {
    const strictNotes = rollingCodec({
      name: "note",
      current: { version: 2, schema: Note },
      previous: {
        version: 1,
        schema: NoteBefore,
        upcast: () => {
          throw new Error("<no language>");
        },
      },
    });

    const stored = row(1, { words: "<text>" });

    expect(() => strictNotes.decode(stored)).toThrow("<no language>");
    expect(strictNotes.refusalOf(stored)).toContain("<no language>");
  });

  it("is made only of whole versions from 1 on, the previous right before the current", () => {
    const at = (current: number, previous?: number) => () =>
      previous === undefined
        ? rollingCodec({ name: "note", current: { version: current, schema: Note } })
        : rollingCodec({
            name: "note",
            current: { version: current, schema: Note },
            previous: {
              version: previous,
              schema: NoteBefore,
              upcast: ({ words }) => ({ text: words, language: "en" }),
            },
          });

    for (const refused of [at(0), at(-1), at(1.5), at(1, 0), at(3, 1), at(3, 3), at(2, 3)])
      expect(refused).toThrow(RangeError);

    expect(at(1)).not.toThrow();
    expect(at(2, 1)).not.toThrow();
  });
});
