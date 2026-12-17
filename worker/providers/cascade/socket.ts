/**
 * How Cascade's WebSocket providers are reached: the platform's `fetch` with `Upgrade: websocket`,
 * the key in the header the provider reads it from, never in the URL or a message, bounded by an
 * absolute deadline: Soniox's as a bearer token in `Authorization`, Gradium's in `x-api-key`.
 * Effect's fetch client refuses an upgrade, so a WebSocket still opens with the platform's `fetch`
 * (`providerHttpClient.ts`). The socket is accepted, and asks for `ArrayBuffer` frames first:
 * workerd otherwise hands binary frames over as `Blob`. A provider that answers its setup with a
 * message of its own is ready when its listener says so (`readiness`), by the same deadline.
 *
 * Piece: providers/cascade
 * Implements: none
 * I/O: a provider's WebSocket upgrade.
 */
import { Data, Effect, Option, Redacted, Schema } from "effect";
import { callUntilDeadline, untilDeadline } from "../../shared/deadline.ts";

/** The socket a Workers upgrade reply carries, as far as a provider's link uses it. */
export type ProviderSocket = Readonly<{
  readyState: number;
  accept(): void;
  send(data: string | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  addEventListener(type: "close", listener: (event: CloseEvent) => void): void;
  addEventListener(type: "error", listener: (event: Event) => void): void;
}> & {
  /** Set to `"arraybuffer"` before `accept()`. */
  binaryType: string;
};

const Upgraded = Schema.declare(
  (value): value is ProviderSocket =>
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

/** A close the provider sent, read from its event: its code, never its free-text reason. */
const CloseFields = Schema.Struct({ code: Schema.Finite });

/**
 * The code of a socket's close event; an abnormal close (1006) when it names none. Its reason is
 * the provider's free text, which Runtime does not carry.
 */
export function closeCode(event: unknown): number {
  return Option.match(Schema.decodeUnknownOption(CloseFields)(event), {
    onNone: () => 1006,
    onSome: (close) => close.code,
  });
}

/** A provider's link opened, or why not, under the provider's code. */
export type Opening<Link> =
  | Readonly<{ ok: true; link: Link }>
  | Readonly<{ ok: false; code: string; status: number | null }>;

class UpgradeFailed extends Data.TaggedError("UpgradeFailed")<{ readonly cause: unknown }> {}

class UpgradeTimedOut extends Data.TaggedError("UpgradeTimedOut") {}

/** The header that carries a provider's key: a bearer token, or Gradium's `x-api-key`. */
type KeyHeader = "bearer" | "x-api-key";

const keyHeaders = (
  apiKey: Redacted.Redacted<string>,
  header: KeyHeader,
): Readonly<Record<string, string>> =>
  header === "bearer"
    ? { Authorization: `Bearer ${Redacted.value(apiKey)}` }
    : { "x-api-key": Redacted.value(apiKey) };

/**
 * Opens the provider's WebSocket at `url` with `apiKey` in its `keyHeader`, accepted, by
 * `deadlineAt`; a refused upgrade, a failed request and a deadline passed are the provider's
 * codes, under `prefix`.
 */
export function upgradeSocket(
  input: Readonly<{
    transport: typeof fetch;
    url: string;
    apiKey: Redacted.Redacted<string>;
    keyHeader: KeyHeader;
    deadlineAt: number;
    prefix: string;
  }>,
): Effect.Effect<Opening<ProviderSocket>> {
  // Called as a plain function: the platform's `fetch` refuses any other `this` (Illegal
  // invocation), as a method of `input` would give it.
  const { transport, prefix } = input;

  return callUntilDeadline({
    deadlineAt: input.deadlineAt,
    operation: (signal) =>
      transport(input.url, {
        headers: { Upgrade: "websocket", ...keyHeaders(input.apiKey, input.keyHeader) },
        signal,
      }),
    onTransportFailure: (cause) => new UpgradeFailed({ cause }),
    onTimeout: () => new UpgradeTimedOut(),
  }).pipe(
    Effect.map((response): Opening<ProviderSocket> => {
      const socket = Option.getOrNull(readUpgraded(response.webSocket));

      if (socket === null)
        return { ok: false, code: `${prefix}_upgrade_rejected`, status: response.status };

      try {
        // Before `accept()`: workerd hands binary frames over as `Blob` otherwise.
        socket.binaryType = "arraybuffer";
        socket.accept();
      } catch {
        return { ok: false, code: `${prefix}_upgrade_failed`, status: response.status };
      }

      return { ok: true, link: socket };
    }),
    Effect.catchTags({
      UpgradeFailed: () =>
        Effect.succeed<Opening<ProviderSocket>>({
          ok: false,
          code: `${prefix}_upgrade_failed`,
          status: null,
        }),
      UpgradeTimedOut: () =>
        Effect.succeed<Opening<ProviderSocket>>({
          ok: false,
          code: `${prefix}_upgrade_timed_out`,
          status: null,
        }),
    }),
  );
}

/** Sends one frame on an open socket; false when the socket can no longer carry it. */
export function sendOn(socket: ProviderSocket, data: string | ArrayBuffer): boolean {
  if (socket.readyState !== 1) return false;

  try {
    socket.send(data);

    return true;
  } catch {
    return false;
  }
}

/** Closes a socket for good, whatever state it is in. */
export function closeSocket(socket: ProviderSocket, reason: string): void {
  try {
    socket.close(1000, reason);
  } catch {
    // A socket that cannot close has nothing more to deliver.
  }
}

/**
 * Whether a provider's stream became ready: settled once by its socket's listener, null when the
 * provider said it is ready, or the code it failed with, and awaited by the stream's opening,
 * which gives up at its deadline with `timedOut`.
 */
export function readiness() {
  let outcome: Readonly<{ code: string | null }> | null = null;
  let resume: ((code: string | null) => void) | null = null;

  return {
    /** Whether it settled, ready or not. */
    settled: () => outcome !== null,
    /** Settles it, once: null for ready, or the failure's code. */
    settle(code: string | null): void {
      if (outcome !== null) return;
      outcome = { code };
      resume?.(code);
    },
    /** Waits for it until `deadlineAt`: null for ready, or the failure's code, or `timedOut`. */
    wait(deadlineAt: number, timedOut: string): Effect.Effect<string | null> {
      return Effect.callback<string | null>((done) => {
        if (outcome !== null) return done(Effect.succeed(outcome.code));
        resume = (code) => done(Effect.succeed(code));

        return Effect.sync(() => {
          resume = null;
        });
      }).pipe(untilDeadline(deadlineAt, () => Effect.succeed(timedOut)));
    },
  };
}
