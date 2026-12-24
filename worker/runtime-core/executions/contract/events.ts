/**
 * Driver events: what Translate (S1) reports from a driver's raw message or a Performer's timer,
 * as one closed union. Participant words carry the step current when the input was committed and
 * a commit identity, so the Record can file them by commit order rather than arrival;
 * outputs carry the step current when they were created. Every other event of a Run (browser,
 * clock, Runtime) is declared by the piece that produces it and composed in run/.
 *
 * Part of the execution contract:
 *
 * - Result warnings: an execution reports the warnings it declares, with what gives rise
 *   to them: speech after Ending closed input with the speech, from Translate; what Ending's
 *   release cannot observe when the release starts, from Carry out. The Record keeps them.
 * - Usage: a usage event whenever a provider reports consumption (`usage.ts`). The one
 *   that settles an output's reply also names the output and its output tokens (#1273).
 * - Final-input evidence: the outcome of settling the last answer names the commit that holds it.
 * - Interruption (`interruption.ts`): each participant commit says whether it is ignored,
 *   because its speech started over the agent while the Run does not allow interruption.
 *   An ignored commit reaches no Design and no reply answers it; the Record keeps its words,
 *   marked ignored.
 * - Participant words heard before their commit take its place in the Record, so the result
 *   names them pending if they are never committed (an execution whose provider commits the
 *   input itself, as Realtime's, reports none).
 * - An output's first words, once produced, are reported, so the Record knows the output holds
 *   words it does not have yet: a restart before the output ends or is cut loses them, and the
 *   result names the gap (decided on #1148).
 * - An output's whole text, once known before the output ends, is reported, so a restart before
 *   the end keeps it (decided on #1148). Realtime reports none.
 * - An output the provider cut on its own, before it played to its end, is reported cut, with the
 *   text it had then: the Record marks it cut and keeps that text (#10). OpenAI's Realtime
 *   WebRTC call clears the audio playing when it hears speech, even with `interrupt_response` off.
 * - An output's end says whether any of its audio started, so an output that ended with no audio
 *   is never taken as heard.
 * - An observation the Run asked for (`observe`) is answered once, with typed values under the
 *   names of the questions it asked, and only while it is still the one awaited: an execution
 *   reports no answer to an observation it cancelled, and its failure or expiry is a provider
 *   failure.
 *
 * Piece: executions/contract
 * Implements: none
 */
import type { ResultWarning } from "../../../shared/contracts/resultWarnings.ts";
import type { OutputUsage, UsageEvidence } from "./usage.ts";

export type { ResultWarning };

/**
 * One typed answer to an observation's question: a boolean, with, optionally, the probability of
 * `true` the decision model gave, finite in [0, 1], kept even when the value is `false`.
 */
export type ObservationAnswer = Readonly<{
  kind: "boolean";
  value: boolean;
  probability?: number;
}>;

/** An observation's answers, by the names of the questions it asked. */
export type ObservationAnswers = Readonly<Record<string, ObservationAnswer>>;

/** How the execution reports one of Ending's operations: done, failed, or unknown. */
export type EndingOutcome = "done" | "failed" | "uncertain";

/** How the last answer settled, when the execution can tell (the final-input facts). */
export type Settlement = "settled" | "nothing_to_settle" | "ambiguous" | "transcription_failed";

export type DriverEvent =
  | Readonly<{ source: "driver"; kind: "execution_connected"; handle: string }>
  | Readonly<{
      source: "driver";
      kind: "participant_turn_ended";
      step: string;
      commitId: string;
      /** Spoken over the agent while interruption is not allowed. */
      ignored: boolean;
    }>
  /**
   * The participant's first words of a commit not yet made were heard: the Record keeps the
   * commit's place, so words that never get committed leave it pending.
   */
  | Readonly<{
      source: "driver";
      kind: "participant_words_heard";
      step: string;
      commitId: string;
      /** Spoken over the agent while interruption is not allowed. */
      ignored: boolean;
    }>
  | Readonly<{
      source: "driver";
      kind: "participant_text_final";
      step: string;
      commitId: string;
      text: string;
      /** Spoken over the agent while interruption is not allowed. */
      ignored: boolean;
    }>
  | Readonly<{
      source: "driver";
      kind: "participant_started_speaking";
      /** The result warnings this speech gives rise to. */
      warnings: readonly ResultWarning[];
      /**
       * Spoken over the agent while interruption is not allowed: the speech is ignored, so it
       * neither interrupts nor counts against the silence limit.
       */
      ignored: boolean;
    }>
  | Readonly<{
      source: "driver";
      kind: "tool_call";
      callId: string;
      name: string;
      outputId: string;
      step: string;
    }>
  | Readonly<{ source: "driver"; kind: "output_started"; outputId: string; step: string }>
  /**
   * The output's first words were produced: on Realtime, the first text of the reply's
   * transcript. Reported once, with OpenAI's reply id on Realtime, or null for an execution that
   * has none (#1273).
   */
  | Readonly<{
      source: "driver";
      kind: "output_words_produced";
      outputId: string;
      replyId: string | null;
    }>
  /**
   * The output's whole text is known before the output ends, as an execution whose model
   * completes a reply before its speech ends knows it. Its end, when it comes, reports the same
   * text. Reported once, never for an output already cut.
   */
  | Readonly<{
      source: "driver";
      kind: "output_text_final";
      outputId: string;
      step: string;
      text: string;
    }>
  | Readonly<{
      source: "driver";
      kind: "output_ended";
      outputId: string;
      step: string;
      text: string;
      /** Whether any of its audio started: an output that ended with none was never heard. */
      audioStarted: boolean;
    }>
  | Readonly<{ source: "driver"; kind: "output_played"; outputId: string }>
  /**
   * The provider cut the output on its own before it played to its end: its stage is cut from
   * then on, and the Record keeps the text it had produced by then, marked cut. Reported once,
   * never for an output already played or cut, and never for one Ending's stop cut.
   */
  | Readonly<{
      source: "driver";
      kind: "output_cut";
      outputId: string;
      step: string;
      text: string;
    }>
  | Readonly<{ source: "driver"; kind: "acknowledgement"; procedureId: string }>
  /**
   * All of the output's audio was produced and sent ahead of its playback, while its text is still
   * held back until it plays uncut: the execution times its playback's end itself
   * (`PlaybackEnd`). Reported once, never for an output already cut. It reaches only Carry out.
   */
  | Readonly<{ source: "driver"; kind: "output_audio_complete"; outputId: string }>
  /**
   * The execution's input gate opened again (`GateOpen`): a cushion after the agent's output
   * played, the participant's audio may reach the provider again. It reaches only Carry out.
   */
  | Readonly<{ source: "driver"; kind: "input_gate_opened" }>
  | Readonly<{
      source: "driver";
      kind: "ending_operation_outcome";
      directiveId: string;
      outcome: EndingOutcome;
      /** The execution bounded the operation itself and it ran out of time. */
      timedOut: boolean;
      /**
       * For settling the last answer: how it settled. With an `uncertain` outcome,
       * `nothing_to_settle` says the execution knew of no input left to settle.
       */
      settlement: Settlement | null;
      /**
       * For settling the last answer: the commit that holds it, if any: the one that settled it,
       * or, when it did not come out, the one whose words it waited for.
       */
      commitId: string | null;
      /** The result warnings the operation gives rise to. */
      warnings: readonly ResultWarning[];
    }>
  | Readonly<{
      source: "driver";
      kind: "usage_reported";
      usage: readonly UsageEvidence[];
      /** The output whose reply this usage settles, with its output tokens; null for any other. */
      output: OutputUsage | null;
    }>
  /** The answers to the observation the Run awaits, by the names of the questions it asked. */
  | Readonly<{
      source: "driver";
      kind: "observation_result";
      observationId: string;
      answers: ObservationAnswers;
    }>
  | Readonly<{ source: "driver"; kind: "provider_failure"; code: string }>
  | Readonly<{ source: "driver"; kind: "connection_lost" }>;

/** Every driver event kind, as data, so run/ can compose the full list of event kinds. */
export const driverEventKinds = [
  "execution_connected",
  "participant_turn_ended",
  "participant_words_heard",
  "participant_text_final",
  "participant_started_speaking",
  "tool_call",
  "output_started",
  "output_words_produced",
  "output_text_final",
  "output_ended",
  "output_played",
  "output_cut",
  "acknowledgement",
  "output_audio_complete",
  "input_gate_opened",
  "ending_operation_outcome",
  "usage_reported",
  "observation_result",
  "provider_failure",
  "connection_lost",
] as const satisfies readonly DriverEvent["kind"][];
