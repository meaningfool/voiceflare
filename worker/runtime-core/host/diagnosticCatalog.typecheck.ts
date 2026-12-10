/**
 * Compile-time cases for the diagnostic catalog: the Runtime records only a kind the catalog
 * declares, and only with the payload that kind's schema accepts. Typechecking the tests fails if
 * either becomes expressible. Each case is labelled with the identifier it proves.
 *
 * Piece: host (type cases)
 * Implements: none
 */
import type { HostedContext } from "./execution.ts";

declare const context: HostedContext<never>;

// D15 · a kind the catalog does not declare cannot be recorded
export const undeclaredKind = () =>
  // @ts-expect-error The catalog no longer declares realtime.reply_cut.
  context.record("realtime.reply_cut", 0, { responseId: "<reply>" });

// D15 · a declared kind is recorded only with its own payload
export const foreignPayload = () =>
  // @ts-expect-error run.write_failed carries its message, not a reason.
  context.record("run.write_failed", 0, { reason: "<reason>" });

// D15 · a payload never carries envelope fields such as `visitId`
export const envelopeField = () =>
  context.record("runtime.tool_call_handled", 0, {
    toolName: "<tool>",
    toolCallId: null,
    responseId: null,
    argumentsBytes: null,
    state: null,
    outcome: "ignored",
    reason: "not_interpreted",
    // @ts-expect-error A payload declares no envelope field.
    visitId: null,
  });

// D15 · the catalog declares no execution's kind: Realtime's are its part's own
export const executionKind = () =>
  // @ts-expect-error A part that declares no kind of its own cannot record Realtime's.
  context.record("realtime.close_finished", 0, {
    source: "realtime_execution",
    provider: "openai_realtime",
    result: "succeeded",
  });
