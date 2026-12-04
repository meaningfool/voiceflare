export const applicationStartupBudgetMs = 30_000;

/** The closing's cap when a Run's input sets none (D5, #1227). */
export const defaultMaximumClosingDurationMs = 45_000;

/**
 * The time an application's settlement cutoff allows for the closing after the time limit: the
 * default closing cap, so a closing within its cap never makes a completed Response late (#1227).
 */
export const applicationRetainedOutputHeadroomMs = defaultMaximumClosingDurationMs;

export const runtimeFinalizationAllowanceMs = 10_000;
export const resultDeliveryGraceMs = 30_000;
