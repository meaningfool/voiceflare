// Vitest's global setup for the steady-state harness tests (stack/vitest.config.ts): it starts the
// stack once, on the shared stage, in Vitest's own process, before any of their files runs, gives
// them its URLs, and destroys it after the last. Their files then run alongside each other, on the
// same Workers, each on Runs of its own, by their run ids, and none starts a sidecar: the stage's
// Workers keep the local ports they took at the start, so no file's Worker takes a port another
// file's stopped one freed. The restart test, which stops its Workers, runs on a stage of its own
// once they are done (stack/restart.harness.test.ts).
//
// The harness's environment comes first (stack/harness.setup.ts): no credential, no provider key,
// the stand-ins and the harness's startup budget, and Lab without its page's built files.
import "./harness.setup.ts";
import * as Core from "@alchemy.run/test/Core";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import type { TestProject } from "vitest/node";
import Stack from "../alchemy.run.ts";
import { harnessOptions, sharedStage } from "./harness.ts";

const options = harnessOptions(sharedStage);

/** Starts the shared stage, provides its URLs, and answers its teardown. */
export default async function startSharedStage(project: TestProject) {
  // The sidecar that runs the stage's Workers, and the scope that keeps them running until the
  // teardown, as Alchemy's per-file harness keeps them (`Test.make`).
  const sidecar = Core.makeSidecarHandle(options);
  const scope = Scope.makeUnsafe("sequential");

  const stop = () =>
    Effect.runPromise(
      Scope.close(scope, Exit.void).pipe(Effect.andThen(sidecar?.close ?? Effect.void)),
    );

  try {
    const outputs = await Core.run(Core.deploy(options, Stack, { scope }), options, scope, sidecar);

    project.provide("sharedStageUrls", outputs);
  } catch (error) {
    await stop();
    throw error;
  }

  return async () => {
    try {
      await Core.run(Core.destroy(options, Stack, { scope }), options, scope, sidecar);
    } finally {
      await stop();
    }
  };
}
