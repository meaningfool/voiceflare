/**
 * Gemini Live's connection: the `BidiGenerateContent` WebSocket and the model's metadata, as a
 * service a Run's driver reaches Google through. Google's own (`geminiLiveConnector`) opens the
 * socket with the platform's `fetch` and `Upgrade: websocket`, the key in `x-goog-api-key`, never
 * in the URL, and asks for `ArrayBuffer` frames before it accepts the socket: workerd otherwise
 * hands binary frames over as `Blob`. The stand-in the stack's harness tests and the Lab smoke
 * test build Runtime with answers in memory (`testing/standIn.ts`).
 *
 * Each frame is read once (`wire.ts`) and handed to the listener as its events; a frame that does
 * not read is the session's failure. A close the owner did not ask for is reported once, with
 * Google's code and `closed`: Google's close reason is free text, which Runtime does not carry.
 * An upgrade that arrives once its opening timed out or was interrupted
 * is accepted and closed.
 *
 * Piece: providers/geminiLive
 * Implements: none
 * I/O: Google's Gemini Live WebSocket and its model metadata.
 */
import { Context, Data, Effect, Exit, Layer, Option, Redacted, Schema } from "effect";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { callUntilDeadline } from "../../shared/deadline.ts";
import { providerHttpClient, providerHttpClientOver } from "../providerHttpClient.ts";
import {
  geminiLiveEndpoint,
  geminiLiveModelUrl,
  readServerFrame,
  type GeminiClientMessage,
  type GeminiEvent,
} from "./wire.ts";

/**
 * Why a session ended without its owner asking: Google closed it, one of its frames did not read,
 * or its socket failed. Never Google's own words.
 */
type GeminiLoss = "closed" | "unreadable_frame" | "socket_error";

/** What a session tells its owner. */
type GeminiListener = Readonly<{
  /** One server frame's events, in order, with the frame's top-level kinds. */
  frame: (events: readonly GeminiEvent[], kinds: readonly string[]) => void;
  /** The session ended without its owner asking: Google's close, or a frame that did not read. */
  lost: (code: number, reason: GeminiLoss) => void;
}>;

/** An open session: it sends client messages, and closes when its owner releases it. */
export type GeminiLink = Readonly<{
  /** Sends one message; false when the session can no longer carry it. */
  send: (message: GeminiClientMessage) => boolean;
  /** Closes the session for good: nothing is reported after this. */
  close: () => void;
}>;

/** The session opened, or why not. */
export type GeminiOpening =
  | Readonly<{ ok: true; link: GeminiLink }>
  | Readonly<{ ok: false; code: string; status: number | null }>;

export type GeminiLiveConnection = Readonly<{
  open(
    input: Readonly<{
      apiKey: Redacted.Redacted<string>;
      deadlineAt: number;
      listener: GeminiListener;
    }>,
  ): Effect.Effect<GeminiOpening>;
  /** The model's resolved version, as Google names it; null when it cannot be read. */
  modelVersion(apiKey: Redacted.Redacted<string>): Effect.Effect<string | null>;
}>;

/** Gemini Live's connection as a service: Google's, or the stand-in's. */
export class GeminiLiveConnector extends Context.Service<
  GeminiLiveConnector,
  GeminiLiveConnection
>()("providers/geminiLive/GeminiLiveConnector") {}

export type GeminiLiveConnectorLayer = Layer.Layer<GeminiLiveConnector>;

class UpgradeFailed extends Data.TaggedError("UpgradeFailed")<{ readonly cause: unknown }> {}

class UpgradeTimedOut extends Data.TaggedError("UpgradeTimedOut") {}

/** The socket a Workers upgrade reply carries, as far as a session uses it. */
type UpgradedSocket = Readonly<{
  readyState: number;
  accept(): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  addEventListener(type: "close", listener: (event: CloseEvent) => void): void;
  addEventListener(type: "error", listener: (event: Event) => void): void;
}> & {
  /** Set to `"arraybuffer"` before `accept()`. */
  binaryType: string;
};

const Upgraded = Schema.declare(
  (value): value is UpgradedSocket =>
    value !== null &&
    typeof value === "object" &&
    "accept" in value &&
    typeof value.accept === "function" &&
    "send" in value &&
    typeof value.send === "function" &&
    "close" in value &&
    typeof value.close === "function" &&
    "addEventListener" in value &&
    typeof value.addEventListener === "function",
);

const readUpgraded = Schema.decodeUnknownOption(Upgraded);

/** A close Google sent, read from its event: its code, never its free-text reason. */
const CloseFields = Schema.Struct({ code: Schema.Finite });

const readClose = Schema.decodeUnknownOption(CloseFields);

/** Wraps an accepted socket as a session reporting to `listener`. */
function linkOver(socket: UpgradedSocket, listener: GeminiListener): GeminiLink {
  let released = false;
  let lost = false;

  const lose = (code: number, reason: GeminiLoss) => {
    if (released || lost) return;
    lost = true;
    listener.lost(code, reason);
  };

  socket.addEventListener("message", (event) => {
    if (released || lost) return;
    const read = readServerFrame(event.data);

    if (!read.ok) {
      lose(0, "unreadable_frame");

      try {
        socket.close(1003, "unreadable_frame");
      } catch {
        // A socket that cannot close has nothing more to deliver.
      }

      return;
    }

    if (read.events.length > 0) listener.frame(read.events, read.kinds);
  });
  socket.addEventListener("close", (event) => {
    const close = Option.getOrNull(readClose(event));

    lose(close?.code ?? 1006, "closed");
  });
  socket.addEventListener("error", () => lose(1006, "socket_error"));

  return {
    send(message) {
      if (released || lost || socket.readyState !== 1) return false;

      try {
        socket.send(JSON.stringify(message));

        return true;
      } catch {
        return false;
      }
    },
    close() {
      if (released) return;
      released = true;

      try {
        socket.close(1000, "run_ended");
      } catch {
        // A socket that cannot close has nothing more to deliver.
      }
    },
  };
}

/**
 * One opening of a session. Its upgrade reply belongs to the opening until the owner gets its
 * link: a reply that arrives once the opening has ended is released as it arrives, and one that
 * arrived in an opening that timed out or was interrupted is released when the opening ends.
 * Either way its socket is closed, never leaked, and a socket handed over is the owner's to close.
 */
function openSession(
  transport: typeof fetch,
  { apiKey, deadlineAt, listener }: Parameters<GeminiLiveConnection["open"]>[0],
): Effect.Effect<GeminiOpening> {
  return Effect.suspend(() => {
    let arrived: Response | null = null;
    let ended = false;

    return callUntilDeadline({
      deadlineAt,
      operation: (signal) =>
        transport(geminiLiveEndpoint, {
          headers: { Upgrade: "websocket", "x-goog-api-key": Redacted.value(apiKey) },
          signal,
        }).then((reply) => {
          // The signal is aborted by now, but a transport can ignore it and still upgrade.
          if (ended) releaseUpgrade(reply);
          else arrived = reply;

          return reply;
        }),
      onTransportFailure: (cause) => new UpgradeFailed({ cause }),
      onTimeout: () => new UpgradeTimedOut(),
    }).pipe(
      Effect.map((response): GeminiOpening => {
        const socket = Option.getOrNull(readUpgraded(response.webSocket));

        if (socket === null)
          return { ok: false, code: "gemini_upgrade_rejected", status: response.status };
        // Before `accept()`: workerd hands binary frames over as `Blob` otherwise.
        socket.binaryType = "arraybuffer";
        socket.accept();

        return { ok: true, link: linkOver(socket, listener) };
      }),
      Effect.onExit((exit) =>
        Effect.sync(() => {
          ended = true;

          if (Exit.isFailure(exit) && arrived !== null) releaseUpgrade(arrived);
        }),
      ),
      Effect.catchTags({
        UpgradeFailed: () =>
          Effect.succeed<GeminiOpening>({
            ok: false,
            code: "gemini_upgrade_failed",
            status: null,
          }),
        UpgradeTimedOut: () =>
          Effect.succeed<GeminiOpening>({
            ok: false,
            code: "gemini_upgrade_timed_out",
            status: null,
          }),
      }),
    );
  });
}

/** Accepts and closes the socket of an upgrade reply no session took; other replies hold none. */
function releaseUpgrade(reply: Response): void {
  const socket = Option.getOrNull(readUpgraded(reply.webSocket));

  if (socket === null) return;

  try {
    socket.accept();
  } catch {
    // A socket that cannot be accepted is still closed.
  }

  try {
    socket.close(1000, "opening_ended");
  } catch {
    // A socket that cannot close has nothing more to deliver.
  }
}

const ModelMetadata = Schema.Struct({ version: Schema.optional(Schema.String) });

/**
 * Google's Gemini Live connection over `transport`, the platform's `fetch` unless a caller injects
 * one. The model's metadata is read with Effect's fetch client over the same transport.
 */
export function geminiLiveConnector(transport: typeof fetch = fetch): GeminiLiveConnectorLayer {
  return Layer.effect(
    GeminiLiveConnector,
    Effect.map(providerHttpClient, (client) =>
      GeminiLiveConnector.of({
        open: (input) => openSession(transport, input),
        modelVersion: (apiKey) =>
          client
            .execute(
              HttpClientRequest.get(geminiLiveModelUrl).pipe(
                HttpClientRequest.setHeaders({ "x-goog-api-key": Redacted.value(apiKey) }),
              ),
            )
            .pipe(
              Effect.flatMap((response) => response.text),
              Effect.map((text) =>
                Option.getOrNull(
                  Option.flatMap(
                    Schema.decodeUnknownOption(Schema.fromJsonString(ModelMetadata))(text),
                    (metadata) => Option.fromNullishOr(metadata.version),
                  ),
                ),
              ),
              Effect.timeout("5 seconds"),
              Effect.orElseSucceed(() => null),
            ),
      }),
    ),
  ).pipe(Layer.provide(providerHttpClientOver(transport)));
}
