// The startup budget stack/harness.setup.ts builds every harness stage's Lab and Runtime with
// (worker/shared/contracts/runtimeLifecyclePolicy.ts), in place of the full 30 s. A module with no
// import, so that the setup reads it before the stack's modules load.

/**
 * Several times the second or less a Start takes to go live on a harness stage, so that a Run
 * that does go live never meets it, and far below Runtime's 15 s browser-audio deadline, so that
 * Lab's startup deadline ends a Run that never goes live first.
 */
export const harnessStartupBudgetMs = 2_000;
