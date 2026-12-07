/**
 * A build constant, not a Worker setting: only a harness stage's build defines it, for both Lab and
 * Runtime (`alchemy.run.ts`, from `stack/environment.ts`), so no deployed variable, secret or
 * dashboard setting can shorten a Run's startup. `pnpm dev`, the Lab smoke test and the live voice
 * suite never define it.
 */
declare const LOCAL_STARTUP_BUDGET_MS: number | undefined;

/**
 * How long a Run has to go live, counted from its start, alike in Lab's startup deadline and in
 * Runtime's starting deadline: 30 s, unless a harness stage's build shortens it so that its
 * startup-deadline test does not wait 30 s.
 */
export const applicationStartupBudgetMs =
  typeof LOCAL_STARTUP_BUDGET_MS === "number" ? LOCAL_STARTUP_BUDGET_MS : 30_000;

/** The closing's cap when a Run's input sets none (D5, #1227). */
export const defaultMaximumClosingDurationMs = 45_000;

/**
 * The time an application's settlement cutoff allows for the closing after the time limit: the
 * default closing cap, so a closing within its cap never makes a completed Response late (#1227).
 */
export const applicationRetainedOutputHeadroomMs = defaultMaximumClosingDurationMs;

export const runtimeFinalizationAllowanceMs = 10_000;
export const resultDeliveryGraceMs = 30_000;
