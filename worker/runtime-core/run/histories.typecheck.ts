/**
 * Compile-time cases for the generated histories' coverage table: typechecking the tests fails if
 * a table that leaves out a message type an execution's drivers deliver, Realtime's, Gemini
 * Live's or Cascade's, or names one they do not, becomes expressible. Each case is labelled with the identifier it proves.
 *
 * Piece: run (type cases)
 * Implements: none
 */
import type { CascadeCoverage } from "./histories/cascade.testing.ts";
import type { GeminiCoverage } from "./histories/geminiLive.testing.ts";
import type { RealtimeCoverage } from "./histories/realtime.testing.ts";

declare const withoutSideError: Omit<RealtimeCoverage, "side.error">;
declare const table: RealtimeCoverage;

// Invariant 8 · a message type the table leaves out, as a new one added to RealtimeRaw, is no table
export const missingType = (): RealtimeCoverage =>
  // @ts-expect-error The table has an entry for every type: side.error has none.
  withoutSideError;

// Invariant 8 · the table names no type the Realtime drivers do not deliver
export const unknownType: RealtimeCoverage = {
  ...table,
  // @ts-expect-error No Realtime driver delivers a no.such.message.
  "no.such.message": { fedBy: "nothing" },
};

// Invariant 8 · an entry says what feeds its type, or why nothing does
export const unexplained: RealtimeCoverage = {
  ...table,
  // @ts-expect-error An entry is either fed by something or out of scope for a reason.
  "side.error": {},
};

declare const withoutAnswered: Omit<GeminiCoverage, "ending.answered">;
declare const geminiTable: GeminiCoverage;

// Invariant 8 · a message type Gemini Live's table leaves out, as a new one added to GeminiLiveRaw, is no table
export const missingGeminiType = (): GeminiCoverage =>
  // @ts-expect-error The table has an entry for every type: ending.answered has none.
  withoutAnswered;

// Invariant 8 · Gemini Live's table names no type its driver does not deliver
export const unknownGeminiType: GeminiCoverage = {
  ...geminiTable,
  // @ts-expect-error Gemini Live's driver delivers no no.such.message.
  "no.such.message": { fedBy: "nothing" },
};

declare const withoutFinalized: Omit<CascadeCoverage, "input.finalized">;
declare const cascadeTable: CascadeCoverage;

// Invariant 8 · a message type Cascade's table leaves out, as a new one added to CascadeRaw, is no table
export const missingCascadeType = (): CascadeCoverage =>
  // @ts-expect-error The table has an entry for every type: input.finalized has none.
  withoutFinalized;

// Invariant 8 · Cascade's table names no type its driver does not deliver
export const unknownCascadeType: CascadeCoverage = {
  ...cascadeTable,
  // @ts-expect-error Cascade's driver delivers no no.such.message.
  "no.such.message": { fedBy: "nothing" },
};
