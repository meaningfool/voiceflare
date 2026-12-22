/**
 * Lab's client for OpenAI Realtime over `realtime-v1`: the page's call goes straight to OpenAI
 * over WebRTC (`BrowserConversationSession`), and Lab's participation loop
 * (`../labParticipation.ts`) follows the Run. Its Start carries the page's offer through Lab, and
 * a Start Lab could not reach is sent again, the same, until the startup deadline. The Lab ends its
 * media at once whatever strategy Runtime's Ending names.
 */
import { Option, Schema } from "effect";
import { browserClock, type BrowserClock } from "../../../browser/browserClock";
import {
  BrowserConversationSession,
  type BrowserMediaPorts,
} from "../../../browser/conversationSession";
import { providerLedRealtimeSelection } from "../../../../worker/shared/contracts/conversationSelection.ts";
import { findLabInterviewInputBuilder } from "../data/conversationPresets";
import { startLabParticipation, type LabParticipationSeams } from "../labParticipation";
import { RealtimeCallError, signalRealtimeCall } from "./realtimeSignaling";
import type { LabRealtimeClient, LabRealtimeClientStartRequest } from "./labRealtimeClient";

/** How long the page waits before it sends again a Start Lab could not reach. */
const startRetryMs = 500;

export type OpenAiLabRealtimeClientOptions = LabParticipationSeams & {
  labWorkerUrl: string;
  /** The microphone and WebRTC each call uses: the page's own when none is given. */
  devices?: BrowserMediaPorts;
  signalRealtimeCall?: typeof signalRealtimeCall;
};

/** Lab retains transport and experiment identity. Common participation owns native resources. */
export function createOpenAiLabRealtimeClient(
  options: OpenAiLabRealtimeClientOptions,
): LabRealtimeClient {
  return {
    start: (request: LabRealtimeClientStartRequest) =>
      // Realtime's Start takes no pre-built input: its builder's typed input is what it signals.
      startLabParticipation<LabRealtimeClientStartRequest["runtimeConfig"], never>(
        options.labWorkerUrl,
        options,
        {
          liveDetail: "The live Interview runtime is connected.",
          inputBuilder: findLabInterviewInputBuilder(
            request.runtimeConfig.selection ?? providerLedRealtimeSelection,
          ),
          // A Start Lab refused for what the page sent, before it allocated a Run.
          refused: (error, allocated) =>
            !allocated &&
            error instanceof RealtimeCallError &&
            (error.code === "invalid_run_start_request" ||
              error.code === "invalid_prompt_provenance" ||
              error.code === "missing_lab_database"),
          // The Lab ends its media at once, whatever strategy Runtime's Ending names: the page plays
          // no agent audio after End (#65), and Runtime announces an agent's graceful completion only
          // once its final output was heard. Application clients that let that output settle use the
          // graceful strategy (`onPlaybackSettled`).
          endingStrategy: () => "hard_stop",
          openMedia: (events) => {
            const session = new BrowserConversationSession({
              interruption: request.runtimeConfig.interruption,
              devices: options.devices,
              ...events,
            });
            const clock = options.clock ?? browserClock;

            return {
              session,
              async prepare() {
                const native = await session.prepare();

                return async (start) => {
                  const signalInput = {
                    endpointBaseUrl: options.labWorkerUrl,
                    offerSdp: native.offerSdp,
                    attemptId: start.attemptId,
                    exchangeId: start.exchangeId,
                    deadlineAt: start.deadlineAt,
                    signal: start.signal,
                    onRunAllocated: start.onRunAllocated,
                    agentInput: start.agentInput,
                    selection: start.config.selection,
                    promptProvenance: start.promptProvenance ?? null,
                    executionSettings: start.config.realtimeSettings,
                    interruption: start.config.interruption,
                    language: start.config.language,
                  };

                  for (;;) {
                    try {
                      const answer = await (options.signalRealtimeCall ?? signalRealtimeCall)(
                        signalInput,
                      );

                      return {
                        runIdentity: answer.runIdentity,
                        sessionId: answer.sessionId,
                        connect: () => session.applyAnswer(answer.answerSdp),
                      };
                    } catch (error) {
                      if (error instanceof RealtimeCallError && error.runIdentity !== null)
                        start.onRunAllocated(error.runIdentity);

                      if (
                        session.disposed ||
                        start.signal.aborted ||
                        clock.now() >= start.deadlineAt ||
                        !(error instanceof TypeError)
                      )
                        throw error;
                      await backoff(clock, startRetryMs, start.signal);

                      // Participation disposed during the wait sends no Start again.
                      if (session.disposed || start.signal.aborted) throw error;
                    }
                  }
                };
              },
              observe: (events) =>
                events.addEventListener("session.provider_event", (event) =>
                  session.observeOpenAiEvent(readPlaybackEvent(event)),
                ),
            };
          },
        },
        request,
      ),
  };
}

/**
 * Waits `delayMs` on `clock`, or until `signal` aborts, whichever comes first: an abort cancels the
 * timer, so none is left behind.
 */
function backoff(clock: BrowserClock, delayMs: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const abandon = () => {
      cancel();
      resolve();
    };
    const cancel = clock.after(delayMs, () => {
      signal.removeEventListener("abort", abandon);
      resolve();
    });

    signal.addEventListener("abort", abandon, { once: true });
  });
}

/**
 * An OpenAI Realtime event Lab's sideband forwards. OpenAI adds event fields independently; Lab
 * consumes only the validated native event name.
 */
const OpenAiEvent = Schema.Struct({ type: Schema.String });

const decodeOpenAiEvent = Schema.decodeUnknownOption(Schema.fromJsonString(OpenAiEvent));

/** The native event name a `session.provider_event` event carries; none when it is unreadable. */
function readPlaybackEvent(event: Event): string | null {
  if (!(event instanceof MessageEvent) || typeof event.data !== "string") return null;

  return Option.getOrNull(Option.map(decodeOpenAiEvent(event.data), ({ type }) => type));
}
