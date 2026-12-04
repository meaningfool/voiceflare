import { Schema } from "effect";
import { ownStruct } from "../structs.ts";

/**
 * Only the host interprets application context; Runtime persists the serializable selection. The
 * target is read from its own fields: an inherited `integration` or `context` is not one.
 */
export const runtimeDeliveryTargetSchema = ownStruct({
  integration: Schema.NonEmptyString,
  context: Schema.MutableJson,
});

export type RuntimeDeliveryTarget = typeof runtimeDeliveryTargetSchema.Type;

export const decodeRuntimeDeliveryTarget = Schema.decodeUnknownSync(runtimeDeliveryTargetSchema, {
  onExcessProperty: "error",
});

export function decodeRetainedDeliveryTarget(json: string): RuntimeDeliveryTarget;
export function decodeRetainedDeliveryTarget(json: string | null): RuntimeDeliveryTarget | null;
export function decodeRetainedDeliveryTarget(json: string | null): RuntimeDeliveryTarget | null {
  return json === null ? null : decodeRuntimeDeliveryTarget(JSON.parse(json));
}
