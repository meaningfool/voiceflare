/**
 * Cascade's part of the host: a Start with the `ws-media-v1` profile prepares Cascade's settings,
 * one provider for each of its parts, three for a conversation that does not observe, such as
 * provider-led, four for one that does, such as ordered steps, whose fourth is its decision model,
 * and answers with the formats the page sends and plays once the Run exists. The page then
 * attaches its media WebSocket (`/attachment`), once, to the Run's media session
 * (`worker/media/mediaSession.ts`); the driver carries the participant's audio to the
 * speech-to-text's recognition, the model's replies through the text-to-speech to the page, asks
 * the decision model its observations, and turns everything else its providers say into the
 * inbox's messages (`executions/cascade/driver.ts`).
 *
 * - The Start's execution settings name each part's provider and every one of its settings:
 *   Soniox's or Gradium's speech-to-text, Cerebras's or OpenAI's model, Cerebras's, OpenAI's or
 *   TypeSafe's decision model when the conversation observes, and Soniox's or Gradium's
 *   text-to-speech (`providers/cascade/settings.ts`). Which parts a Start takes follows its
 *   conversation's design (`capabilitiesOf`), at Start, in the catalog's input check and on a
 *   restart alike: a decision model is refused for a conversation that does not observe, and
 *   required for one that does.
 *   Settings Cascade does not take, or a Start that leaves one out, are refused before any
 *   provider work, as is a language either speech part's provider does not support, and a voice
 *   that does not speak the language (`unsupported_voice:<voice>:<language>`); each takes the
 *   Start's language whatever its case, as it names it.
 * - A Run needs the keys of the providers its settings name, and only those: a decision model on
 *   OpenAI beside a model on Cerebras needs both keys, and one on the model's provider no other;
 *   TypeSafe's Jev needs TypeSafe's key, which no other part takes, so a Runtime without it still
 *   starts ordered steps on Cerebras's or OpenAI's decision model.
 * - The interruption setting is Cascade's own to enforce: its input gate, not a provider, keeps
 *   speech over the agent out of the conversation (`executions/cascade/carryOut.ts`).
 * - Cascade's streams die with the object, so the part stores no call: a restart has nothing to
 *   hang up, and its fresh Performer reports the last answer from the stored handle.
 * - A provider's operation lost before the Run ends is a provider failure.
 *
 * The part brings its own connection, its providers' unless the Runtime's entry gives another, and declares its own diagnostic kinds. It applies the voice Gate's `noTools` at its
 * edge: the model is never offered the tools (`cascadeGate.ts`). A local build may host Cascade on
 * the stand-in at its providers' edge (`worker/providers/cascade/testing/standIn.ts`), which reads
 * no key: the Start is still refused without the chosen providers' keys, as on the providers.
 *
 * Piece: host
 * Implements: none
 * I/O: Cascade's providers' streams and the page's media attachment.
 */
import { Context, Effect, Fiber, Layer, Redacted, Result, Schema } from "effect";
import {
  cascadeConnector,
  CascadeConnector,
  type CascadeConnectorLayer,
} from "../../../providers/cascade/connection.ts";
import { cascadeDiagnostics } from "../../../providers/cascade/diagnostics.ts";
import {
  cascadeExecutionSettingsSchema,
  cascadeModelSummary,
  cascadeObservingRecommendedSettings,
  cascadeObservingSettingsSchema,
  cascadeRecommendedSettings,
  cerebrasDecisionRecommended,
  cerebrasDecisionSettingsSchema,
  cerebrasRecommended,
  cerebrasSettingsSchema,
  decodeCascadeExecutionSettings,
  gradiumSpeechInputLanguages,
  gradiumSpeechInputRecommended,
  gradiumSpeechInputSettingsSchema,
  gradiumSpeechOutputLanguages,
  gradiumSpeechOutputRecommended,
  gradiumSpeechOutputSettingsSchema,
  openaiDecisionRecommended,
  openaiDecisionSettingsSchema,
  openaiRecommended,
  openaiSettingsSchema,
  sonioxLanguages,
  sonioxSpeechInputRecommended,
  sonioxSpeechInputSettingsSchema,
  sonioxSpeechOutputRecommended,
  sonioxSpeechOutputSettingsSchema,
  typesafeDecisionModelSettingsSchema,
  typesafeDecisionRecommended,
  type CascadeExecutionSettings,
  type SpeechInputSettings,
  type SpeechOutputSettings,
} from "../../../providers/cascade/settings.ts";
import {
  cascadeObservingUsageDeclarations,
  cascadeResultWarnings,
  cascadeUsageDeclarations,
  credentialOf,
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
import { capabilitiesOf, inputContractOf, type DesignCapabilities } from "../../catalog.ts";
import type { Interruption } from "../../executions/contract/interruption.ts";
import { cascadeDriver } from "../../executions/cascade/driver.ts";
import type { CascadeCommand, CascadeRaw } from "../../executions/cascade/messages.ts";
import { cascadeCapabilities, cascadeExecution } from "../../executions/cascade/performer.ts";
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
import { RequestConflict, RequestInvalid, Unavailable } from "../errors.ts";
import { interruptionOf, type ExecutionHosting, type StartFailure } from "../execution.ts";
import { settingsJsonSchema } from "../executionSettings.ts";
import { HostCredentials, HostGate } from "../services.ts";
import type { StoredStart } from "../storedState.ts";
import { RunStore, type RunStoreService } from "../store.ts";
import { throughCascadeGate } from "./cascadeGate.ts";

/** Cascade's catalog id. */
const executionId = "cascade";

/**
 * A Run's prepared settings, as its Start keeps them: every part's, the decision model's when its
 * conversation observes, and the providers' language.
 */
const CascadePrepared = Schema.Struct({
  ...cascadeExecutionSettingsSchema.fields,
  decisionModel: Schema.optionalKey(cascadeObservingSettingsSchema.fields.decisionModel),
  language: Schema.NonEmptyString,
});

type CascadePrepared = typeof CascadePrepared.Type;

const decodePrepared = Schema.decodeUnknownSync(CascadePrepared, { onExcessProperty: "error" });

/** The languages the speech-to-text's provider hears. */
const speechInputLanguages = (settings: SpeechInputSettings) =>
  settings.provider === "soniox" ? sonioxLanguages : gradiumSpeechInputLanguages;

/** The languages the text-to-speech's provider speaks, and in which its voices speak. */
const speechOutputLanguages = (settings: SpeechOutputSettings) =>
  settings.provider === "soniox" ? sonioxLanguages : gradiumSpeechOutputLanguages;

/**
 * Whether a conversation of this input contract observes, so that its Start takes a decision
 * model: as its design declares, from the catalog.
 */
const observesOn = (contract: string) => capabilitiesOf(contract)?.observe === true;

/**
 * Cascade's check of a Start's settings and language, at Start and in the catalog's input check
 * alike: every setting of every part its conversation takes, the decision model's when it
 * observes, a language both speech parts' providers support, whatever its case, and a voice that
 * speaks it.
 */
function readStart(
  start: Pick<ExecutionStartCheck, "executionSettings" | "language">,
  observes: boolean,
): Result.Result<CascadePrepared, ExecutionStartRefusal> {
  const chosen = decodeCascadeExecutionSettings(start.executionSettings, observes);

  if (chosen === null) return Result.fail("invalid_execution_settings");

  return Result.flatMap(
    checkProviderLanguage(speechInputLanguages(chosen.speechInput), start.language),
    () =>
      Result.map(
        checkProviderLanguage(
          speechOutputLanguages(chosen.speechOutput),
          start.language,
          chosen.speechOutput.voice,
        ),
        (language) => ({ ...chosen, language }),
      ),
  );
}

/** The keys a Run on these settings needs: each part's provider's, each once. */
function credentialsOf(settings: CascadeExecutionSettings): readonly string[] {
  return [
    ...new Set([
      credentialOf(settings.speechInput.provider),
      credentialOf(settings.languageModel.provider),
      ...(settings.decisionModel === undefined
        ? []
        : [credentialOf(settings.decisionModel.provider)]),
      credentialOf(settings.speechOutput.provider),
    ]),
  ];
}

/** The speech-to-text's turn detection, as the Run's summary names it. */
function turnDetectionOf(settings: SpeechInputSettings) {
  return settings.provider === "soniox"
    ? {
        endpointSensitivity: settings.endpointSensitivity,
        maxEndpointDelayMs: settings.maxEndpointDelayMs,
        endpointLatencyAdjustmentLevel: settings.endpointLatencyAdjustmentLevel,
      }
    : {
        delayInFrames: settings.delayInFrames,
        turnHorizon: settings.turnHorizon,
        turnThreshold: settings.turnThreshold,
        turnSteps: settings.turnSteps,
      };
}

/**
 * What the Start's reply reports of the settings the Run's providers use, which Lab keeps for the
 * run page: the three parts' providers and models as one model, with no output cap of its own.
 */
function summarizeSettings(settings: CascadePrepared) {
  return {
    model: cascadeModelSummary(settings),
    ...turnDetectionOf(settings.speechInput),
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

/**
 * The execution a Run runs on, its usage checked against what its conversation's combination
 * declares: the decision model's too when it observes.
 */
function executionOf(interruption: Interruption, observes: boolean) {
  return withDeclaredUsage(
    cascadeExecution({ interruption }),
    observes ? cascadeObservingUsageDeclarations : cascadeUsageDeclarations,
  );
}

/** The diagnostic kinds Cascade's part records beside the host's (`diagnosticCatalog.ts`). */
const ownDiagnostics = {
  "cascade.session_opened": executionDiagnostic({
    version: 3,
    about:
      "The Run's providers, as its Start chose them, its decision model's only when its conversation observes, and its language.",
    visibility: "operational",
    severity: "info",
    payload: cascadeDiagnostics["cascade.session_opened"],
  }),
  "cascade.recognition_opened": executionDiagnostic({
    version: 2,
    about: "A recognition stream opened, and how much of the page's audio it held while it opened.",
    visibility: "trace",
    severity: "info",
    payload: cascadeDiagnostics["cascade.recognition_opened"],
  }),
  "cascade.recognition_closed": executionDiagnostic({
    version: 2,
    about: "A recognition stream closed, with the audio it was sent.",
    visibility: "trace",
    severity: "info",
    payload: cascadeDiagnostics["cascade.recognition_closed"],
  }),
  "cascade.provider_lost": executionDiagnostic({
    version: 3,
    about:
      "A provider's operation could not start, or ended without the Run asking: its part, the decision model's among them, its output or observation, code, and why in Runtime's own words, never the provider's.",
    visibility: "operational",
    severity: "error",
    payload: cascadeDiagnostics["cascade.provider_lost"],
  }),
  "cascade.model_retry": executionDiagnostic({
    version: 3,
    about:
      "A model's provider refused an attempt and was asked again after the wait: a reply's, refused for capacity, or an observation's, refused for a passing reason.",
    visibility: "operational",
    severity: "info",
    payload: cascadeDiagnostics["cascade.model_retry"],
  }),
  "cascade.output_audio": executionDiagnostic({
    version: 2,
    about:
      "One output's speech, once it ended: its audio, the frames the page got and the words timed.",
    visibility: "trace",
    severity: "info",
    payload: cascadeDiagnostics["cascade.output_audio"],
  }),
  "cascade.output_played": executionDiagnostic({
    version: 2,
    about:
      "The page said an output finished playing, and how long after the playhead's end: a diagnostic only, which ends no wait.",
    visibility: "trace",
    severity: "info",
    payload: cascadeDiagnostics["cascade.output_played"],
  }),
};

type HostServices = Readonly<{
  store: RunStoreService;
  credentials: HostCredentials["Service"];
  connection: CascadeConnector["Service"];
  gate: HostGate["Service"];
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
    // The Run's attachment token, made once its Start is answered, held here alone.
    let attachmentToken: string | null = null;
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
        observeLost: (part, operation, code, reason) =>
          context.record("cascade.provider_lost", clockNow(), {
            part,
            outputId: operation.outputId,
            observationId: operation.observationId,
            code,
            reason,
          }),
        observeRetry: (part, operation, refusal, attempt, waitMs) =>
          context.record("cascade.model_retry", clockNow(), {
            part,
            outputId: operation.outputId,
            observationId: operation.observationId,
            refusal,
            attempt,
            waitMs,
          }),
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
          const observes = observesOn(inputContractOf(request.selection.conversation));
          const read = readStart(request, observes);

          if (Result.isFailure(read))
            return yield* refuse(new RequestInvalid({ code: read.failure }));

          if (!acceptsConnectionInput(request.connection.input))
            return yield* refuse(new RequestInvalid({ code: "invalid_connection_input" }));
          const missing = credentialsOf(read.success).filter(
            (name) => credentials.credential(name) === null,
          );

          if (missing.length > 0)
            return yield* refuse(new Unavailable({ code: missingCredentialsRefusal(missing) }));

          return {
            settings: read.success,
            execution: executionOf(interruptionOf(request), observes),
          };
        }),
      executionOf: (kept) => executionOf(kept.interruption, observesOn(kept.contract)),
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
          const key = (provider: Parameters<typeof credentialOf>[0]) =>
            credentials.credential(credentialOf(provider)) ?? Redacted.make("");

          driver.configure({
            keys: {
              speechInput: key(settings.speechInput.provider),
              languageModel: key(settings.languageModel.provider),
              decisionModel:
                settings.decisionModel === undefined ? null : key(settings.decisionModel.provider),
              speechOutput: key(settings.speechOutput.provider),
            },
            settings,
            language: settings.language,
          });
          yield* context.startup({ stage: "providerCreated", at: yield* now });
          sessionId = `cascade-${kept.runId}`;
          attachmentToken = makeAttachmentToken();
          const { decisionModel } = settings;
          context.record("cascade.session_opened", yield* now, {
            speechInput: `${settings.speechInput.provider}/${settings.speechInput.model}`,
            languageModel: `${settings.languageModel.provider}/${settings.languageModel.model}`,
            reasoningEffort: settings.languageModel.reasoningEffort,
            ...(decisionModel === undefined
              ? {}
              : { decisionModel: `${decisionModel.provider}/${decisionModel.model}` }),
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
      command: (sent) => Effect.sync(() => driver.command(throughCascadeGate(sent, gateOptions))),
      providerMessage: (raw) =>
        raw.type === "session.ready" ||
        raw.type === "ending.answered" ||
        raw.type === "usage" ||
        raw.type === "observation.started"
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
            : sent.op === "observe" || sent.op === "cancel_observation"
              ? sent.observationId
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

/** Cascade's speech-to-text, on Soniox or Gradium. */
const speechInputPart = {
  part: "speechInput",
  providers: [
    {
      provider: "soniox",
      credential: credentialOf("soniox"),
      settingsSchema: settingsJsonSchema(sonioxSpeechInputSettingsSchema),
      recommended: sonioxSpeechInputRecommended,
      languages: sonioxLanguages,
    },
    {
      provider: "gradium",
      credential: credentialOf("gradium"),
      settingsSchema: settingsJsonSchema(gradiumSpeechInputSettingsSchema),
      recommended: gradiumSpeechInputRecommended,
      languages: gradiumSpeechInputLanguages,
    },
  ],
} as const satisfies ExecutionOffer["parts"][number];

/** Cascade's model, which writes the agent's replies, on Cerebras or OpenAI. */
const languageModelPart = {
  part: "languageModel",
  providers: [
    {
      provider: "cerebras",
      credential: credentialOf("cerebras"),
      settingsSchema: settingsJsonSchema(cerebrasSettingsSchema),
      recommended: cerebrasRecommended,
    },
    {
      provider: "openai",
      credential: credentialOf("openai"),
      settingsSchema: settingsJsonSchema(openaiSettingsSchema),
      recommended: openaiRecommended,
    },
  ],
} as const satisfies ExecutionOffer["parts"][number];

/**
 * Cascade's decision model, which answers a conversation's observations, on Cerebras, OpenAI or
 * TypeSafe's Jev, each with settings of its own, apart from the model's: Cerebras's first, which
 * the whole recommended settings name, so that a Runtime without TypeSafe's key recommends a
 * decision model it can start.
 */
const decisionModelPart = {
  part: "decisionModel",
  providers: [
    {
      provider: "cerebras",
      credential: credentialOf("cerebras"),
      settingsSchema: settingsJsonSchema(cerebrasDecisionSettingsSchema),
      recommended: cerebrasDecisionRecommended,
    },
    {
      provider: "openai",
      credential: credentialOf("openai"),
      settingsSchema: settingsJsonSchema(openaiDecisionSettingsSchema),
      recommended: openaiDecisionRecommended,
    },
    {
      provider: "typesafe",
      credential: credentialOf("typesafe"),
      settingsSchema: settingsJsonSchema(typesafeDecisionModelSettingsSchema),
      recommended: typesafeDecisionRecommended,
    },
  ],
} as const satisfies ExecutionOffer["parts"][number];

/** Cascade's text-to-speech, on Soniox or Gradium. */
const speechOutputPart = {
  part: "speechOutput",
  providers: [
    {
      provider: "soniox",
      credential: credentialOf("soniox"),
      settingsSchema: settingsJsonSchema(sonioxSpeechOutputSettingsSchema),
      recommended: sonioxSpeechOutputRecommended,
      languages: sonioxLanguages,
    },
    {
      provider: "gradium",
      credential: credentialOf("gradium"),
      settingsSchema: settingsJsonSchema(gradiumSpeechOutputSettingsSchema),
      recommended: gradiumSpeechOutputRecommended,
      languages: gradiumSpeechOutputLanguages,
    },
  ],
} as const satisfies ExecutionOffer["parts"][number];

/**
 * What Cascade offers a conversation that does not observe, such as provider-led: three parts,
 * each on one of its providers, each provider with its own settings, its key, the settings it
 * recommends and the languages it hears or speaks; the Start's whole settings are one group per
 * part. Each part's first provider is the one the whole recommended settings name.
 */
const cascadeOffer: ExecutionOffer = {
  parts: [speechInputPart, languageModelPart, speechOutputPart],
  settings: {
    schema: settingsJsonSchema(cascadeExecutionSettingsSchema),
    recommended: cascadeRecommendedSettings,
  },
  usage: cascadeUsageDeclarations,
  check: (start) => Result.map(readStart(start, false), credentialsOf),
};

/**
 * What Cascade offers a conversation that observes, such as ordered steps: the same parts and the
 * decision model, fourth after the model in the parts' order, required whether or not a Start's
 * input ever asks it anything, and its token usage.
 */
const cascadeObservingOffer: ExecutionOffer = {
  parts: [speechInputPart, languageModelPart, decisionModelPart, speechOutputPart],
  settings: {
    schema: settingsJsonSchema(cascadeObservingSettingsSchema),
    recommended: cascadeObservingRecommendedSettings,
  },
  usage: cascadeObservingUsageDeclarations,
  check: (start) => Result.map(readStart(start, true), credentialsOf),
};

/**
 * Cascade's entry in the Runtime's catalog: what it offers depends on whether the design
 * observes.
 */
const cascadeSelection: ExecutionSelection = {
  id: executionId,
  name: "Cascade",
  capabilities: cascadeCapabilities,
  connections: [wsMediaConnectionSetup],
  warnings: cascadeResultWarnings,
  offer: (needs: DesignCapabilities) => (needs.observe ? cascadeObservingOffer : cascadeOffer),
};

/**
 * Cascade, as a Runtime's entry plugs it into the host: on its providers, or on the stand-in at
 * their edge, which only a local build's entry gives as its connection (`worker/runtime.local.ts`)
 * and which needs the chosen providers' keys held all the same. The connection is built once, in
 * the Durable Object's scope.
 */
export function hostedCascadeOn(
  options: Readonly<{ connection?: CascadeConnectorLayer }> = {},
): HostedExecution {
  return {
    selection: cascadeSelection,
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
          runtime: yield* Effect.context<never>(),
        },
        platformPair,
      );

      return (on) => on(hosting, ownDiagnostics);
    }),
  };
}
