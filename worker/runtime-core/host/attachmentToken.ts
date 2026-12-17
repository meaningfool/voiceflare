/**
 * A `ws-media-v1` Run's attachment token: made at the Start, given to the application in the
 * Start's answer, held in the Run's memory alone, and checked before the Run accepts its media
 * attachment. The browser offers it as a WebSocket subprotocol (`attachmentProtocols`), since it
 * sets no header on a WebSocket; Runtime's upgrade selects `ws-media-v1`, never the token. The
 * token is never stored, logged or recorded: a restart ends the Run (Invariant 4), so none needs
 * keeping.
 *
 * Piece: host
 * Implements: none
 * I/O: the platform's random source.
 */
import {
  offeredAttachmentToken,
  wsMediaSubprotocol,
} from "../../shared/contracts/runtimeConnection.ts";

/** 32 random bytes, base64url without padding: 43 characters. */
export function makeAttachmentToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = "";

  for (const byte of bytes) binary += String.fromCharCode(byte);

  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

/**
 * Whether `given` is `expected`, compared in a time that depends on `expected`'s length alone:
 * every character is compared, whatever the first difference.
 */
function sameToken(expected: string, given: string): boolean {
  let difference = expected.length ^ given.length;

  for (let index = 0; index < expected.length; index += 1)
    difference |= expected.charCodeAt(index) ^ given.charCodeAt(index % Math.max(1, given.length));

  return difference === 0;
}

/**
 * Whether an attachment upgrade offers the Run's token: false when the Run holds none, or the
 * upgrade offers none, another or more than one.
 */
export function offersAttachmentToken(request: Request, held: string | null): boolean {
  const offered = offeredAttachmentToken(request.headers.get("Sec-WebSocket-Protocol"));

  return held !== null && offered !== null && sameToken(held, offered);
}

/** An attachment refused for its token: a missing or wrong one. The Run's attachment stays free. */
export const attachmentTokenRefused = () =>
  Response.json({ error: "media_attachment_forbidden" }, { status: 403 });

/** The accepted upgrade, which selects `ws-media-v1` of the subprotocols the browser offered. */
export const acceptedAttachment = (client: WebSocket) =>
  new Response(null, {
    status: 101,
    webSocket: client,
    headers: { "Sec-WebSocket-Protocol": wsMediaSubprotocol },
  });
