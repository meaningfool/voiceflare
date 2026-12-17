// The variables that carry a local stage's configuration to the stack (stack/environment.ts sets
// them). A module of its own, with no import, so that a Worker's module can read its own
// configuration from it without loading Node's modules into its bundle.
export const stageVariables = {
  realtimeStandIn: "VOICEFLARE_REALTIME_STAND_IN",
  geminiLiveStandIn: "VOICEFLARE_GEMINI_LIVE_STAND_IN",
  cascadeStandIn: "VOICEFLARE_CASCADE_STAND_IN",
  gateNoTools: "VOICEFLARE_GATE_NO_TOOLS",
  labPort: "VOICEFLARE_LAB_PORT",
  labAllowedOrigin: "VOICEFLARE_LAB_ALLOWED_ORIGIN",
  startupBudgetMs: "VOICEFLARE_STARTUP_BUDGET_MS",
  labWithoutPage: "VOICEFLARE_LAB_WITHOUT_PAGE",
  /**
   * The jurisdiction of the standalone Runtime's Run controllers on a deploy's stage, which its
   * entry reads by this name (worker/runtime.ts); no local stage reads it.
   */
  runtimeJurisdiction: "VOICEFLARE_RUNTIME_JURISDICTION",
} as const;
