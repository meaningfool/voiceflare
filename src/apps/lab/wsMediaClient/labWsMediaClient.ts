/**
 * Lab's client for the executions whose audio travels through the Run's object over
 * `ws-media-v1`, Gemini Live and Cascade: it starts the Run through Lab with the `ws-media-v1`
 * profile (`wsMediaSignaling.ts`), attaches the page's media WebSocket to the Run through Lab, and
 * follows the Run with Lab's participation loop (`../labParticipation.ts`), as the Realtime client
 * does: its startup, its live events, the page's presence, its Stop and its outcome. Only the
 * media differ (`WsMediaSession`): the page honours `runtime.ending`'s strategy, so a graceful
 * completion lets the farewell already received finish playing, and the participant's Stop
 * silences the page at once, before the Stop request is sent.
 *
 * Its Start carries the input the selected Conversation's builder makes, or one the caller
 * pre-built, sent as it is: opaque JSON in any input format a `ws-media-v1` combination accepts,
 * which Runtime checks. The direct runner (`../directRunner.ts`) starts any Conversation so.
 */
import { browserClock, withClockTimeout } from "../../../browser/browserClock";
import { WsMediaSession, type WsMediaPorts } from "../../../browser/wsMediaSession";
import { findLabInterviewInputBuilder } from "../data/conversationPresets";
import type { LabInterviewClient, LabOpaqueAgentInput } from "../interviewClient";
import { startLabParticipation, type LabParticipationSeams } from "../labParticipation";
import {
  LabStartRefused,
  startWsMediaRun,
  wsMediaUrl,
  type LabWsMediaClientConfig,
} from "./wsMediaSignaling";

export type LabWsMediaClientOptions = LabParticipationSeams &
  Readonly<{
    labWorkerUrl: string;
    /** The microphone, audio and WebSocket each Run uses: the page's own when none is given. */
    ports?: WsMediaPorts;
    startWsMediaRun?: typeof startWsMediaRun;
  }>;

export type LabWsMediaClient = LabInterviewClient<LabWsMediaClientConfig, LabOpaqueAgentInput>;

/** Lab's client for `ws-media-v1` Runs. */
export function createLabWsMediaClient(options: LabWsMediaClientOptions): LabWsMediaClient {
  const clock = options.clock ?? browserClock;

  return {
    start: (request) =>
      startLabParticipation<LabWsMediaClientConfig, LabOpaqueAgentInput>(
        options.labWorkerUrl,
        options,
        {
          liveDetail: "The live Interview is connected.",
          inputBuilder:
            request.runtimeConfig.selection === undefined
              ? undefined
              : findLabInterviewInputBuilder(request.runtimeConfig.selection),
          // A Start Lab or Runtime refused, whether or not Lab allocated a Run for it.
          refused: (error) => error instanceof LabStartRefused,
          endingStrategy: (announced) => announced,
          openMedia: (events) => {
            const session = new WsMediaSession({
              interruption: request.runtimeConfig.interruption,
              ports: options.ports,
              clock,
              ...events,
            });

            return {
              session,
              async prepare() {
                await session.prepare();

                return async (start) => {
                  const started = await withClockTimeout(
                    clock,
                    Math.max(0, start.deadlineAt - clock.now()),
                    start.signal,
                    (signal) =>
                      (options.startWsMediaRun ?? startWsMediaRun)({
                        endpointBaseUrl: options.labWorkerUrl,
                        attemptId: start.attemptId,
                        exchangeId: start.exchangeId,
                        signal,
                        config: start.config,
                        agentInput: start.agentInput,
                        promptProvenance: start.promptProvenance,
                        onRunAllocated: start.onRunAllocated,
                      }),
                  );

                  // The token stays with the attachment: nothing else of the page holds it.
                  const { attachmentToken, ...run } = started;

                  return {
                    ...run,
                    connect: () =>
                      session.attach(
                        wsMediaUrl(options.labWorkerUrl, run.runIdentity.runId),
                        attachmentToken,
                      ),
                  };
                };
              },
            };
          },
        },
        request,
      ),
  };
}
