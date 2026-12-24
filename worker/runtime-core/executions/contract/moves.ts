/**
 * The moves an execution carries out: speech, and silent observations. A Design proposes timers
 * too, which run/ carries out the same way for every execution; Carry out receives the speech and
 * observation moves the Lifecycle applied. A `speak` asks the model for a reply once the output in
 * flight has finished; a `cut` stops the output it names; an `observe` asks the execution's
 * decision model, silently, the typed questions it names about the active step's conversation,
 * from where the view's step last changed, the call's start on the first step, and its answers
 * come back as one `observation_result` with the same id (`events.ts`). Only an execution that
 * declares `observe` receives one (`performer.ts`).
 *
 * Piece: executions/contract
 * Implements: none
 */

/**
 * One typed question an observation asks: a boolean, with what it means as the caller's input
 * describes it. The union grows by kind (`choice`, `score`) without changing this one.
 */
type ObservationQuestion = Readonly<{ kind: "boolean"; description: string }>;

/** The questions an observation asks, by the name its answers come back under. */
export type ObservationQuestions = Readonly<Record<string, ObservationQuestion>>;

export type SpeechMove =
  | Readonly<{ kind: "speak" }>
  | Readonly<{ kind: "cut"; outputId: string }>
  | Readonly<{ kind: "observe"; observationId: string; questions: ObservationQuestions }>;
