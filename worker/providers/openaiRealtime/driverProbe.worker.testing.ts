// OpenAI's Realtime driver on workerd, through its service, as the native HTTP tests reach it
// (openaiRealtimeDriver.platform.test.ts). Each request names one probe in its query:
//
// - `upgrade`: the side connection opened at that URL, then one message sent on it after its
//   acquisition returned; it answers the first thing the connection did then.
// - `default`: an operation (`create`, `hangup` or `sideband`) on the platform's own fetch, or on
//   an injected one when `transport` is `injected`.
// - otherwise, a call created, or hung up when `hangup` is `yes`, at `target` within `budget`
//   milliseconds, through a transport that counts its dispatches and keeps the signal it was
//   given.
import { Effect, Redacted } from "effect";
import { prepareRealtimeSettings } from "./preparedModelSession.ts";
import { realtimeRecommendedSettings } from "./settings.ts";
import type { RealtimeProviderDriver } from "./openaiRealtimeDriver.ts";
import type { ProviderSocketEvent } from "./testing/testDriver.ts";
import { preparedSession } from "./testing/preparedSession.ts";
import { openAiDriverOver } from "./testing/testDriver.ts";

const run = <A>(operation: Effect.Effect<A>) => Effect.runPromise(operation);

const session = preparedSession(
  "probe",
  { instructions: { kind: "literal", text: "probe" }, operationalInstructions: "", tools: [] },
  prepareRealtimeSettings({ ...realtimeRecommendedSettings, reasoningEffort: "none" }, "en"),
);

/** A call's creation within `budget` milliseconds, with the identities it reported. */
const createCall = (
  driver: RealtimeProviderDriver,
  budget: number,
  identities: string[],
  ctx: ExecutionContext,
) =>
  driver.createCall({
    apiKey: Redacted.make("probe"),
    sdp: "offer",
    session,
    deadlineAt: Date.now() + budget,
    onCallIdentified: (identity) => {
      identities.push(identity.sessionId);
    },
    retainCallIdentity: (task) => ctx.waitUntil(task),
  });

/** What the side connection did first once a message was sent on it. */
type Reply =
  | Readonly<{ kind: "message"; data: unknown }>
  | Readonly<{ kind: "close"; code: number | undefined }>
  | Readonly<{ kind: "error" }>
  | Readonly<{ kind: "send_failed"; message: string }>;

/** The side connection at `url`, used once its acquisition returned. */
async function upgrade(url: string): Promise<Response> {
  let acquisitionSignal: AbortSignal | undefined;

  const result = await run(
    openAiDriverOver((_input, init) => {
      acquisitionSignal = init?.signal ?? undefined;

      return fetch(url, init);
    }).connectSideband({
      apiKey: Redacted.make("probe"),
      callId: "rtc_upgrade",
      emit: () => undefined,
      retryDeadlineAt: Date.now() + 1000,
    }),
  );

  if (!result.ok) return Response.json({ result });
  const socket = result.value;

  // The connection's first answer to the message: the provider's reply, or its close or error.
  const reply = await new Promise<Reply>((resolve) => {
    socket.addEventListener("message", (event: ProviderSocketEvent) =>
      resolve({ kind: "message", data: event.data }),
    );
    socket.addEventListener("close", (event: ProviderSocketEvent) =>
      resolve({ kind: "close", code: event.code }),
    );
    socket.addEventListener("error", () => resolve({ kind: "error" }));

    try {
      socket.send("post-acquisition-probe");
    } catch (error) {
      resolve({ kind: "send_failed", message: error instanceof Error ? error.message : "" });
    }
  });

  const readyState = socket.readyState;
  socket.close(1000, "probe_completed");

  return Response.json({ reply, readyState, acquisitionAborted: acquisitionSignal?.aborted });
}

/** One operation on the platform's own fetch, or on an injected one. */
async function onDefaultTransport(
  operation: string | null,
  transport: string | null,
  ctx: ExecutionContext,
): Promise<Response> {
  try {
    const identities: string[] = [];
    const driver = openAiDriverOver(transport === "injected" ? fetch : undefined);

    if (operation === "hangup")
      return Response.json({
        result: await run(
          driver.hangUp({
            apiKey: Redacted.make("probe"),
            callId: "rtc_default",
            runId: "probe",
            timeoutMs: 1000,
          }),
        ),
        identities,
      });

    if (operation === "sideband")
      return Response.json({
        result: await run(
          driver.connectSideband({
            apiKey: Redacted.make("probe"),
            callId: `rtc_${String(transport)}`,
            emit: () => undefined,
            retryDeadlineAt: Date.now() + 1000,
          }),
        ),
        identities,
      });

    return Response.json({
      result: await run(createCall(driver, 1000, identities, ctx)),
      identities,
    });
  } catch (error) {
    return error instanceof Error
      ? Response.json({ errorName: error.name, errorMessage: error.message })
      : Response.json({ errorName: "unknown", errorMessage: String(error) });
  }
}

export default {
  async fetch(request, _env, ctx) {
    const params = new URL(request.url).searchParams;
    const upgradeAt = params.get("upgrade");

    if (upgradeAt !== null) return upgrade(upgradeAt);

    if (params.has("default"))
      return onDefaultTransport(params.get("default"), params.get("transport"), ctx);

    const target = params.get("target") ?? "";
    const budget = Number(params.get("budget"));
    let dispatched = 0;
    let signal: AbortSignal | undefined;
    const identities: string[] = [];

    const driver = openAiDriverOver((_input, init) => {
      dispatched += 1;
      signal = init?.signal ?? undefined;

      return fetch(target, init);
    });

    const result = await run(
      params.get("hangup") === "yes"
        ? driver.hangUp({
            apiKey: Redacted.make("probe"),
            callId: "rtc_native",
            runId: "probe",
            timeoutMs: budget,
          })
        : createCall(driver, budget, identities, ctx),
    );

    return Response.json({ result, dispatched, identities, aborted: signal?.aborted ?? false });
  },
} satisfies ExportedHandler;
