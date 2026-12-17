/**
 * The catalog: which design may run on which execution, found by the input contract the Lab or
 * an application sends; it lists one design, provider-led, on Realtime, Gemini Live and Cascade. It is the only module
 * that imports individual designs. Starting a Run through it refuses an execution the design is
 * not listed for, before the design's contract checks the input.
 *
 * Piece: catalog
 * Implements: none
 */
import type { Schema } from "effect";
import { providerLedDesign } from "./designs/providerLed/design.ts";
import type { RuntimeStartExecution } from "../shared/contracts/runtimeStart.ts";
import type { Design } from "./designs/api/design.ts";
import { strictProblems } from "./designs/api/strict.ts";
import type { Execution } from "./executions/contract/performer.ts";
import { startRun, type Started } from "./run/start.ts";

/** A design's input as Start carries it: JSON, in the Start contract. */
export type DesignInput = RuntimeStartExecution["agentInput"];

type CatalogEntry = Readonly<{
  contract: string;
  /** The executions the design runs on, each by the name its execution carries (`Execution`). */
  executions: readonly string[];
  start<Raw, Command>(
    execution: Execution<Raw, Command>,
    input: DesignInput,
    silenceLimitMs: number | null,
    now: number,
  ): Started<Raw, Command>;
}>;

function entry<State, Input, Timer>(
  design: Design<State, Input, Timer>,
  executions: readonly string[],
): CatalogEntry {
  return {
    contract: design.input.version,
    executions,
    start: (execution, input, silenceLimitMs, now) =>
      startRun({ design, execution, input, silenceLimitMs, now }),
  };
}

/**
 * Each design with the executions it runs on: the executions the catalog knows are those its
 * entries name, and a new execution is listed here, by name, beside the designs it runs.
 */
const catalog: readonly CatalogEntry[] = [
  entry(providerLedDesign, ["realtime", "gemini-live", "cascade"]),
];

/** The designs by input contract, for the check that starts nothing. */
const inputSchemas: ReadonlyMap<string, Schema.Decoder<unknown>> = new Map(
  [providerLedDesign].map((design) => [design.input.version, design.input.schema]),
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
 * lists, then the design's strict contract. It starts nothing.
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
  silenceLimitMs: number | null,
  now: number,
): CatalogStart<Raw, Command> {
  const found = catalog.find(
    (candidate) =>
      candidate.contract === contract &&
      candidate.executions.some((name) => name === execution.name),
  );

  return found === undefined
    ? { kind: "refused", cause: "catalog", contract }
    : found.start(execution, input, silenceLimitMs, now);
}
