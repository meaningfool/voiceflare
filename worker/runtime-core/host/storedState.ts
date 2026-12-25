/**
 * What the host stores for a Run, as versioned Effect Schema codecs: the envelope that names the
 * Run and whom its result goes to, the accepted Start, the Lifecycle with its timers and the
 * execution handle, each Record change a pass filed, the identity of a call created before the
 * execution connected, and the failure of a Run whose stored state no longer decoded. Each table
 * has a version of its own, starting at 1, which moves only when that table's shape does, and a
 * deploy still reads the rows the release before it wrote (`rollingCodec.ts`). A codec refuses a
 * property the shape does not declare, since Effect Schema would otherwise strip it. Storage is a
 * trust boundary: every raw row is decoded through its codec, and a row that does not decode is
 * reported with its shape, its version and the reason, never repaired.
 *
 * The envelope is pinned at version 1: it never moves, so that whatever becomes of the other rows
 * on a later deploy, or on an earlier one gone back to, Runtime still knows whose Run it is, which
 * execution holds its call and whom to tell of its end.
 *
 * The Lifecycle's and the Record's types are the core's own: the compiler checks below that each
 * codec decodes exactly them. `storedState.test.ts` pins each table's shape at its version, so a
 * change to one without moving its version fails there.
 *
 * Piece: host
 * Implements: none
 * I/O: decodes the rows the Durable Object's storage returns.
 */
import { Schema } from "effect";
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
import { rollingCodec, versionedRow, type RollingCodec } from "./rollingCodec.ts";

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
 * diagnostics context. A change to what those contracts read back moves the Start's version too.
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
  /** Read back through `decodeRetainedDeliveryTarget` (`runtimeDelivery.ts`), which names one. */
  deliveryTarget: Schema.NullOr(
    Schema.Struct({ integration: Schema.NonEmptyString, context: Schema.Json }),
  ),
  startupExpiresAt: Schema.Number,
  createdAt: Schema.Number,
  /** The Start's reply by its profile, once the execution answered it, with its diagnostics. */
  reply: Schema.NullOr(Reply),
  workerVersion: Schema.NullOr(Schema.String),
  diagnosticsContext: DiagnosticsContext,
});

/**
 * What names a Run whatever becomes of its other rows: its run id, the execution it runs on, which
 * holds its call, whom its result goes to, the Worker version that accepted it, and when. Written
 * once, with the Run's creation, and never changed. Pinned at version 1: it refers to no live
 * schema, and a field added here would be one an earlier deploy refuses.
 */
const Envelope = Schema.Struct({
  runId: Schema.String,
  executionId: Schema.String,
  /**
   * Read back through `decodeRetainedDeliveryTarget` (`runtimeDelivery.ts`), as the Start's is: a
   * target that names no integration is refused here, as it would be there.
   */
  deliveryTarget: Schema.NullOr(
    Schema.Struct({ integration: Schema.NonEmptyString, context: Schema.Json }),
  ),
  workerVersion: Schema.NullOr(Schema.String),
  createdAt: Schema.Number,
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

export type StoredEnvelope = typeof Envelope.Type;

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

/** What each decoded table holds, by the name its rows and the diagnostics give it. */
export type StoredShapes = {
  envelope: StoredEnvelope;
  start: StoredStart;
  lifecycle: LifecycleState;
  record_change: RecordInput;
  call: StoredCall;
  failure: StoredFailure;
};

/** The stored shape names, as the diagnostic of a row that does not decode names them. */
export type StoredKind = keyof StoredShapes;

/** The codec of each decoded table. */
export type StoredCodecs = Readonly<{ [Kind in StoredKind]: RollingCodec<StoredShapes[Kind]> }>;

/**
 * The codecs this Runtime stores a Run with. Every table is at its first version; the envelope
 * stays at it, and each other table moves on its own (`rollingCodec.ts`).
 */
export const defaultStoredCodecs: StoredCodecs = {
  envelope: rollingCodec({ name: "envelope", current: { version: 1, schema: Envelope } }),
  start: rollingCodec({ name: "start", current: { version: 1, schema: Start } }),
  lifecycle: rollingCodec({ name: "lifecycle", current: { version: 1, schema: Lifecycle } }),
  record_change: rollingCodec({
    name: "record_change",
    current: { version: 1, schema: RecordChange },
  }),
  call: rollingCodec({ name: "call", current: { version: 1, schema: Call } }),
  failure: rollingCodec({ name: "failure", current: { version: 1, schema: Failure } }),
};

const encodeFenceRow = Schema.encodeSync(versionedRow("fence", { version: 1, schema: Fence }));

/** A fence's row, which is never decoded: its presence alone refuses a Start (`store.ts`). */
export const encodeFence = (value: StoredFence): string =>
  encodeFenceRow({ kind: "fence", version: 1, value });

/** What a Run's envelope pins of the Start that created it. */
export const envelopeOf = (start: StoredStart): StoredEnvelope => ({
  runId: start.runId,
  executionId: start.selection.execution.id,
  deliveryTarget: start.deliveryTarget,
  workerVersion: start.workerVersion,
  createdAt: start.createdAt,
});
