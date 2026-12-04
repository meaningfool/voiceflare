import { describe, expect, it } from "@effect/vitest";
import { Clock, Duration, Effect, Exit, Fiber, Layer, Predicate, Stream } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { TestClock } from "effect/testing";
import { CascadeLanguageModel, type LanguageModelRequest } from "./adapters.ts";
import {
  cerebrasChatCompletionsProvider,
  cerebrasChatCompletionsRequestBody,
  cerebrasChatCompletionsUrl,
} from "./cerebrasChatCompletions.ts";
import {
  openAiResponsesProvider,
  openAiResponsesRequestBody,
  openAiResponsesUrl,
} from "./openaiResponses.ts";
import { providerHttpClientOver } from "../providerHttpClient.ts";

/**
 * Cascade's HTTP language models on Effect's HttpClient (#1379): what each request sends, and
 * when Cerebras asks a refused request again, against a client that answers in place of the
 * provider, on the test clock.
 */

const request: LanguageModelRequest = {
  history: [{ role: "participant", text: "It went well." }],
  instructions: { kind: "literal", text: "Say Welcome." },
  operationalInstructions: "",
  tools: [],
  toolChoice: null,
  maxOutputTokens: "inf",
  reasoning: null,
};

/**
 * One request the provider received: when, what, its abort signal, and whether every earlier
 * request had been aborted when it arrived.
 */
type Received = Readonly<{
  at: number;
  method: string;
  url: string;
  headers: Readonly<Record<string, string>>;
  body: string;
  signal: AbortSignal;
  earlierAborted: boolean;
}>;

/**
 * A client that answers the provider's `n`th request (from 1) with `answer(n)`, `latency` after
 * receiving it.
 */
function provider(answer: (n: number) => Response, latency: Duration.Input = 0) {
  const received: Received[] = [];

  const client = HttpClient.make((sent, url, signal) =>
    Effect.gen(function* () {
      received.push({
        at: yield* Clock.currentTimeMillis,
        method: sent.method,
        url: url.href,
        headers: sent.headers,
        body: Predicate.isTagged(sent.body, "Uint8Array")
          ? new TextDecoder().decode(sent.body.body)
          : "",
        signal,
        earlierAborted: received.every((earlier) => earlier.signal.aborted),
      });
      const n = received.length;
      yield* Effect.sleep(latency);

      return HttpClientResponse.fromWeb(sent, answer(n));
    }),
  );

  return { received, layer: Layer.succeed(HttpClient.HttpClient, client) };
}

/**
 * The names of the headers a request sends. Effect's fetch client drops the request's
 * `content-length`, and fetch sends its own for the body, as it did when the body was a string.
 */
const sentHeaderNames = (received: Received | undefined) =>
  Object.keys(received?.headers ?? {})
    .filter((name) => name !== "content-length")
    .sort();

const eventStream = (data: readonly string[]) =>
  new Response(data.map((line) => `data: ${line}\n\n`).join(""), {
    headers: { "Content-Type": "text/event-stream" },
  });

const chunk = { id: "c", object: "chat.completion.chunk", model: "qwen-3.8-27b" };

/** Cerebras's answer: "Hi", its finish with usage, and the end marker. */
const cerebrasAnswer = () =>
  eventStream([
    JSON.stringify({
      ...chunk,
      choices: [{ index: 0, delta: { role: "assistant", content: "Hi" } }],
    }),
    JSON.stringify({
      ...chunk,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 12, completion_tokens: 1 },
    }),
    "[DONE]",
  ]);

/** Cerebras's refusal for lack of capacity, which it asks to be sent again later. */
const queueExceeded = () =>
  new Response(
    JSON.stringify({
      message: "busy",
      type: "too_many_requests_error",
      param: "queue",
      code: "queue_exceeded",
    }),
    { status: 429 },
  );

/** Collects a Cerebras response for `request` from `client`, starting at time 0. */
function cerebrasResponse(client: ReturnType<typeof provider>) {
  return Effect.gen(function* () {
    const model = yield* CascadeLanguageModel;

    return yield* Effect.exit(Stream.runCollect(model.respond(request)));
  }).pipe(
    Effect.provide(
      cerebrasChatCompletionsProvider
        .adapter(
          { apiKey: "csk-test", transport: () => Promise.reject(new Error("unused")) },
          {
            provider: "cerebras",
            model: "qwen-3.8-27b",
          },
        )
        .pipe(Layer.provide(client.layer)),
    ),
  );
}

/**
 * Lets native work settle before the clock moves: a fake's promise, a body's read, and the fiber
 * each resumes. It waits 20 turns of the event loop, not a time, so a loaded machine gives that
 * work as many turns as an idle one.
 */
const settleNative = Effect.promise(
  () =>
    new Promise<void>((resolve) => {
      let turns = 20;
      const turn = () => (--turns === 0 ? resolve() : void setImmediate(turn));
      setImmediate(turn);
    }),
);

/**
 * Runs `effect` on the test clock, moving the clock on in `step` ms until it ends. Before each
 * step, the reads of a response's body, which settle on the platform's own time, finish.
 */
function onTestClock<A>(effect: Effect.Effect<A>, step = 100) {
  return Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(effect);

    while (fiber.pollUnsafe() === undefined) {
      yield* settleNative;
      yield* TestClock.adjust(step);
    }

    return yield* Fiber.join(fiber);
  });
}

describe("Cerebras Chat Completions over HttpClient", () => {
  it.effect(
    "posts the body and headers it always sent, and nothing else, then streams the answer",
    () =>
      Effect.gen(function* () {
        const cerebras = provider(cerebrasAnswer);

        const exit = yield* onTestClock(cerebrasResponse(cerebras));

        expect(cerebras.received).toMatchObject([
          {
            method: "POST",
            url: cerebrasChatCompletionsUrl,
            headers: {
              authorization: "Bearer csk-test",
              "content-type": "application/json",
              accept: "text/event-stream",
            },
            body: JSON.stringify(
              cerebrasChatCompletionsRequestBody("qwen-3.8-27b", "Say Welcome.", request),
            ),
          },
        ]);
        expect(sentHeaderNames(cerebras.received[0])).toEqual([
          "accept",
          "authorization",
          "content-type",
        ]);
        expect(Exit.isSuccess(exit) ? exit.value.map(({ kind }) => kind) : exit).toContain("text");
      }),
  );

  it.effect(
    "asks again after 500 ms, 1 s and 2 s while the queue refuses, aborting each refused request, and answers from the next",
    () =>
      Effect.gen(function* () {
        const cerebras = provider((n) => (n <= 3 ? queueExceeded() : cerebrasAnswer()));

        const exit = yield* onTestClock(cerebrasResponse(cerebras), 50);

        expect(cerebras.received.map(({ at }) => at)).toEqual([0, 500, 1_500, 3_500]);
        expect(cerebras.received.map(({ earlierAborted }) => earlierAborted)).toEqual([
          true,
          true,
          true,
          true,
        ]);
        expect(cerebras.received.map(({ signal }) => signal.aborted)).toEqual([
          true,
          true,
          true,
          true,
        ]);
        expect(Exit.isSuccess(exit)).toBe(true);
        const events = Exit.isSuccess(exit) ? exit.value : [];
        expect(events.filter(({ kind }) => kind === "retry")).toEqual([
          { kind: "retry", refusal: "queue_exceeded", attempt: 1, waitMs: 500 },
          { kind: "retry", refusal: "queue_exceeded", attempt: 2, waitMs: 1_000 },
          { kind: "retry", refusal: "queue_exceeded", attempt: 3, waitMs: 2_000 },
        ]);
        expect(events.map(({ kind }) => kind)).toContain("text");
      }),
  );

  it.effect("fails as the refusal after the fourth wait, having sent five requests", () =>
    Effect.gen(function* () {
      const cerebras = provider(queueExceeded);

      const exit = yield* onTestClock(cerebrasResponse(cerebras), 50);

      expect(cerebras.received.map(({ at }) => at)).toEqual([0, 500, 1_500, 3_500, 7_500]);
      expect(exit).toEqual(
        Exit.fail(
          expect.objectContaining({
            code: "cerebras_http_429",
            refusal: { reason: "queue_exceeded", attempts: 5 },
          }),
        ),
      );
    }),
  );

  it.effect("asks no refusal but the queue's again", () =>
    Effect.gen(function* () {
      const cerebras = provider(
        () =>
          new Response(JSON.stringify({ message: "m", code: "token_quota_exceeded" }), {
            status: 429,
          }),
      );

      const exit = yield* onTestClock(cerebrasResponse(cerebras));

      expect(cerebras.received).toHaveLength(1);
      expect(exit).toEqual(
        Exit.fail(
          expect.objectContaining({
            code: "cerebras_http_429",
            refusal: { reason: "token_quota_exceeded", attempts: 1 },
          }),
        ),
      );
    }),
  );

  it.effect(
    "fails as the refusal when the queue still refuses once the answer's time limit has passed",
    () =>
      Effect.gen(function* () {
        // Each refusal takes 2 s: the fifth request would be sent at 15.5 s, past the 15 s limit.
        const cerebras = provider(queueExceeded, "2 seconds");

        const exit = yield* onTestClock(cerebrasResponse(cerebras), 50);

        expect(cerebras.received.map(({ at }) => at)).toEqual([0, 2_500, 5_500, 9_500]);
        expect(exit).toEqual(
          Exit.fail(
            expect.objectContaining({
              code: "cerebras_http_429",
              refusal: { reason: "queue_exceeded", attempts: 4 },
            }),
          ),
        );
      }),
  );

  it.effect("fails a failed status at once, as that status", () =>
    Effect.gen(function* () {
      const cerebras = provider(() => new Response("upstream", { status: 503 }));

      const exit = yield* onTestClock(cerebrasResponse(cerebras));

      expect(cerebras.received).toHaveLength(1);
      expect(exit).toEqual(Exit.fail(expect.objectContaining({ code: "cerebras_http_503" })));
    }),
  );
});

describe("Cascade's HTTP client", () => {
  it.effect(
    "hands the platform's fetch the request's own headers and body, with no trace header",
    () =>
      Effect.gen(function* () {
        const sent: Readonly<Record<string, unknown>>[] = [];

        const fetched: typeof fetch = async (url, init) => {
          sent.push({
            url: new Request(url).url,
            method: init?.method,
            headers: Object.fromEntries(new Headers(init?.headers)),
            body: await new Response(init?.body).text(),
          });

          return cerebrasAnswer();
        };

        const exit = yield* onTestClock(
          cerebrasResponse({ received: [], layer: providerHttpClientOver(fetched) }),
        );

        expect(Exit.isSuccess(exit)).toBe(true);
        expect(sent).toEqual([
          {
            url: cerebrasChatCompletionsUrl,
            method: "POST",
            headers: {
              authorization: "Bearer csk-test",
              "content-type": "application/json",
              accept: "text/event-stream",
            },
            body: JSON.stringify(
              cerebrasChatCompletionsRequestBody("qwen-3.8-27b", "Say Welcome.", request),
            ),
          },
        ]);
      }),
  );
});

describe("OpenAI Responses over HttpClient", () => {
  const completed = JSON.stringify({
    type: "response.completed",
    response: {
      id: "r",
      model: "gpt-5.4-mini-2026-03-17",
      usage: { input_tokens: 120, output_tokens: 14, total_tokens: 134 },
    },
  });

  function openAiResponse(client: ReturnType<typeof provider>) {
    return Effect.gen(function* () {
      const model = yield* CascadeLanguageModel;

      return yield* Effect.exit(Stream.runCollect(model.respond(request)));
    }).pipe(
      Effect.provide(
        openAiResponsesProvider
          .adapter(
            { apiKey: "sk-test", transport: () => Promise.reject(new Error("unused")) },
            {
              provider: "openai",
              model: "gpt-5.4-mini-2026-03-17",
            },
          )
          .pipe(Layer.provide(client.layer)),
      ),
    );
  }

  it.effect(
    "posts the body and headers it always sent, and nothing else, then streams the answer",
    () =>
      Effect.gen(function* () {
        const openai = provider(() =>
          eventStream([
            JSON.stringify({ type: "response.output_text.delta", delta: "Hi", item_id: "m" }),
            completed,
          ]),
        );

        const exit = yield* onTestClock(openAiResponse(openai));

        expect(openai.received).toMatchObject([
          {
            method: "POST",
            url: openAiResponsesUrl,
            headers: {
              authorization: "Bearer sk-test",
              "content-type": "application/json",
              accept: "text/event-stream",
            },
            body: JSON.stringify(openAiResponsesRequestBody("gpt-5.4-mini-2026-03-17", request)),
          },
        ]);
        expect(sentHeaderNames(openai.received[0])).toEqual([
          "accept",
          "authorization",
          "content-type",
        ]);
        expect(openai.received[0]?.signal.aborted).toBe(true);
        expect(exit).toEqual(
          Exit.succeed([
            { kind: "text", text: "Hi" },
            { kind: "usage", model: "gpt-5.4-mini-2026-03-17", inputTokens: 120, outputTokens: 14 },
          ]),
        );
      }),
  );

  it.effect("fails a failed status, or a success without a body, as that status", () =>
    Effect.gen(function* () {
      for (const [answer, code] of [
        [new Response("no", { status: 401 }), "openai_http_401"],
        [new Response(null, { status: 200 }), "openai_http_200"],
      ] as const) {
        const exit = yield* onTestClock(openAiResponse(provider(() => answer)));

        expect(exit).toEqual(Exit.fail(expect.objectContaining({ code })));
      }
    }),
  );

  it.effect("fails a stream that closes before its terminal event", () =>
    Effect.gen(function* () {
      const exit = yield* onTestClock(
        openAiResponse(
          provider(() =>
            eventStream([
              JSON.stringify({ type: "response.output_text.delta", delta: "Hi", item_id: "m" }),
            ]),
          ),
        ),
      );

      expect(exit).toEqual(Exit.fail(expect.objectContaining({ code: "openai_stream_closed" })));
    }),
  );
});
