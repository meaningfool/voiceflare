// A restart of a local stage: every Worker stops while a Cascade Run is live and starts again from
// the state it kept, as under `alchemy dev` after Ctrl-C. The Run's media WebSocket, its
// providers' streams and its Durable Object die with the Workers; on waking, the Run is ended, as a
// restart always ends it (invariant 4 of docs/invariants.md), and its result reaches Lab. The
// stage is this file's own, and it runs once the shared stage's tests are done
// (stack/vitest.config.ts), so that no other Worker takes the ports its stopped Workers free. The
// host's platform tests check the same restart on every execution
// (worker/runtime-core/host/host.platform.test.ts).
import * as Core from "@alchemy.run/test/Core";
import { afterAll, expect, it } from "@effect/vitest";
import type { StackEffect } from "alchemy/Stack";
import * as Effect from "effect/Effect";
import Stack from "../alchemy.run.ts";
import {
  decodeUrls,
  goLiveOnCascade,
  harnessOptions,
  labRun,
  request,
  runState,
  until,
  type Urls,
} from "./harness.ts";

const options = harnessOptions("harness-restart");

/**
 * Runs `effect` in a sidecar of its own, the process that runs the stack's Workers locally, and
 * stops the sidecar, with every Worker in it, when `effect` ends.
 */
const inSidecar = <A, E>(effect: StackEffect<A, E>) =>
  Effect.suspend(() => {
    const sidecar = Core.makeSidecarHandle(options);

    return Effect.promise(() => Core.run(effect, options, undefined, sidecar)).pipe(
      Effect.ensuring(sidecar?.close ?? Effect.void),
    );
  });

/** Runs `body` against the stack's Workers, which stop when it ends. */
const whileRunning = <A>(body: (urls: Urls) => Effect.Effect<A>) =>
  inSidecar(
    Core.deploy(options, Stack).pipe(
      Effect.flatMap(decodeUrls),
      Effect.flatMap((urls) => body(urls)),
    ),
  );

afterAll(() => Effect.runPromise(Core.destroy(options, Stack).pipe(inSidecar)), 60_000);

it.live(
  "a Run live on Cascade at a restart is ended on waking, and its result is delivered to Lab",
  () =>
    Effect.gen(function* () {
      // Every Worker stops while the Run is live on the stand-in, within its presence grace:
      // nothing ends the Run before the stop.
      const before = yield* whileRunning((urls) =>
        Effect.map(goLiveOnCascade(urls), (run) => ({ urls, run })),
      );

      expect(before.run.phase).toBe("live");

      // Every Worker has stopped: the Run's Runtime no longer answers, its reads included.
      const stopped = yield* Effect.exit(
        request(`${before.urls.runtime}/_runtime/controllers/${before.run.runId}`),
      );

      expect(stopped._tag).toBe("Failure");

      const after = yield* whileRunning((urls) =>
        Effect.gen(function* () {
          const ended = yield* until(
            runState(urls.runtime, before.run.runId),
            (state) => state?.completion !== undefined,
          );

          const stored = yield* until(
            labRun(urls.lab, before.run.runId),
            (run) => run?.terminalResult !== undefined,
          );

          return { ended, stored };
        }),
      );

      expect(after.ended?.completion?.endReason).toBe("runtime_failed");
      expect(after.stored?.terminalResult?.outcome).toBe("interrupted");
    }),
  180_000,
);
