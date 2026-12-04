// The variables that carry a local stage's configuration to the stack (stack/environment.ts sets
// them). A module of its own, with no import, so that a Worker's module can read its own
// configuration from it without loading Node's modules into its bundle.
export const stageVariables = {
  realtimeStandIn: "VOICEFLARE_REALTIME_STAND_IN",
  gateNoTools: "VOICEFLARE_GATE_NO_TOOLS",
  gateSuppliedNextQuestion: "VOICEFLARE_GATE_SUPPLIED_NEXT_QUESTION",
  labPort: "VOICEFLARE_LAB_PORT",
} as const;
