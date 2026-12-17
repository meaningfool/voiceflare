/**
 * Who closes the socket of a Gemini Live upgrade when the opening is interrupted as its reply
 * arrives: the connection, unless it handed the session to its owner. The socket is in memory, so
 * that an interruption can fall at each step of the arrival, which workerd's own timing hides; the
 * same connection runs on workerd in `connection.platform.test.ts`.
 */
import { Effect, Exit, Fiber, Redacted } from "effect";
import { describe, expect, it } from "vitest";
import { geminiLiveConnector, GeminiLiveConnector } from "./connection.ts";

/** An upgraded socket in memory, and how often and why it was closed. */
function upgradedSocket(accept: () => void = () => undefined) {
  const closes: (readonly [code: number | undefined, reason: string | undefined])[] = [];

  return {
    closes,
    socket: {
      readyState: 1,
      binaryType: "blob",
      accept,
      send: () => undefined,
      close: (code?: number, reason?: string) => closes.push([code, reason]),
      addEventListener: () => undefined,
    },
  };
}

/** The upgrade reply that carries the socket, as workerd's `fetch` answers it. */
function replyWith({ socket }: ReturnType<typeof upgradedSocket>): Response {
  const reply = new Response(null);
  Object.defineProperty(reply, "webSocket", { value: socket });

  return reply;
}

/** Opens a session over `transport`, and starts it. */
const open = (transport: typeof fetch) =>
  Effect.runFork(
    Effect.flatMap(Effect.service(GeminiLiveConnector), (gemini) =>
      gemini.open({
        apiKey: Redacted.make("test-key"),
        deadlineAt: Date.now() + 5_000,
        listener: { frame: () => undefined, lost: () => undefined },
      }),
    ).pipe(Effect.provide(geminiLiveConnector(transport))),
  );

/** Runs `then` after `steps` turns of the microtask queue, at once for none. */
const afterSteps = (steps: number, then: () => void): void =>
  steps === 0 ? then() : queueMicrotask(() => afterSteps(steps - 1, then));

/** Interrupts an opening `steps` microtasks after its upgrade was answered: how it ended. */
async function interruptedAfter(steps: number) {
  const upgraded = upgradedSocket();
  let arrive: (reply: Response) => void = () => undefined;
  const opening = open(() => new Promise<Response>((resolve) => (arrive = resolve)));

  arrive(replyWith(upgraded));
  afterSteps(steps, () => opening.interruptUnsafe());
  const exit = await Effect.runPromise(Fiber.await(opening));

  return { handedOver: Exit.isSuccess(exit) && exit.value.ok, closes: upgraded.closes };
}

describe("The socket of a Gemini Live upgrade", () => {
  it("is closed once when an interruption falls anywhere in its arrival, and never once handed over", async () => {
    const endings = await Promise.all(
      Array.from({ length: 12 }, (_, steps) => interruptedAfter(steps)),
    );

    expect(endings.map(({ closes }) => closes)).toEqual(
      endings.map(({ handedOver }) => (handedOver ? [] : [[1000, "opening_ended"]])),
    );
    // The interruptions fell on both sides of the hand-over.
    expect(new Set(endings.map(({ handedOver }) => handedOver))).toEqual(new Set([false, true]));
  });

  it("is closed when it cannot be accepted", async () => {
    const upgraded = upgradedSocket(() => {
      throw new Error("the socket is gone");
    });

    const exit = await Effect.runPromise(Fiber.await(open(async () => replyWith(upgraded))));

    expect(Exit.isFailure(exit)).toBe(true);
    expect(upgraded.closes).toEqual([[1000, "opening_ended"]]);
  });
});
