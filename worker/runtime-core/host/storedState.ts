/**
 * What the host stores for a Run, as versioned Effect Schema codecs: the accepted Start, the Lifecycle with its timers and the execution handle, each
 * Record change a pass filed, and the identity of a call created before the
 * execution connected. Each stored shape carries its version; a decoder accepts only the current
 * one, which for a call is its own (`callVersion`), and refuses a property the shape does not
 * declare, since Effect Schema would otherwise strip it. Storage is a trust boundary: every raw row is decoded through its codec, and a
 * row that does not decode is reported with its shape, its version and the reason, never
 * repaired.
 *
 * The Lifecycle's and the Record's types are the core's own: the compiler checks below that each
 * codec decodes exactly them.
 *
 * Piece: host
 * Implements: none
 * I/O: decodes the rows the Durable Object's storage returns.
 */
import { Cause, Exit, Schema } from "effect";
import {
  realtimeConnectionProfile,
  wsMediaConnectionProfile,
  wsMediaFormatsSchema,
} from "../../shared/contracts/runtimeConnection.ts";
import { runtimeUsageUnits } from "../../shared/contracts/runtimeTerminalResult.ts";
import {
  runtimeEndReasons,
  runtimeTerminalOutcomes,
} from "../../shared/runtimeControllerCallback.ts";
import type { LifecycleState } from "../lifecycle/lifecycle.ts";
import { phases } from "../lifecycle/phases.ts";
import { LifecycleTimer } from "../lifecycle/timers.ts";
import type { RecordInput } from "../record/record.ts";

/**
 * The version every stored shape but the call is written at; a decoder accepts only this one.
 * Version 2 adds
 * the Lifecycle's live and ending times and the Start's delivery callbacks; version 3
 * adds the Record's facts for an output's first words and for a restart; version 4 adds whether
 * the Lifecycle's end interrupts the conversation (#1154); version 5 adds the Start's
 * diagnostics context (#1156); version 6 drops the Start's callback addresses, since every
 * callback goes to its delivery target's application (#1104), and keeps the answer's
 * diagnostics, which a repeated exchange answers with; version 7 adds whether a participant
 * commit was ignored, spoken over the agent, and the Start's interruption setting;
 * version 8 adds OpenAI's reply id to an output's first words and the output whose reply a usage
 * fact settles, with its output tokens (#1273); version 9 renames an output's facts, named for
 * the speaker's former name, to `agent_words` and `agent_text`; version 10 makes the Start's reply
 * a union by connection profile, `realtime-v1`'s answer or `ws-media-v1`'s formats, each naming its
 * profile; version 11 keeps the settings every execution now takes whole from its Start, its
 * reasoning effort among them where it has one, and Gemini Live's model and language code, as any
 * language tag (#108); version 12 adds the silence limit the Start set to the Lifecycle's limits,
 * and its `SilenceLimit` timer (#174). A Run stored at an earlier version no longer decodes: it
 * ends as `runtime_failed`.
 */
const storedVersion = 12;

/**
 * The version a stored call is written at, its own rather than `storedVersion`: a deploy that
 * moves the other shapes to a new version leaves the call decodable, so a Run whose other rows no
 * longer decode still hangs up its call (invariant 4). It is 9, the version calls were written at
 * when it became their own, and changes only when the call's own shape does.
 */
const callVersion = 9;

const EndReason = Schema.Literals(runtimeEndReasons);
const Outcome = Schema.Literals(runtimeTerminalOutcomes);

const EndingOperation = Schema.Literals([
  "cancel_reply",
  "stop_output",
  "settle_last_answer",
  "discard_later_input",
  "release_session",
]);

const Lifecycle = Schema.Struct({
  phase: Schema.Literals(phases),
  readiness: Schema.Struct({ browserAudio: Schema.Boolean, execution: Schema.Boolean }),
  executionRequested: Schema.Boolean,
  limits: Schema.Struct({
    timeLimitMs: Schema.Number,
    closingAllowanceMs: Schema.Number,
    silenceLimitMs: Schema.NullOr(Schema.Number),
  }),
  timers: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      at: Schema.Number,
      // The timers' codec: a stored timer holds its body in the encoded form.
      body: Schema.toEncoded(LifecycleTimer),
    }),
  ),
  inputClosed: Schema.Boolean,
  finalOutput: Schema.NullOr(
    Schema.Struct({
      outputId: Schema.NullOr(Schema.String),
      played: Schema.Boolean,
      retainedReply: Schema.Boolean,
    }),
  ),
  end: Schema.NullOr(
    Schema.Struct({
      reason: EndReason,
      outcome: Outcome,
      cause: Schema.String,
      interrupted: Schema.Boolean,
    }),
  ),
  attempts: Schema.Array(
    Schema.Struct({
      operation: EndingOperation,
      outputId: Schema.NullOr(Schema.String),
      status: Schema.Literals(["sent", "done", "failed"]),
      attempts: Schema.Number,
    }),
  ),
  /** The execution's handle, opaque here. */
  executionHandle: Schema.NullOr(Schema.String),
  mediaPresent: Schema.NullOr(Schema.Boolean),
  delivery: Schema.NullOr(
    Schema.Struct({
      status: Schema.Literals(["pending", "delivered", "blocked", "expired"]),
      attempts: Schema.Number,
      frozenAt: Schema.Number,
    }),
  ),
  liveAt: Schema.NullOr(Schema.Number),
  endingAt: Schema.NullOr(Schema.Number),
});

const UsageObservation = Schema.Struct({
  componentRole: Schema.String,
  provider: Schema.String,
  model: Schema.String,
  measure: Schema.String,
  unit: Schema.Literals(runtimeUsageUnits),
  quantity: Schema.Number,
});

const UsageEvidence = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("expected"),
    componentRole: Schema.String,
    key: Schema.String,
  }),
  Schema.Struct({
    status: Schema.Literal("satisfied"),
    componentRole: Schema.String,
    key: Schema.String,
    pendingKey: Schema.NullOr(Schema.String),
    measurements: Schema.Array(UsageObservation),
  }),
  Schema.Struct({
    status: Schema.Literal("unavailable"),
    componentRole: Schema.String,
    key: Schema.String,
    pendingKey: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({ status: Schema.Literal("uncertain") }),
]);

const RecordFact = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("participant_commit"),
    commitId: Schema.String,
    step: Schema.String,
    ignored: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("participant_text"),
    commitId: Schema.String,
    step: Schema.String,
    text: Schema.String,
    ignored: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("agent_words"),
    outputId: Schema.String,
    replyId: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("agent_text"),
    outputId: Schema.String,
    step: Schema.String,
    text: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("tool_call"),
    callId: Schema.String,
    name: Schema.String,
    outputId: Schema.String,
    step: Schema.String,
    disposition: Schema.Literals(["to_design", "not_offered", "cut_output", "not_live"]),
  }),
  Schema.Struct({
    kind: Schema.Literal("usage"),
    usage: Schema.Array(UsageEvidence),
    output: Schema.NullOr(
      Schema.Struct({ outputId: Schema.String, outputTokens: Schema.NullOr(Schema.Number) }),
    ),
  }),
  Schema.Struct({ kind: Schema.Literal("restart") }),
  Schema.Struct({
    kind: Schema.Literal("final_input"),
    outcome: Schema.Literals(["done", "failed", "uncertain"]),
    settlement: Schema.NullOr(
      Schema.Literals(["settled", "nothing_to_settle", "ambiguous", "transcription_failed"]),
    ),
    timedOut: Schema.Boolean,
    commitId: Schema.NullOr(Schema.String),
  }),
]);

const RecordChange = Schema.Struct({
  fact: Schema.NullOr(RecordFact),
  cut: Schema.Array(
    Schema.Struct({ outputId: Schema.String, step: Schema.String, text: Schema.String }),
  ),
  warnings: Schema.Array(Schema.String),
  diagnostic: Schema.NullOr(
    Schema.Struct({
      kind: Schema.Literal("design_fault"),
      stage: Schema.String,
      message: Schema.String,
    }),
  ),
  ended: Schema.NullOr(Schema.Struct({ reason: EndReason, outcome: Outcome })),
});

/**
 * The Start's diagnostics context (`runtimeDiagnosticsContextSchema` in
 * `worker/shared/contracts/runtimeStart.ts`), which every runtime and execution record carries
 * (#1156): each field the Start named.
 */
const DiagnosticsContext = Schema.Struct({
  surface: Schema.optionalKey(Schema.String),
  environment: Schema.optionalKey(Schema.String),
  appResourceKind: Schema.optionalKey(Schema.String),
  appResourceId: Schema.optionalKey(Schema.String),
});

/**
 * The Start's reply, once its execution answered it, by connection profile, with the Start
 * reply's diagnostics: OpenAI's answer to the offer for `realtime-v1`, the audio formats for
 * `ws-media-v1`. A `ws-media-v1` Run's attachment token is never stored: the Run holds it in memory
 * alone, and a restart ends the Run (Invariant 4).
 */
const Reply = Schema.Union([
  Schema.Struct({
    profile: Schema.Literal(realtimeConnectionProfile),
    sdp: Schema.String,
    diagnostics: Schema.Json,
  }),
  Schema.Struct({
    profile: Schema.Literal(wsMediaConnectionProfile),
    formats: wsMediaFormatsSchema,
    diagnostics: Schema.Json,
  }),
]);

/**
 * The accepted Start, kept for the Run's life: what the outward contracts need back (the
 * exchange it answered, the delivery target, the reply), the design's
 * input and its execution's prepared settings, both opaque JSON that their own contracts parse
 * again, the Worker version that accepted it, when the platform names one, and the Start's
 * diagnostics context.
 */
const Identity = Schema.Struct({ id: Schema.String, version: Schema.Number });

const Start = Schema.Struct({
  runId: Schema.String,
  exchangeId: Schema.String,
  selection: Schema.Struct({ conversation: Identity, execution: Identity }),
  contract: Schema.String,
  input: Schema.Json,
  settings: Schema.Json,
  /** Whether the participant may interrupt the agent, as Start set it or by default. */
  interruption: Schema.Literals(["allowed", "not_allowed"]),
  deliveryTarget: Schema.NullOr(
    Schema.Struct({ integration: Schema.String, context: Schema.Json }),
  ),
  startupExpiresAt: Schema.Number,
  createdAt: Schema.Number,
  /** The Start's reply by its profile, once the execution answered it, with its diagnostics. */
  reply: Schema.NullOr(Reply),
  workerVersion: Schema.NullOr(Schema.String),
  diagnosticsContext: DiagnosticsContext,
});

/** A call created before the execution connected, kept so it can be hung up after a restart. */
const Call = Schema.Struct({ callId: Schema.String });

/**
 * A run id answered "not accepted" before any Run started here: the acceptance fence,
 * which refuses every later Start on this object (`applicationStartup.ts`).
 */
const Fence = Schema.Struct({ runId: Schema.String });

/**
 * A Run whose stored state no longer decodes, ended as `runtime_failed`: which shape, the
 * version it claimed and why it was refused, kept so the Run is never resumed.
 */
const Failure = Schema.Struct({
  kind: Schema.String,
  version: Schema.String,
  reason: Schema.String,
  at: Schema.Number,
});

/** Each stored kind: its name, its version, `storedVersion` unless it has its own, and its content. */
function versioned<const Name extends string, S extends Schema.Top>(
  name: Name,
  content: S,
  version = storedVersion,
) {
  return Schema.fromJsonString(
    Schema.Struct({
      kind: Schema.Literal(name),
      version: Schema.Literal(version),
      value: content,
    }),
  );
}

const StoredLifecycle = versioned("lifecycle", Lifecycle);
const StoredRecordChange = versioned("record_change", RecordChange);
const StoredStart = versioned("start", Start);
const StoredCall = versioned("call", Call, callVersion);
const StoredFailure = versioned("failure", Failure);
const StoredFence = versioned("fence", Fence);

export type StoredStart = typeof Start.Type;

export type StoredDiagnosticsContext = typeof DiagnosticsContext.Type;

export type StoredCall = typeof Call.Type;

export type StoredFailure = typeof Failure.Type;

export type StoredFence = typeof Fence.Type;

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

/** The Lifecycle codec decodes exactly the core's Lifecycle state. */
void (true satisfies Same<typeof Lifecycle.Type, LifecycleState>);

/** The Record change codec decodes exactly what a pass files in the Record. */
void (true satisfies Same<typeof RecordChange.Type, RecordInput>);

const strict = { onExcessProperty: "error" } as const;

/** Storage's raw rows: each row's text, decoded strictly through its versioned codec. */
const decodeLifecycleRow = Schema.decodeUnknownSync(StoredLifecycle, strict);
const decodeRecordChangeRow = Schema.decodeUnknownSync(StoredRecordChange, strict);
const decodeStartRow = Schema.decodeUnknownSync(StoredStart, strict);
const decodeCallRow = Schema.decodeUnknownSync(StoredCall, strict);
const decodeFailureRow = Schema.decodeUnknownSync(StoredFailure, strict);

/** A stored Lifecycle; a row its codec refuses throws. */
export const decodeStoredLifecycle = (row: unknown): LifecycleState =>
  decodeLifecycleRow(row).value;

/** A stored Record change; a row its codec refuses throws. */
export const decodeStoredRecordChange = (row: unknown): RecordInput =>
  decodeRecordChangeRow(row).value;

/** The stored Start; a row its codec refuses throws. */
export const decodeStoredStart = (row: unknown): StoredStart => decodeStartRow(row).value;

/** A stored call; a row its codec refuses throws. */
export const decodeStoredCall = (row: unknown): StoredCall => decodeCallRow(row).value;

/** A stored failure; a row its codec refuses throws. */
export const decodeStoredFailure = (row: unknown): StoredFailure => decodeFailureRow(row).value;

export const encodeLifecycle = (value: LifecycleState): string =>
  Schema.encodeSync(StoredLifecycle)({ kind: "lifecycle", version: storedVersion, value });

export const encodeRecordChange = (value: RecordInput): string =>
  Schema.encodeSync(StoredRecordChange)({ kind: "record_change", version: storedVersion, value });

export const encodeStart = (value: StoredStart): string =>
  Schema.encodeSync(StoredStart)({ kind: "start", version: storedVersion, value });

export const encodeCall = (value: StoredCall): string =>
  Schema.encodeSync(StoredCall)({ kind: "call", version: callVersion, value });

export const encodeFailure = (value: StoredFailure): string =>
  Schema.encodeSync(StoredFailure)({ kind: "failure", version: storedVersion, value });

export const encodeFence = (value: StoredFence): string =>
  Schema.encodeSync(StoredFence)({ kind: "fence", version: storedVersion, value });

/** The stored shape names, as the diagnostic of a row that does not decode names them. */
export type StoredKind = "lifecycle" | "record_change" | "start" | "call" | "failure";

const codecs = {
  lifecycle: StoredLifecycle,
  record_change: StoredRecordChange,
  start: StoredStart,
  call: StoredCall,
  failure: StoredFailure,
} as const;

/**
 * Why a row of this shape was refused, as its codec reports it, which the diagnostic of an
 * undecodable row names.
 */
export function refusalOf(kind: StoredKind, row: string): string {
  const exit = Schema.decodeUnknownExit(codecs[kind], strict)(row);

  return Exit.isFailure(exit) ? String(Cause.squash(exit.cause)) : "accepted";
}

/** A row read only for the version it claims: any other content is left unread. */
const Claimed = Schema.fromJsonString(
  Schema.Struct({ version: Schema.optional(Schema.Union([Schema.Number, Schema.String])) }),
);

const decodeClaimed = Schema.decodeUnknownSync(Claimed);

/**
 * What a diagnostic can say of a row that does not decode: the version it claims, read without
 * trusting the rest of the row; a row that names none is `unknown`, and one that is not a JSON
 * object is refused.
 */
export function claimedVersion(row: string): string {
  const claimed = decodeClaimed(row);

  return claimed.version === undefined ? "unknown" : String(claimed.version);
}
