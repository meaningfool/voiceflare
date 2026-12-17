// Lab's HTTP API for its page (#1328, #1329): `/_api` as an `HttpApi`. Lab's Worker serves it
// (worker/lab/labApi.ts) and Lab's page calls it through `HttpApiClient`
// (src/apps/lab/data/labApiClient.ts), so both read one declaration: each endpoint's path, the body
// the page sends, the body Lab answers with, and Lab's refusals. The page decodes every answer with
// these schemas and uses none that does not match. Each body is declared as Lab's routes accept it
// (#1376), and Lab's routes answer each request as they always did, with their own statuses and
// error bodies; a refusal's `{ error, reason? }` body is read by the page's client.
import { Data, Schema } from "effect";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpApiMiddleware from "effect/http-api/HttpApiMiddleware";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";
import { conversationCatalogSchema } from "./conversationSelection.ts";
import { wsMediaReplySchema } from "./runtimeConnection.ts";
import { runtimeTerminalResultSchema } from "./runtimeTerminalResult.ts";

/** Read strictly: a field the contract does not name fails the answer, or the body Lab reads. */
const strict = { onExcessProperty: "error" } as const;

/** A whole, safe, non-negative number (`Int` is bounded to safe integers). */
const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

// ---------------------------------------------------------------------------------------------
// Lab's records: its prompt library and its Runs.

/** A prompt in Lab's library. */
const LabPrompt = Schema.Struct({
  id: Schema.NonEmptyString,
  fileName: Schema.NonEmptyString,
  content: Schema.String,
});

export const LabRunEndOutcome = Schema.Literals(["ended", "failed"]);

export const LabRunEndReason = Schema.Literals([
  "participant_stopped",
  "timebox_reached",
  "agent_requested_end",
  "participant_disconnected",
  "runtime_failed",
  "participant_silent",
]);

const labRunListItemFields = {
  runId: Schema.String,
  startedAt: Schema.Finite,
  endedAt: Schema.optionalKey(Schema.Finite),
  outcome: Schema.optionalKey(LabRunEndOutcome),
  endReason: Schema.optionalKey(LabRunEndReason),
  transcriptTurnCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
};

/** A stored Run as Lab lists it. */
export const LabRunListItem = Schema.Struct(labRunListItemFields);

/**
 * A saved Run's turn: role and text, and, from a Runtime that delivers them (#1273), each turn's
 * step, ids and flags, and an interviewer turn's output tokens, null when unknown. Runs saved
 * before #1273 hold role and text only.
 */
const LabTranscriptTurn = Schema.Union([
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
    outputTokens: Schema.NullOr(NonNegativeInt),
  }),
  Schema.Struct({
    role: Schema.Literals(["participant", "conversationAgent"]),
    text: Schema.String,
  }),
]);

/** A stored Run with its transcript and, once it ended, Runtime's terminal result for it. */
export const LabRunDetail = Schema.Struct({
  ...labRunListItemFields,
  transcript: Schema.Struct({ turns: Schema.Array(LabTranscriptTurn) }),
  /** Runtime's terminal result of the Run, in Runtime's result contract. */
  terminalResult: Schema.optionalKey(runtimeTerminalResultSchema),
  executionModel: Schema.optionalKey(Schema.String),
  maxOutputTokens: Schema.optionalKey(
    Schema.Union([
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4096 })),
      Schema.Literal("inf"),
    ]),
  ),
}).check(
  Schema.makeFilter(
    (detail) => detail.terminalResult === undefined || detail.terminalResult.runId === detail.runId,
    { expected: "a terminal result of the same Run" },
  ),
);

/** Lab's acknowledgement of a change to a Run. */
const LabAcknowledgement = Schema.Struct({ ok: Schema.Literal(true) });

// ---------------------------------------------------------------------------------------------
// Lab's refusals.

/** A refusal's body: its `error` code first, then what else the refusal names. */
const LabRefusalBody = Schema.StructWithRest(Schema.Struct({ error: Schema.String }), [
  Schema.Record(Schema.String, Schema.Json),
]);

/** The headers a refusal can carry: the Run a failed start allocated. */
const labRefusalHeaders = {
  "x-lab-run-id": Schema.optionalKey(Schema.String),
  "x-lab-run-started-at": Schema.optionalKey(Schema.String),
};

export type LabRefusalHeaders = Readonly<{
  "x-lab-run-id"?: string;
  "x-lab-run-started-at"?: string;
}>;

/**
 * One of Lab's routes refused the page's call with `status`, `body` and `headers`. Runtime's own
 * refusals, which Lab relays as Runtime answered them, are not these.
 */
export class LabRouteRefused extends Data.TaggedError("LabRouteRefused")<{
  readonly status: number;
  readonly body: typeof LabRefusalBody.Type;
  readonly headers: LabRefusalHeaders;
}> {}

/** Lab's refusal with `status`, as an endpoint declares it. */
const labRefusal = (status: number) =>
  Schema.declare(
    (value): value is LabRouteRefused =>
      value instanceof LabRouteRefused && value.status === status,
  ).pipe(
    HttpApiSchema.encodeToWithHeaders(
      { body: LabRefusalBody.pipe(HttpApiSchema.status(status)), headers: labRefusalHeaders },
      {
        decode: ({ body, headers }) => new LabRouteRefused({ status, body, headers }),
        encode: ({ body, headers }) => ({ body, headers }),
      },
    ),
  );

/** The statuses Lab's routes refuse a page's call with. */
const labRefusedStatuses = [400, 404, 409, 426, 500, 503];

/** Lab's refusals, one declaration for each status its routes refuse a page's call with. */
const labRefusals = labRefusedStatuses.map(labRefusal);

/**
 * How Lab reads the page's request before an endpoint's handler, and answers its refusals: a body
 * Lab cannot read as the endpoint's payload is refused as Lab's routes have always refused it.
 */
export class LabRequests extends HttpApiMiddleware.Service<LabRequests>()(
  "voiceflare/lab/LabRequests",
  { error: labRefusals },
) {}

// ---------------------------------------------------------------------------------------------
// A Run's start, startup, media and stop.

/** A name Lab reads trimmed, which holds more than spaces. */
const Identity = Schema.Trim.check(Schema.isNonEmpty());

/**
 * A connection exchange, as Runtime's Start reads one: its ID, and the input the execution's
 * profile checks, if any.
 */
const LabConnectionExchange = Schema.Struct({
  exchangeId: Identity,
  input: Schema.optionalKey(Schema.MutableJson),
});

const Version = Schema.Int.check(Schema.isGreaterThan(0));

const LabSelectionPart = Schema.Struct({ id: Schema.NonEmptyString, version: Version });

/**
 * The page's Start of a Run, with no other field: the Conversation and execution it selects, the
 * interview input its builder made, the execution's settings and the language, with a connection
 * exchange in the execution's profile. Lab checks the selection and the prompt it came from;
 * Runtime checks the rest (worker/lab/routes/labRuntime.ts), and refuses a Start without its
 * settings or its language. Lab keeps a retried Start's body with its fields in this order.
 */
export const LabRunStart = Schema.Struct({
  attemptId: Schema.optionalKey(Schema.String.check(Schema.isUUID())),
  profile: Identity,
  connection: LabConnectionExchange,
  selection: Schema.Struct({ conversation: LabSelectionPart, execution: LabSelectionPart }),
  agentInput: Schema.MutableJson,
  /** Lab keeps the prompt's provenance as the page sent it, once it names a prompt (`labRuntime.ts`). */
  promptProvenance: Schema.optionalKey(Schema.Unknown),
  /**
   * The selected execution's settings, every one of them, which Runtime checks: Lab fills in
   * none. The page reads them from Runtime's catalog.
   */
  executionSettings: Schema.optionalKey(Schema.Unknown),
  interruption: Schema.optionalKey(Schema.Unknown),
  /** The participant's language tag, which Runtime checks: Lab fills in none. */
  language: Schema.optionalKey(Schema.Unknown),
});

/**
 * A Run's accepted connection in one connection profile, as Runtime answers its Start
 * (`RuntimeConnectionResult` in `worker/shared/contracts/runtimeConnection.ts`): the profile's
 * reply and the Start's diagnostics.
 */
const acceptedConnection = <Reply extends Schema.Top, Diagnostics extends Schema.Top>(
  reply: Reply,
  diagnostics: Diagnostics,
) =>
  Schema.Struct({
    runId: Schema.NonEmptyString,
    exchangeId: Schema.NonEmptyString,
    acceptance: Schema.Literal("accepted"),
    reply,
    diagnostics,
  });

/** A `realtime-v1` Run's accepted connection: OpenAI's answer to the page's offer. */
const RealtimeConnectionReply = acceptedConnection(
  Schema.Struct({ sdp: Schema.NonEmptyString }),
  Schema.Struct({
    sessionId: Schema.NonEmptyString,
    sessionLocation: Schema.optionalKey(Schema.NullOr(Schema.String)),
    upstreamRequestId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
);

/**
 * A `ws-media-v1` Run's accepted connection: the formats of the audio the page sends and plays
 * over its media attachment, with the Start's diagnostics as Runtime gives them.
 */
const WsMediaConnectionReply = acceptedConnection(
  wsMediaReplySchema,
  Schema.Record(Schema.String, Schema.Json),
);

/**
 * A Run's accepted connection, by the connection profile its Start named: each profile's reply
 * has its own shape, so the page reads the one of the profile it sent.
 */
const ConnectionReply = Schema.Union([RealtimeConnectionReply, WsMediaConnectionReply]);

/** Whether a Run's start was decided, and how. */
export const LabStartupDisposition = Schema.Struct({
  runId: Schema.NonEmptyString,
  disposition: Schema.Literals(["pending", "succeeded", "failed"]),
  decidedAt: Schema.NullOr(NonNegativeInt),
  reason: Schema.NullOr(Schema.String),
  stopRequired: Schema.Boolean,
});

/**
 * The page's request to stop its Run, with the end reason it asks for. Lab reads it once it found
 * the Run, and refuses an end reason Runtime does not know.
 */
export const LabRunStop = Schema.Struct({
  endReason: Schema.optionalKey(Schema.Unknown),
});

/**
 * Runtime's answer to a Stop (worker/shared/contracts/runStop.ts): 202 while the Run is still
 * ending, otherwise 200. The completion is Runtime's report, which the page reads tolerantly.
 */
const RunStopAnswer = Schema.Struct({
  accepted: Schema.Boolean,
  ending: Schema.Boolean,
  idempotent: Schema.Boolean,
  conflict: Schema.Boolean,
  state: Schema.optionalKey(Schema.Unknown),
  completion: Schema.optionalKey(Schema.Unknown),
});

/** Runtime's answer to the page's presence. */
const RunPresenceAnswer = Schema.Struct({
  accepted: Schema.Boolean,
  state: Schema.optionalKey(Schema.Unknown),
});

const run = { params: { runId: Schema.String } } as const;

/** Lab's Runtime operations for the page: its catalog, its Runs, and each Run's media and events. */
class RuntimeGroup extends HttpApiGroup.make("runtime")
  .add(
    HttpApiEndpoint.get("conversationSelections", "/_api/conversation-selections", {
      success: conversationCatalogSchema,
    }).annotate(HttpApi.SuccessParseOptions, strict),
  )
  .add(HttpApiEndpoint.get("health", "/_api/runtime/health", { success: Schema.Json }))
  .add(
    HttpApiEndpoint.post("startRun", "/_api/runtime/runs", {
      payload: LabRunStart,
      success: ConnectionReply,
    }).annotate(HttpApi.PayloadParseOptions, strict),
  )
  .add(
    HttpApiEndpoint.post("continueConnection", "/_api/runtime/runs/:runId/connection", {
      ...run,
      payload: LabConnectionExchange,
      success: Schema.Json,
    }).annotate(HttpApi.PayloadParseOptions, strict),
  )
  .add(
    HttpApiEndpoint.get("startup", "/_api/runtime/runs/:runId/startup", {
      ...run,
      success: LabStartupDisposition,
    }).annotate(HttpApi.SuccessParseOptions, strict),
  )
  .add(
    HttpApiEndpoint.post("stopRun", "/_api/runtime/runs/:runId/complete", {
      ...run,
      payload: LabRunStop,
      success: [RunStopAnswer, RunStopAnswer.pipe(HttpApiSchema.status(202))],
    }),
  )
  .add(
    HttpApiEndpoint.post("reportMediaReady", "/_api/runtime/runs/:runId/media-ready", {
      ...run,
      // Any JSON object; Lab reads none of its fields. (An empty `Struct` would accept any value.)
      payload: Schema.Record(Schema.String, Schema.Json),
      success: LabAcknowledgement,
    }),
  )
  .add(HttpApiEndpoint.get("attachMedia", "/_api/runtime/runs/:runId/media", run))
  .add(
    HttpApiEndpoint.post("reportPresence", "/_api/runtime/presence", {
      // Optional, as Lab's route answers a Run's absence itself (`missing_run_id`).
      query: { runId: Schema.optionalKey(Schema.String) },
      payload: Schema.Struct({ mediaPresent: Schema.Boolean }),
      success: RunPresenceAnswer,
    }),
  )
  .add(HttpApiEndpoint.get("events", "/_api/runtime/events"))
  .middleware(LabRequests) {}

/** Lab's own records: its prompt library and its Runs. */
class StorageGroup extends HttpApiGroup.make("storage")
  .add(HttpApiEndpoint.get("listPrompts", "/_api/prompts", { success: Schema.Array(LabPrompt) }))
  .add(
    HttpApiEndpoint.post("createPrompt", "/_api/prompts", {
      payload: Schema.Struct({ name: Schema.String, content: Schema.String }),
      success: LabPrompt.pipe(HttpApiSchema.status(201)),
    }),
  )
  .add(
    HttpApiEndpoint.patch("updatePrompt", "/_api/prompts/:promptId", {
      params: { promptId: Schema.String },
      payload: Schema.Struct({ content: Schema.String }),
      success: LabPrompt,
    }),
  )
  .add(HttpApiEndpoint.get("listRuns", "/_api/runs", { success: Schema.Array(LabRunListItem) }))
  .add(HttpApiEndpoint.get("getRun", "/_api/runs/:runId", { ...run, success: LabRunDetail }))
  .add(
    HttpApiEndpoint.get("getStartRequest", "/_api/runs/:runId/start-request", {
      ...run,
      success: Schema.Json,
    }),
  )
  .add(
    HttpApiEndpoint.patch("recordSetupFailure", "/_api/runs/:runId/setup-failure", {
      ...run,
      payload: Schema.Struct({ endedAt: Schema.Finite }),
      success: LabAcknowledgement,
    }),
  )
  .annotate(HttpApi.SuccessParseOptions, strict)
  .middleware(LabRequests) {}

/** Lab's API for its page. */
export class LabApi extends HttpApi.make("lab").add(RuntimeGroup).add(StorageGroup) {}
