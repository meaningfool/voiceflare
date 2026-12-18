/**
 * The browser's SDP offer for a Realtime call: Runtime reads a real browser's offer whole, and
 * refuses one longer than its bound in the decode, which comes before the offer is hashed or sent to
 * OpenAI (that no such Start reaches OpenAI is in `runtime-core/host/executions/realtime.test.ts`).
 */
import { describe, expect, it } from "vitest";
import { decodeConversationOffer, realtimeConnectionSetup } from "./connection.ts";

/**
 * An offer Chromium 158 made as the browser session made its own
 * (`src/browser/conversationSession.ts`) when it still opened the `oai-events` data channel: that
 * channel and one microphone track, before any candidate is gathered. Recorded with Playwright's
 * Chromium and a fake microphone. The session now offers the track alone, a shorter offer.
 */
const chromiumOffer = [
  "v=0",
  "o=- 4063365668965029116 2 IN IP4 127.0.0.1",
  "s=-",
  "t=0 0",
  "a=group:BUNDLE 0 1",
  "a=extmap-allow-mixed",
  "a=msid-semantic: WMS 9932ea32-dc54-40b5-b3b7-cba7cba39a84",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111 63 9 0 8 13 110 126",
  "c=IN IP4 0.0.0.0",
  "a=rtcp:9 IN IP4 0.0.0.0",
  "a=ice-ufrag:x+wR",
  "a=ice-pwd:HMBYJFK5f9/9jZ2i1jpWN5q6",
  "a=ice-options:trickle",
  "a=fingerprint:sha-256 0C:2A:36:C7:C2:13:65:5E:BB:F5:71:96:C6:15:8E:A1:84:39:A8:5B:A8:CA:8E:FC:2C:0A:7F:95:B8:52:25:69",
  "a=setup:actpass",
  "a=mid:0",
  "a=extmap:1 urn:ietf:params:rtp-hdrext:ssrc-audio-level",
  "a=extmap:2 http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time",
  "a=extmap:3 http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01",
  "a=extmap:4 urn:ietf:params:rtp-hdrext:sdes:mid",
  "a=sendrecv",
  "a=msid:9932ea32-dc54-40b5-b3b7-cba7cba39a84 d09fcf15-5edc-4e99-b667-d42d1d635c06",
  "a=rtcp-mux",
  "a=rtcp-rsize",
  "a=rtcp-xr:rcvr-rtt=all",
  "a=rtpmap:111 opus/48000/2",
  "a=rtcp-fb:111 transport-cc",
  "a=fmtp:111 minptime=10;useinbandfec=1",
  "a=rtpmap:63 red/48000/2",
  "a=fmtp:63 111/111",
  "a=rtpmap:9 G722/8000",
  "a=rtpmap:0 PCMU/8000",
  "a=rtpmap:8 PCMA/8000",
  "a=rtpmap:13 CN/8000",
  "a=rtpmap:110 telephone-event/48000",
  "a=rtpmap:126 telephone-event/8000",
  "a=ssrc:2696683130 cname:FaIbl33V5SbB3c2l",
  "a=ssrc:2696683130 msid:9932ea32-dc54-40b5-b3b7-cba7cba39a84 d09fcf15-5edc-4e99-b667-d42d1d635c06",
  "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
  "c=IN IP4 0.0.0.0",
  "a=ice-ufrag:x+wR",
  "a=ice-pwd:HMBYJFK5f9/9jZ2i1jpWN5q6",
  "a=ice-options:trickle",
  "a=fingerprint:sha-256 0C:2A:36:C7:C2:13:65:5E:BB:F5:71:96:C6:15:8E:A1:84:39:A8:5B:A8:CA:8E:FC:2C:0A:7F:95:B8:52:25:69",
  "a=setup:actpass",
  "a=mid:1",
  "a=sctp-port:5000",
  "a=max-message-size:262144",
  "",
].join("\r\n");

/** The longest offer Runtime reads, in characters. */
const offerBound = 65_536;

/** A session description of exactly `length` characters, the recorded offer padded with lines. */
const offerOfLength = (length: number): string =>
  `${chromiumOffer}${"a=x\r\n".repeat(length)}`.slice(0, length);

describe("Realtime's SDP offer", () => {
  it("a real browser offer is read whole and fingerprinted", async () => {
    expect(chromiumOffer).toHaveLength(1_656);
    expect(decodeConversationOffer({ sdp: chromiumOffer })).toEqual({ sdp: chromiumOffer });
    expect((await realtimeConnectionSetup.validate({ sdp: chromiumOffer })).fingerprint).toMatch(
      /^[0-9a-f]{64}$/,
    );
  });

  it("an offer at the bound is read", async () => {
    const atBound = offerOfLength(offerBound);

    expect(decodeConversationOffer({ sdp: atBound }).sdp).toHaveLength(offerBound);
    expect((await realtimeConnectionSetup.validate({ sdp: atBound })).fingerprint).toMatch(
      /^[0-9a-f]{64}$/,
    );
  });

  it("an offer longer than the bound is refused as invalid_sdp_offer, by the decode and by the validation", async () => {
    for (const length of [offerBound + 1, 4 * 1024 * 1024]) {
      const oversized = offerOfLength(length);

      expect(oversized).toContain("v=0");
      expect(() => decodeConversationOffer({ sdp: oversized })).toThrow("invalid_sdp_offer");
      await expect(realtimeConnectionSetup.validate({ sdp: oversized })).rejects.toThrow(
        "invalid_sdp_offer",
      );
    }
  });
});
