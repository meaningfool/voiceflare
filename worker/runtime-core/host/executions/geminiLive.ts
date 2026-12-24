/**
 * Gemini Live's part of the host: a Start with the `ws-media-v1` profile prepares Gemini Live's
 * settings, refuses a Run that would not fit one Gemini session, then opens Gemini's session
 * with the first view's setup once the Run exists, and answers with the formats the page sends and
 * plays. The page then attaches its media WebSocket (`/attachment`), once, to the Run's media
 * session (`worker/media/mediaSession.ts`); the driver carries the audio between it and Gemini's
 * session and turns everything else Gemini says into the inbox's messages
 * (`executions/geminiLive/driver.ts`).
 *
 * - The Start's execution settings name every setting: the model, `gemini-4-live`, the one Gemini
 *   Live has, the voice and the voice activity detection's end-of-speech sensitivity and silence
 *   (`providers/geminiLive/settings.ts`); the catalog recommends the voice `Kore`, low sensitivity
 *   and 2 s of silence, a patient starting point. Settings Gemini Live does not take,
 *   or a Start that leaves one out, are refused before any socket opens, as is a language it does
 *   not support. Its thinking stays pinned, `MINIMAL`, with `finish` as `BLOCKING`, and Gemini's
 *   language comes from the Start's, whatever its case (`en` as `en-US`, `fr` as `fr-FR`).
 *   Interruption allowed interrupts Gemini's reply when it hears speech; not allowed, it does not
 *   (`NO_INTERRUPTION`).
 * - Runtime is the one authority for the length of a Run on Gemini: a conversation whose duration
 *   and closing cap together reach 10 minutes is refused, as the input it is, before any socket
 *   opens: one Gemini session carries the whole Run, closing included, and socket swaps are not
 *   built.
 * - Gemini's session dies with the object, so the part stores no call: a restart has nothing to
 *   hang up, and its fresh Performer reports the last answer from the stored handle.
 * - A Gemini session lost before the Run ends, a `goAway` included, is a provider failure.
 * - The log keeps one record per Gemini message, without its content, but for a transcript's
 *   fragments: the message that ends the participant's speech or the model's turn carries the first
 *   one's time and their count, and the Run's summary those that nothing closed.
 *
 * The part brings its own connection, Google's unless the Runtime's entry gives another, and
 * declares its own diagnostic kinds. It applies the voice Gate's `noTools` at Gemini's edge: Gemini
 * is never given the tools (`geminiLiveGate.ts`). A local build may host Gemini Live on the stand-in at Google's edge
 * (`worker/providers/geminiLive/testing/standIn.ts`), which reads no key: the Start is still
 * refused without Google's key, as on Google.
 *
 * Piece: host
 * Implements: none
 * I/O: Gemini Live's session, its model metadata and the page's media attachment.
 */
import { Context, Effect, Layer, Option, Redacted, Result, Schema } from "effect";
import {
  geminiLiveConnector,
  GeminiLiveConnector,
  type GeminiLiveConnectorLayer,
} from "../../../providers/geminiLive/connection.ts";
import { geminiLiveDiagnostics } from "../../../providers/geminiLive/diagnostics.ts";
import {
  geminiLiveCredentials,
  geminiLiveResultWarnings,
  geminiLiveUsageDeclarations,
} from "../../../providers/geminiLive/usage.ts";
import {
  decodeGeminiLiveExecutionSettings,
  geminiLiveExecutionSettingsSchema,
  geminiLiveLanguageCodes,
  geminiLiveLanguages,
  geminiLiveRecommendedSettings,
  type GeminiLiveExecutionSettings,
} from "../../../providers/geminiLive/settings.ts";
import {
  geminiLiveModel,
  geminiLiveModelName,
  type GeminiTurnSettings,
} from "../../../providers/geminiLive/wire.ts";
import { missingCredentialsRefusal } from "../../../shared/contracts/conversationSelection.ts";
import { checkProviderLanguage, unsupportedLanguage } from "../../../shared/contracts/languages.ts";
import {
  connectionPayloadSchema,
  wsMediaConnectionProfile,
  type ConnectionSetup,
} from "../../../shared/contracts/runtimeConnection.ts";
import { defaultMaximumClosingDurationMs } from "../../../shared/contracts/runtimeLifecyclePolicy.ts";
import { wsMediaFormats } from "../../../shared/contracts/wsMedia.ts";
import type { GateTestOptions } from "../../../shared/contracts/gateTestOptions.ts";
import type { AttachmentSocket } from "../../../media/mediaSession.ts";
import type { Interruption } from "../../executions/contract/interruption.ts";
import { geminiLiveDriver } from "../../executions/geminiLive/driver.ts";
import type { GeminiLiveCommand, GeminiLiveRaw } from "../../executions/geminiLive/messages.ts";
import {
  geminiLiveCapabilities,
  geminiLiveExecution,
} from "../../executions/geminiLive/performer.ts";
import { HostBackground } from "../background.ts";
import type {
  ExecutionOffer,
  ExecutionSelection,
  ExecutionStartCheck,
  ExecutionStartRefusal,
  HostedExecution,
} from "../declaration.ts";
import {
  acceptedAttachment,
  attachmentTokenRefused,
  makeAttachmentToken,
  offersAttachmentToken,
} from "../attachmentToken.ts";
import { withDeclaredUsage } from "../declaredUsage.ts";
import { executionDiagnostic } from "../diagnosticCatalog.ts";
import type { UnclosedFragments } from "../hostDiagnostics.ts";
import { ProviderFailed, RequestConflict, RequestInvalid, Unavailable } from "../errors.ts";
import { interruptionOf, type ExecutionHosting, type StartFailure } from "../execution.ts";
import { settingsJsonSchema } from "../executionSettings.ts";
import { HostCredentials, HostGate } from "../services.ts";
import type { StoredStart } from "../storedState.ts";
import { RunStore, type RunStoreService } from "../store.ts";
import { reachesGemini } from "./geminiLiveGate.ts";

/** Gemini Live's catalog id. */
const executionId = "gemini-live";

/** Google AI Studio's key, the one credential Gemini Live needs. */
const [geminiKeyName] = geminiLiveCredentials;

/**
 * The longest Run one Gemini session carries, closing included: Google's session limit is about
 * 10 minutes, and the first slice builds no socket swap (`docs/plans/ws-media-v1.md`).
 */
const geminiLiveSessionLimitMs = 600_000;

/**
 * A Run's prepared settings, as its Start keeps them: the model, and Gemini's language code, any
 * language tag Gemini names.
 */
const GeminiLiveSettings = Schema.Struct({
  model: Schema.Literal(geminiLiveModelName),
  voiceName: Schema.String,
  languageCode: Schema.NonEmptyString,
  turns: Schema.Struct({
    activityHandling: Schema.Literals(["START_OF_ACTIVITY_INTERRUPTS", "NO_INTERRUPTION"]),
    endOfSpeechSensitivity: Schema.Literals(["END_SENSITIVITY_LOW", "END_SENSITIVITY_HIGH"]),
    silenceDurationMs: Schema.Int,
  }),
});

type GeminiLiveSettings = typeof GeminiLiveSettings.Type;

const decodeSettings = Schema.decodeUnknownSync(GeminiLiveSettings, { onExcessProperty: "error" });

/**
 * Gemini Live's check of a Start's settings and language, at Start and in the catalog's input check
 * alike: every setting it declares, and a language it supports, whatever its case, as Gemini names
 * it (`geminiLiveLanguageCodes`).
 */
function readStart(
  start: Pick<ExecutionStartCheck, "executionSettings" | "language">,
): Result.Result<
  Readonly<{ chosen: GeminiLiveExecutionSettings; languageCode: string }>,
  ExecutionStartRefusal
> {
  const chosen = decodeGeminiLiveExecutionSettings(start.executionSettings);

  if (chosen === null) return Result.fail("invalid_execution_settings");

  return Result.flatMap(
    checkProviderLanguage(geminiLiveLanguages, start.language, chosen.voice),
    (language) => {
      const languageCode = geminiLiveLanguageCodes[language];

      return languageCode === undefined
        ? Result.fail(unsupportedLanguage(start.language))
        : Result.succeed({ chosen, languageCode });
    },
  );
}

function prepareSettings(
  languageCode: string,
  interruption: Interruption,
  chosen: GeminiLiveExecutionSettings,
): GeminiLiveSettings {
  const turns: GeminiTurnSettings = {
    activityHandling:
      interruption === "allowed" ? "START_OF_ACTIVITY_INTERRUPTS" : "NO_INTERRUPTION",
    endOfSpeechSensitivity: chosen.endOfSpeechSensitivity,
    silenceDurationMs: chosen.silenceDurationMs,
  };

  return { model: chosen.model, voiceName: chosen.voice, languageCode, turns };
}

/**
 * What the Start's reply reports of the settings Gemini's session was set up with, which Lab keeps
 * for the run page: the model, with no output cap, since Gemini Live sets none.
 */
function summarizeSettings(settings: GeminiLiveSettings) {
  return {
    model: settings.model,
    thinkingLevel: "MINIMAL",
    voice: settings.voiceName,
    endOfSpeechSensitivity: settings.turns.endOfSpeechSensitivity,
    silenceDurationMs: settings.turns.silenceDurationMs,
  };
}

/** An empty JSON object: what a Start may give where Gemini Live reads nothing. */
const isEmptyObject = (value: Schema.Json | undefined) =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  Object.keys(value).length === 0;

/** What the session limit reads of a conversation's input: its duration and its closing cap. */
const Durations = Schema.Struct({
  durationMs: Schema.Finite,
  maximumClosingDurationMs: Schema.optional(Schema.Finite),
});

const readDurations = Schema.decodeUnknownOption(Durations);

/**
 * Whether one Gemini session carries the conversation: its duration and closing cap together stay
 * under the session limit. An input that names neither is left to its contract's own check.
 */
function fitsOneSession(agentInput: unknown): boolean {
  return Option.match(readDurations(agentInput), {
    onNone: () => true,
    onSome: ({ durationMs, maximumClosingDurationMs }) =>
      durationMs + (maximumClosingDurationMs ?? defaultMaximumClosingDurationMs) <
      geminiLiveSessionLimitMs,
  });
}

/** The `ws-media-v1` profile: the page sends no input; its Start's reply is the formats. */
const wsMediaConnectionSetup: ConnectionSetup = {
  profile: wsMediaConnectionProfile,
  validate: () => Promise.resolve({ fingerprint: wsMediaConnectionProfile }),
};

/** The connection input a `ws-media-v1` Start may carry: none, or an empty object. */
const acceptsConnectionInput = (input: Schema.Json | undefined) =>
  input === undefined || isEmptyObject(input);

const refuse = (failure: StartFailure["failure"]) =>
  Effect.fail<StartFailure>({ failure, acceptance: "not_accepted" });

function executionOf(interruption: Interruption) {
  return withDeclaredUsage(geminiLiveExecution({ interruption }), geminiLiveUsageDeclarations);
}

/** The diagnostic kinds Gemini Live's part records beside the host's (`diagnosticCatalog.ts`). */
const ownDiagnostics = {
  "gemini_live.session_opened": executionDiagnostic({
    version: 2,
    about:
      "Gemini's session opened: the model asked for, its resolved version when Google names one, and the voice and turn handling it was set up with.",
    visibility: "operational",
    severity: "info",
    payload: geminiLiveDiagnostics["gemini_live.session_opened"],
  }),
  "gemini_live.session_lost": executionDiagnostic({
    version: 2,
    about:
      "Gemini's session could not open, or ended without the Run asking: its code, and why in Runtime's own words, never Google's.",
    visibility: "operational",
    severity: "error",
    payload: geminiLiveDiagnostics["gemini_live.session_lost"],
  }),
  "gemini_live.provider_message": executionDiagnostic({
    // Version 3: the transcript fragments a message closes joined the payload.
    version: 3,
    about:
      "One of Gemini's server messages other than audio alone, without its content: its kinds, what it held and its model turn. A message that held only a transcript's fragments has none: the message that closes the transcript carries the first one's time and their count.",
    visibility: "trace",
    severity: "info",
    payload: geminiLiveDiagnostics["gemini_live.provider_message"],
  }),
  "gemini_live.output_played": executionDiagnostic({
    version: 2,
    about:
      "The page said an output finished playing, and how long after the playhead's end: a diagnostic only, which ends no wait.",
    visibility: "trace",
    severity: "info",
    payload: geminiLiveDiagnostics["gemini_live.output_played"],
  }),
  "gemini_live.turn_audio": executionDiagnostic({
    version: 2,
    about:
      "One model turn's audio, once it ended: how long, the frames the page got and the output they played as.",
    visibility: "trace",
    severity: "info",
    payload: geminiLiveDiagnostics["gemini_live.turn_audio"],
  }),
};

/** The fragments of one transcript that arrived so far, which nothing closed yet. */
type TranscriptFragments = Pick<UnclosedFragments, "firstFragmentAt" | "fragmentCount">;

/** The transcripts' fragments one message closes, the participant's and the agent's. */
type ClosedFragments = {
  inputFragments?: TranscriptFragments;
  outputFragments?: TranscriptFragments;
};

/** `open` with one more fragment, or the first, at `at`. */
const withFragment = (open: TranscriptFragments | null, at: number): TranscriptFragments =>
  open === null
    ? { firstFragmentAt: at, fragmentCount: 1 }
    : { ...open, fragmentCount: open.fragmentCount + 1 };

/**
 * Folds the fragments of the transcripts Gemini sends into the message that closes them. What it
 * transcribes of the participant while their speech is open, between its `activity_start` and its
 * `activity_end`, is a fragment; a transcript that comes once their speech ended is their whole
 * turn's, a message like another. Every transcript of the agent is a fragment. The participant's are
 * closed by their speech's end, the agent's by the cut of its turn, and either by the turn's end.
 */
function foldTranscripts() {
  let speaking = false;
  let input: TranscriptFragments | null = null;
  let output: TranscriptFragments | null = null;

  return {
    /**
     * Takes in a message's events, received at `at`, in the order they act: the fragments the
     * message closes, or null when it held nothing but fragments, and has no record of its own.
     */
    take(events: readonly string[], at: number): ClosedFragments | null {
      const closed: ClosedFragments = {};
      let whole = false;

      const closeInput = () => {
        if (input !== null) closed.inputFragments = input;
        input = null;
      };

      const closeOutput = () => {
        if (output !== null) closed.outputFragments = output;
        output = null;
      };

      for (const event of events) {
        if (event === "output_transcript") {
          output = withFragment(output, at);
          continue;
        }

        if (event === "input_transcript" && speaking) {
          input = withFragment(input, at);
          continue;
        }

        whole = true;

        if (event === "activity_start") speaking = true;

        if (event === "activity_end") {
          speaking = false;
          closeInput();
        }

        if (event === "interrupted") closeOutput();

        if (event === "turn_complete") {
          closeInput();
          closeOutput();
        }
      }

      return whole ? closed : null;
    },
    /** The fragments nothing closed. */
    unclosed: (): readonly UnclosedFragments[] => [
      ...(input === null ? [] : [{ providerEventType: "input_transcript", ...input }]),
      ...(output === null ? [] : [{ providerEventType: "output_transcript", ...output }]),
    ],
  };
}

type HostServices = Readonly<{
  background: HostBackground["Service"];
  store: RunStoreService;
  credentials: HostCredentials["Service"];
  connection: GeminiLiveConnector["Service"];
  gate: HostGate["Service"];
  /** The host's own services, its clock among them, which the sockets' callbacks run with. */
  runtime: Context.Context<never>;
}>;

/** A `WebSocketPair`'s two ends, as the platform makes them for an upgrade. */
type Pair = readonly [client: WebSocket, server: AttachmentSocket];

function geminiLiveHost(
  services: HostServices,
  pair: () => Pair,
): ExecutionHosting<GeminiLiveRaw, GeminiLiveCommand, typeof ownDiagnostics> {
  const { store, credentials, background } = services;
  const geminiKey = () => credentials.credential(geminiKeyName);
  const runSync = Effect.runSyncWith(services.runtime);
  const runFork = Effect.runForkWith(services.runtime);
  const clockNow = () => runSync(Effect.clockWith((clock) => clock.currentTimeMillis));
  // The media session's pacing: each tick on the host's clock, in a fiber of its own.
  const after = (delayMs: number, tick: () => void) => {
    runFork(Effect.andThen(Effect.sleep(delayMs), Effect.sync(tick)));
  };

  return (context) => {
    let sessionId: string | null = null;
    // The Run's attachment token, made once its Start is answered, held here alone.
    let attachmentToken: string | null = null;
    /** The voice Gate's options the Run applies, from its Start. */
    let gateOptions: GateTestOptions | null = null;
    const transcripts = foldTranscripts();

    const driver = geminiLiveDriver(
      services.connection,
      {
        deliver: (raw) => runSync(context.deliver(raw)),
        queue: (raw) => context.queue(raw),
        now: clockNow,
        after,
        strategy: () =>
          context.lifecycle()?.finalOutput?.played === true
            ? "graceful_agent_completion"
            : "hard_stop",
        observeFrame: (kinds, events, turn) => {
          const at = clockNow();
          const closed = transcripts.take(events, at);

          if (closed !== null)
            context.record("gemini_live.provider_message", at, {
              kinds: [...kinds],
              events: [...events],
              turn,
              ...closed,
            });
        },
        observeTurn: (turn, audioMs, chunkCount, outputId) =>
          context.record("gemini_live.turn_audio", clockNow(), {
            turn,
            audioMs,
            chunkCount,
            outputId,
          }),
        observePlayed: (outputId, driftMs) =>
          context.record("gemini_live.output_played", clockNow(), { outputId, driftMs }),
        observeLost: (code, reason) =>
          context.record("gemini_live.session_lost", clockNow(), { code, reason }),
      },
      // Named for the Run: Google's session has no name of its own on the wire.
      () => sessionId ?? executionId,
    );

    return {
      prepare: (request) =>
        Effect.gen(function* () {
          const { execution } = request.selection;

          if (execution.id !== executionId || execution.version !== 1)
            return yield* refuse(
              new RequestConflict({ code: "conversation_selection_unavailable" }),
            );

          if (request.profile !== wsMediaConnectionProfile)
            return yield* refuse(new RequestConflict({ code: "connection_profile_unavailable" }));
          const read = readStart(request);

          if (Result.isFailure(read))
            return yield* refuse(new RequestInvalid({ code: read.failure }));

          if (!fitsOneSession(request.execution.agentInput))
            return yield* refuse(new RequestInvalid({ code: "invalid_conversation_input" }));

          if (!acceptsConnectionInput(request.connection.input))
            return yield* refuse(new RequestInvalid({ code: "invalid_connection_input" }));

          if (geminiKey() === null)
            return yield* refuse(
              new Unavailable({ code: missingCredentialsRefusal(geminiLiveCredentials) }),
            );
          const interruption = interruptionOf(request);

          return {
            settings: prepareSettings(read.success.languageCode, interruption, read.success.chosen),
            execution: executionOf(interruption),
          };
        }),
      executionOf: (kept) => executionOf(kept.interruption),
      connect: (kept, _request, act) =>
        Effect.gen(function* () {
          const now = Effect.clockWith((clock) => clock.currentTimeMillis);

          const setup = act.commands.find(
            (sent): sent is Extract<GeminiLiveCommand, { op: "setup" }> => sent.op === "setup",
          );

          if (setup === undefined)
            return yield* Effect.fail<StartFailure>({
              failure: new RequestConflict({ code: "runtime_controller_start_failed" }),
              acceptance: "accepted",
            });
          const settings = decodeSettings(kept.settings);
          const apiKey = geminiKey() ?? Redacted.make("");
          const gated = services.gate();

          if (gated !== null) {
            gateOptions = gated.options;
            context.record("gate.test_options", yield* now, gated.record);
          }

          yield* context.startup({ stage: "providerRequested", at: yield* now });

          const opening = yield* driver.open(setup.setup, settings, apiKey, kept.startupExpiresAt);

          if (!opening.ok) {
            yield* context.startup({
              stage: "providerCreated",
              at: yield* now,
              failure: true,
              cleanup: "not_needed",
            });
            context.record("gemini_live.session_lost", yield* now, {
              code: opening.code,
              reason: opening.status === null ? "" : `status ${String(opening.status)}`,
            });
            context.publish("session.failed", yield* now, { message: opening.code });
            yield* context.deliver({ type: "session.lost", code: opening.code });

            return yield* Effect.fail<StartFailure>({
              failure: new ProviderFailed({ code: "provider_call_failed" }),
              acceptance: "accepted",
            });
          }

          yield* context.startup({ stage: "providerCreated", at: yield* now });
          sessionId = `gemini-live-${kept.runId}`;
          attachmentToken = makeAttachmentToken();

          // The model's resolved version is recorded once Google names it: the Start never waits.
          yield* background.detach(
            Effect.flatMap(services.connection.modelVersion(apiKey), (version) =>
              Effect.flatMap(now, (at) =>
                Effect.sync(() =>
                  context.record("gemini_live.session_opened", at, {
                    model: geminiLiveModel,
                    version,
                    voiceName: settings.voiceName,
                    activityHandling: settings.turns.activityHandling,
                    endOfSpeechSensitivity: settings.turns.endOfSpeechSensitivity,
                    silenceDurationMs: settings.turns.silenceDurationMs,
                    languageCode: settings.languageCode,
                  }),
                ),
              ),
            ),
          );

          const diagnostics = { sessionId, settingsSummary: summarizeSettings(settings) };

          const answered: StoredStart = {
            ...kept,
            reply: { profile: wsMediaConnectionProfile, formats: wsMediaFormats, diagnostics },
          };
          store.keepStart(answered);

          return {
            reply: { formats: wsMediaFormats, attachmentToken },
            diagnostics,
            kept: answered,
          };
        }),
      replay: (kept) =>
        kept.reply?.profile !== wsMediaConnectionProfile
          ? null
          : {
              // The token the Run holds; none after a restart, which ended the Run.
              reply:
                attachmentToken === null
                  ? { formats: kept.reply.formats }
                  : { formats: kept.reply.formats, attachmentToken },
              diagnostics: Schema.decodeUnknownSync(connectionPayloadSchema)(
                kept.reply.diagnostics,
              ),
            },
      command: (sent) =>
        Effect.sync(() => {
          if (reachesGemini(sent, gateOptions)) driver.command(sent);
        }),
      providerMessage: (raw) =>
        raw.type === "session.ready" || raw.type === "ending.answered"
          ? null
          : {
              eventId: null,
              fragment:
                raw.type === "input.transcript" ||
                raw.type === "model.transcript" ||
                raw.type === "model.audio",
            },
      describe: (sent) => ({
        command: `gemini.${sent.op}`,
        id:
          sent.op === "ending"
            ? sent.directiveId
            : sent.op === "tool_answer"
              ? sent.callId
              : sent.op === "open_output" || sent.op === "end_output" || sent.op === "cancel_output"
                ? sent.outputId
                : null,
      }),
      unclosedFragments: transcripts.unclosed,
      sessionId: () => sessionId,
      toolCall: () => null,
      degradation: (code, phase) =>
        phase === "live" && code !== null && code.startsWith("gemini_")
          ? { kind: "session_failed", source: "gemini_live_execution", errorText: code }
          : null,
      attach: (request) =>
        Effect.sync(() => {
          // Checked first: a refused upgrade leaves the Run's one attachment free.
          if (!offersAttachmentToken(request, attachmentToken)) return attachmentTokenRefused();
          const phase = context.lifecycle()?.phase;

          if (sessionId === null || (phase !== "starting" && phase !== "live"))
            return Response.json({ error: "browser_attachment_unavailable" }, { status: 409 });
          const [client, server] = pair();

          if (!driver.attach(server))
            return Response.json({ error: "browser_attachment_conflict" }, { status: 409 });

          return acceptedAttachment(client);
        }),
      close: Effect.sync(() => driver.close()),
      // The session died with the object: nothing is left to reach.
      restore: () => Effect.sync(() => driver.close()),
      releaseLate: () => Effect.void,
    };
  };
}

/** The platform's `WebSocketPair`, as an upgrade's two ends. */
function platformPair(): Pair {
  const pair = new WebSocketPair();

  return [pair[0], pair[1]];
}

/** Gemini Live's settings, as the catalog publishes them, and those it recommends. */
const geminiLiveSettings = {
  schema: settingsJsonSchema(geminiLiveExecutionSettingsSchema),
  recommended: geminiLiveRecommendedSettings,
};

/**
 * What Gemini Live offers in the Runtime's catalog: one part, the model, on Google's API, whose
 * settings are the Start's whole. It refuses a conversation one Gemini session cannot carry as
 * the input it is.
 */
const geminiLiveOffer: ExecutionOffer = {
  parts: [
    {
      part: "model",
      providers: [
        {
          provider: "google",
          credential: geminiKeyName,
          settingsSchema: geminiLiveSettings.schema,
          recommended: geminiLiveSettings.recommended,
          languages: geminiLiveLanguages,
        },
      ],
    },
  ],
  settings: geminiLiveSettings,
  usage: geminiLiveUsageDeclarations,
  check: (start) =>
    Result.flatMap(readStart(start), () =>
      fitsOneSession(start.agentInput)
        ? Result.succeed(geminiLiveCredentials)
        : Result.fail("invalid_conversation_input"),
    ),
};

/**
 * Gemini Live's entry: it offers the one design it supports, provider-led, the same whatever it
 * needs.
 */
const geminiLiveSelection: ExecutionSelection = {
  id: executionId,
  name: "Gemini Live",
  capabilities: geminiLiveCapabilities,
  connections: [wsMediaConnectionSetup],
  warnings: geminiLiveResultWarnings,
  offer: () => geminiLiveOffer,
};

/**
 * Gemini Live, as a Runtime's entry plugs it into the host: on Google, or on the stand-in at
 * Google's edge, which only a local build's entry gives as its connection
 * (`worker/runtime.local.ts`) and which needs Google's key held all the same. The connection is
 * built once, in the Durable Object's scope.
 */
export function hostedGeminiLiveOn(
  options: Readonly<{ connection?: GeminiLiveConnectorLayer }> = {},
): HostedExecution {
  return {
    selection: geminiLiveSelection,
    // Gemini's session dies with the object: no call is stored.
    storesCalls: false,
    hosting: Effect.gen(function* () {
      const connection = Context.get(
        yield* Layer.build(options.connection ?? geminiLiveConnector()),
        GeminiLiveConnector,
      );

      const hosting = geminiLiveHost(
        {
          background: yield* HostBackground,
          store: yield* RunStore,
          credentials: yield* HostCredentials,
          connection,
          gate: yield* HostGate,
          runtime: yield* Effect.context<never>(),
        },
        platformPair,
      );

      return (on) => on(hosting, ownDiagnostics);
    }),
  };
}
