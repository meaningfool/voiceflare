/**
 * The host in a plain Durable Object class, for the test compositions that host it outside
 * the stack: a test subclass names the Layer it hosts (`hostLayer`, some Layers replaced). It opens
 * the host as Runtime's Effect Durable Object does (`worker/runtimeHost.ts`): inside the
 * constructor's concurrency gate, before any call or alarm reaches it. It serves the Run
 * controller's typed RPC methods, each answered as Alchemy's Durable Object bridge answers it
 * (`overTheBridge`); `fetch`, the browser's media attachment alone; and the native alarm.
 */
import { DurableObject } from "cloudflare:workers";
import { Effect, type Layer } from "effect";
import { openHost, type OpenHost } from "../../runtime-core/host/hostLayer.ts";
import type { RunControllerMethods } from "../../runtime-core/host/operations.ts";
import type { HostRun } from "../../runtime-core/host/hostRun.ts";
import type { HostEnvironment } from "../../runtime-core/host/services.ts";
import { overTheBridge } from "./rpcBridge.ts";

type Methods = RunControllerMethods;

export abstract class InterviewHost extends DurableObject<HostEnvironment> {
  #host: OpenHost | undefined;

  constructor(ctx: DurableObjectState, env: HostEnvironment) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      this.#host = await Effect.runPromise(openHost(this.layer(ctx, env)));
    });
  }

  /** The host's Layer, made with `hostLayer`. */
  protected abstract layer(ctx: DurableObjectState, env: HostEnvironment): Layer.Layer<HostRun>;

  #methods(): Methods {
    if (this.#host === undefined) throw new Error("The interview host is not open");

    return this.#host.methods;
  }

  startRun(...input: Parameters<Methods["startRun"]>) {
    return overTheBridge(this.#methods().startRun(...input));
  }

  continueConnection(...input: Parameters<Methods["continueConnection"]>) {
    return overTheBridge(this.#methods().continueConnection(...input));
  }

  stopRun(...input: Parameters<Methods["stopRun"]>) {
    return overTheBridge(this.#methods().stopRun(...input));
  }

  reportPresence(...input: Parameters<Methods["reportPresence"]>) {
    return overTheBridge(this.#methods().reportPresence(...input));
  }

  reportMediaReady(...input: Parameters<Methods["reportMediaReady"]>) {
    return overTheBridge(this.#methods().reportMediaReady(...input));
  }

  stopFailedStart(...input: Parameters<Methods["stopFailedStart"]>) {
    return overTheBridge(this.#methods().stopFailedStart(...input));
  }

  resolveStartAcceptance(...input: Parameters<Methods["resolveStartAcceptance"]>) {
    return overTheBridge(this.#methods().resolveStartAcceptance(...input));
  }

  openRunEvents(...input: Parameters<Methods["openRunEvents"]>) {
    return overTheBridge(this.#methods().openRunEvents(...input));
  }

  readState(...input: Parameters<Methods["readState"]>) {
    return overTheBridge(this.#methods().readState(...input));
  }

  readDiagnostics(...input: Parameters<Methods["readDiagnostics"]>) {
    return overTheBridge(this.#methods().readDiagnostics(...input));
  }

  override fetch(request: Request): Promise<Response> {
    if (this.#host === undefined) throw new Error("The interview host is not open");

    return Effect.runPromise(this.#host.attach(request));
  }

  override alarm(): Promise<void> {
    if (this.#host === undefined) throw new Error("The interview host is not open");

    return Effect.runPromise(this.#host.wake);
  }
}
