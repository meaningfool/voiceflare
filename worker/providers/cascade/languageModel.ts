/**
 * What Cascade's language model is asked and answers, whichever provider runs it: one reply's
 * request, the instructions as the caller wrote them, the conversation so far and the tools it is
 * offered, and the reply's events as it streams, in the order the model produced them. Cerebras's
 * and OpenAI's adapters each write their own request from it and read their own stream into its
 * events (`cerebrasChatCompletions.ts`, `openaiResponses.ts`), both as server-sent events.
 *
 * Piece: providers/cascade
 * Implements: none
 * I/O: none
 */
import { Data, Stream } from "effect";

/** One turn of the conversation so far: the agent's words, or the participant's. */
type ConversationTurn = Readonly<{ role: "agent" | "participant"; text: string }>;

/**
 * One reply's request: the instructions as written, the conversation so far and the tools. Its
 * tools are the ones the reply is offered, none on the opening: no adapter adds any.
 */
export type LanguageModelRequest = Readonly<{
  instructions: string;
  history: readonly ConversationTurn[];
  tools: readonly Readonly<{ name: string; description: string }>[];
}>;

/** One event of a streamed reply, in the order the model produced it. */
export type LanguageModelEvent =
  | Readonly<{ kind: "text"; text: string }>
  | Readonly<{ kind: "tool_call"; callId: string; name: string }>
  /** The provider's account of the reply, at its end: the model that answered and its tokens. */
  | Readonly<{ kind: "usage"; model: string; inputTokens: number; outputTokens: number }>
  /** An attempt the provider refused for capacity, asked again after `waitMs`. */
  | Readonly<{ kind: "retry"; refusal: string; attempt: number; waitMs: number }>;

/** The reply failed; its code names the provider's failure. */
export class LanguageModelFailed extends Data.TaggedError("LanguageModelFailed")<{
  code: string;
}> {}

/**
 * Groups the lines of a server-sent event stream into each event's data. A blank line ends an
 * event; only `data:` fields carry payload, joined by newlines.
 */
export function sseData<E, R>(lines: Stream.Stream<string, E, R>): Stream.Stream<string, E, R> {
  return lines.pipe(
    Stream.mapAccum(
      (): readonly string[] => [],
      (data, line): readonly [readonly string[], readonly string[]] => {
        if (line === "") return [[], data.length === 0 ? [] : [data.join("\n")]];

        if (!line.startsWith("data:")) return [data, []];
        const value = line.slice(5);

        return [[...data, value.startsWith(" ") ? value.slice(1) : value], []];
      },
    ),
  );
}
