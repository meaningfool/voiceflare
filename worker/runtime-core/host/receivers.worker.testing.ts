// The Runtime Worker of the receivers' composition (receivers.platform.test.ts): the full Runtime,
// with its host as the Run's controller, delivering to Lab, bound as its one application
// (`APPLICATION`), over Lab's RPC methods as a local Runtime does. OpenAI is the Realtime test driver and its fake side connection, whose provider
// end the test process takes over (`/provider/<run>`), and which counts the events the Runtime
// took in (`/taken-in/<run>`). A Run set to crash (`/crash/<run>`) loses its object after its
// result's write and before its send. Each result is reported to the test process before it goes
// out, and each hang-up as it happens, through `PROVIDER`.
import { Effect } from "effect";
import {
  ApplicationUnanswered,
  type ApplicationCallbacks,
} from "../../runtime/applicationCallbacks.ts";
import { providerSuccess } from "../../runtime/providerOutcomes.ts";
import { withApplicationCallbacks } from "../../runtime/testing/applicationCallbacks.ts";
import { PlatformHost } from "../../runtime/testing/platformHost.ts";
import {
  heldKeys,
  testRuntimeEntrypoint,
  type TestRuntimeEnvironment,
} from "../../runtime/testing/runtimeEntrypoint.ts";
import { fullRuntime } from "../../runtime.local.ts";
import type { ProviderWebSocket } from "../../providers/openaiRealtime/openaiRealtimeDriver.ts";
import { createFakeRealtimeSideConnection } from "../../providers/openaiRealtime/testing/fakeSideConnection.ts";
import { realtimeTestDriver } from "../../providers/openaiRealtime/testing/testDriver.ts";
import type { ApplicationMethods } from "../../shared/contracts/application.ts";
import type { RpcBinding } from "../../shared/contracts/rpcBinding.ts";
import { declareRuntime } from "./declaration.ts";
import { hostLayer } from "./hostLayer.ts";
import { hostedRealtimeOn } from "./executions/realtime.ts";
import type { HostEnvironment, HostState } from "./services.ts";
import { capturedWorkersLogs } from "./telemetrySink.testing.ts";

/**
 * The composition's environment: Runtime's, Lab's binding as its application, and the test
 * process's `PROVIDER`.
 */
type ReceiversEnvironment = TestRuntimeEnvironment &
  HostEnvironment &
  Readonly<{ APPLICATION: RpcBinding<ApplicationMethods>; PROVIDER: Fetcher }>;

/** What the Runtime took in from a Run's side connection, and whether it still reads it. */
type Reading = { takenIn: number; readonly open: () => boolean };

/** Each Run's provider end, by its object's name. */
const peers = new Map<string, WebSocket>();
/** Each Run's reading of its side connection, by its object's name. */
const readings = new Map<string, Reading>();
/** The Runs set to crash before their result's send. */
const crashes = new Set<string>();

/**
 * Runtime's end of the side connection, counting each OpenAI event the Runtime has taken in: its
 * listener returned, and the pass the event leads to ran within it, since the Runtime reads the
 * connection synchronously.
 */
function counted(name: string, native: ProviderWebSocket): ProviderWebSocket {
  const reading: Reading = { takenIn: 0, open: () => native.readyState === WebSocket.OPEN };
  readings.set(name, reading);

  return {
    get readyState() {
      return native.readyState;
    },
    accept: () => native.accept(),
    close: (code, reason) => native.close(code, reason),
    send: (data) => native.send(data),
    addEventListener: (type, listener) =>
      native.addEventListener(
        type,
        type === "message"
          ? (event) => {
              try {
                listener(event);
              } finally {
                reading.takenIn += 1;
              }
            }
          : listener,
      ),
  };
}

/** OpenAI for the Run `name`: the call created, its fake side connection, and its hang-up. */
const driverFor = (env: ReceiversEnvironment, name: string) =>
  realtimeTestDriver({
    createCall: async () =>
      providerSuccess({
        status: 201,
        answerSdp: "v=0\r\nanswer",
        responseContentType: "application/sdp",
        sessionLocation: `https://provider.test/rtc_${name}`,
        sessionId: `rtc_${name}`,
        upstreamRequestId: "req_call",
      }),
    connectSideband: async () => {
      const side = createFakeRealtimeSideConnection();
      peers.set(name, side.provider);

      return providerSuccess(counted(name, side.connection));
    },
    hangUp: async () => {
      await env.PROVIDER.fetch(`https://provider.test/hangup/${name}`);

      return providerSuccess({ status: 204, upstreamRequestId: "req_hangup" });
    },
  });

/**
 * Lab's callbacks, each result reported to the test process before it goes out; a Run set to
 * crash loses its object there, after the write and before the send.
 */
const reportingResults = (
  callbacks: ApplicationCallbacks,
  env: ReceiversEnvironment,
  ctx: DurableObjectState,
): ApplicationCallbacks => ({
  ...callbacks,
  completeRun: (result) =>
    Effect.flatMap(
      Effect.promise(() =>
        // An object the alarm wakes has no name: the result names its Run.
        env.PROVIDER.fetch(`https://provider.test/result/${result.runId}`, {
          method: "POST",
          body: JSON.stringify(result),
        }),
      ),
      () => {
        if (!crashes.delete(ctx.id.name ?? "")) return callbacks.completeRun(result);
        ctx.abort("crash_before_send");

        return Effect.fail(new ApplicationUnanswered({ cause: new Error("object lost") }));
      },
    ),
});

export class Controller extends PlatformHost<ReceiversEnvironment> {
  readonly #name: string;

  constructor(ctx: DurableObjectState, env: ReceiversEnvironment) {
    super(ctx, env);
    this.#name = ctx.id.name ?? "";
  }

  protected layer(state: HostState, bound: ReceiversEnvironment) {
    // Lab's deliveries over its RPC methods, as a local Runtime makes them.
    // The keys held as Runtime's Worker holds them, `Redacted`.
    const env = withApplicationCallbacks({ ...bound, ...heldKeys(bound) });
    const lab = env.APPLICATION_CALLBACKS;

    return hostLayer(
      state,
      lab === undefined
        ? env
        : { ...env, APPLICATION_CALLBACKS: reportingResults(lab, bound, this.ctx) },
      declareRuntime({
        "provider-led": [hostedRealtimeOn({ driver: driverFor(bound, this.ctx.id.name ?? "") })],
      }),
      // Production's log, kept out of the test run's own output.
      { diagnosticLog: capturedWorkersLogs().layer },
    );
  }

  override fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;

    if (path === "/provider")
      return Promise.resolve(
        new Response(null, { status: 101, webSocket: peers.get(this.#name) ?? null }),
      );

    if (path === "/crash") {
      crashes.add(this.#name);

      return Promise.resolve(Response.json({ ok: true }));
    }

    if (path === "/taken-in") {
      const reading = readings.get(this.#name);

      return Promise.resolve(
        Response.json({ takenIn: reading?.takenIn ?? 0, open: reading?.open() ?? false }),
      );
    }

    return super.fetch(request);
  }
}

/** The composition's probes, which reach a Run's object; any other request is Runtime's. */
function front(request: Request, env: ReceiversEnvironment) {
  const [, probe = "", name = ""] = new URL(request.url).pathname.split("/");

  return ["provider", "crash", "taken-in"].includes(probe)
    ? env.RUN_CONTROLLER.getByName(name).fetch(
        new Request(`https://controller.test/${probe}`, request),
      )
    : null;
}

export default testRuntimeEntrypoint(fullRuntime, front);
