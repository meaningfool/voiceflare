/**
 * Cascade's driver: the Run's media session and its providers' work between them
 * (`docs/plans/m2-cascade-voice.md`).
 *
 * - The page's attachment is the Run's media session (`worker/media/mediaSession.ts`). The
 *   session is ready once the page attached: Cascade opens its providers' streams as the Run
 *   needs them.
 * - The recognition stream (`listen`) is a fresh stream each time, on Soniox or Gradium as the
 *   Start chose, the participant's audio the media session hands over held in order while it
 *   opens, then sent; `deafen` closes it, and
 *   `hold` stops sending it the page's audio, keeping it open so that Ending can finalize it. Its
 *   words become the driver's messages: a turn's first word heard, its words at its end, and the
 *   words a finalization settled. A turn's end usually closes or replaces the stream that heard
 *   it, and nothing that stream reports after that is read, even in the same message.
 * - A reply (`respond`) streams the model's reply, from Cerebras or OpenAI, and sends its text to
 *   the output's speech as it comes, the speech stream opening beside it; the farewell (`say`) goes to speech as it is. Each
 *   output's speech plays at the page in the output Carry out opened for it, paced by the media
 *   session, whose playhead says where each frame plays. `cancel_output` interrupts the reply,
 *   cancels the speech and clears the page.
 * - Each operation's usage is reported as it settles: a recognition stream's audio as it closes, a
 *   reply's tokens at its end, its speech's text and audio at its end or cut, an observation's
 *   tokens with its answer.
 * - Ending's operations are the driver's own work: settling the last answer finalizes the
 *   recognition stream and answers with what it settled; the release closes every stream and the
 *   media session, which tells the page how the media ends. Stop never waits for a provider.
 * - An observation (`observe`) asks the Run's decision model, Cerebras, OpenAI or TypeSafe's Jev,
 *   silently, with no stream and no tool, through the one retry policy decision models share
 *   (`withObservationRetry`): one is in flight at a time, in the driver's one slot. It reports its
 *   start, which will report usage under `decision_model:<observationId>`, then its answers or its
 *   failure. Its usage settles exactly once: with the decision model's tokens when it answers, and
 *   as unknown, at once, when it fails, or stops first, cancelled (`cancel_observation`) when the
 *   participant spoke again, replaced, or aborted by the release, which an observation that
 *   expired or answered wrongly leaves to: the request in flight, or the wait before asking again,
 *   is aborted then. A Run whose conversation does not observe has no decision model: an
 *   observation fails at once, as `decision_model_unavailable`.
 *
 * Drivers decide nothing and never sequence.
 *
 * Piece: executions/cascade
 * Implements: none
 * I/O: the providers' streams, Soniox's or Gradium's speech and Cerebras's or OpenAI's model, and
 * the page's media attachment through the media session.
 */
import { Effect, Redacted, Stream } from "effect";
import type { CascadeConnection } from "../../../providers/cascade/connection.ts";
import {
  withObservationRetry,
  type DecisionModelAnswered,
} from "../../../providers/cascade/decisionModel.ts";
import type { LanguageModelEvent } from "../../../providers/cascade/languageModel.ts";
import type { CascadeExecutionSettings } from "../../../providers/cascade/settings.ts";
import type {
  RecognitionLink,
  RecognitionPiece,
  SynthesisLink,
} from "../../../providers/cascade/speech.ts";
import { cascadeUsage } from "../../../providers/cascade/usage.ts";
import { mediaSession, type AttachmentSocket } from "../../../media/mediaSession.ts";
import type { RuntimeEndingStrategy } from "../../../shared/contracts/runtimeEnding.ts";
import { pcm16DurationMs, wsMediaFormats } from "../../../shared/contracts/wsMedia.ts";
import type { UsageReading } from "../contract/usage.ts";
import type { CascadeCommand, CascadePart, CascadeRaw, ReplyRequest } from "./messages.ts";

/** What an observation asks the decision model, as Carry out sends it. */
type ObservationRequest = Extract<CascadeCommand, { op: "observe" }>["request"];

/** What the driver tells the Run, and reads of it. */
export type DriverPort = Readonly<{
  /** A message from a provider's or the page's callback: it re-enters the pass loop. */
  deliver: (raw: CascadeRaw) => void;
  /** A message from inside a pass's commands: it waits for the passes already running. */
  queue: (raw: CascadeRaw) => void;
  /** The host's clock. */
  now: () => number;
  /** Calls `tick` once, `delayMs` from now on the host's clock: the media session's pacing. */
  after: (delayMs: number, tick: () => void) => void;
  /** Runs `task` in a fiber of its own, on the host's runtime; the result interrupts it. */
  fork: (task: Effect.Effect<void>) => () => void;
  /** How the page's media ends, as the Run's `runtime.ending` says. */
  strategy: () => RuntimeEndingStrategy;
  /** Diagnostics: a recognition stream opened, after the page's audio it held. */
  observeRecognitionOpened: (stream: number, bufferedMs: number) => void;
  /** Diagnostics: a recognition stream closed, with the audio it was sent. */
  observeRecognitionClosed: (stream: number, audioMs: number) => void;
  /**
   * Diagnostics: a provider's operation could not start, or ended without the Run asking, with the
   * output or the observation it was for.
   */
  observeLost: (
    part: CascadePart | "decision_model",
    operation: Operation,
    code: string,
    reason: string,
  ) => void;
  /** Diagnostics: a model's provider refused an attempt, asked again after the wait. */
  observeRetry: (
    part: "language_model" | "decision_model",
    operation: Operation,
    refusal: string,
    attempt: number,
    waitMs: number,
  ) => void;
  /** Diagnostics: an output's speech, once it ended. */
  observeOutputAudio: (
    outputId: string,
    audioMs: number,
    chunkCount: number,
    words: number,
  ) => void;
  /** Diagnostics: the page said an output played, this long after the playhead's end. */
  observePlayed: (outputId: string, driftMs: number | null) => void;
}>;

/** The output or the observation an operation was for, as diagnostics name it. */
type Operation = Readonly<{ outputId: string | null; observationId: string | null }>;

const forOutput = (outputId: string | null): Operation => ({ outputId, observationId: null });

/**
 * What the Run's providers are reached with: each part's provider's key, the decision model's
 * when its conversation observes, the Start's settings, which name each part's provider, and its
 * language.
 */
type CascadeSession = Readonly<{
  keys: Readonly<{
    speechInput: Redacted.Redacted<string>;
    languageModel: Redacted.Redacted<string>;
    decisionModel: Redacted.Redacted<string> | null;
    speechOutput: Redacted.Redacted<string>;
  }>;
  settings: CascadeExecutionSettings;
  language: string;
}>;

export type CascadeDriver = Readonly<{
  /** The Run's providers, once its Start is known. */
  configure(session: CascadeSession): void;
  /** Accepts the page's attachment; false when one was already attached. */
  attach(socket: AttachmentSocket): boolean;
  /** Carries out one of Carry out's commands. */
  command(command: CascadeCommand): void;
  /** What remains of the Run's media closes: every stream, with no message to the Run. */
  close(): void;
}>;

/** How long a provider's stream may take to open. */
const openingMs = 10_000;

/** The recognition stream that hears the participant now. */
type Recognition = {
  readonly stream: number;
  link: RecognitionLink | null;
  /** The page's audio held while the stream opens, in order. */
  held: Uint8Array[];
  heldMs: number;
  /** The audio the stream was sent. */
  audioMs: number;
  /** A turn's first word was heard, and the turn has not ended. */
  hearing: boolean;
  /** The turn's final words so far. */
  words: string;
  /** The Ending operation a finalization answers, while one is asked. */
  finalizing: string | null;
};

/** One output's work: its reply, if the model writes it, and its speech. */
type OutputWork = {
  readonly outputId: string;
  readonly reply: boolean;
  synthesis: SynthesisLink | null;
  /** Text for the speech before its stream opened, in order. */
  pending: string[];
  textEnded: boolean;
  /** Interrupts the model's reply. */
  stopReply: (() => void) | null;
  replyStarted: boolean;
  replyDone: boolean;
  text: string;
  modelUsage: Extract<LanguageModelEvent, { kind: "usage" }> | null;
  spoken: boolean;
  written: boolean;
  endsAt: number;
  audioMs: number;
  chunks: number;
  words: number;
  characters: number;
  cancelled: boolean;
};

/** The observation in flight: its id, and how to abort it. */
type ActiveObservation = {
  readonly observationId: string;
  stop: (() => void) | null;
};

const inputRateHz = wsMediaFormats.input.sampleRateHz;
const outputRateHz = wsMediaFormats.output.sampleRateHz;

export function cascadeDriver(
  connection: CascadeConnection,
  port: DriverPort,
  sessionId: () => string,
): CascadeDriver {
  let session: CascadeSession | null = null;
  let attached = false;
  let closed = false;
  /** Whether the page's audio goes to the recognition stream. */
  let forwarding = false;
  let streams = 0;
  let recognition: Recognition | null = null;
  const outputs = new Map<string, OutputWork>();
  /** The one observation in flight, if any. */
  let activeObserve: ActiveObservation | null = null;

  const media = mediaSession({
    now: port.now,
    after: port.after,
    input: (pcm) => {
      const current = recognition;

      if (!forwarding || closed || current === null) return;
      const ms = pcm16DurationMs(pcm.byteLength, inputRateHz);

      if (current.link === null) {
        current.held.push(pcm.slice());
        current.heldMs += ms;

        return;
      }

      if (current.link.send(pcm)) current.audioMs += ms;
    },
    played: port.observePlayed,
  });

  const valid = (observations: ReturnType<typeof cascadeUsage>): UsageReading => ({
    status: "valid",
    observations,
  });

  const lose = (
    part: CascadePart,
    outputId: string | null,
    code: string,
    reason: string,
    send: (raw: CascadeRaw) => void,
  ) => {
    if (closed) return;
    port.observeLost(part, forOutput(outputId), code, reason);
    send({ type: "provider.lost", part, code });
  };

  // The recognition stream.

  /** The stream closes, and its audio's usage settles. */
  const closeRecognition = (send: (raw: CascadeRaw) => void) => {
    const current = recognition;

    if (current === null) return;
    recognition = null;
    current.link?.close();
    port.observeRecognitionClosed(current.stream, current.audioMs);

    if (current.finalizing !== null)
      send({ type: "input.finalized", directiveId: current.finalizing, text: null });

    if (session !== null)
      send({
        type: "usage",
        componentRole: "speech_to_text",
        key: `speech_to_text:stream-${String(current.stream)}`,
        usage: valid(
          cascadeUsage(
            "speech_to_text",
            session.settings.speechInput.provider,
            session.settings.speechInput.model,
            { input_audio: current.audioMs },
          ),
        ),
      });
  };

  const heard = (current: Recognition, pieces: readonly RecognitionPiece[]) => {
    const start = (text: string) => {
      if (current.hearing || text.trim() === "") return;
      current.hearing = true;
      port.deliver({ type: "input.started" });
    };

    for (const piece of pieces) {
      // Checked for each piece: the passes a turn's end runs may close or replace this stream
      // before the message's next piece, whose turn no stream would then end.
      if (recognition !== current || closed) return;

      switch (piece.kind) {
        case "final":
          start(piece.text);
          current.words += piece.text;
          break;
        case "provisional":
          start(piece.text);
          break;
        case "endpoint":
          if (current.hearing || current.words.trim() !== "")
            port.deliver({ type: "input.ended", text: current.words.trim() });
          current.hearing = false;
          current.words = "";
          break;
        case "finalized": {
          const directiveId = current.finalizing;

          if (directiveId === null) break;
          current.finalizing = null;
          port.deliver({ type: "input.finalized", directiveId, text: current.words.trim() });
          current.hearing = false;
          current.words = "";
          break;
        }
      }
    }
  };

  const listen = () => {
    if (closed || session === null) return;
    const { keys, settings, language } = session;
    media.markLive();
    closeRecognition(port.queue);
    streams += 1;
    const current: Recognition = {
      stream: streams,
      link: null,
      held: [],
      heldMs: 0,
      audioMs: 0,
      hearing: false,
      words: "",
      finalizing: null,
    };
    recognition = current;
    forwarding = true;

    port.fork(
      Effect.map(
        connection.openRecognition({
          apiKey: keys.speechInput,
          settings: settings.speechInput,
          language,
          deadlineAt: port.now() + openingMs,
          listener: {
            heard: (pieces) => heard(current, pieces),
            lost: (code, reason) => {
              if (recognition !== current) return;
              recognition = null;
              lose("speech_input", null, code, reason, port.deliver);
            },
          },
        }),
        (opening) => {
          if (recognition !== current || closed) {
            if (opening.ok) opening.link.close();

            return;
          }

          if (!opening.ok) {
            recognition = null;
            lose("speech_input", null, opening.code, statusOf(opening.status), port.deliver);

            return;
          }

          current.link = opening.link;
          port.observeRecognitionOpened(current.stream, current.heldMs);

          // What the page said while the stream opened goes first, in order.
          for (const pcm of current.held)
            if (opening.link.send(pcm))
              current.audioMs += pcm16DurationMs(pcm.byteLength, inputRateHz);
          current.held = [];
        },
      ),
    );
  };

  // Outputs: a reply's model, and every output's speech.

  const speakText = (work: OutputWork, text: string) => {
    if (text === "") return;
    work.characters += text.length;

    if (work.synthesis === null) work.pending.push(text);
    else work.synthesis.text(text);
  };

  const endText = (work: OutputWork) => {
    work.textEnded = true;
    work.synthesis?.end();
  };

  const modelReading = (work: OutputWork): UsageReading =>
    work.modelUsage === null || session === null
      ? { status: "invalid" }
      : valid(
          cascadeUsage(
            "language_model",
            session.settings.languageModel.provider,
            work.modelUsage.model,
            { input_text: work.modelUsage.inputTokens, output_text: work.modelUsage.outputTokens },
          ),
        );

  const speechReading = (work: OutputWork): UsageReading =>
    session === null
      ? { status: "invalid" }
      : valid(
          cascadeUsage(
            "text_to_speech",
            session.settings.speechOutput.provider,
            session.settings.speechOutput.model,
            { input_text: work.characters, output_audio: work.audioMs },
          ),
        );

  const openSpeech = (work: OutputWork) => {
    if (session === null) return;
    const { keys, settings, language } = session;

    port.fork(
      Effect.map(
        connection.openSynthesis({
          apiKey: keys.speechOutput,
          settings: settings.speechOutput,
          language,
          deadlineAt: port.now() + openingMs,
          listener: {
            audio: (pcm) => {
              if (work.cancelled || closed) return;
              work.audioMs += pcm16DurationMs(pcm.byteLength, outputRateHz);
              const written = media.sendAudio(work.outputId, pcm);

              if (written === null) return;
              work.chunks += 1;
              work.endsAt = written.endsAt;

              if (!work.written) {
                work.written = true;
                port.deliver({
                  type: "speech.audio",
                  outputId: work.outputId,
                  startsAt: written.startsAt,
                });
              }
            },
            words: (words) => {
              if (work.cancelled || closed) return;
              work.words += words.length;
              port.deliver({ type: "speech.words", outputId: work.outputId, words });
            },
            ended: () => {
              if (work.cancelled || closed) return;
              work.spoken = true;
              port.observeOutputAudio(work.outputId, work.audioMs, work.chunks, work.words);
              port.deliver({
                type: "speech.ended",
                outputId: work.outputId,
                playbackEndsAt: work.written ? work.endsAt : null,
                usage: speechReading(work),
              });
            },
            lost: (code, reason) => {
              if (work.cancelled) return;
              lose("speech_output", work.outputId, code, reason, port.deliver);
            },
          },
        }),
        (opening) => {
          if (work.cancelled || closed) {
            if (opening.ok) opening.link.cancel();

            return;
          }

          if (!opening.ok) {
            lose(
              "speech_output",
              work.outputId,
              opening.code,
              statusOf(opening.status),
              port.deliver,
            );

            return;
          }

          work.synthesis = opening.link;

          for (const text of work.pending) opening.link.text(text);
          work.pending = [];

          if (work.textEnded) opening.link.end();
        },
      ),
    );
  };

  const newWork = (outputId: string, reply: boolean): OutputWork => ({
    outputId,
    reply,
    synthesis: null,
    pending: [],
    textEnded: false,
    stopReply: null,
    replyStarted: false,
    replyDone: false,
    text: "",
    modelUsage: null,
    spoken: false,
    written: false,
    endsAt: 0,
    audioMs: 0,
    chunks: 0,
    words: 0,
    characters: 0,
    cancelled: false,
  });

  const onModel = (work: OutputWork, event: LanguageModelEvent) => {
    if (work.cancelled || closed) return;

    if (event.kind === "retry")
      return port.observeRetry(
        "language_model",
        forOutput(work.outputId),
        event.refusal,
        event.attempt,
        event.waitMs,
      );

    if (!work.replyStarted) {
      work.replyStarted = true;
      port.deliver({ type: "reply.started", outputId: work.outputId });
    }

    switch (event.kind) {
      case "text":
        if (work.text === "") port.deliver({ type: "reply.text", outputId: work.outputId });
        work.text += event.text;
        speakText(work, event.text);

        return;
      case "tool_call":
        port.deliver({
          type: "reply.tool_call",
          outputId: work.outputId,
          callId: event.callId,
          name: event.name,
        });

        return;
      case "usage":
        work.modelUsage = event;

        return;
    }
  };

  const respond = (outputId: string, request: ReplyRequest) => {
    if (closed || session === null) return;
    const { keys, settings } = session;
    const work = newWork(outputId, true);
    outputs.set(outputId, work);
    media.openOutput(outputId);
    openSpeech(work);
    work.stopReply = port.fork(
      Stream.runForEach(
        connection.respond({
          apiKey: keys.languageModel,
          settings: settings.languageModel,
          request,
        }),
        (event) => Effect.sync(() => onModel(work, event)),
      ).pipe(
        Effect.match({
          onFailure: (failure) => lose("language_model", outputId, failure.code, "", port.deliver),
          onSuccess: () => {
            if (work.cancelled || closed) return;
            work.replyDone = true;

            if (!work.replyStarted) {
              work.replyStarted = true;
              port.deliver({ type: "reply.started", outputId });
            }

            port.deliver({
              type: "reply.completed",
              outputId,
              text: work.text,
              usage: modelReading(work),
              outputTokens: work.modelUsage?.outputTokens ?? null,
            });
            endText(work);
          },
        }),
      ),
    );
  };

  const say = (outputId: string, text: string) => {
    if (closed || session === null) return;
    const work = newWork(outputId, false);
    outputs.set(outputId, work);
    media.openOutput(outputId);
    work.text = text;
    speakText(work, text);
    endText(work);
    openSpeech(work);
  };

  /** The output's work stops wherever it got, and what it used settles. */
  const stopOutput = (work: OutputWork, send: (raw: CascadeRaw) => void) => {
    if (work.cancelled) return;
    work.cancelled = true;
    work.stopReply?.();
    work.synthesis?.cancel();

    if (work.reply && work.replyStarted && !work.replyDone)
      send({
        type: "usage",
        componentRole: "language_model",
        key: `language_model:${work.outputId}`,
        usage: modelReading(work),
      });

    if (!work.spoken && (work.characters > 0 || work.audioMs > 0))
      send({
        type: "usage",
        componentRole: "text_to_speech",
        key: `text_to_speech:${work.outputId}`,
        usage: speechReading(work),
      });
  };

  // Observations: one in flight at a time, silent, their usage settled once.

  /** An observation's usage, settled under its key: the decision model's tokens, or unknown. */
  const observationUsage = (observationId: string, usage: UsageReading): CascadeRaw => ({
    type: "usage",
    componentRole: "decision_model",
    key: `decision_model:${observationId}`,
    usage,
  });

  const decisionReading = (answered: DecisionModelAnswered): UsageReading =>
    answered.usage === null || session?.settings.decisionModel === undefined
      ? { status: "invalid" }
      : valid(
          cascadeUsage(
            "decision_model",
            session.settings.decisionModel.provider,
            answered.usage.model,
            {
              input_text: answered.usage.inputTokens,
              output_text: answered.usage.outputTokens,
            },
          ),
        );

  /**
   * The observation in flight, if any, stops wherever it got, its request or its wait aborted,
   * and its usage settles as unknown, at once.
   */
  const abortObservation = (send: (raw: CascadeRaw) => void) => {
    const active = activeObserve;

    if (active === null) return;
    activeObserve = null;
    active.stop?.();
    send(observationUsage(active.observationId, { status: "invalid" }));
  };

  const observe = (observationId: string, request: ObservationRequest) => {
    const decisionModel = session?.settings.decisionModel;
    const apiKey = session?.keys.decisionModel ?? null;

    if (closed || decisionModel === undefined || apiKey === null) {
      port.queue({
        type: "observation.failed",
        observationId,
        code: "decision_model_unavailable",
      });

      return;
    }

    // Carry out cancels the observation it replaces first; one still in flight stops here.
    abortObservation(port.queue);
    const active: ActiveObservation = { observationId, stop: null };
    activeObserve = active;
    port.queue({ type: "observation.started", observationId });

    /** Whether this observation still owns the slot: nothing of one stopped is read. */
    const current = () => activeObserve === active && !closed;

    // The request starts once this command returns: nothing it reports re-enters the pass that
    // asked for it.
    const asked = withObservationRetry(
      Effect.andThen(
        Effect.yieldNow,
        connection.observe({ apiKey, settings: decisionModel, request }),
      ),
      (failed, waitMs) => {
        if (current())
          port.observeRetry(
            "decision_model",
            { outputId: null, observationId },
            failed.code,
            1,
            waitMs,
          );
      },
    ).pipe(
      Effect.match({
        onFailure: (failed) => {
          if (!current()) return;
          activeObserve = null;
          port.observeLost("decision_model", { outputId: null, observationId }, failed.code, "");
          port.deliver(observationUsage(observationId, { status: "invalid" }));
          port.deliver({ type: "observation.failed", observationId, code: failed.code });
        },
        onSuccess: (answered) => {
          if (!current()) return;
          activeObserve = null;
          port.deliver(observationUsage(observationId, decisionReading(answered)));
          port.deliver({ type: "observation.completed", observationId, answers: answered.answers });
        },
      }),
    );

    active.stop = port.fork(asked);
  };

  /** Every stream closes; the page hears how the media ends when the Run released it. */
  const shut = (strategy?: RuntimeEndingStrategy) => {
    if (closed) return;
    forwarding = false;

    for (const work of outputs.values()) stopOutput(work, port.queue);
    abortObservation(port.queue);
    closeRecognition(port.queue);
    closed = true;
    media.close(strategy);
  };

  const settle = (directiveId: string) => {
    const current = recognition;

    if (current?.link !== null && current?.link !== undefined && current.link.finalize()) {
      current.finalizing = directiveId;

      return;
    }

    port.queue({ type: "input.finalized", directiveId, text: null });
  };

  return {
    configure: (configured) => {
      session = configured;
    },
    attach: (socket) => {
      if (closed || !media.attach(socket)) return false;

      if (!attached) {
        attached = true;
        port.deliver({ type: "session.ready", sessionId: sessionId() });
      }

      return true;
    },
    command: (command) => {
      switch (command.op) {
        case "listen":
          return listen();
        case "deafen":
          forwarding = false;

          return closeRecognition(port.queue);
        case "hold":
          forwarding = false;

          return;
        case "respond":
          return respond(command.outputId, command.request);
        case "say":
          return say(command.outputId, command.text);
        case "end_output":
          media.endOutput(command.outputId);

          return;
        case "cancel_output": {
          const work = outputs.get(command.outputId);

          if (work !== undefined) stopOutput(work, port.queue);
          media.cancelOutput(command.outputId);

          return;
        }

        case "observe":
          return observe(command.observationId, command.request);
        case "cancel_observation":
          if (activeObserve?.observationId === command.observationId) abortObservation(port.queue);

          return;

        case "ending":
          switch (command.operation) {
            case "settle_last_answer":
              return settle(command.directiveId);
            case "discard_later_input":
              forwarding = false;
              break;
            case "release_session":
              shut(port.strategy());
              break;
            case "cancel_reply":
            case "stop_output":
              break;
          }

          port.queue({ type: "ending.answered", directiveId: command.directiveId });

          return;
      }
    },
    close: () => shut(),
  };
}

function statusOf(status: number | null): string {
  return status === null ? "" : `status ${String(status)}`;
}
