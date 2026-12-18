/**
 * The page's `ws-media-v1` Start through Lab: the Run's start with the `ws-media-v1` profile, the
 * Run Lab allocated and the session Runtime's events name, and the Run's media attachment's URL
 * through Lab (`/_api/runtime/runs/:runId/media`).
 */
import { Option, Result, Schema } from "effect";
import {
  wsMediaConnectionProfile,
  type ConnectionPayload,
} from "../../../../worker/shared/contracts/runtimeConnection.ts";
import { labRunOf, startLabRun, type LabFetch } from "../data/labApiClient";
import type {
  LabInterviewConfig,
  LabInterviewRunIdentity,
  LabInterviewStartRequest,
} from "../interviewClient";
import {
  deriveLabAttemptRunId,
  RealtimeCallError,
  RUNTIME_WORKER_UNAVAILABLE_MESSAGE,
} from "../realtimeClient/realtimeSignaling";

/** A Start Runtime or Lab refused, with the code it answered. */
export class LabStartRefused extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.name = "LabStartRefused";
    this.code = code;
  }
}

/** A setting's value: text or a number, or, for an execution of parts, one part's settings. */
type LabExecutionSetting = string | number | Readonly<Record<string, string | number>>;

/**
 * A `ws-media-v1` client's interview: the shared config and the selected execution's settings,
 * every one, such as Gemini Live's, or Cascade's one group per part, which the Start carries as
 * they are and Runtime checks.
 */
export type LabWsMediaClientConfig = LabInterviewConfig & {
  executionSettings: Readonly<Record<string, LabExecutionSetting>>;
};

/** The diagnostics a `ws-media-v1` Start's reply carries: the session the events name. */
const StartDiagnostics = Schema.Struct({ sessionId: Schema.NonEmptyString });

const decodeStartDiagnostics = Schema.decodeUnknownOption(StartDiagnostics);

/** The Run's media attachment, through Lab, as a WebSocket URL. */
export function wsMediaUrl(labWorkerUrl: string, runId: string): string {
  const url = new URL(`/_api/runtime/runs/${encodeURIComponent(runId)}/media`, labWorkerUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";

  return url.toString();
}

/** Starts a `ws-media-v1` Run through Lab: its identity and the session its events name. */
export async function startWsMediaRun(
  input: Readonly<{
    endpointBaseUrl: string;
    attemptId: string;
    exchangeId: string;
    signal: AbortSignal;
    config: LabWsMediaClientConfig;
    agentInput: ConnectionPayload;
    promptProvenance: LabInterviewStartRequest["promptProvenance"];
    onRunAllocated: (identity: LabInterviewRunIdentity) => void;
    /** The page's `fetch`; a test gives its own. */
    fetchImpl?: LabFetch | undefined;
  }>,
): Promise<
  Readonly<{ runIdentity: LabInterviewRunIdentity; sessionId: string; attachmentToken: string }>
> {
  const { config } = input;

  if (config.selection === undefined) throw new Error("conversation_selection_unavailable");

  const answer = await startLabRun(
    input.endpointBaseUrl,
    {
      attemptId: input.attemptId,
      profile: wsMediaConnectionProfile,
      connection: { exchangeId: input.exchangeId },
      selection: config.selection,
      agentInput: input.agentInput,
      ...(input.promptProvenance === undefined ? {} : { promptProvenance: input.promptProvenance }),
      executionSettings: { ...config.executionSettings },
      interruption: config.interruption,
      language: config.language,
    },
    { signal: input.signal, fetchImpl: input.fetchImpl },
  );
  const identity = labRunOf(answer.headers);

  if (identity !== null) {
    if (identity.runId !== deriveLabAttemptRunId(input.attemptId))
      throw new RealtimeCallError("The Start returned another Lab experiment.", {
        code: "lab_connection_identity_mismatch",
      });
    input.onRunAllocated(identity);
  }

  if (answer.refusal !== null) {
    const { code, reason } = answer.refusal;

    if (code === "runtime_worker_unavailable")
      throw new RealtimeCallError(RUNTIME_WORKER_UNAVAILABLE_MESSAGE, {
        code,
        reason,
        runIdentity: identity,
      });

    throw new LabStartRefused(code ?? answer.refusal.text);
  }

  if (identity === null) throw new Error("The Start did not return a Lab Run ID.");
  const decoded = await answer.reply();
  const reply = Result.isSuccess(decoded) ? decoded.success : null;

  const sessionId =
    reply === null || !("formats" in reply.reply)
      ? null
      : Option.getOrNull(decodeStartDiagnostics(reply.diagnostics))?.sessionId;

  // The token the Run's media attachment needs, which the page offers when it attaches.
  const attachmentToken =
    reply === null || !("formats" in reply.reply) ? undefined : reply.reply.attachmentToken;

  if (
    reply === null ||
    sessionId === null ||
    sessionId === undefined ||
    attachmentToken === undefined ||
    reply.runId !== identity.runId ||
    reply.exchangeId !== input.exchangeId
  )
    throw new RealtimeCallError("The Start returned an invalid browser reply.", {
      runIdentity: identity,
    });

  return { runIdentity: identity, sessionId, attachmentToken };
}
