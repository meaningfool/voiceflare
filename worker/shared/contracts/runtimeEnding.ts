// The `runtime.ending` event: Runtime's announcement, on a Run's event stream, that the Run is
// ending, why and from where, and how the page's media ends. Runtime's host builds it
// (`worker/runtime-core/host/outward.ts`) as this contract types it, and the page decodes it here.
// It is part of the public client contract (`src/browser/clientContract.ts`): application clients
// other than the Lab page read it too.
import { Schema } from "effect";

/**
 * How the page's media ends. `graceful_agent_completion` when the agent's final output was heard
 * (the closing's farewell, or the reply left to finish, played to its end): a client may let its
 * playback settle before it releases the call. `hard_stop` for every other end: capture and
 * playback stop at once.
 */
const RuntimeEndingStrategy = Schema.Literals(["graceful_agent_completion", "hard_stop"]);

/** How the page's media ends, as `runtime.ending` names it. */
export type RuntimeEndingStrategy = typeof RuntimeEndingStrategy.Type;

/**
 * The `runtime.ending` payload: the end reason, the source of the end (a Stop's names the request
 * that asked for it), the media's ending strategy, and when Runtime stops finalizing the Run and
 * draining its events. The stream's envelope (`event`, `observedAt`, `runId`, `sessionId`) comes
 * with it, and a decode ignores it.
 */
export const RuntimeEnding = Schema.Struct({
  endReason: Schema.Literals([
    "participant_stopped",
    "timebox_reached",
    "agent_requested_end",
    "participant_disconnected",
    "runtime_failed",
    "participant_silent",
  ]),
  source: Schema.String,
  strategy: RuntimeEndingStrategy,
  finalizationCutoffAt: Schema.Finite,
  drainDeadline: Schema.Finite,
});

/** A `runtime.ending` payload, decoded. */
export type RuntimeEnding = typeof RuntimeEnding.Type;

/** Decodes the text of a `runtime.ending` event; none when it is not one Runtime sends. */
export const decodeRuntimeEnding = Schema.decodeUnknownOption(Schema.fromJsonString(RuntimeEnding));
