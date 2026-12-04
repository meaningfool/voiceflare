// A restart of the local stage: every Worker stops while a Run is live and starts again from the
// state it kept, as under `alchemy dev` after Ctrl-C. The Run is ended on waking (D21) and its
// result reaches Lab.
import * as Core from "@alchemy.run/test/Core";
import { afterAll, expect, it } from "@effect/vitest";
import type { StackEffect } from "alchemy/Stack";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import Stack from "../alchemy.run.ts";
import {
  decodeUrls,
  goLive,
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
  "a Run live at a restart is ended on waking, and its result is delivered to Lab",
  () =>
    Effect.gen(function* () {
      // The page's media attachment stays open while every Worker stops, as a page's does under
      // `alchemy dev` after Ctrl-C. Closed first, it would let Runtime end the Run before the stop,
      // leaving its result only the rest of D27's 30 s delivery limit across the restart (#1369).
      const attachment = yield* Scope.make();

      const before = yield* whileRunning((urls) =>
        Effect.map(goLive(urls), (run) => ({ urls, run })).pipe(Scope.provide(attachment)),
      ).pipe(Effect.ensuring(Scope.close(attachment, Exit.void)));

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
