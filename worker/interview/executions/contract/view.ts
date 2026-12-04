/**
 * The view as an execution receives it: what the model should have now. Minimal by decision: the
 * step label, the instructions with notes folded in, and the tools the model is offered, each
 * with its name and its description, which arrives through the design's input (D7). No history
 * setting and no voice. The Run checks every view strictly before an execution sees it (X10).
 *
 * Piece: executions/contract
 * Implements: D7
 * Plan: ../../../../docs/plans/runtime-target-design.md#decisions
 */

export type ToolOffer = Readonly<{ name: string; description: string }>;

export type View = Readonly<{
  stepLabel: string;
  instructions: string;
  tools: readonly ToolOffer[];
}>;
