import { Schema } from "effect";

import type {
  RuntimeTranscriptSnapshot,
  RuntimeTranscriptSnapshotRef,
  RuntimeTranscriptTurn,
} from "./runtimeTranscriptSnapshot.ts";

export type {
  RuntimeTranscript,
  RuntimeTranscriptSnapshot,
  RuntimeTranscriptSnapshotRef,
  RuntimeTranscriptTurn,
} from "./runtimeTranscriptSnapshot.ts";

export const runtimeTranscriptUpdatedCallbackType = "runtimeTranscriptUpdated";

export const runtimeTerminalOutcomes = Object.freeze(["ended", "failed"] as const);

export const runtimeEndReasons = Object.freeze([
  "participant_stopped",
  "timebox_reached",
  "agent_requested_end",
  "participant_disconnected",
  "runtime_failed",
] as const);

export type RuntimeTerminalOutcome = (typeof runtimeTerminalOutcomes)[number];

export type RuntimeEndReason = (typeof runtimeEndReasons)[number];

export {
  resultWarningSchema,
  runtimeWarnings,
  type ResultWarning,
  type RuntimeWarning,
} from "./contracts/resultWarnings.ts";

export type RuntimeTranscriptUpdatedCallback = Readonly<{
  version: 2;
  type: typeof runtimeTranscriptUpdatedCallbackType;
  runId: string;
  snapshot: RuntimeTranscriptSnapshot;
}>;

export type SnapshotReceiptStatus = "stored" | "idempotent" | "stale" | "conflict" | "sealed";

export type SnapshotReceipt = Readonly<{
  version: 2;
  status: SnapshotReceiptStatus;
  storedSnapshot: RuntimeTranscriptSnapshotRef | null;
  requestedMatches: boolean;
}>;

export type CompletionReceiptStatus =
  | "completed"
  | "idempotent"
  | "snapshot_mismatch"
  | "completion_conflict";

export type CompletionReceipt = Readonly<{
  version: 2;
  status: CompletionReceiptStatus;
  storedSnapshot: RuntimeTranscriptSnapshotRef | null;
  requestedMatches: boolean;
}>;

export type RuntimeTranscriptPayload = Readonly<{
  turns: readonly unknown[];
}>;

type RuntimeTranscriptPayloadWithValidatedTurns = Readonly<{
  turns: readonly RuntimeTranscriptTurn[];
}>;

type TranscriptPayloadOptions = Readonly<{
  requireTranscriptTurns?: boolean;
}>;

const runtimeTerminalOutcomeSchema = Schema.Literals(runtimeTerminalOutcomes);
const runtimeEndReasonSchema = Schema.Literals(runtimeEndReasons);

const runtimeCallbackRunIdSchema = Schema.String.check(
  Schema.makeFilter((value: string) => value.trim().length > 0, { expected: "a non-blank Run id" }),
);

const runtimeTranscriptDigestSchema = Schema.String.check(
  Schema.isPattern(/^sha256:[0-9a-f]{64}$/),
);

const nonNegativeSafeIntegerSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/**
 * A turn as a Runtime delivers it, and as Lab stores it: with its step, ids and flags
 * since #1273, or role and text only, as a Runtime released before it delivers and as turns
 * stored before it hold. A turn keeps every field of its role, or role and text alone; any other
 * field is dropped, as before, so the digest a receiver computes covers only these.
 */
export const runtimeTranscriptTurnSchema = Schema.Union([
  Schema.Struct({
    role: Schema.Literal("participant"),
    text: Schema.String,
    step: Schema.String,
    commitId: Schema.String,
    ignored: Schema.Boolean,
  }),
  Schema.Struct({
    role: Schema.Literal("conversationAgent"),
    text: Schema.String,
    step: Schema.String,
    outputId: Schema.String,
    replyId: Schema.NullOr(Schema.String),
    cut: Schema.Boolean,
    outputTokens: Schema.NullOr(nonNegativeSafeIntegerSchema),
  }),
  Schema.Struct({
    role: Schema.Literals(["participant", "conversationAgent"]),
    text: Schema.String,
  }),
]);

const runtimeTranscriptPayloadSchema = Schema.Struct({ turns: Schema.Array(Schema.Unknown) });

const validatedRuntimeTranscriptPayloadSchema = Schema.Struct({
  turns: Schema.Array(runtimeTranscriptTurnSchema),
});

const runtimeTranscriptSnapshotRefSchema = Schema.Struct({
  revision: nonNegativeSafeIntegerSchema,
  digest: runtimeTranscriptDigestSchema,
  turnCount: nonNegativeSafeIntegerSchema,
});

const runtimeTranscriptSnapshotSchema = Schema.Struct({
  revision: nonNegativeSafeIntegerSchema,
  digest: runtimeTranscriptDigestSchema,
  turnCount: nonNegativeSafeIntegerSchema,
  transcript: validatedRuntimeTranscriptPayloadSchema,
}).check(
  Schema.makeFilter((snapshot) => snapshot.turnCount === snapshot.transcript.turns.length, {
    expected: "a turn count that counts the transcript's turns",
  }),
);

const runtimeTranscriptUpdatedCallbackSchema = Schema.Struct({
  version: Schema.Literal(2),
  type: Schema.Literal(runtimeTranscriptUpdatedCallbackType),
  runId: runtimeCallbackRunIdSchema,
  snapshot: runtimeTranscriptSnapshotSchema,
});

export const isRuntimeTerminalOutcome: (value: unknown) => value is RuntimeTerminalOutcome =
  Schema.is(runtimeTerminalOutcomeSchema);

export const isRuntimeEndReason: (value: unknown) => value is RuntimeEndReason =
  Schema.is(runtimeEndReasonSchema);

export const isRuntimeTranscriptTurn: (value: unknown) => value is RuntimeTranscriptTurn =
  Schema.is(runtimeTranscriptTurnSchema);

const isTranscriptPayload = Schema.is(runtimeTranscriptPayloadSchema);
const isValidatedTranscriptPayload = Schema.is(validatedRuntimeTranscriptPayloadSchema);

export function isRuntimeTranscriptPayload(
  value: unknown,
  options: TranscriptPayloadOptions & Readonly<{ requireTranscriptTurns: true }>,
): value is RuntimeTranscriptPayloadWithValidatedTurns;
export function isRuntimeTranscriptPayload(
  value: unknown,
  options?: TranscriptPayloadOptions & Readonly<{ requireTranscriptTurns?: false }>,
): value is RuntimeTranscriptPayload;
export function isRuntimeTranscriptPayload(
  value: unknown,
  options: TranscriptPayloadOptions,
): value is RuntimeTranscriptPayload;
export function isRuntimeTranscriptPayload<Value>(
  value: Value,
  { requireTranscriptTurns = false }: TranscriptPayloadOptions = {},
): value is Value & RuntimeTranscriptPayload {
  return requireTranscriptTurns ? isValidatedTranscriptPayload(value) : isTranscriptPayload(value);
}

export const isRuntimeTranscriptSnapshotRef: (
  value: unknown,
) => value is RuntimeTranscriptSnapshotRef = Schema.is(runtimeTranscriptSnapshotRefSchema);

/** A transcript callback, read from JSON: fields the callback does not name are dropped. */
export const decodeRuntimeTranscriptUpdatedCallback: (
  raw: unknown,
) => RuntimeTranscriptUpdatedCallback = Schema.decodeUnknownSync(
  Schema.Json.pipe(Schema.decodeTo(runtimeTranscriptUpdatedCallbackSchema)),
);
