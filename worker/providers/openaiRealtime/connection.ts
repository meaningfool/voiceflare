import { Option, Schema } from "effect";
import {
  realtimeConnectionProfile,
  type ConnectionPayload,
  type ConnectionSetup,
} from "../../shared/contracts/runtimeConnection.ts";

/**
 * The longest SDP offer Runtime reads, in characters. A browser's offer for a Realtime call, one
 * audio track and the events channel, is under 2 KB (Chromium's measured 1,656 characters);
 * the bound leaves room for other browsers and gathered candidates, and refuses a text far larger
 * before Runtime hashes it or sends it to OpenAI.
 */
const realtimeOfferMaxLength = 65_536;

/**
 * The browser's SDP offer: its text, which must hold a session description and stay within
 * `realtimeOfferMaxLength`, and nothing else.
 */
const decodeRealtimeOffer = Schema.decodeUnknownOption(
  Schema.Struct({
    sdp: Schema.String.check(
      Schema.isMaxLength(realtimeOfferMaxLength),
      Schema.makeFilter((value) => value.includes("v=0")),
    ),
  }),
  { onExcessProperty: "error" },
);

export function decodeConversationOffer(input: ConnectionPayload | undefined): { sdp: string } {
  return Option.match(decodeRealtimeOffer(input), {
    onNone: () => {
      throw new Error("invalid_sdp_offer");
    },
    onSome: ({ sdp }) => ({ sdp }),
  });
}

/** Realtime's browser connection: an SDP offer, which the OpenAI call answers. */
export const realtimeConnectionSetup: ConnectionSetup = Object.freeze({
  profile: realtimeConnectionProfile,
  async validate(input: ConnectionPayload | undefined) {
    const native = decodeConversationOffer(input);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(native.sdp));

    return {
      fingerprint: Array.from(new Uint8Array(digest), (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join(""),
    };
  },
});
