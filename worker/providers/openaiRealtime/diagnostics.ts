import { Schema } from "effect";
import { gateTestOptionsDiagnostics } from "../../shared/contracts/gateTestOptions.ts";

const text = Schema.optional(Schema.String);
const finite = Schema.optional(Schema.Finite);

const statusDetails = Schema.Struct({ type: text, reason: text });

const item = Schema.Struct({ id: text, type: text, role: text, status: text });

const turnDetection = Schema.Struct({
  type: text,
  createResponse: Schema.optional(Schema.Boolean),
  interruptResponse: Schema.optional(Schema.Boolean),
  eagerness: text,
  threshold: finite,
});

/** The settings an OpenAI session event reports, without the instructions. */
export const observedSession = Schema.Struct({
  model: text,
  voice: text,
  reasoningEffort: text,
  inputNoiseReduction: Schema.optional(Schema.Struct({ type: text })),
  turnDetection: Schema.optional(turnDetection),
  /** How OpenAI transcribes the participant: its model and the language it was given. */
  transcription: Schema.optional(Schema.Struct({ model: text, language: text })),
});

/** The settings an OpenAI session event reports, as its record keeps them. */
export type ObservedSession = typeof observedSession.Type;

/**
 * One OpenAI server event as the Runtime observed it, without its content: its type and ids, the
 * audio offsets it names, its status, the items and settings it reports, and an error's code and
 * message. Word-by-word fragments get no record of their own: the record that closes the message
 * they belong to carries the time of the first and how many there were.
 */
const providerEventObserved = Schema.Struct({
  providerEventType: Schema.String,
  eventId: text,
  itemId: text,
  responseId: text,
  previousItemId: text,
  outputIndex: finite,
  contentIndex: finite,
  /** Where in the input audio OpenAI heard speech start, in milliseconds. */
  audioStartMs: finite,
  /** Where in the input audio OpenAI heard speech stop, in milliseconds. */
  audioEndMs: finite,
  status: text,
  statusDetails: Schema.optional(statusDetails),
  item: Schema.optional(item),
  response: Schema.optional(
    Schema.Struct({
      id: text,
      status: text,
      statusDetails: Schema.optional(statusDetails),
      output: Schema.optional(Schema.Array(item).check(Schema.isMaxLength(8))),
      outputTokens: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    }),
  ),
  session: Schema.optional(observedSession),
  error: Schema.optional(
    Schema.Struct({ type: text, code: text, message: text, param: text, eventId: text }),
  ),
  /** When the first fragment of a message this event closes arrived, in Unix milliseconds. */
  firstFragmentAt: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  /** How many fragments of the messages this event closes arrived. */
  fragmentCount: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
});

/** One OpenAI server event's record, as the Realtime host records it. */
export type ProviderEventPayload = typeof providerEventObserved.Type;

/** The fields of a provider event's record that the event itself gives. */
export type ProviderEventFields = Omit<ProviderEventPayload, "firstFragmentAt" | "fragmentCount">;

/** Pair-local provider interpretation and payload ownership. Extra raw fields are excluded. */
export const executionDiagnostics = Object.freeze({
  "realtime.close_finished": Schema.Struct({
    source: Schema.Literal("realtime_execution"),
    provider: Schema.Literal("openai_realtime"),
    result: Schema.Literals(["succeeded", "timed_out", "uncertain", "failed"]),
    status: Schema.optional(Schema.Int),
    code: text,
  }),
  /**
   * The Gate's supplied reply answered the opening phase's first participant turn in place of
   * the model's: a reply with the named tool call and no speech, which OpenAI never created.
   */
  "realtime.reply_supplied": Schema.Struct({
    source: Schema.Literal("realtime_execution"),
    provider: Schema.Literal("openai_realtime"),
    responseId: Schema.String,
    toolName: Schema.String,
  }),
  ...gateTestOptionsDiagnostics,
  "realtime.provider_event_observed": providerEventObserved,
});
