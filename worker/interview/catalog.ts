/**
 * The catalog: which design may run on which execution, found by the input contract the Lab or
 * Product sends. It is the only module that imports individual designs. Starting a Run through
 * it refuses an execution the design is not listed for, before the pairing checks capabilities
 * and the design's contract checks the input (D11).
 *
 * Piece: catalog
 * Implements: D11
 * Plan: ../../docs/plans/runtime-target-design.md#code-structure
 */
import type { Schema } from "effect";
import { goodbyeDesign } from "./designs/goodbye/design.ts";
import { originalDesign } from "./designs/original/design.ts";
import { questionsDesign } from "./designs/questions/design.ts";
import type { InterviewExecution } from "../shared/contracts/runtimeStart.ts";
import { strictProblems, type AnyCapability } from "./capabilities/capability.ts";
import type { Design } from "./designs/api/design.ts";
import type { Execution } from "./executions/contract/performer.ts";
import { startRun, type Started } from "./run/start.ts";

export type ExecutionName = "cascade" | "realtime";

/** A design's input as Start carries it: JSON, in package 7's Start contract. */
export type DesignInput = InterviewExecution["agentInput"];

export type CatalogEntry = Readonly<{
  contract: string;
  executions: readonly ExecutionName[];
  start<Raw, Command>(
    execution: Execution<Raw, Command>,
    input: DesignInput,
    now: number,
  ): Started<Raw, Command>;
}>;

function entry<State, Input, Caps extends readonly AnyCapability[], Timer>(
  design: Design<State, Input, Caps, Timer>,
  executions: readonly ExecutionName[],
): CatalogEntry {
  return {
    contract: design.input.version,
    executions,
    start: (execution, input, now) => startRun({ design, execution, input, now }),
  };
}

export const catalog: readonly CatalogEntry[] = [
  entry(originalDesign, ["cascade", "realtime"]),
  entry(goodbyeDesign, ["cascade", "realtime"]),
  entry(questionsDesign, ["cascade", "realtime"]),
];

/** The designs by input contract, for the check that starts nothing. */
const inputSchemas: ReadonlyMap<string, Schema.Decoder<unknown>> = new Map(
  [originalDesign, goodbyeDesign, questionsDesign].map((design) => [
    design.input.version,
    design.input.schema,
  ]),
);

/** Whether the catalog lists the design of this input contract on the execution. */
export function catalogLists(execution: string, contract: string): boolean {
  return catalog.some(
    (candidate) =>
      candidate.contract === contract && candidate.executions.some((name) => name === execution),
  );
}

/** A combination a Runtime offers: the design of an input contract, on an execution. */
export type Offer = Readonly<{ contract: string; execution: string }>;

/** Whether a Runtime with these offers serves the design of this input contract on the execution. */
export function catalogOffers(offers: readonly Offer[], execution: string, contract: string) {
  return (
    catalogLists(execution, contract) &&
    offers.some((offer) => offer.contract === contract && offer.execution === execution)
  );
}

/**
 * The catalog's check of an input before any Run, as Start checks it: the pairing the catalog
 * lists, then the design's strict contract (D11). It starts nothing.
 */
export function checkCatalogInput(
  execution: string,
  contract: string,
  input: DesignInput,
): "accepted" | "catalog" | "input" {
  if (!catalogLists(execution, contract)) return "catalog";

  const schema = inputSchemas.get(contract);

  return schema !== undefined && strictProblems(schema, input, "input").length === 0
    ? "accepted"
    : "input";
}

export type CatalogStart<Raw, Command> =
  | Started<Raw, Command>
  | Readonly<{ kind: "refused"; cause: "catalog"; contract: string }>;

/** Starts the design the input names on the execution, when the catalog pairs them. */
export function startFromCatalog<Raw, Command>(
  execution: Execution<Raw, Command>,
  contract: string,
  input: DesignInput,
  now: number,
): CatalogStart<Raw, Command> {
  const found = catalog.find(
    (candidate) =>
      candidate.contract === contract &&
      candidate.executions.some((name) => name === execution.name),
  );

  return found === undefined
    ? { kind: "refused", cause: "catalog", contract }
    : found.start(execution, input, now);
}
