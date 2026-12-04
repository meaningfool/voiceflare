import assert from "node:assert/strict";
import { Result, Schema } from "effect";
import { test } from "vitest";
import { providerLedInputSchema } from "../../shared/contracts/providerLedInput.ts";
import {
  retiredInputs,
  sampleFarewell,
  withFarewell,
  withoutFarewell,
} from "./api/inputSamples.testing.ts";
import { startFromCatalog, type DesignInput } from "../catalog.ts";
import { defaultRealtime } from "../executions/realtime/performer.ts";
import { fakeExecution } from "../executions/contract/fakeExecution.testing.ts";
import type { DesignEvent } from "./api/design.ts";
import { designHarness } from "./api/harness.testing.ts";
import { strictProblems } from "./api/strict.ts";
import { providerLedDesign } from "./providerLed/design.ts";

type Json = DesignInput;

/** A copy of a JSON object with the value at a key set, or removed when the value is absent. */
function edited(value: Json, key: string, replacement?: Json): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`no object for ${key}`);
  const others = Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));

  return replacement === undefined ? others : { ...others, [key]: replacement };
}

function accepted(input: Json): boolean {
  return strictProblems(providerLedDesign.input.schema, input, "input").length === 0;
}

/** Inputs of `provider-led-input/v1` and their expected acceptance, valid ones first. */
const contractCases: readonly (readonly [string, Json, boolean])[] = [
  ["without a farewell", withoutFarewell, true],
  ["with a farewell", withFarewell, true],
  ["with a closing cap", edited(withoutFarewell, "maximumClosingDurationMs", 12_000), true],
  ["an excess property", edited(withoutFarewell, "extra", "<extra>"), false],
  [
    "Original's retired contract name",
    edited(withoutFarewell, "contract", "original-interview-input/v1"),
    false,
  ],
  [
    "Goodbye's retired contract name",
    edited(withoutFarewell, "contract", "goodbye-interview-input/v1"),
    false,
  ],
  ["no instructions", edited(withoutFarewell, "instructions"), false],
  ["blank instructions", edited(withoutFarewell, "instructions", "   "), false],
  [
    "instructions as a literal wrapper",
    edited(withoutFarewell, "instructions", { kind: "literal", text: "Sample instructions." }),
    false,
  ],
  ["no finish tool description", edited(withoutFarewell, "finishToolDescription"), false],
  ["a blank finish tool description", edited(withoutFarewell, "finishToolDescription", ""), false],
  ["no duration", edited(withoutFarewell, "durationMs"), false],
  ["a zero duration", edited(withoutFarewell, "durationMs", 0), false],
  ["a fractional duration", edited(withoutFarewell, "durationMs", 1.5), false],
  ["an unsafe duration", edited(withoutFarewell, "durationMs", Number.MAX_SAFE_INTEGER + 2), false],
  ["a blank farewell", edited(withoutFarewell, "farewell", "  "), false],
  ["a null farewell", edited(withoutFarewell, "farewell", null), false],
  ["a zero closing cap", edited(withoutFarewell, "maximumClosingDurationMs", 0), false],
  ["a negative closing cap", edited(withoutFarewell, "maximumClosingDurationMs", -1), false],
  ["a fractional closing cap", edited(withoutFarewell, "maximumClosingDurationMs", 1.5), false],
  ["a closing cap as text", edited(withoutFarewell, "maximumClosingDurationMs", "12000"), false],
  ...Object.entries(retiredInputs).map(
    ([contract, input]) => [`the retired ${contract} input`, input, false] as const,
  ),
  ["no object", null, false],
];

test("D11 · provider-led's input contract is strict: optional farewell and closing cap, no excess property, no retired contract", () => {
  assert.deepEqual(
    Object.fromEntries(contractCases.map(([name, input]) => [name, accepted(input)])),
    Object.fromEntries(contractCases.map(([name, , expected]) => [name, expected])),
  );
});

test("D11 · the application's copy of the contract accepts exactly what the design accepts", () => {
  const decode = Schema.decodeUnknownResult(providerLedInputSchema, {
    onExcessProperty: "error",
  });

  assert.deepEqual(
    contractCases.map(([, input]) => Result.isSuccess(decode(input))),
    contractCases.map(([, , expected]) => expected),
  );
});

function toolCall(name: string): DesignEvent {
  return { source: "driver", kind: "tool_call", callId: "call", name, outputId: "out", step: "" };
}

const timeLimit: DesignEvent = { source: "clock", kind: "time_limit" };

const noFarewell = { kind: "close", farewell: { kind: "none" } };
const farewell = { kind: "close", farewell: { kind: "sentence", text: sampleFarewell } };

function requestOf(input: Json, event: DesignEvent) {
  const { proposal } = designHarness(providerLedDesign, input).on(event);

  return proposal.kind === "request" ? proposal.request : proposal;
}

test("D5 · finish closes with no farewell when the input sets none, and with its farewell when it does", () => {
  assert.deepEqual(
    [requestOf(withoutFarewell, toolCall("finish")), requestOf(withFarewell, toolCall("finish"))],
    [noFarewell, farewell],
  );
});

test("D6 · the time limit closes with no farewell when the input sets none, and with its farewell when it does", () => {
  assert.deepEqual(
    [requestOf(withoutFarewell, timeLimit), requestOf(withFarewell, timeLimit)],
    [noFarewell, farewell],
  );
});

test("D5 · only finish closes: the retired finish_interview and other tools change nothing", () => {
  assert.deepEqual(
    [requestOf(withFarewell, toolCall("finish_interview")), requestOf(withFarewell, toolCall("x"))],
    [
      { kind: "moves", moves: [] },
      { kind: "moves", moves: [] },
    ],
  );
});

test("D11 · the time limit is the input's duration, and the closing allowance its cap, 45 s when it sets none", () => {
  const decode = Schema.decodeUnknownSync(providerLedDesign.input.schema);
  const { timeLimitMs, closingAllowanceMs } = providerLedDesign.declarations;
  const plain = decode(withoutFarewell);
  const capped = decode(edited(withFarewell, "maximumClosingDurationMs", 12_000));

  assert.deepEqual(
    [timeLimitMs(plain), closingAllowanceMs(plain), closingAllowanceMs(capped)],
    [60_000, 45_000, 12_000],
  );
});

test("D11 · the catalog starts provider-led by its input's contract, only on an execution it lists", () => {
  const onListed = startFromCatalog(defaultRealtime, "provider-led-input/v1", withFarewell, 0);
  const onUnlisted = startFromCatalog(fakeExecution, "provider-led-input/v1", withFarewell, 0);

  assert.equal(onListed.kind, "started");
  assert.deepEqual(onUnlisted, {
    kind: "refused",
    cause: "catalog",
    contract: "provider-led-input/v1",
  });
});

test("the catalog holds provider-led only: the retired Original, Goodbye and Questions contracts are refused", () => {
  const retired = [
    "original-interview-input/v1",
    "goodbye-interview-input/v1",
    "questions-interview-input/v1",
  ];

  assert.deepEqual(
    retired.map((contract) =>
      startFromCatalog(defaultRealtime, contract, edited(withoutFarewell, "contract", contract), 0),
    ),
    retired.map((contract) => ({ kind: "refused", cause: "catalog", contract })),
  );
});
