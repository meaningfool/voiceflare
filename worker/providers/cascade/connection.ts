import { Option, Schema } from "effect";
import { cascadeMediaConnectionProfile } from "../../shared/contracts/cascadeMedia.ts";
import type {
  ConnectionPayload,
  ConnectionSetup,
} from "../../shared/contracts/runtimeConnection.ts";

/**
 * The browser's Start connection input for this profile: an object with no field, since the
 * profile needs no native negotiation (`cascadeMediaConnectionInputSchema` in the shared
 * contract, which the browser keeps).
 */
const decodeCascadeMediaInput = Schema.decodeUnknownOption(
  Schema.Record(Schema.String, Schema.Never),
);

function check(input: ConnectionPayload | undefined): void {
  if (Option.isNone(decodeCascadeMediaInput(input)))
    throw new Error("invalid_cascade_media_connection");
}

/**
 * Cascade's browser connection: Start carries no native negotiation, and the browser then
 * attaches its media through Lab's private attachment route.
 */
export const cascadeMediaConnectionSetup: ConnectionSetup = Object.freeze({
  profile: cascadeMediaConnectionProfile,
  validate(input: ConnectionPayload | undefined) {
    check(input);

    return Promise.resolve({ fingerprint: cascadeMediaConnectionProfile });
  },
});
