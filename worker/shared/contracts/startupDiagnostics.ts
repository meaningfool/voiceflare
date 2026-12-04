import { Schema } from "effect";

/**
 * The startup stages every execution shares, Runtime's and the browser's. `sessionConnected` is
 * the execution's session connecting once its provider work exists: Realtime's side connection,
 * or where Cascade's setup fails. An execution's own steps are its own diagnostics. Runtime
 * records each stage it reaches in the Run's log as `runtime.startup`.
 */
export const startupStages = [
  "browserStarted",
  "microphoneReady",
  "connectionInputReady",
  "requestSent",
  "responseCreationStarted",
  "responseCreated",
  "runtimeDispatched",
  "runtimeAccepted",
  "modelPrepared",
  "providerRequested",
  "providerCreated",
  "sessionConnected",
  "liveAt",
  "connectionReplyReceived",
  "connectionReplyApplied",
  "browserReady",
  "firstPresence",
] as const;

export const startupStageSchema = Schema.Literals(startupStages);

export type StartupStage = typeof startupStageSchema.Type;

const timestamp = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const startupObservationSchema = Schema.Struct({
  stage: startupStageSchema,
  at: timestamp,
  failure: Schema.optional(Schema.Boolean),
  cleanup: Schema.optional(
    Schema.Literals(["unknown", "not_needed", "not_attempted", "acknowledged", "failed"]),
  ),
});

export type StartupObservation = typeof startupObservationSchema.Type;
