// A local stage's startup budget: the harness's reaches Lab's and Runtime's builds alike, and a
// stage whose caller sets none, as `pnpm dev`, the Lab smoke test and the live voice suite do,
// keeps the full 30 s, whatever the shell's environment holds. And its provider keys: those its
// caller passes, and a placeholder for each key of a stand-in it selects, never the shell's.
import { expect, test } from "vitest";
import {
  localStageEnvironment,
  runtimeDefines,
  runtimeSecretNames,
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

/** The provider keys an environment binds, by name. */
const providerKeys = (environment: Readonly<Record<string, string | undefined>>) =>
  Object.fromEntries(
    runtimeSecretNames.flatMap((name) =>
      environment[name] === undefined ? [] : [[name, environment[name]]],
    ),
  );

/** A shell that holds every provider key itself, none of which a stage may bind. */
const keyedShell = Object.fromEntries(runtimeSecretNames.map((name) => [name, `shell-${name}`]));

test("a stage on no stand-in binds only the keys its caller passes, and none of the shell's", () => {
  expect(
    providerKeys(localStageEnvironment(keyedShell, "/checkout", { realtimeStandIn: false })),
  ).toEqual({});
  expect(
    providerKeys(
      localStageEnvironment(keyedShell, "/checkout", {
        realtimeStandIn: false,
        secrets: { GEMINI_API_KEY: "<gemini key>", OPENAI_API_KEY: "" },
      }),
    ),
  ).toEqual({ GEMINI_API_KEY: "<gemini key>" });
});

test("a stage binds a placeholder for each key of the stand-ins it selects, and only theirs", () => {
  // The Lab smoke test's stage: Gemini Live alone, so Realtime and Cascade still lack their keys.
  const smoke = providerKeys(
    localStageEnvironment(keyedShell, "/checkout", {
      realtimeStandIn: false,
      geminiLiveStandIn: true,
      cascadeStandIn: false,
    }),
  );

  expect(Object.keys(smoke)).toEqual(["GEMINI_API_KEY"]);

  // The harness's stage: every key of the three executions.
  const harness = providerKeys(
    localStageEnvironment(keyedShell, "/checkout", {
      realtimeStandIn: true,
      geminiLiveStandIn: true,
      cascadeStandIn: true,
    }),
  );

  expect(Object.keys(harness).sort()).toEqual([...runtimeSecretNames].sort());

  // Each placeholder is held, as Runtime reads a key, and is none of the shell's keys.
  for (const value of [...Object.values(smoke), ...Object.values(harness)]) {
    expect(value).toMatch(/\S/);
    expect(Object.values(keyedShell)).not.toContain(value);
  }

  expect(
    Object.keys(providerKeys(localStageEnvironment({}, "/checkout", { realtimeStandIn: true }))),
  ).toEqual(["OPENAI_API_KEY"]);
  expect(
    Object.keys(
      providerKeys(
        localStageEnvironment({}, "/checkout", { realtimeStandIn: false, cascadeStandIn: true }),
      ),
    ).sort(),
  ).toEqual([
    "CEREBRAS_API_KEY",
    "GRADIUM_API_KEY",
    "OPENAI_API_KEY",
    "SONIOX_API_KEY",
    "TYPESAFE_API_KEY",
  ]);
});

test("a real key the caller passes stays as it is on a stand-in's stage", () => {
  const environment = localStageEnvironment({}, "/checkout", {
    realtimeStandIn: false,
    cascadeStandIn: true,
    secrets: { SONIOX_API_KEY: "<soniox key>", CEREBRAS_API_KEY: "" },
  });

  expect(environment.SONIOX_API_KEY).toBe("<soniox key>");
  // An empty key is none, so the placeholder stays bound in its place.
  expect(environment.CEREBRAS_API_KEY).toBe(environment.GRADIUM_API_KEY);
  expect(environment.CEREBRAS_API_KEY).toMatch(/\S/);
});

test("only a stage that starts Lab without its page's built files sets it, whatever the shell sets", () => {
  const settingIt = { [stageVariables.labWithoutPage]: "true", PATH: "/usr/bin" };

  expect(
    stageSettings(localStageEnvironment(settingIt, "/checkout", { realtimeStandIn: false })),
  ).toEqual({});
  expect(
    stageSettings(
      localStageEnvironment(settingIt, "/checkout", {
        realtimeStandIn: false,
        labWithoutPage: true,
      }),
    ),
  ).toEqual({ [stageVariables.labWithoutPage]: "true" });
});
