/**
 * The browser's SDP offer for a Realtime call: Runtime reads a real browser's offer of one audio
 * track whole, and refuses, in the decode, one longer than its bound or one that offers anything but
 * audio. The decode comes before the offer is hashed or sent to OpenAI (that no such Start reaches
 * OpenAI is in `runtime-core/host/executions/realtime.test.ts`).
 */
import { describe, expect, it } from "vitest";
import { decodeConversationOffer, realtimeConnectionSetup } from "./connection.ts";

/**
 * An offer Chromium 158 makes as the browser session makes its own
 * (`src/browser/conversationSession.ts`): one microphone track, before any candidate is gathered.
 * Recorded with Playwright's Chromium and a fake microphone.
 */
const chromiumOffer = [
  "v=0",
  "o=- 2692511421151255928 2 IN IP4 127.0.0.1",
  "s=-",
  "t=0 0",
  "a=group:BUNDLE 0",
  "a=extmap-allow-mixed",
  "a=msid-semantic: WMS 22a75e92-7a1e-4fb1-b947-b34996112774",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111 63 9 0 8 13 110 126",
  "c=IN IP4 0.0.0.0",
  "a=rtcp:9 IN IP4 0.0.0.0",
  "a=ice-ufrag:vaEG",
  "a=ice-pwd:XRY5M6UsEFrzbGWMaHsprfhh",
  "a=ice-options:trickle",
  "a=fingerprint:sha-256 81:52:36:9E:BD:F9:06:37:38:3E:99:71:F4:E9:A7:84:A4:EB:D4:F5:BB:34:9B:E4:64:0B:DC:A4:95:7A:E3:D3",
  "a=setup:actpass",
  "a=mid:0",
  "a=extmap:1 urn:ietf:params:rtp-hdrext:ssrc-audio-level",
  "a=extmap:2 http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time",
  "a=extmap:3 http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01",
  "a=extmap:4 urn:ietf:params:rtp-hdrext:sdes:mid",
  "a=sendrecv",
  "a=msid:22a75e92-7a1e-4fb1-b947-b34996112774 602829e0-d414-4967-a48b-fd8bb61f030d",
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
  "a=ssrc:1441736545 cname:edePRmt86Tmn7SGM",
  "a=ssrc:1441736545 msid:22a75e92-7a1e-4fb1-b947-b34996112774 602829e0-d414-4967-a48b-fd8bb61f030d",
  "",
].join("\r\n");

/**
 * An offer Chromium 158 made as the browser session made its own when it still opened the
 * `oai-events` data channel: that channel and one microphone track, before any candidate is
 * gathered. Recorded with Playwright's Chromium and a fake microphone.
 */
const chromiumOfferWithDataChannel = [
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

/** A session description's opening lines, before any media section. */
const sessionHeader = "v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n";

/** A media section of each kind, each with its first line and its `mid`. */
const audioSection = "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:0\r\n";
const dataChannelSection = "m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=mid:1\r\n";
const videoSection = "m=video 9 UDP/TLS/RTP/SAVPF 96\r\na=mid:1\r\n";
const textSection = "m=text 9 UDP/TLS/RTP/SAVPF 98\r\na=mid:1\r\n";

/** The same session description with its lines ending in a line feed alone. */
const withLineFeeds = (sdp: string): string => sdp.replaceAll("\r\n", "\n");

describe("Realtime's SDP offer", () => {
  it("a real browser offer of one audio track is read whole and fingerprinted", async () => {
    expect(chromiumOffer).toHaveLength(1_319);
    expect(decodeConversationOffer({ sdp: chromiumOffer })).toEqual({ sdp: chromiumOffer });
    expect((await realtimeConnectionSetup.validate({ sdp: chromiumOffer })).fingerprint).toMatch(
      /^[0-9a-f]{64}$/,
    );
  });

  it.each([
    ["the real browser offer, its lines ending in a line feed alone", withLineFeeds(chromiumOffer)],
    ["an offer of two audio sections", `${sessionHeader}${audioSection}${audioSection}`],
    ["an offer whose audio line opens in upper case", `${sessionHeader}M=audio 9 RTP/AVP 0\r\n`],
  ])("%s is read whole", async (_case, sdp) => {
    expect(decodeConversationOffer({ sdp })).toEqual({ sdp });
    expect((await realtimeConnectionSetup.validate({ sdp })).fingerprint).toMatch(/^[0-9a-f]{64}$/);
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

  it.each([
    ["a real browser offer of a data channel beside its audio", chromiumOfferWithDataChannel],
    ["an offer of a data channel alone", `${sessionHeader}${dataChannelSection}`],
    [
      "an offer of a data channel beside its audio, its lines ending in a line feed alone",
      withLineFeeds(`${sessionHeader}${audioSection}${dataChannelSection}`),
    ],
    [
      "an offer of a data channel whose line opens in upper case",
      `${sessionHeader}${audioSection}M=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n`,
    ],
    ["an offer of video beside its audio", `${sessionHeader}${audioSection}${videoSection}`],
    ["an offer of video alone", `${sessionHeader}${videoSection}`],
    ["an offer of text beside its audio", `${sessionHeader}${audioSection}${textSection}`],
    [
      "an offer whose media kind only begins with audio",
      `${sessionHeader}m=audiox 9 RTP/AVP 0\r\n`,
    ],
    ["a session description with no media section", sessionHeader],
  ])(
    "%s is refused as invalid_sdp_offer, by the decode and by the validation",
    async (_case, sdp) => {
      expect(sdp).toContain("v=0");
      expect(() => decodeConversationOffer({ sdp })).toThrow("invalid_sdp_offer");
      await expect(realtimeConnectionSetup.validate({ sdp })).rejects.toThrow("invalid_sdp_offer");
    },
  );
});
