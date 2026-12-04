/**
 * `tool_calls` (D25): the view offers the model tools, each with its name and its description,
 * which arrives through the design's input. An execution that offers it gives the model the
 * view's tools and reports each call with the output it belongs to; every call is answered with
 * a fixed output before the next reply (X4).
 *
 * Piece: capabilities
 * Implements: D25, D7, X4
 * Plan: ../../../docs/plans/runtime-target-design.md#capabilities-and-the-execution-contract
 */
import { Option, Schema } from "effect";
import type { Capability, FieldBag } from "./capability.ts";

export type ToolOffer = Readonly<{ name: string; description: string }>;

const toolOffer = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]*$/u)),
  description: Schema.String,
});

const tools = Schema.Array(toolOffer).check(
  Schema.makeFilter(
    (offers) =>
      new Set(offers.map((tool) => tool.name)).size === offers.length || "duplicate_tool_name",
  ),
);

export const toolCalls: Capability<"tool_calls", Readonly<{ tools: typeof tools }>, null> = {
  name: "tool_calls",
  version: "1",
  view: { tools },
  speak: null,
};

/** A view's tools, decoded as strictly as the check of every view (X10). */
const decodeTools = Schema.decodeUnknownOption(tools, { onExcessProperty: "error" });

/** The tools a view offers; none when it carries no valid tools field. */
export function toolsOf(view: FieldBag): readonly ToolOffer[] {
  return Option.getOrElse(decodeTools(view["tools"]), () => []);
}
