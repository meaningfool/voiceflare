/**
 * `verbatim_sentence` (D25): while live, the interviewer says an exact sentence, as written. It
 * adds a source to `speak`. The closing's farewell is not this capability: it belongs to the
 * execution contract, which every execution implements.
 *
 * Piece: capabilities
 * Implements: D25
 * Plan: ../../../docs/plans/runtime-target-design.md#capabilities-and-the-execution-contract
 */
import { Option, Schema } from "effect";
import type { Capability, SpeakSource } from "./capability.ts";

export type SentenceSource = Readonly<{ kind: "sentence"; text: string }>;

const sentence: Schema.Codec<SentenceSource> = Schema.Struct({
  kind: Schema.Literal("sentence"),
  text: Schema.NonEmptyString,
});

export const verbatimSentence: Capability<
  "verbatim_sentence",
  Readonly<Record<never, Schema.Codec<unknown, unknown>>>,
  SentenceSource
> = {
  name: "verbatim_sentence",
  version: "1",
  view: {},
  speak: sentence,
};

/** A `speak` source, decoded as strictly as the check of every proposal (X10). */
const decodeSentence = Schema.decodeUnknownOption(sentence, { onExcessProperty: "error" });

/** The exact sentence a `speak` source carries, or null when it is not this capability's. */
export function sentenceOf(source: SpeakSource): string | null {
  return Option.match(decodeSentence(source), { onNone: () => null, onSome: ({ text }) => text });
}
