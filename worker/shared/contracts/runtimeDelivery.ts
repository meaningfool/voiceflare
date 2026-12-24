import { Schema } from "effect";
import { ownStruct } from "../structs.ts";
import type { RuntimeStartRequest } from "./runtimeStart.ts";

/**
 * Only the host interprets application context; Runtime persists the serializable selection. The
 * target is read from its own fields: an inherited `integration` or `context` is not one.
 */
const runtimeDeliveryTargetSchema = ownStruct({
  integration: Schema.NonEmptyString,
  context: Schema.MutableJson,
});

export type RuntimeDeliveryTarget = typeof runtimeDeliveryTargetSchema.Type;

/**
 * The delivery target Runtime gives each Start it accepts: its one bound application (1:1), with
 * the Run's own id as context. A caller never names one: Runtime's Worker makes it from the Start's
 * `runId` (`worker/runtimeRunMethods.ts`), and the Run keeps it in its stored Start and in its
 * envelope, whose version never moves (`worker/runtime-core/host/storedState.ts`): every later
 * Runtime reads back a target of this shape. The integration is the host's own marker; every target
 * reaches the one application Runtime binds (`worker/runtimeHostDelivery.ts`).
 */
export const applicationDeliveryTarget = (runId: string): RuntimeDeliveryTarget => ({
  integration: "application",
  context: { runId },
});

/**
 * A Start as Runtime's Worker hands it to the Run's controller: the application's Start, with the
 * delivery target Runtime gave it. A host test that hosts a Run with no application gives none.
 */
export type HostedStartRequest = RuntimeStartRequest &
  Readonly<{ deliveryTarget?: RuntimeDeliveryTarget }>;

const decodeRuntimeDeliveryTarget = Schema.decodeUnknownSync(runtimeDeliveryTargetSchema, {
  onExcessProperty: "error",
});

export function decodeRetainedDeliveryTarget(json: string): RuntimeDeliveryTarget;
export function decodeRetainedDeliveryTarget(json: string | null): RuntimeDeliveryTarget | null;
export function decodeRetainedDeliveryTarget(json: string | null): RuntimeDeliveryTarget | null {
  return json === null ? null : decodeRuntimeDeliveryTarget(JSON.parse(json));
}
