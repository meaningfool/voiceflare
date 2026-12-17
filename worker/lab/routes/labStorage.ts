// Lab's own records under `/_api` (#1328, #1376): its prompt library and its Runs, each endpoint of
// the API's `storage` group answered from Lab's database, which every one needs first. The API
// decodes each body (worker/lab/labRequests.ts); each route answers as Lab always answered it.
import * as Effect from "effect/Effect";

import { promptLibrarySeed } from "../../../src/apps/lab/content/promptLibrary.ts";
import { redactSecrets, safeString } from "../../shared/http.ts";
import {
  labContent,
  labJson,
  labStatements,
  refused,
  refusingFailure,
  type LabStatementsRunner,
} from "../labAnswers.ts";
import {
  getLabRun,
  getLabStartRequest,
  listLabRuns,
  recordLabRunSetupFailureEnd,
} from "../persistence/labD1.ts";
import {
  createLabPrompt,
  fillEmptyLabPromptLibrary,
  listLabPrompts,
  updateLabPrompt,
} from "../persistence/labPromptsD1.ts";
import type { LabEnvironmentCapabilities } from "../types.ts";

/** Lab's answer to a path under `/_api` that no record route names. */
export const labStorageNotFound = refused(404, { error: "not_found" });

/**
 * A Run named in the path, trimmed, or Lab's refusal of a name that holds only spaces. An empty
 * segment names no Run: its path is another route's, which the caller answers.
 */
export const storedRunId = (param: string) => {
  const runId = safeString(param, "");

  return runId.length === 0
    ? Effect.fail(refused(400, { error: "missing_run_id" }))
    : Effect.succeed(runId);
};

/** The library's prompts, filled with Lab's seed when it holds none. */
export const listPrompts = (env: LabEnvironmentCapabilities) =>
  Effect.gen(function* () {
    const statements = yield* labStatements(env);
    const unavailable = refusingFailure(refused(500, { error: "lab_prompts_unavailable" }));
    const prompts = yield* unavailable(statements(listLabPrompts()));

    if (prompts.length > 0) return yield* labContent(env, prompts);
    yield* unavailable(statements(fillEmptyLabPromptLibrary(promptLibrarySeed)));

    return yield* labContent(env, yield* unavailable(statements(listLabPrompts())));
  });

/** A new prompt, named by a trimmed name of at most 120 characters that names no folder. */
export const createPrompt = (
  env: LabEnvironmentCapabilities,
  input: Readonly<{ name: string; content: string }>,
) =>
  Effect.gen(function* () {
    const statements = yield* labStatements(env);
    const name = input.name.trim();

    if (name.length === 0 || name.length > 120 || name.includes("/") || name.includes("\\"))
      return yield* refused(400, { error: "invalid_lab_prompt_name" });

    const prompt = yield* refusingFailure(refused(500, { error: "lab_prompt_save_failed" }))(
      statements(createLabPrompt(name, input.content)),
    );

    return prompt === null
      ? yield* refused(409, { error: "lab_prompt_name_taken" })
      : yield* labContent(env, prompt, 201);
  });

/** A prompt's new content. A path without the prompt's ID names no route. */
export const updatePrompt = (env: LabEnvironmentCapabilities, promptId: string, content: string) =>
  Effect.gen(function* () {
    const statements = yield* labStatements(env);

    if (promptId === "") return yield* labStorageNotFound;

    const prompt = yield* refusingFailure(refused(500, { error: "lab_prompt_save_failed" }))(
      statements(updateLabPrompt(promptId, content)),
    );

    return prompt === null
      ? yield* refused(404, { error: "lab_prompt_not_found" })
      : yield* labContent(env, prompt);
  });

const runs = (env: LabEnvironmentCapabilities, statements: LabStatementsRunner) =>
  Effect.flatMap(Effect.orDie(statements(listLabRuns())), (listed) => labJson(env, listed));

/** Lab's stored Runs. */
export const listRuns = (env: LabEnvironmentCapabilities) =>
  Effect.flatMap(labStatements(env), (statements) => runs(env, statements));

const run = (env: LabEnvironmentCapabilities, statements: LabStatementsRunner, param: string) =>
  Effect.gen(function* () {
    const runId = yield* storedRunId(param);
    const stored = yield* Effect.orDie(statements(getLabRun(runId)));

    return stored === null
      ? yield* refused(404, { error: "lab_run_not_found" })
      : yield* labContent(
          env,
          // The transcript is what was said; the rest of the Run's record is redacted.
          Object.assign({}, redactSecrets(stored), { transcript: stored.transcript }),
        );
  });

/** A stored Run. `/_api/runs/`, whose Run is empty, lists Lab's Runs. */
export const getRun = (env: LabEnvironmentCapabilities, param: string) =>
  Effect.flatMap(labStatements(env), (statements) =>
    param === "" ? runs(env, statements) : run(env, statements, param),
  );

/** The Start a retried Run's start keeps. `/_api/runs//start-request` names the Run `start-request`. */
export const getStartRequest = (env: LabEnvironmentCapabilities, param: string) =>
  Effect.gen(function* () {
    const statements = yield* labStatements(env);

    if (param === "") return yield* run(env, statements, "start-request");
    const runId = yield* storedRunId(param);

    const startRequest = yield* refusingFailure(
      refused(500, { error: "lab_start_request_unavailable" }),
    )(statements(getLabStartRequest(runId)));

    return startRequest === null
      ? yield* refused(404, { error: "lab_start_request_not_found" })
      : yield* labContent(env, startRequest);
  });

/** A Run that ended before it started, at `endedAt`. A path without the Run names no route. */
export const recordSetupFailure = (
  env: LabEnvironmentCapabilities,
  param: string,
  endedAt: number,
) =>
  Effect.gen(function* () {
    const statements = yield* labStatements(env);

    if (param === "") return yield* labStorageNotFound;

    const runId = yield* storedRunId(param);

    const updated = yield* Effect.orDie(
      statements(recordLabRunSetupFailureEnd({ runId, endedAt })),
    );

    return updated
      ? yield* labJson(env, { ok: true })
      : yield* refused(404, { error: "lab_run_not_found" });
  });
