/**
 * Cascade's drivers over package 7's Cascade kit (`worker/providers/cascade/`): one session per
 * Run, holding the browser's media attachment (`mediaSession.ts`, package 7's media contract
 * `worker/shared/contracts/cascadeMedia.ts`) and the speech-input, language-model and
 * speech-output services (`adapters.ts`), built from the Run's prepared provider settings once
 * the browser attached.
 *
 * - session: the browser's attachment is the execution connecting, under the session identity
 *   Start named; a second attachment is refused. The release ends the media session and every
 *   provider stream, and answers at once, since nothing of the session outlives this process. The
 *   browser closing its attachment before the release is reported as such.
 * - speech input: each listening opportunity Carry out opens is a media opportunity the browser
 *   takes once the output it follows played, or at once when it follows none, and one
 *   recognition stream. Final text goes to the inbox as the provider gave it; the first words an
 *   opportunity recognizes, and the first after an end of turn it ignored, go after a report that
 *   speech started (X3). The provider decides when the turn ends (Soniox with its
 *   end-of-turn token, Gradium with the turn rule its adapter applies); an end of turn with
 *   recognized text closes the opportunity, and the audio it forwarded is reported before the
 *   end of turn. A finalization closes the opportunity and settles what it heard; with none open
 *   there is nothing to settle, and one asked again while an opportunity settles is answered once
 *   it closed. A discard drops the open opportunity without settling it. Each operation is
 *   carried out as it comes: Carry out holds Ending's discard and release until the last answer's
 *   settlement has an outcome (R9).
 * - model: each request is one streamed response, with the view's instructions as given and
 *   tools that take no parameters, as package 7's tools take none; its text, each completed
 *   output item, its tool calls, its account and its end go to the inbox in order; a provider's
 *   retry of a refused attempt is only recorded, and a refusal it failed with is named in the
 *   failure's record. Cancelling it interrupts the stream.
 * - output: an output opens to the browser when its model request is sent, or at a sentence's
 *   first text; its text streams into synthesis as it arrives and its audio into the attachment.
 *   Once it is done, however it ended, the text synthesis was given and the audio delivered are
 *   reported before its end. Its playback end is when the audio delivered so far finishes
 *   playing, each chunk once it arrived, as package 7 computes it (`turnTaking.ts`), and after
 *   the audio of an earlier output the browser still plays, which it plays first (D5).
 *
 * Each step records package 7's Cascade diagnostics under their names (`diagnostics.ts`), where
 * the driver observes the same fact. The providers bound their own I/O (`providerTimeLimits.ts`,
 * R11); waiting for the participant is never bounded. Drivers decide nothing and never sequence
 * (R9): no command is held for another, and none waits for another's outcome. No command blocks
 * its sender: each piece of work runs in the session's own fibers, and closing the session
 * interrupts them. A command answered at once, such as a discard or the release, is answered
 * before the next command is carried out.
 *
 * Piece: executions/cascade
 * Implements: R9, R11, D5, D9, D29, X3
 * I/O: the browser's media attachment and the providers the Run's settings chose: Soniox or
 *   Gradium STT, Cerebras or OpenAI Responses, Soniox or Gradium TTS.
 * Plan: ../../../../docs/plans/runtime-target-design.md#vocabulary
 */
import {
  Cause,
  Clock,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Queue,
  Scope,
  Stream,
} from "effect";
import {
  CascadeLanguageModel,
  CascadeSpeechInput,
  CascadeSpeechOutput,
  type CascadeProviders,
  type LanguageModelEvent,
  type LanguageModelRequest,
  type SpeechInputEvent,
} from "../../../providers/cascade/adapters.ts";
import type { cascadeDiagnostics } from "../../../providers/cascade/diagnostics.ts";
import {
  acceptMediaAttachment,
  CascadeMedia,
  CascadeMediaSession,
  type MediaInput,
  type MediaOutput,
} from "../../../providers/cascade/mediaSession.ts";
import type { CascadeSessionSettings } from "../../../providers/cascade/preparedSession.ts";
import { CascadeProviderSettings } from "../../../providers/cascade/settings.ts";
import {
  cascadeMediaInputFormat,
  cascadeMediaOutputFormat,
} from "../../../shared/contracts/cascadeMedia.ts";
import type { CascadeCommand, CascadeRaw, ModelRequest } from "./messages.ts";

type Diagnostics = typeof cascadeDiagnostics;

/** One of package 7's Cascade diagnostics, as its declaration reads it. */
export type CascadeRecord = {
  [Type in keyof Diagnostics]: Readonly<{ type: Type; payload: Diagnostics[Type]["Type"] }>;
}[keyof Diagnostics];

/** What the session reports besides the inbox: package 7's records, and each tool call's size. */
export type CascadeObserver = Readonly<{
  record(record: CascadeRecord): Effect.Effect<void>;
  toolCall(
    call: Readonly<{ callId: string; responseId: string; argumentsBytes: number }>,
  ): Effect.Effect<void>;
}>;

export type CascadeSessionInput = Readonly<{
  /** The session identity Start named, which the attachment reports connected. */
  sessionId: string;
  settings: CascadeSessionSettings;
  /** The providers, which read the settings the Run was prepared with. */
  providers: CascadeProviders;
  /** Delivers one raw message to the inbox; its passes run before it returns. */
  deliver(raw: CascadeRaw): Effect.Effect<void>;
  observer: CascadeObserver;
}>;

export type CascadeSession = Readonly<{
  /** Carries out one command; whatever it leads to comes back through `deliver`. */
  command(sent: CascadeCommand): Effect.Effect<void>;
  /** The browser's media attachment request: accepted once, while the session is open. */
  attach(request: Request): Effect.Effect<Response>;
  /** Ends every piece of the session's work and its media, without waiting for them. */
  close: Effect.Effect<void>;
}>;

type Services = CascadeSpeechInput | CascadeLanguageModel | CascadeSpeechOutput | CascadeMedia;

/** One interviewer output: its media, its synthesis and what it delivered. */
type Output = {
  readonly outputId: string;
  readonly says: "reply" | "sentence";
  /** Holds the output's media; closing it before its end cancels the output in the browser. */
  readonly scope: Scope.Closeable;
  media: MediaOutput | null;
  text: Queue.Queue<string, Cause.Done> | null;
  synthesis: Fiber.Fiber<void> | null;
  submitted: string;
  chunkCount: number;
  audioBytes: number;
  /** When the audio delivered so far finishes playing in the browser. */
  playbackEndsAt: number;
  end: "open" | "delivered" | "cancelled" | "failed";
  usageReported: boolean;
};

/** One listening opportunity: the core's identity, the browser's, and what it heard. */
type Listening = {
  readonly opportunityId: string;
  readonly scope: Scope.Closeable;
  /** Asked to settle what it heard. */
  readonly settle: Deferred.Deferred<void>;
  /** Completed once the opportunity closed, however it closed. */
  readonly closed: Deferred.Deferred<void>;
  mediaId: string | null;
  input: MediaInput | null;
  fiber: Fiber.Fiber<void> | null;
  settling: boolean;
  /** Final text recognized so far, as the provider gave it. */
  pending: string;
  audioBytes: number;
  done: boolean;
};

const describe = { source: "cascade_execution", provider: "cascade" } as const;

/** The parameters every tool takes: none, as package 7's interview tools take none. */
const noParameters = Object.freeze({
  type: "object",
  properties: Object.freeze({}),
  additionalProperties: false,
});

/** Opens the Run's Cascade session: nothing reaches a provider until the browser attaches. */
export function openCascadeSession(input: CascadeSessionInput): Effect.Effect<CascadeSession> {
  return Effect.gen(function* () {
    const scope = yield* Scope.make();
    const runtime = yield* Effect.context<never>();
    const media = new CascadeMediaSession();
    const { observer } = input;
    let opened = false;
    let released = false;
    let services: Context.Context<Services> | null = null;
    const outputs = new Map<string, Output>();
    /**
     * When the audio delivered so far, of every output, finishes playing: the browser plays the
     * outputs one after the other, so one delivered while another still plays starts after it,
     * as the closing's farewell follows the reply in flight (D5). The browser clears all it
     * still plays when an output is cancelled, stopped or failed, and so starts afresh.
     */
    let playhead = 0;
    const responses = new Map<string, Fiber.Fiber<void>>();
    let listening: Listening | null = null;
    /** Participant turns the session admitted or settled with text, which number their items. */
    let turns = 0;

    /** Nothing more reaches the inbox once the session was released, but its own answer. */
    const deliver = (raw: CascadeRaw) => (released ? Effect.void : input.deliver(raw));
    const fork = (work: Effect.Effect<void>) => Effect.asVoid(Effect.forkIn(work, scope));

    /** Interrupts without waiting: the fiber may be the one carrying this command. */
    const stopFiber = (fiber: Fiber.Fiber<void> | null) =>
      fiber === null ? Effect.void : Effect.asVoid(Effect.forkDetach(Fiber.interrupt(fiber)));

    const closeScope = (closing: Scope.Closeable) =>
      Effect.asVoid(Effect.forkDetach(Scope.close(closing, Exit.void)));

    const withServices = <A>(work: Effect.Effect<A, never, Services>) =>
      services === null ? null : Effect.provideContext(work, services);

    // Output.

    const reportUsage = (output: Output) =>
      Effect.gen(function* () {
        if (output.usageReported || services === null) return;
        output.usageReported = true;
        const audioMs = audioMilliseconds(output.audioBytes, cascadeMediaOutputFormat.sampleRate);
        yield* observer.record({
          type: "cascade.speech_output_usage",
          payload: {
            ...describe,
            outputId: output.outputId,
            characters: output.submitted.length,
            audioMs,
          },
        });
        const speech = Context.get(services, CascadeSpeechOutput);
        yield* deliver({
          driver: "output",
          type: "usage",
          outputId: output.outputId,
          provider: speech.usage.provider,
          model: speech.usage.model,
          characters: output.submitted.length,
          audioMs,
        });
      });

    const failOutput = (output: Output, code: string) =>
      Effect.gen(function* () {
        if (output.end !== "open") return;
        output.end = "failed";
        playhead = 0;

        // The browser clears the output first; the failure is reported apart from its end.
        if (output.media !== null) yield* output.media.fail(code);
        yield* observer.record({
          type: "cascade.output_failed",
          payload: { ...describe, outputId: output.outputId, code },
        });
        yield* reportUsage(output);
        yield* deliver({ driver: "output", type: "failed", outputId: output.outputId, code });
      });

    /** The output opens to the browser, which shows it started. */
    const openOutput = (outputId: string, says: Output["says"]) =>
      Effect.gen(function* () {
        const output: Output = {
          outputId,
          says,
          scope: yield* Scope.fork(scope),
          media: null,
          text: null,
          synthesis: null,
          submitted: "",
          chunkCount: 0,
          audioBytes: 0,
          playbackEndsAt: 0,
          end: "open",
          usageReported: false,
        };

        outputs.set(outputId, output);
        const opening = Scope.provide(media.media.open(outputId), output.scope);
        const exit = yield* Effect.exit(opening);

        if (Exit.isSuccess(exit)) {
          output.media = exit.value;
          yield* observer.record({
            type: "cascade.output_started",
            payload: { ...describe, outputId, says },
          });
        } else yield* failOutput(output, mediaFailureCode(exit));

        return output;
      });

    const synthesize = (output: Output, queue: Queue.Queue<string, Cause.Done>) =>
      Effect.gen(function* () {
        const speech = yield* CascadeSpeechOutput;
        const delivery = output.media;

        if (delivery === null) return;
        yield* speech.synthesize(Stream.fromQueue(queue)).pipe(
          Stream.runForEach((audio) =>
            Effect.gen(function* () {
              yield* delivery.write(audio);
              const writtenAt = yield* Clock.currentTimeMillis;
              output.playbackEndsAt =
                Math.max(output.playbackEndsAt, playhead, writtenAt) +
                (audio.length / 2 / cascadeMediaOutputFormat.sampleRate) * 1_000;
              playhead = output.playbackEndsAt;
              output.chunkCount += 1;
              output.audioBytes += audio.length;

              if (output.chunkCount === 1)
                yield* deliver({
                  driver: "output",
                  type: "delivery_started",
                  outputId: output.outputId,
                });
            }),
          ),
        );
        yield* observer.record({
          type: "cascade.output_synthesized",
          payload: { ...describe, outputId: output.outputId, chunkCount: output.chunkCount },
        });
      }).pipe(
        Effect.catchTags({
          SpeechOutputFailed: ({ code }) => failOutput(output, code),
          MediaDeliveryFailed: ({ code }) => failOutput(output, code),
        }),
      );

    /** Its end delivered: the usage, then its end with when it finishes playing. */
    const endOutput = (output: Output) =>
      Effect.gen(function* () {
        if (output.synthesis !== null) yield* Fiber.await(output.synthesis);

        if (output.end !== "open" || output.media === null) return;
        const ended = yield* Effect.exit(output.media.end);

        if (Exit.isFailure(ended)) return yield* failOutput(output, mediaFailureCode(ended));
        output.end = "delivered";
        yield* observer.record({
          type: "cascade.output_delivered",
          payload: { ...describe, outputId: output.outputId, chunkCount: output.chunkCount },
        });
        yield* reportUsage(output);
        const now = yield* Clock.currentTimeMillis;
        yield* deliver({
          driver: "output",
          type: "delivery_stopped",
          outputId: output.outputId,
          playbackEndsAt: output.chunkCount === 0 ? now : Math.ceil(output.playbackEndsAt),
        });
      });

    /**
     * Cancels an output still in flight: the browser clears it before any later command, such as
     * the release, reaches the attachment. No fiber of the command's sender is in its scope.
     */
    const cancelOutput = (output: Output) =>
      Effect.gen(function* () {
        if (output.end !== "open") return;
        output.end = "cancelled";
        playhead = 0;
        yield* stopFiber(output.synthesis);
        yield* Scope.close(output.scope, Exit.void);
        yield* observer.record({
          type: "cascade.output_cancelled",
          payload: { ...describe, outputId: output.outputId, chunkCount: output.chunkCount },
        });
        yield* reportUsage(output);
      });

    /** Tells the browser to stop an output whose end was delivered, which it may still play. */
    const stopDelivered = (outputId: string) =>
      Effect.suspend(() => {
        playhead = 0;

        return media.attached ? media.media.stop(outputId) : Effect.void;
      });

    // Model.

    const respond = (responseId: string, request: ModelRequest) =>
      Effect.gen(function* () {
        const output = yield* openOutput(responseId, "reply");

        const work = withServices(
          Effect.gen(function* () {
            const model = yield* CascadeLanguageModel;

            const handle = (event: LanguageModelEvent): Effect.Effect<void> => {
              switch (event.kind) {
                case "text":
                  return deliver({ driver: "model", type: "text", responseId, text: event.text });
                case "output_item":
                  return Effect.andThen(
                    observer.record({
                      type: "cascade.model_output_item",
                      payload: {
                        ...describe,
                        outputId: responseId,
                        itemType: event.itemType,
                        characters: event.characters,
                      },
                    }),
                    deliver({ driver: "model", type: "item_ended", responseId }),
                  );
                case "tool_call":
                  return Effect.andThen(
                    observer.toolCall({
                      callId: event.callId,
                      responseId,
                      argumentsBytes: new TextEncoder().encode(event.arguments).byteLength,
                    }),
                    deliver({
                      driver: "model",
                      type: "tool_call",
                      responseId,
                      callId: event.callId,
                      name: event.name,
                      arguments: event.arguments,
                    }),
                  );
                case "usage":
                  return Effect.andThen(
                    observer.record({
                      type: "cascade.model_usage",
                      payload: {
                        ...describe,
                        outputId: responseId,
                        model: event.model,
                        inputTokens: event.inputTokens,
                        outputTokens: event.outputTokens,
                      },
                    }),
                    deliver({
                      driver: "model",
                      type: "usage",
                      responseId,
                      provider: model.usage.provider,
                      model: event.model,
                      inputTokens: event.inputTokens,
                      outputTokens: event.outputTokens,
                    }),
                  );
                case "retry":
                  // The provider refused an attempt before answering and is asked again: only
                  // package 7's record of it, since a retry does not start the answer.
                  return observer.record({
                    type: "cascade.model_retry",
                    payload: {
                      ...describe,
                      outputId: responseId,
                      refusal: event.refusal,
                      attempt: event.attempt,
                      waitMs: event.waitMs,
                    },
                  });
              }
            };

            yield* model.respond(providerRequest(request, input.settings)).pipe(
              Stream.runForEach(handle),
              Effect.andThen(deliver({ driver: "model", type: "completed", responseId })),
              Effect.catchTag("LanguageModelFailed", ({ code, refusal }) =>
                Effect.gen(function* () {
                  // Its synthesis stops at once and the browser hears the output failed, never
                  // ended, as package 7 failed it; the Run's Ending clears what remains of it.
                  if (output.end === "open" && output.media !== null) {
                    yield* stopFiber(output.synthesis);
                    yield* output.media.fail(code);
                  }

                  // A provider's refusal also names its reason and the attempts made.
                  yield* observer.record({
                    type: "cascade.output_failed",
                    payload:
                      refusal === undefined
                        ? { ...describe, outputId: output.outputId, code }
                        : {
                            ...describe,
                            outputId: output.outputId,
                            code,
                            refusal: refusal.reason,
                            attempts: refusal.attempts,
                          },
                  });
                  yield* deliver({ driver: "model", type: "failed", responseId, code });
                }),
              ),
            );
          }),
        );

        if (work === null)
          return yield* deliver({
            driver: "model",
            type: "failed",
            responseId,
            code: "cascade_media_unavailable",
          });
        responses.set(responseId, yield* Effect.forkIn(work, scope));
      });

    // Speech input.

    /** The opportunity closed: the browser is told, and the audio it forwarded is reported. */
    const closeListening = (opportunity: Listening) =>
      Effect.gen(function* () {
        if (opportunity.done) return false;
        opportunity.done = true;

        if (listening === opportunity) listening = null;

        if (opportunity.input !== null) yield* opportunity.input.close;
        yield* closeScope(opportunity.scope);

        const audioMs = audioMilliseconds(
          opportunity.audioBytes,
          cascadeMediaInputFormat.sampleRate,
        );

        if (opportunity.mediaId !== null) {
          const counts = opportunity.input?.counts() ?? { accepted: 0, discarded: 0 };
          const named = { ...describe, opportunityId: opportunity.mediaId };
          yield* observer.record({
            type: "cascade.listening_closed",
            payload: {
              ...named,
              acceptedChunks: counts.accepted,
              discardedChunks: counts.discarded,
            },
          });
          yield* observer.record({
            type: "cascade.speech_input_usage",
            payload: { ...named, audioMs },
          });
        }

        const speech = services === null ? null : Context.get(services, CascadeSpeechInput);

        if (speech !== null)
          yield* deliver({
            driver: "speech_input",
            type: "usage",
            opportunityId: opportunity.opportunityId,
            provider: speech.usage.provider,
            model: speech.usage.model,
            audioMs,
          });
        yield* Deferred.succeed(opportunity.closed, undefined);

        return true;
      });

    /** One opportunity, from the browser's offer to its admitted turn or its settlement. */
    const hear = (opportunity: Listening, afterOutputId: string | null) =>
      Effect.gen(function* () {
        const cascadeMedia = yield* CascadeMedia;
        const speech = yield* CascadeSpeechInput;
        const offered = yield* Scope.provide(cascadeMedia.listen(afterOutputId), opportunity.scope);
        opportunity.mediaId = offered.opportunityId;
        opportunity.input = offered;
        yield* observer.record({
          type: "cascade.listening_opened",
          payload: { ...describe, opportunityId: offered.opportunityId, afterOutputId },
        });
        yield* deliver({
          driver: "speech_input",
          type: "listening",
          opportunityId: opportunity.opportunityId,
        });
        const recognition = yield* Scope.provide(speech.open, opportunity.scope);

        // The audio streams until the opportunity closes; a requested settlement closes it, then
        // asks speech input to settle what it was sent.
        const feed = Effect.all(
          [
            offered.audio.pipe(
              Stream.runForEach((audio) => {
                opportunity.audioBytes += audio.length;

                return recognition.ingest(audio);
              }),
            ),
            Deferred.await(opportunity.settle).pipe(Effect.andThen(offered.close)),
          ],
          { concurrency: "unbounded", discard: true },
        ).pipe(Effect.andThen(recognition.finalize));

        const heard = (event: SpeechInputEvent) =>
          Effect.gen(function* () {
            switch (event.kind) {
              case "transcript":
                if (!event.final) return null;

                // Speech started: the first words recognized since the opportunity, or its last
                // end of turn without words, opened.
                if (opportunity.pending.trim() === "" && event.text.trim() !== "")
                  yield* deliver({ driver: "speech_input", type: "speech_started" });
                opportunity.pending += event.text;
                yield* deliver({
                  driver: "speech_input",
                  type: "transcript",
                  text: event.text,
                  final: true,
                });

                return null;
              case "finalized":
                return opportunity.settling ? ("settled" as const) : null;
              case "turn_ended":
                // Once settling, the settlement, not a turn end, ends the participant's speech.
                if (opportunity.settling) return null;

                if (opportunity.pending.trim() === "") {
                  opportunity.pending = "";
                  yield* observer.record({
                    type: "cascade.turn_ignored",
                    payload: { ...describe, opportunityId: offered.opportunityId, reason: "empty" },
                  });

                  return null;
                }

                return "turn" as const;
            }
          });

        const ended = yield* Stream.merge(
          Stream.drain(Stream.fromEffect(feed)),
          recognition.events,
        ).pipe(
          Stream.mapEffect(heard),
          Stream.filter((end) => end !== null),
          Stream.runHead,
        );

        const text = opportunity.pending.trim();

        if (!(yield* closeListening(opportunity)) || Option.isNone(ended)) return;
        const item = text === "" ? null : `commit-${String((turns += 1))}`;
        const named = { ...describe, opportunityId: offered.opportunityId };

        if (ended.value === "settled") {
          yield* observer.record({
            type: "cascade.input_settled",
            payload: { ...named, itemId: item, characters: text.length },
          });

          return yield* deliver({ driver: "speech_input", type: "finalized" });
        }

        yield* observer.record({
          type: "cascade.turn_admitted",
          payload: { ...named, itemId: item ?? "", characters: text.length },
        });
        yield* deliver({ driver: "speech_input", type: "turn_ended" });
      }).pipe(
        Effect.catchTags({
          SpeechInputFailed: ({ code }) => listeningFailed(opportunity, code),
          MediaDeliveryFailed: ({ code }) => listeningFailed(opportunity, code),
        }),
      );

    const listeningFailed = (opportunity: Listening, code: string) =>
      Effect.gen(function* () {
        yield* observer.record({ type: "cascade.input_failed", payload: { ...describe, code } });
        yield* closeListening(opportunity);
        yield* deliver({ driver: "speech_input", type: "failed", code });
      });

    const listen = (opportunityId: string, afterOutputId: string | null) =>
      Effect.gen(function* () {
        const opportunity: Listening = {
          opportunityId,
          scope: yield* Scope.fork(scope),
          settle: yield* Deferred.make<void>(),
          closed: yield* Deferred.make<void>(),
          mediaId: null,
          input: null,
          fiber: null,
          settling: false,
          pending: "",
          audioBytes: 0,
          done: false,
        };

        // One opportunity at a time: a new one replaces any other.
        if (listening !== null) yield* discardListening(listening);
        listening = opportunity;
        const work = withServices(hear(opportunity, afterOutputId));

        if (work === null) return yield* listeningFailed(opportunity, "cascade_media_unavailable");
        opportunity.fiber = yield* Effect.forkIn(work, scope);
      });

    /**
     * Settles what the open opportunity heard; with none open there is nothing to settle. Asked
     * again while it settles, it answers once the opportunity closed, with nothing more to settle.
     */
    const finalize = Effect.gen(function* () {
      const opportunity = listening;

      if (opportunity === null || opportunity.done)
        return yield* deliver({ driver: "speech_input", type: "finalized" });

      if (opportunity.settling)
        return yield* fork(
          Effect.andThen(
            Deferred.await(opportunity.closed),
            deliver({ driver: "speech_input", type: "finalized" }),
          ),
        );
      opportunity.settling = true;
      yield* Deferred.succeed(opportunity.settle, undefined);
    });

    const discardListening = (opportunity: Listening) =>
      Effect.gen(function* () {
        yield* stopFiber(opportunity.fiber);
        yield* closeListening(opportunity);
      });

    const discard = Effect.gen(function* () {
      if (listening !== null) yield* discardListening(listening);
      yield* deliver({ driver: "speech_input", type: "discarded" });
    });

    // Session.

    const release = Effect.gen(function* () {
      const answered = released;
      released = true;
      media.close("released");

      if (!answered)
        yield* input.deliver({
          driver: "session",
          type: "released",
          status: "ok",
          timedOut: false,
        });
      yield* closeScope(scope);
    });

    const detached = () => {
      const reason = released ? "released" : "browser_closed";
      Effect.runForkWith(runtime)(
        Effect.andThen(
          observer.record({ type: "cascade.media_detached", payload: { ...describe, reason } }),
          deliver({ driver: "session", type: "detached" }),
        ),
      );
    };

    const speechInputCommand = (sent: Extract<CascadeCommand, { driver: "speech_input" }>) => {
      switch (sent.op) {
        case "listen":
          return listen(sent.opportunityId, sent.afterOutputId);
        case "finalize":
          return finalize;
        case "discard":
          return discard;
      }
    };

    const command = (sent: CascadeCommand): Effect.Effect<void> =>
      Effect.suspend(() => {
        switch (sent.driver) {
          case "session":
            if (sent.op === "open") {
              opened = true;

              return Effect.void;
            }

            return release;
          case "speech_input":
            return speechInputCommand(sent);
          case "model":
            if (sent.op === "respond") return respond(sent.responseId, sent.request);

            return stopFiber(responses.get(sent.responseId) ?? null);
          case "output":
            return outputCommand(sent);
        }
      });

    const outputCommand = (sent: Extract<CascadeCommand, { driver: "output" }>) =>
      Effect.gen(function* () {
        switch (sent.op) {
          case "synthesize": {
            const output =
              outputs.get(sent.outputId) ?? (yield* openOutput(sent.outputId, "sentence"));

            if (output.end !== "open") return;
            output.submitted += sent.text;

            if (output.text === null) {
              const queue = yield* Queue.unbounded<string, Cause.Done>();
              output.text = queue;
              const work = withServices(synthesize(output, queue));

              if (work === null) return yield* failOutput(output, "cascade_media_unavailable");
              output.synthesis = yield* Effect.forkIn(work, scope);
            }

            yield* Queue.offer(output.text, sent.text);

            return;
          }

          case "finish": {
            const output = outputs.get(sent.outputId);

            if (output === undefined) return;

            if (output.text !== null) yield* Queue.end(output.text);

            return yield* fork(endOutput(output));
          }

          case "cancel": {
            const output = outputs.get(sent.outputId);

            if (output?.end === "delivered") yield* stopDelivered(sent.outputId);
            else if (output !== undefined) yield* cancelOutput(output);

            return yield* deliver({ driver: "output", type: "cleared", outputId: sent.outputId });
          }

          case "stop": {
            // Without an identity, whatever the browser may still play: an output in flight, or
            // one delivered whose audio has not had time to finish.
            const now = yield* Clock.currentTimeMillis;

            const targets =
              sent.outputId === null
                ? [...outputs.values()].filter(
                    (output) => output.end === "open" || output.playbackEndsAt > now,
                  )
                : [outputs.get(sent.outputId)];

            for (const output of targets) {
              if (output === undefined) continue;

              if (output.end === "delivered") yield* stopDelivered(output.outputId);
              else yield* cancelOutput(output);
            }

            return yield* deliver({ driver: "output", type: "cleared", outputId: sent.outputId });
          }
        }
      });

    const attach = (request: Request): Effect.Effect<Response> =>
      Effect.gen(function* () {
        if (!opened || released)
          return Response.json({ error: "cascade_media_unavailable" }, { status: 409 });

        if (media.attached)
          return Response.json({ error: "cascade_media_already_attached" }, { status: 409 });
        const accepted = acceptMediaAttachment(request);

        if (accepted === null)
          return Response.json({ error: "cascade_media_upgrade_required" }, { status: 426 });
        media.attach(accepted.socket, detached);
        // Each provider uses the settings the Run was prepared with.
        services = yield* Layer.buildWithScope(
          Layer.mergeAll(
            input.providers.pipe(
              Layer.provide(Layer.succeed(CascadeProviderSettings, input.settings.providers)),
            ),
            Layer.succeed(CascadeMedia, media.media),
          ),
          scope,
        );
        yield* observer.record({ type: "cascade.media_attached", payload: { ...describe } });
        yield* fork(deliver({ driver: "session", type: "connected", sessionId: input.sessionId }));

        return accepted.response;
      });

    return {
      command,
      attach,
      close: Effect.gen(function* () {
        released = true;
        media.close("released");
        yield* closeScope(scope);
      }),
    };
  });
}

/**
 * The session of a Run this process did not start, as after a restart: its media and provider
 * work are gone. No command reaches a provider, each is reported unavailable, and the release
 * finds nothing left open, as package 7's kit answers then (`runtimeSession.ts`).
 */
export function lostCascadeSession(
  deliver: (raw: CascadeRaw) => Effect.Effect<void>,
): CascadeSession {
  return {
    command: (sent) =>
      sent.driver === "session" && sent.op === "open"
        ? Effect.void
        : deliver(
            sent.driver === "session"
              ? { driver: "session", type: "released", status: "ok", timedOut: false }
              : { driver: "session", type: "unavailable", command: sent },
          ),
    attach: () =>
      Effect.succeed(Response.json({ error: "cascade_media_unavailable" }, { status: 409 })),
    close: Effect.void,
  };
}

/** A language-model request as package 7's contract carries it, under the prepared settings. */
function providerRequest(
  request: ModelRequest,
  settings: CascadeSessionSettings,
): LanguageModelRequest {
  return {
    history: request.history.map(({ role, text }) => ({ role, text })),
    instructions: { kind: "literal", text: request.instructions },
    operationalInstructions: "",
    tools: request.tools.map(({ name, description }) => ({
      type: "function",
      name,
      description,
      parameters: noParameters,
    })),
    toolChoice: request.toolChoice,
    maxOutputTokens: settings.maxOutputTokens,
    reasoning: settings.reasoning,
  };
}

function mediaFailureCode<A>(exit: Exit.Exit<A, Readonly<{ code: string }>>): string {
  if (Exit.isSuccess(exit)) return "media_delivery_failed";

  return Option.match(Cause.findErrorOption(exit.cause), {
    onNone: () => "media_delivery_failed",
    onSome: (error) => error.code,
  });
}

/** The length of 16-bit mono PCM audio at the given sample rate, in whole milliseconds. */
function audioMilliseconds(bytes: number, sampleRate: number): number {
  return Math.round((bytes / 2 / sampleRate) * 1000);
}
