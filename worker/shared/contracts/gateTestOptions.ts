import { Schema } from "effect";

/**
 * The voice Gate's test option (#1059), which only a local build selects
 * (`runtimeLocalConfiguration.ts`): a deployed Runtime has none, and no interview input or Start
 * request names it.
 *
 * - `noTools`: the model receives no tools and no tool choice; its instructions are unchanged.
 */
export type GateTestOptions = Readonly<{ noTools: boolean }>;

/**
 * The record a Run keeps of the Gate options it applies, once, as it starts: the evidence a Gate
 * run checks before it plays an answer. A Run without it applied none.
 */
export const gateTestOptionsDiagnostics = Object.freeze({
  "gate.test_options": Schema.Struct({ noTools: Schema.Boolean }),
});

/** The record's payload for a Run's options. */
export function gateTestOptionsRecord(options: GateTestOptions) {
  return { noTools: options.noTools };
}
