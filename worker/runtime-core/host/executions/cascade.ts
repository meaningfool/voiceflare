/**
 * Cascade's part of the host: a Start with the `ws-media-v1` profile prepares Cascade's settings,
 * one provider for each of its three parts, and answers with the formats the page sends and plays
 * once the Run exists. The page then attaches its media WebSocket (`/attachment`), once, to the
 * Run's media session (`worker/media/mediaSession.ts`); the driver carries the participant's audio
 * to Soniox's recognition, the model's replies through Soniox's speech to the page, and turns
 * everything else its providers say into the inbox's messages (`executions/cascade/driver.ts`).
 *
 * - The Start's execution settings name every setting of every part: Soniox's speech-to-text
 *   model and turn detection, Cerebras's model and reasoning effort, and Soniox's text-to-speech
 *   model and voice (`providers/cascade/settings.ts`). Settings Cascade does not take, or a Start
 *   that leaves one out, are refused before any provider work, as is a language its providers do
 *   not support; Soniox takes the Start's language whatever its case, as it names it.
 * - The interruption setting is Cascade's own to enforce: its input gate, not a provider, keeps
 *   speech over the agent out of the conversation (`executions/cascade/carryOut.ts`).
 * - Cascade's streams die with the object, so the part stores no call: a restart has nothing to
 *   hang up, and its fresh Performer reports the last answer from the stored handle (R12).
 * - A provider's operation lost before the Run ends is a provider failure.
 *
 * The part brings its own connection, Soniox's and Cerebras's unless the Runtime's entry gives
 * another, and declares its own diagnostic kinds. It applies the voice Gate's `noTools` at its
 * edge: the model is never offered the tools (`cascadeGate.ts`). A local build may host Cascade on
 * the stand-in at its providers' edge (`worker/providers/cascade/testing/standIn.ts`), which needs
 * no key.
 *
 * Piece: host
 * Implements: R12
 * I/O: Cascade's providers' streams and the page's media attachment.
 */
import { Context, Effect, Fiber, Layer, Result, Schema } from "effect";
import {
  cascadeConnector,
  CascadeConnector,
  type CascadeConnectorLayer,
} from "../../../providers/cascade/connection.ts";
import { cascadeDiagnostics } from "../../../providers/cascade/diagnostics.ts";
import {
  cascadeExecutionSettingsSchema,
  cascadeModelSummary,
  cascadeRecommendedSettings,
  cerebrasRecommended,
  cerebrasSettingsSchema,
  decodeCascadeExecutionSettings,
  sonioxLanguages,
  sonioxSpeechInputRecommended,
  sonioxSpeechInputSettingsSchema,
  sonioxSpeechOutputRecommended,
  sonioxSpeechOutputSettingsSchema,
} from "../../../providers/cascade/settings.ts";
import {
  cascadeCredentials,
  cascadeResultWarnings,
  cascadeUsageDeclarations,
  cerebrasCredential,
  sonioxCredential,
} from "../../../providers/cascade/usage.ts";
import { missingCredentialsRefusal } from "../../../shared/contracts/conversationSelection.ts";
import { checkProviderLanguage } from "../../../shared/contracts/languages.ts";
import {
  connectionPayloadSchema,
  wsMediaConnectionProfile,
  type ConnectionSetup,
} from "../../../shared/contracts/runtimeConnection.ts";
import { wsMediaFormats } from "../../../shared/contracts/wsMedia.ts";
import type { GateTestOptions } from "../../../shared/contracts/gateTestOptions.ts";
import type { AttachmentSocket } from "../../../media/mediaSession.ts";
import type { Interruption } from "../../executions/contract/interruption.ts";
import { cascadeDriver } from "../../executions/cascade/driver.ts";
import type { CascadeCommand, CascadeRaw } from "../../executions/cascade/messages.ts";
import { cascadeExecution } from "../../executions/cascade/performer.ts";
import type {
  ExecutionSelection,
  ExecutionStartCheck,
  ExecutionStartRefusal,
  HostedExecution,
} from "../declaration.ts";
import { withDeclaredUsage } from "../declaredUsage.ts";
import { executionDiagnostic } from "../diagnosticCatalog.ts";
import { RequestConflict, RequestInvalid, Unavailable } from "../errors.ts";
import { interruptionOf, type ExecutionHosting, type StartFailure } from "../execution.ts";
import { settingsJsonSchema } from "../executionSettings.ts";
import { HostCredentials, HostGate } from "../services.ts";
import type { StoredStart } from "../storedState.ts";
import { RunStore, type RunStoreService } from "../store.ts";
import { throughCascadeGate } from "./cascadeGate.ts";

/** Cascade's catalog id. */
const executionId = "cascade";

/** A Run's prepared settings, as its Start keeps them: every part's, and Soniox's language. */
const CascadePrepared = Schema.Struct({
  ...cascadeExecutionSettingsSchema.fields,
  language: Schema.NonEmptyString,
});

type CascadePrepared = typeof CascadePrepared.Type;

const decodePrepared = Schema.decodeUnknownSync(CascadePrepared, { onExcessProperty: "error" });

/**
 * Cascade's check of a Start's settings and language, at Start and in the catalog's input check
 * alike: every setting of every part, and a language both Soniox parts support, whatever its
 * case.
 */
function readStart(
  start: Pick<ExecutionStartCheck, "executionSettings" | "language">,
): Result.Result<CascadePrepared, ExecutionStartRefusal> {
  const chosen = decodeCascadeExecutionSettings(start.executionSettings);

  if (chosen === null) return Result.fail("invalid_execution_settings");

  return Result.map(
    checkProviderLanguage(sonioxLanguages, start.language, chosen.speechOutput.voice),
    (language) => ({ ...chosen, language }),
  );
}

/**
 * What the Start's reply reports of the settings the Run's providers use, which Lab keeps for the
 * run page: the three parts' providers and models as one model, with no output cap of its own.
 */
function summarizeSettings(settings: CascadePrepared) {
  return {
    model: cascadeModelSummary(settings),
    endpointSensitivity: settings.speechInput.endpointSensitivity,
    maxEndpointDelayMs: settings.speechInput.maxEndpointDelayMs,
    endpointLatencyAdjustmentLevel: settings.speechInput.endpointLatencyAdjustmentLevel,
    reasoningEffort: settings.languageModel.reasoningEffort,
    voice: settings.speechOutput.voice,
  };
}

/** An empty JSON object: what a Start may give where Cascade reads nothing. */
const isEmptyObject = (value: Schema.Json | undefined) =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  Object.keys(value).length === 0;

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
  return withDeclaredUsage(cascadeExecution({ interruption }), cascadeUsageDeclarations);
}

/** The diagnostic kinds Cascade's part records beside the host's (`diagnosticCatalog.ts`). */
const ownDiagnostics = {
  "cascade.session_opened": executionDiagnostic(
    "The Run's providers, as its Start chose them, and its language.",
    cascadeDiagnostics["cascade.session_opened"],
  ),
  "cascade.recognition_opened": executionDiagnostic(
    "A recognition stream opened, and how much of the page's audio it held while it opened.",
    cascadeDiagnostics["cascade.recognition_opened"],
  ),
  "cascade.recognition_closed": executionDiagnostic(
    "A recognition stream closed, with the audio it was sent.",
    cascadeDiagnostics["cascade.recognition_closed"],
  ),
  "cascade.provider_lost": executionDiagnostic(
    "A provider's operation could not start, or ended without the Run asking: its part, output, code and reason.",
    cascadeDiagnostics["cascade.provider_lost"],
  ),
  "cascade.model_retry": executionDiagnostic(
    "The model's provider refused a reply's attempt for capacity, asked again after the wait.",
    cascadeDiagnostics["cascade.model_retry"],
  ),
  "cascade.output_audio": executionDiagnostic(
    "One output's speech, once it ended: its audio, the frames the page got and the words timed.",
    cascadeDiagnostics["cascade.output_audio"],
  ),
  "cascade.output_played": executionDiagnostic(
    "The page said an output finished playing, and how long after the playhead's end: a diagnostic only, which ends no wait.",
    cascadeDiagnostics["cascade.output_played"],
  ),
};

type HostServices = Readonly<{
  store: RunStoreService;
  credentials: HostCredentials["Service"];
  connection: CascadeConnector["Service"];
  gate: HostGate["Service"];
  standIn: boolean;
  /** The host's own services, its clock among them, which the providers' callbacks run with. */
  runtime: Context.Context<never>;
}>;

/** A `WebSocketPair`'s two ends, as the platform makes them for an upgrade. */
type Pair = readonly [client: WebSocket, server: AttachmentSocket];

function cascadeHost(
  services: HostServices,
  pair: () => Pair,
): ExecutionHosting<CascadeRaw, CascadeCommand, typeof ownDiagnostics> {
  const { store, credentials } = services;
  const runSync = Effect.runSyncWith(services.runtime);
  const runFork = Effect.runForkWith(services.runtime);
  const clockNow = () => runSync(Effect.clockWith((clock) => clock.currentTimeMillis));

  return (context) => {
    let sessionId: string | null = null;
    /** The voice Gate's options the Run applies, from its Start. */
    let gateOptions: GateTestOptions | null = null;

    const driver = cascadeDriver(
      services.connection,
      {
        deliver: (raw) => runSync(context.deliver(raw)),
        queue: (raw) => context.queue(raw),
        now: clockNow,
        // The media session's pacing: each tick on the host's clock, in a fiber of its own.
        after: (delayMs, tick) => {
          runFork(Effect.andThen(Effect.sleep(delayMs), Effect.sync(tick)));
        },
        // A provider's operation, in a fiber of its own on the host's runtime.
        fork: (task) => {
          const fiber = runFork(task);

          return () => {
            runFork(Fiber.interrupt(fiber));
          };
        },
        strategy: () =>
          context.lifecycle()?.finalOutput?.played === true
            ? "graceful_agent_completion"
            : "hard_stop",
        observeRecognitionOpened: (stream, bufferedMs) =>
          context.record("cascade.recognition_opened", clockNow(), { stream, bufferedMs }),
        observeRecognitionClosed: (stream, audioMs) =>
          context.record("cascade.recognition_closed", clockNow(), { stream, audioMs }),
        observeLost: (part, outputId, code, reason) =>
          context.record("cascade.provider_lost", clockNow(), { part, outputId, code, reason }),
        observeRetry: (outputId, refusal, attempt, waitMs) =>
          context.record("cascade.model_retry", clockNow(), { outputId, refusal, attempt, waitMs }),
        observeOutputAudio: (outputId, audioMs, chunkCount, words) =>
          context.record("cascade.output_audio", clockNow(), {
            outputId,
            audioMs,
            chunkCount,
            words,
          }),
        observePlayed: (outputId, driftMs) =>
          context.record("cascade.output_played", clockNow(), { outputId, driftMs }),
      },
      // Named for the Run: Cascade's providers name no session of their own.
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

          if (!acceptsConnectionInput(request.connection.input))
            return yield* refuse(new RequestInvalid({ code: "invalid_connection_input" }));
          const missing = cascadeCredentials.filter(
            (name) => credentials.credential(name) === null,
          );

          if (missing.length > 0 && !services.standIn)
            return yield* refuse(new Unavailable({ code: missingCredentialsRefusal(missing) }));

          return {
            settings: read.success,
            execution: executionOf(interruptionOf(request)),
          };
        }),
      executionOf: (kept) => executionOf(kept.interruption),
      connect: (kept) =>
        Effect.gen(function* () {
          const now = Effect.clockWith((clock) => clock.currentTimeMillis);
          const settings = decodePrepared(kept.settings);
          const gated = services.gate();

          if (gated !== null) {
            gateOptions = gated.options;
            context.record("gate.test_options", yield* now, gated.record);
          }

          // Cascade opens its providers' streams as the Run needs them: there is no session to
          // wait for before the page attaches.
          yield* context.startup({ stage: "providerRequested", at: yield* now });
          driver.configure({
            sonioxKey: credentials.credential(sonioxCredential) ?? "",
            cerebrasKey: credentials.credential(cerebrasCredential) ?? "",
            settings,
            language: settings.language,
          });
          yield* context.startup({ stage: "providerCreated", at: yield* now });
          sessionId = `cascade-${kept.runId}`;
          context.record("cascade.session_opened", yield* now, {
            speechInput: `${settings.speechInput.provider}/${settings.speechInput.model}`,
            languageModel: `${settings.languageModel.provider}/${settings.languageModel.model}`,
            reasoningEffort: settings.languageModel.reasoningEffort,
            speechOutput: `${settings.speechOutput.provider}/${settings.speechOutput.model}`,
            voice: settings.speechOutput.voice,
            language: settings.language,
          });

          const diagnostics = { sessionId, settingsSummary: summarizeSettings(settings) };

          const answered: StoredStart = {
            ...kept,
            reply: { profile: wsMediaConnectionProfile, formats: wsMediaFormats, diagnostics },
          };
          store.keepStart(answered);

          return { reply: { formats: wsMediaFormats }, diagnostics, kept: answered };
        }),
      replay: (kept) =>
        kept.reply?.profile !== wsMediaConnectionProfile
          ? null
          : {
              reply: { formats: kept.reply.formats },
              diagnostics: Schema.decodeUnknownSync(connectionPayloadSchema)(
                kept.reply.diagnostics,
              ),
            },
      command: (sent) => Effect.sync(() => driver.command(throughCascadeGate(sent, gateOptions))),
      providerMessage: (raw) =>
        raw.type === "session.ready" || raw.type === "ending.answered" || raw.type === "usage"
          ? null
          : {
              eventId: null,
              fragment:
                raw.type === "speech.audio" ||
                raw.type === "speech.words" ||
                raw.type === "reply.text",
            },
      describe: (sent) => ({
        command: `cascade.${sent.op}`,
        id:
          sent.op === "ending"
            ? sent.directiveId
            : sent.op === "respond" ||
                sent.op === "say" ||
                sent.op === "end_output" ||
                sent.op === "cancel_output"
              ? sent.outputId
              : null,
      }),
      unclosedFragments: () => [],
      sessionId: () => sessionId,
      toolCall: () => null,
      degradation: (code, phase) =>
        phase === "live" && code !== null && code !== "started_timeout"
          ? { kind: "session_failed", source: "cascade_execution", errorText: code }
          : null,
      attach: () =>
        Effect.sync(() => {
          const phase = context.lifecycle()?.phase;

          if (sessionId === null || (phase !== "starting" && phase !== "live"))
            return Response.json({ error: "browser_attachment_unavailable" }, { status: 409 });
          const [client, server] = pair();

          if (!driver.attach(server))
            return Response.json({ error: "browser_attachment_conflict" }, { status: 409 });

          return new Response(null, { status: 101, webSocket: client });
        }),
      close: Effect.sync(() => driver.close()),
      // The streams died with the object: nothing is left to reach.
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

/**
 * Cascade's entry in the Runtime's catalog: three parts, each on one provider with its own
 * settings, whose groups make the Start's whole settings.
 */
const cascadeSelection: ExecutionSelection = {
  id: executionId,
  name: "Cascade",
  connections: [wsMediaConnectionSetup],
  parts: [
    {
      part: "speechInput",
      providers: [
        {
          provider: "soniox",
          credential: sonioxCredential,
          settingsSchema: settingsJsonSchema(sonioxSpeechInputSettingsSchema),
          recommended: sonioxSpeechInputRecommended,
          languages: sonioxLanguages,
        },
      ],
    },
    {
      part: "languageModel",
      providers: [
        {
          provider: "cerebras",
          credential: cerebrasCredential,
          settingsSchema: settingsJsonSchema(cerebrasSettingsSchema),
          recommended: cerebrasRecommended,
        },
      ],
    },
    {
      part: "speechOutput",
      providers: [
        {
          provider: "soniox",
          credential: sonioxCredential,
          settingsSchema: settingsJsonSchema(sonioxSpeechOutputSettingsSchema),
          recommended: sonioxSpeechOutputRecommended,
          languages: sonioxLanguages,
        },
      ],
    },
  ],
  settings: {
    schema: settingsJsonSchema(cascadeExecutionSettingsSchema),
    recommended: cascadeRecommendedSettings,
  },
  usage: cascadeUsageDeclarations,
  warnings: cascadeResultWarnings,
  check: (start) => Result.map(readStart(start), (): readonly string[] => [...cascadeCredentials]),
};

/**
 * Cascade, as a Runtime's entry plugs it into the host: on Soniox and Cerebras, or on the stand-in
 * at their edge, which needs no key and which only a local build's entry gives as its connection
 * (`worker/runtime.local.ts`). The connection is built once, in the Durable Object's scope.
 */
export function hostedCascadeOn(
  options: Readonly<{ standIn: boolean; connection?: CascadeConnectorLayer }>,
): HostedExecution {
  return {
    selection: cascadeSelection,
    standIns: options.standIn,
    // Cascade's streams die with the object: no call is stored.
    storesCalls: false,
    hosting: Effect.gen(function* () {
      const connection = Context.get(
        yield* Layer.build(options.connection ?? cascadeConnector()),
        CascadeConnector,
      );

      const hosting = cascadeHost(
        {
          store: yield* RunStore,
          credentials: yield* HostCredentials,
          connection,
          gate: yield* HostGate,
          standIn: options.standIn,
          runtime: yield* Effect.context<never>(),
        },
        platformPair,
      );

      return (on) => on(hosting, ownDiagnostics);
    }),
  };
}
