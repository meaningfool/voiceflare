/**
 * Test support: what a capability's conformance tests need from an execution (D25). Each
 * execution that offers a capability provides a harness that runs a test design on it, through
 * its own driver message sequences, and reports what the provider was asked for; each
 * capability's cases run against every such harness, in a group named
 * `D25 · <Execution> · <capability> · conformance`. Test designs take all wording from their
 * input; the inputs here are placeholders.
 *
 * Piece: capabilities (test support)
 * Implements: none
 * Plan: ../../../docs/plans/runtime-target-design.md#capabilities-and-the-execution-contract
 */
import { test } from "vitest";
import type { DesignInput } from "../catalog.ts";
import type { Design } from "../designs/api/design.ts";
import type { ToolCallDisposition } from "../record/record.ts";
import type { AnyCapability } from "./capability.ts";

/** One reply the model gave or was asked for: what it started from. */
export type ConformanceReply = Readonly<{
  instructions: string;
  tools: readonly string[];
  /** Earlier tool calls the provider still waited an answer for when this reply started. */
  unansweredCalls: number;
}>;

/** A Run of a test design on one execution. */
export interface ConformanceRun {
  /** The execution connects and browser audio is ready; the opening, if any, starts. */
  goLive(): void;
  /** Whatever the interviewer is saying plays out; then the participant speaks one turn. */
  participantTurn(text: string): void;
  /** The reply in progress calls a tool. */
  callTool(name: string): void;
  /** Every reply, in order. */
  replies(): readonly ConformanceReply[];
  /** The sentences spoken as written, in order. */
  sentences(): readonly string[];
  /** The tool calls the Record holds, with what became of them. */
  toolCalls(): readonly Readonly<{ name: string; disposition: ToolCallDisposition }>[];
}

export interface ConformanceHarness {
  run<State, Input, Caps extends readonly AnyCapability[], Timer>(
    design: Design<State, Input, Caps, Timer>,
    input: DesignInput,
  ): ConformanceRun;
}

export type ConformanceCase = Readonly<{
  name: string;
  check(harness: ConformanceHarness): void;
}>;

/**
 * Declares every case of a capability's conformance tests against one execution, as tests of the
 * enclosing `D25 · <Execution> · <capability> · conformance` group.
 */
export function runConformance(
  cases: readonly ConformanceCase[],
  harness: ConformanceHarness,
): void {
  for (const conformance of cases)
    test(conformance.name, () => {
      conformance.check(harness);
    });
}

/** The placeholder input of the conformance designs: steps, a tool description, a sentence. */
export type StepsInput = Readonly<{
  steps: readonly string[];
  toolDescription: string;
  sentence: string;
}>;

export const stepsInput = {
  steps: ["<step 1>", "<step 2>", "<step 3>"],
  toolDescription: "<tool>",
  sentence: "<sentence>",
};
