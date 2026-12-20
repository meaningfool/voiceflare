import { Option, Schema } from "effect";
import {
  realtimeConnectionProfile,
  type ConnectionPayload,
  type ConnectionSetup,
} from "../../shared/contracts/runtimeConnection.ts";

/**
 * The longest SDP offer Runtime reads, in characters. A browser's offer for a Realtime call, one
 * audio track, is under 2 KB (Chromium's measured 1,319 characters); the bound leaves room for
 * other browsers and gathered candidates, and refuses a text far larger before Runtime hashes it or
 * sends it to OpenAI.
 */
const realtimeOfferMaxLength = 65_536;

/**
 * Whether a session description offers audio alone: its media lines (`m=`, in any case) hold at
 * least one `m=audio ` section and no section of another kind, such as `application` or `video`.
 */
const offersAudioOnly = (sdp: string): boolean => {
  const media = sdp.split(/\r?\n/).filter((line) => /^m=/i.test(line));

  return media.length > 0 && media.every((line) => line.slice(2).startsWith("audio "));
};

/**
 * The browser's SDP offer: its text, which must hold a session description, stay within
 * `realtimeOfferMaxLength` and offer audio alone, and nothing else. The bound is checked first, so a
 * text over it is refused before its lines are read.
 */
const decodeRealtimeOffer = Schema.decodeUnknownOption(
  Schema.Struct({
    sdp: Schema.String.check(
      Schema.isMaxLength(realtimeOfferMaxLength),
      Schema.makeFilter((value) => value.includes("v=0")),
      Schema.makeFilter(offersAudioOnly),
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
