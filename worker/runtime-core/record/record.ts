/**
 * The Record (S5): what the Run stores as true. Interviewer text is filed by output, under the
 * step current when that output was created; a cut output stays in the transcript with the text
 * it had submitted, marked cut, whether Carry out or the provider cut it, and no text filed later
 * replaces it (X3, #10). Participant words are filed under the step their input was
 * committed in and at the place of their commit: a commit takes its place in the transcript when
 * it happens, or when an execution heard its first words before it, and its text fills that place
 * whenever it arrives, so participant words are in commit order, not arrival order (X7); which
 * commits were transcribed, with words or none, is kept too. A commit the execution ignored,
 * because its speech started over the interviewer while the Run does not allow interruption, keeps
 * its place and its words, marked ignored (D9). Tool calls are recorded with what
 * became of them; warnings, the Lifecycle's and those the execution reports (D22), and the
 * Design's faults (X10) are kept. So are the usage the execution reports (D29, `usage.ts`) and
 * the final-input evidence: how settling the last answer came out, as the execution answered it,
 * and the commit that holds it. An output's text is filed when it ends, or earlier when the
 * execution knows it whole before the end (`output_text_final`). That
 * an output produced its first words is kept too, so that a restart can tell which outputs it
 * lost with words and without their text: it lived only in the lost execution's memory, so the
 * Record keeps them as lost, and the result names the gap (D14; decided on #1148). With an
 * output's first words comes OpenAI's reply id where it has one, and with the usage that settles
 * its reply, its output tokens: the transcript's turns carry both (#1273). Only facts that change the
 * Record are stored, not every provider message (D15). When the Lifecycle says the Run has ended,
 * the Record freezes into the delivered result.
 *
 * The Record declares its own input: it imports nothing from executions/ or designs/.
 *
 * Piece: record
 * Implements: S5, D12, D14, D15, D22, D29, X7, X10, D9
 * Plan: ../../../docs/plans/runtime-target-design.md#stages
 */
import type {
  RuntimeEndReason,
  ResultWarning,
  RuntimeTerminalOutcome,
} from "../../shared/runtimeControllerCallback.ts";
import { freezeResult, type DeliveredResult } from "./result.ts";
import { addUsage, emptyUsage, type UsageAccount, type UsageEvidence } from "./usage.ts";

export type TranscriptEntry =
  | Readonly<{ role: "interviewer"; outputId: string; step: string; text: string; cut: boolean }>
  | Readonly<{
      role: "participant";
      commitId: string;
      step: string;
      text: string;
      /** Spoken over the interviewer while interruption was not allowed, and ignored (D9). */
      ignored: boolean;
    }>;

/** What became of a tool call: heard by the Design, or recorded only, and why. */
export type ToolCallDisposition = "to_design" | "not_offered" | "cut_output" | "not_live";

export type ToolCallEntry = Readonly<{
  callId: string;
  name: string;
  outputId: string;
  step: string;
  disposition: ToolCallDisposition;
}>;

export type Diagnostic = Readonly<{ kind: "design_fault"; stage: string; message: string }>;

/**
 * What the execution told of an interviewer output besides its text (#1273): OpenAI's reply id,
 * from its first words, where it has one, and its reply's output tokens, once the provider's
 * account of them came; null while unknown.
 */
export type OutputReply = Readonly<{
  outputId: string;
  replyId: string | null;
  outputTokens: number | null;
}>;

/** An output's reply usage, as the execution reports it (`OutputUsage` in its contract). */
export type OutputUsage = Readonly<{ outputId: string; outputTokens: number | null }>;

/**
 * How settling the last answer came out, as the execution answered it: its outcome, how it
 * settled, whether the execution's own bound ran out, and the commit that holds it: the one that
 * settled it, or, when it did not come out, the one whose words it waited for. Null
 * while no answer was heard: none was needed, or none came before the result froze.
 */
export type FinalInput = Readonly<{
  outcome: "done" | "failed" | "uncertain";
  settlement: "settled" | "nothing_to_settle" | "ambiguous" | "transcription_failed" | null;
  timedOut: boolean;
  commitId: string | null;
}>;

export type RecordState = Readonly<{
  transcript: readonly TranscriptEntry[];
  /** The commits whose transcription came back, with words or none, in that order. */
  transcribed: readonly string[];
  /** The interviewer outputs whose first words were produced, in that order. */
  produced: readonly string[];
  /** The interviewer outputs' reply ids and output tokens, by output, as they were reported. */
  replies: readonly OutputReply[];
  /**
   * The outputs a restart found with words produced and no text filed, neither whole, nor at
   * their end, nor cut: their text was lost with the execution, so the transcript has a gap
   * where they were.
   */
  lostOutputs: readonly string[];
  toolCalls: readonly ToolCallEntry[];
  warnings: readonly ResultWarning[];
  diagnostics: readonly Diagnostic[];
  usage: UsageAccount;
  finalInput: FinalInput | null;
  result: DeliveredResult | null;
}>;

export type RecordFact =
  | Readonly<{ kind: "participant_commit"; commitId: string; step: string; ignored: boolean }>
  | Readonly<{
      kind: "participant_text";
      commitId: string;
      step: string;
      text: string;
      ignored: boolean;
    }>
  | Readonly<{ kind: "interviewer_words"; outputId: string; replyId: string | null }>
  | Readonly<{ kind: "interviewer_text"; outputId: string; step: string; text: string }>
  | Readonly<{
      kind: "tool_call";
      callId: string;
      name: string;
      outputId: string;
      step: string;
      disposition: ToolCallDisposition;
    }>
  | Readonly<{ kind: "usage"; usage: readonly UsageEvidence[]; output: OutputUsage | null }>
  /**
   * The Runtime restarted before the Run ended: usage the lost execution had not reported is
   * unknown (D29), and an output with words whose text the Record does not have yet is lost.
   */
  | Readonly<{ kind: "restart" }>
  | (Readonly<{ kind: "final_input" }> & FinalInput);

/** An output cut in this pass, with the step it was created in and the text it submitted. */
export type CutFact = Readonly<{ outputId: string; step: string; text: string }>;

export type RecordInput = Readonly<{
  fact: RecordFact | null;
  cut: readonly CutFact[];
  warnings: readonly ResultWarning[];
  diagnostic: Diagnostic | null;
  /** Set once the Lifecycle has ended the Run: the Record freezes into the result. */
  ended: Readonly<{ reason: RuntimeEndReason; outcome: RuntimeTerminalOutcome }> | null;
}>;

export function createRecord(): RecordState {
  return {
    transcript: [],
    transcribed: [],
    produced: [],
    replies: [],
    lostOutputs: [],
    toolCalls: [],
    warnings: [],
    diagnostics: [],
    usage: emptyUsage,
    finalInput: null,
    result: null,
  };
}

export function recordStep(record: RecordState, input: RecordInput): RecordState {
  // A frozen result is never reopened by late facts.
  if (record.result !== null) return record;
  const withFact = input.fact === null ? record : fileFact(record, input.fact);
  const withCuts = input.cut.reduce(markCut, withFact);
  const withWarnings = input.warnings.reduce(addWarning, withCuts);

  const withDiagnostic =
    input.diagnostic === null
      ? withWarnings
      : { ...withWarnings, diagnostics: [...withWarnings.diagnostics, input.diagnostic] };

  return input.ended === null
    ? withDiagnostic
    : { ...withDiagnostic, result: freezeResult(withDiagnostic, input.ended) };
}

function fileFact(record: RecordState, fact: RecordFact): RecordState {
  switch (fact.kind) {
    case "participant_commit":
      // A place taken when its first words were heard gets the step of its commit (X7).
      return upsertParticipant(record, fact.commitId, fact.step, (entry) => ({
        ...entry,
        step: fact.step,
        ignored: entry.ignored || fact.ignored,
      }));
    case "participant_text": {
      const filled = upsertParticipant(record, fact.commitId, fact.step, (entry) => ({
        ...entry,
        text: fact.text,
        ignored: entry.ignored || fact.ignored,
      }));

      // A transcription that came back with no words leaves the text as it was: the commit is
      // still known to be transcribed.
      return filled.transcribed.includes(fact.commitId)
        ? filled
        : { ...filled, transcribed: [...filled.transcribed, fact.commitId] };
    }

    case "interviewer_words":
      return record.produced.includes(fact.outputId)
        ? record
        : {
            ...withReply(record, fact.outputId, { replyId: fact.replyId }),
            produced: [...record.produced, fact.outputId],
          };
    case "interviewer_text":
      // A cut output keeps the text it had when it was cut, and stays cut (X3).
      return upsertInterviewer(record, fact.outputId, fact.step, (entry) =>
        entry.cut ? entry : { ...entry, text: fact.text },
      );
    case "tool_call":
      return {
        ...record,
        toolCalls: [
          ...record.toolCalls,
          {
            callId: fact.callId,
            name: fact.name,
            outputId: fact.outputId,
            step: fact.step,
            disposition: fact.disposition,
          },
        ],
      };
    case "usage": {
      const withUsage = { ...record, usage: addUsage(record.usage, fact.usage) };

      return fact.output === null
        ? withUsage
        : withReply(withUsage, fact.output.outputId, { outputTokens: fact.output.outputTokens });
    }

    case "restart": {
      // An output's entry is filed once its whole text is known, at its end or earlier, or when it
      // is cut; one with words and no entry is open.
      const lost = record.produced.filter(
        (outputId) =>
          !record.lostOutputs.includes(outputId) &&
          !record.transcript.some(
            (entry) => entry.role === "interviewer" && entry.outputId === outputId,
          ),
      );

      return {
        ...record,
        usage: addUsage(record.usage, [{ status: "uncertain" }]),
        lostOutputs: [...record.lostOutputs, ...lost],
      };
    }

    case "final_input": {
      const { kind: _kind, ...finalInput } = fact;

      return { ...record, finalInput };
    }
  }
}

/** An output's reply with what this fact told of it; its other half stays as it was. */
function withReply(
  record: RecordState,
  outputId: string,
  told: Partial<Omit<OutputReply, "outputId">>,
): RecordState {
  const existing = record.replies.find((reply) => reply.outputId === outputId);
  const reply = { outputId, replyId: null, outputTokens: null, ...existing, ...told };

  return {
    ...record,
    replies:
      existing === undefined
        ? [...record.replies, reply]
        : record.replies.map((entry) => (entry === existing ? reply : entry)),
  };
}

function markCut(record: RecordState, output: CutFact): RecordState {
  return upsertInterviewer(record, output.outputId, output.step, (entry) => ({
    ...entry,
    text: entry.text === "" ? output.text : entry.text,
    cut: true,
  }));
}

type InterviewerEntry = Extract<TranscriptEntry, { role: "interviewer" }>;

type ParticipantEntry = Extract<TranscriptEntry, { role: "participant" }>;

function upsertInterviewer(
  record: RecordState,
  outputId: string,
  step: string,
  change: (entry: InterviewerEntry) => InterviewerEntry,
): RecordState {
  const existing = record.transcript.find(
    (entry): entry is InterviewerEntry =>
      entry.role === "interviewer" && entry.outputId === outputId,
  );

  if (existing === undefined) {
    const created = change({ role: "interviewer", outputId, step, text: "", cut: false });

    return { ...record, transcript: [...record.transcript, created] };
  }

  const changed = change(existing);

  // An end that files the text already known changes nothing (D15).
  if (changed.text === existing.text && changed.cut === existing.cut) return record;

  return {
    ...record,
    transcript: record.transcript.map((entry) => (entry === existing ? changed : entry)),
  };
}

/** A commit's place is taken when it is first heard of; its text fills it later (X7). */
function upsertParticipant(
  record: RecordState,
  commitId: string,
  step: string,
  change: (entry: ParticipantEntry) => ParticipantEntry,
): RecordState {
  const existing = record.transcript.find(
    (entry): entry is ParticipantEntry =>
      entry.role === "participant" && entry.commitId === commitId,
  );

  if (existing === undefined) {
    const created = change({ role: "participant", commitId, step, text: "", ignored: false });

    return { ...record, transcript: [...record.transcript, created] };
  }

  const changed = change(existing);

  if (
    changed.text === existing.text &&
    changed.step === existing.step &&
    changed.ignored === existing.ignored
  )
    return record;

  return {
    ...record,
    transcript: record.transcript.map((entry) => (entry === existing ? changed : entry)),
  };
}

function addWarning(record: RecordState, warning: ResultWarning): RecordState {
  return record.warnings.includes(warning)
    ? record
    : { ...record, warnings: [...record.warnings, warning] };
}
