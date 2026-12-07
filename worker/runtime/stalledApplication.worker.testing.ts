// The application's side of Runtime's bounded calls on workerd (applicationCallbacks.platform.test.ts):
// every delivery method stalls, past each caller's bound, on its gate, which the test process
// holds, until the caller releases the calls once it stopped waiting. It counts the calls it was
// given.
import { WorkerEntrypoint } from "cloudflare:workers";

/** The gate a stalled call waits on, held by the test process. */
type ApplicationEnvironment = Readonly<{ GATE: Fetcher }>;

let calls = 0;

export default class StalledApplication extends WorkerEntrypoint<ApplicationEnvironment> {
  /** The calls the application was given so far. */
  calls() {
    return calls;
  }

  /** Releases every stalled call, and answers the calls given so far. */
  async release() {
    await this.env.GATE.fetch("https://gate.test/release");

    return calls;
  }

  /** One delivery method's call: counted, then held at the gate until the caller releases it. */
  async #stall() {
    calls += 1;
    await this.env.GATE.fetch("https://gate.test/stall");

    return { ok: true };
  }

  confirmRun() {
    return this.#stall();
  }

  reportReadiness() {
    return this.#stall();
  }

  recordTranscript() {
    return this.#stall();
  }

  completeRun() {
    return this.#stall();
  }
}
