// The URLs the stack outputs (alchemy.run.ts), as `startStack` (./lab.ts) reads them from the
// outputs file Alchemy writes for the stage.
import { Schema } from "effect";

/**
 * Runtime's and Lab's URLs, each a string, from the stage's outputs file. Any other output is
 * dropped; nothing here reads one.
 */
export const decodeStackUrls = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ runtime: Schema.String, lab: Schema.String })),
);

export type StackUrls = ReturnType<typeof decodeStackUrls>;
