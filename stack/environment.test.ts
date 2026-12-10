// A local stage's startup budget: the harness's reaches Lab's and Runtime's builds alike, and a
// stage whose caller sets none, as `pnpm dev`, the Lab smoke test and the live voice suite do,
// keeps the full 30 s, whatever the shell's environment holds.
import { expect, test } from "vitest";
import {
  localStageEnvironment,
  runtimeDefines,
  stageVariables,
  startupBudgetDefines,
} from "./environment.ts";
import { harnessStartupBudgetMs } from "./harnessStartupBudget.ts";

/** A shell that sets every stage variable itself, a startup budget among them. */
const shell = {
  PATH: "/usr/bin",
  [stageVariables.realtimeStandIn]: "true",
  [stageVariables.geminiLiveStandIn]: "true",
  [stageVariables.startupBudgetMs]: "1",
};

/** The stage variables an environment sets, by name. */
const stageSettings = (environment: Readonly<Record<string, string | undefined>>) =>
  Object.fromEntries(
    Object.values(stageVariables).flatMap((name) =>
      environment[name] === undefined ? [] : [[name, environment[name]]],
    ),
  );

test("a stage whose caller sets no startup budget builds Lab and Runtime with none, whatever the shell sets", () => {
  const environment = localStageEnvironment(shell, "/checkout", { realtimeStandIn: false });

  expect(stageSettings(environment)).toEqual({});
  expect(startupBudgetDefines({})).toEqual({});
  expect(runtimeDefines({ realtimeStandIn: false })).toEqual({});
});

test("the harness's startup budget reaches Lab's and Runtime's builds alike", () => {
  const environment = localStageEnvironment(shell, "/checkout", {
    realtimeStandIn: true,
    geminiLiveStandIn: true,
    startupBudgetMs: harnessStartupBudgetMs,
  });

  expect(stageSettings(environment)).toEqual({
    [stageVariables.realtimeStandIn]: "true",
    [stageVariables.geminiLiveStandIn]: "true",
    [stageVariables.startupBudgetMs]: String(harnessStartupBudgetMs),
  });
  expect(startupBudgetDefines({ startupBudgetMs: harnessStartupBudgetMs })).toEqual({
    LOCAL_STARTUP_BUDGET_MS: String(harnessStartupBudgetMs),
  });
  expect(
    runtimeDefines({
      realtimeStandIn: true,
      geminiLiveStandIn: true,
      startupBudgetMs: harnessStartupBudgetMs,
    }),
  ).toEqual({
    LOCAL_STARTUP_BUDGET_MS: String(harnessStartupBudgetMs),
    LOCAL_REALTIME_STAND_IN: "true",
    LOCAL_GEMINI_LIVE_STAND_IN: "true",
  });
});
