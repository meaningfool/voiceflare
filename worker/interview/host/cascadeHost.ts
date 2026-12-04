/**
 * Cascade's part of the host: a Start with the `cascade-media-v1` profile prepares Cascade's
 * settings as package 7 prepares them (#1020: `prepareCascadeSettings`, the start's Cascade
 * settings or today's values, refused before any provider work), names a `cascade_<uuid>`
 * session in place of a provider call and replies with the media formats. The browser then
 * attaches its media through `/attachment`, which is the execution connecting (`driver.ts`).
 *
 * Without Cascade's providers, or the credentials of the providers its settings choose (Soniox
 * or Gradium speech input, Cerebras or OpenAI Responses, Soniox or Gradium speech output), a
 * Start is refused with package 7's `missing_credentials:` code. The usage the drivers report is
 * checked against what Cascade's providers declare (`declaredUsage.ts`, D29), as package 7
 * checks it. Each step of the session records package 7's Cascade diagnostics, and each tool
 * call's size reaches `runtime.tool_call_handled`.
 *
 * After a restart the session is gone with the process: no command reaches a provider, as
 * package 7's kit answers then, which records `cascade.session_lost` and, before the media
 * attached, tells the browser `session.failed`. Cascade holds no provider call of its own, so
 * nothing outlives the session to release.
 *
 * Piece: host
 * Implements: R12, D29
 * I/O: the Cascade session's drivers.
 * Plan: ../../../docs/plans/runtime-target-design.md#code-structure
 */
import { Clock, Context, Effect, Layer } from "effect";
import type { CascadeProviders as CascadeProviderLayers } from "../../providers/cascade/adapters.ts";
import { cascadeMediaConnectionSetup } from "../../providers/cascade/connection.ts";
import {
  cascadeCombination,
  decodeCascadeSessionSettings,
  prepareCascadeSettings,
  summarizeCascadeSettings,
  type CascadeSessionSettings,
} from "../../providers/cascade/preparedSession.ts";
import {
  cascadeProviderAdapters,
  cascadeProviderParts,
  cascadeProviderUsage,
  cascadeRunCredentials,
} from "../../providers/cascade/providers.ts";
import {
  unsupportedCascadeLanguage,
  type CascadeProviderSettingsValue,
} from "../../providers/cascade/settings.ts";
import { cascadeResultWarnings } from "../../providers/cascade/warnings.ts";
import {
  cascadeMediaConnectionProfile,
  cascadeMediaInputFormat,
  cascadeMediaOutputFormat,
} from "../../shared/contracts/cascadeMedia.ts";
import { missingCredentialsRefusal } from "../../shared/contracts/conversationSelection.ts";
import {
  lostCascadeSession,
  openCascadeSession,
  type CascadeObserver,
  type CascadeSession,
} from "../executions/cascade/driver.ts";
import { readHandle } from "../executions/cascade/handle.ts";
import type { CascadeCommand, CascadeRaw } from "../executions/cascade/messages.ts";
import { cascadeExecutionWith } from "../executions/cascade/performer.ts";
import type { Interruption } from "../executions/contract/interruption.ts";
import type { ExecutionSelection, HostedExecution, RunOn } from "./declaration.ts";
import { withDeclaredUsage } from "./declaredUsage.ts";
import { RequestConflict, RequestInvalid, Unavailable } from "./errors.ts";
import {
  interruptionOf,
  languageOf,
  type Degradation,
  type ExecutionHosting,
  type StartFailure,
  type ToolCallSource,
} from "./execution.ts";
import { HostGate, HostPlatform } from "./services.ts";
import type { StoredStart } from "./storedState.ts";

/**
 * Cascade's providers: the real adapters, built from the credentials every registered provider
 * declares, which the Worker's environment holds, or none when a part has no provider whose
 * credential it holds. A Run needs the credentials of the providers its settings name
 * (`cascadeRunCredentials`); `missing` names those the environment lacks. A local build or a
 * test provides the controlled stand-ins instead (`worker/providers/cascade/testing/standIns.ts`),
 * which need none.
 */
export class HostCascadeProviders extends Context.Service<
  HostCascadeProviders,
  Readonly<{
    providers: CascadeProviderLayers | null;
    missing(settings: CascadeProviderSettingsValue): readonly string[];
  }>
>()("interview/host/HostCascadeProviders") {
  static readonly layer = Layer.effect(
    HostCascadeProviders,
    Effect.gen(function* () {
      const { env } = yield* HostPlatform;
      const given: Readonly<Record<string, unknown>> = env;

      const credentials = Object.fromEntries(
        cascadeProviderParts
          .flatMap(({ providers }) => providers.map(({ credential }) => credential))
          .flatMap((name) => {
            const value = given[name];

            return typeof value === "string" && value.length > 0 ? [[name, value]] : [];
          }),
      );

      return {
        providers: cascadeProviderAdapters(credentials) ?? null,
        missing: (settings) =>
          cascadeRunCredentials(settings).filter((name) => !(name in credentials)),
      };
    }),
  );

  /** Providers that need no credential: a local build's or a test's stand-ins. */
  static standIns(providers: CascadeProviderLayers): Layer.Layer<HostCascadeProviders> {
    return Layer.succeed(HostCascadeProviders, { providers, missing: () => [] });
  }
}

const refuse = (failure: StartFailure["failure"]) =>
  Effect.fail<StartFailure>({ failure, acceptance: "not_accepted" });

/** The media formats Cascade's Start replies with: what the browser plays and what it sends. */
const reply = () => ({
  output: { ...cascadeMediaOutputFormat },
  input: { ...cascadeMediaInputFormat },
});

/** Cascade for a Run with this interruption setting (D9). */
const executionWith = (interruption: Interruption) =>
  withDeclaredUsage(cascadeExecutionWith(interruption), cascadeProviderUsage);

type CascadeProviders = CascadeSessionSettings["providers"];

/** Each language model's code for a response that did not start to answer in time. */
const languageModelStartCodes = {
  cerebras: "cerebras_response_start_timeout",
  openai: "openai_response_start_timeout",
} as const satisfies Record<CascadeProviders["languageModel"]["provider"], string>;

/** Each speech output's code for a synthesis that produced no first audio in time. */
const speechOutputAudioCodes = {
  soniox: "soniox_audio_timeout",
  gradium: "gradium_audio_timeout",
} as const satisfies Record<CascadeProviders["speechOutput"]["provider"], string>;

/**
 * Package 7's degradation for a Cascade provider failure, measured at 87e5b04c on its workerd host
 * (#1154): every failure the session reports is `session_failed` with its code
 * (`#reportFailure` in `worker/providers/cascade/runtimeSession.ts`), and a lost connection is
 * the media attachment's, `cascade_media_detached`, whatever the phase it was heard in.
 *
 * A wait of the core's that expires is named as package 7's provider names the same limit
 * (#1156): a model response that does not start to answer within 15 s, and speech output that
 * produces no first audio within 10 s, fail inside the chosen provider's adapter under its own
 * code (`providerTimeLimits.ts`). Package 7 sets no limit on the closing's settlement of the last
 * answer, so that wait's expiry records none.
 */
function cascadeDegradation(code: string | null, providers: CascadeProviders | null) {
  const failed = (errorText: string): Degradation => ({
    kind: "session_failed",
    source: "runtime_controller",
    errorText,
  });

  if (code === null) return failed("cascade_media_detached");

  if (providers === null) return failed(code);

  if (code === "answer_timeout")
    return failed(languageModelStartCodes[providers.languageModel.provider]);

  if (code === "first_audio_timeout")
    return failed(speechOutputAudioCodes[providers.speechOutput.provider]);

  if (code === "input_settled_timeout") return null;

  return failed(code);
}

/** The id one of Cascade's commands carries, as a pass's record names it. */
function commandId(sent: CascadeCommand): string | null {
  switch (sent.op) {
    case "release":
      return sent.sessionId;
    case "listen":
      return sent.opportunityId;
    case "respond":
      return sent.responseId;
    case "cancel":
      return sent.driver === "model" ? sent.responseId : sent.outputId;
    case "synthesize":
    case "finish":
    case "stop":
      return sent.outputId;
    case "open":
    case "finalize":
    case "discard":
      return null;
  }
}

export function cascadeHost(
  available: HostCascadeProviders["Service"],
  gate: HostGate["Service"],
): ExecutionHosting<CascadeRaw, CascadeCommand> {
  return (context) => {
    let sessionId: string | null = null;

    /** A Start's diagnostics: the session it opened, and the settings its providers use. */
    const diagnosticsOf = (kept: StoredStart) => ({
      sessionId,
      sessionLocation: null,
      upstreamRequestId: null,
      settingsSummary: summarizeCascadeSettings(decodeCascadeSessionSettings(kept.settings)),
    });

    let session: CascadeSession | null = null;
    /** The settings the Start prepared, which the session's providers use. */
    let prepared: CascadeSessionSettings | null = null;
    /** The input contract of the Run's Start, which the Gate's supplied reply depends on. */
    let contract: string | null = null;
    /** What the model said of each tool call: its output, and its arguments' size. */
    const toolCalls = new Map<string, ToolCallSource>();

    const observer: CascadeObserver = {
      record: ({ type, payload }) =>
        Effect.flatMap(Clock.currentTimeMillis, (at) =>
          Effect.sync(() => context.record(type, at, payload)),
        ),
      toolCall: ({ callId, responseId, argumentsBytes }) =>
        Effect.sync(() => {
          toolCalls.set(callId, { responseId, bytes: argumentsBytes });
        }),
    };

    return {
      prepare: (request) =>
        Effect.gen(function* () {
          if (request.profile !== cascadeMediaConnectionProfile)
            return yield* refuse(new RequestConflict({ code: "connection_profile_unavailable" }));
          const { conversation, execution: selected } = request.selection;

          if (selected.id !== "cascade" || selected.version !== 1)
            return yield* refuse(
              new RequestConflict({ code: "conversation_selection_unavailable" }),
            );

          const settings = yield* Effect.try({
            try: () =>
              prepareCascadeSettings(cascadeCombination(conversation.id), {
                reasoningEffort: request.reasoningEffort ?? null,
                requested: request.executionSettings,
                language: languageOf(request),
              }),
            catch: (): StartFailure => ({
              failure: new RequestInvalid({ code: "invalid_execution_settings" }),
              acceptance: "not_accepted",
            }),
          });

          // A speech provider that cannot work in the Run's language, such as Gradium's English
          // voice in French, is refused before any provider work.
          const unsupported = unsupportedCascadeLanguage(settings.providers);

          if (unsupported !== null) return yield* refuse(new RequestInvalid({ code: unsupported }));

          yield* Effect.tryPromise({
            try: () => cascadeMediaConnectionSetup.validate(request.connection.input),
            catch: (): StartFailure => ({
              failure: new RequestInvalid({ code: "invalid_cascade_media_connection" }),
              acceptance: "not_accepted",
            }),
          });
          // The providers the settings choose need their own credentials, as package 7 requires.
          const missing = available.missing(settings.providers);

          if (available.providers === null || missing.length > 0)
            return yield* refuse(new Unavailable({ code: missingCredentialsRefusal(missing) }));
          prepared = settings;
          contract = `${conversation.id}-input/v${String(conversation.version)}`;

          return { settings, execution: executionWith(interruptionOf(request)) };
        }),
      executionOf: (kept) => executionWith(kept.interruption),
      connect: (kept) =>
        Effect.gen(function* () {
          const now = Clock.currentTimeMillis;
          const gated = gate(kept.contract);

          if (gated !== null) context.record("gate.test_options", yield* now, gated.record);
          yield* context.startup({ stage: "providerRequested", at: yield* now });
          yield* context.startup({ stage: "providerCreated", at: yield* now });

          return { reply: reply(), diagnostics: diagnosticsOf(kept), kept };
        }),
      replay: (kept) => ({ reply: reply(), diagnostics: diagnosticsOf(kept) }),
      command: (sent) =>
        Effect.gen(function* () {
          // The Run's first pass opens the session, under the identity Start replies with.
          if (session === null) {
            const providers = available.providers;

            if (providers === null || prepared === null) return;
            const named = `cascade_${crypto.randomUUID()}`;
            sessionId = named;
            session = yield* openCascadeSession({
              sessionId: named,
              settings: prepared,
              providers: gate(contract ?? "")?.cascade(providers) ?? providers,
              deliver: context.deliver,
              observer,
            });
          }

          yield* session.command(sent);
        }),
      // Cascade's drivers carry no provider message of their own: its records are its own
      // (`cascade.*`), and its passes name none.
      providerMessage: () => null,
      describe: (sent) => ({ command: `${sent.driver}.${sent.op}`, id: commandId(sent) }),
      unclosedFragments: () => [],
      sessionId: () => sessionId,
      toolCall: (callId) => toolCalls.get(callId) ?? null,
      degradation: (code) => cascadeDegradation(code, prepared?.providers ?? null),
      attach: (request) =>
        session === null
          ? Effect.succeed(Response.json({ error: "cascade_media_unavailable" }, { status: 409 }))
          : session.attach(request),
      close: Effect.suspend(() => (session === null ? Effect.void : session.close)),
      restore: (_kept, handle, _call, lifecycle) =>
        Effect.gen(function* () {
          const lost = readHandle(handle)?.sessionId ?? null;
          sessionId = lost;
          session = lostCascadeSession(context.deliver);

          if (lost !== null)
            yield* observer.record({
              type: "cascade.session_lost",
              payload: { source: "cascade_execution", provider: "cascade", sessionId: lost },
            });

          // Package 7 tells the browser of a session lost before the media attached, while its
          // Run was still setting up (measured at 2332efbb, #1170); once attached its Run was
          // live, and a lost session only ended it.
          if (lifecycle.phase === "starting" && !lifecycle.readiness.execution)
            context.publish("session.failed", yield* Clock.currentTimeMillis, {
              message: "cascade_session_lost",
            });
        }),
      releaseLate: () => Effect.void,
    };
  };
}

/** Cascade's entry in the Runtime's catalog: a part per component, each on its providers. */
const cascadeSelection: ExecutionSelection = {
  id: "cascade",
  name: "Cascade",
  connections: [cascadeMediaConnectionSetup],
  parts: cascadeProviderParts,
  usage: cascadeProviderUsage,
  warnings: cascadeResultWarnings,
  runCredentials: (conversation, requested) =>
    cascadeRunCredentials(
      decodeCascadeSessionSettings(
        prepareCascadeSettings(cascadeCombination(conversation), {
          reasoningEffort: null,
          requested,
        }),
      ).providers,
    ),
};

/**
 * Cascade, as a Runtime's entry plugs it into the host: on the real providers whose credentials
 * the Worker's environment holds, or on the providers given, which need none when they are
 * stand-ins.
 */
export function hostedCascade(
  options: Readonly<{
    providers?: Layer.Layer<HostCascadeProviders, never, HostPlatform>;
    standIns?: boolean;
  }> = {},
): HostedExecution {
  const providers = options.providers ?? HostCascadeProviders.layer;

  return {
    selection: cascadeSelection,
    standIns: options.standIns ?? false,
    hosting: Effect.gen(function* () {
      const hosting = cascadeHost(yield* HostCascadeProviders, yield* HostGate);

      return (on: RunOn) => on(hosting);
    }).pipe(Effect.provide(providers)),
  };
}
