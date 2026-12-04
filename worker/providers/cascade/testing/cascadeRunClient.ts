import { Option, Schema } from "effect";
import { expect } from "vitest";
import { decodeCascadeMediaServerMessage } from "../../../shared/contracts/cascadeMedia.ts";
import type { ConversationSelection } from "../../../shared/contracts/conversationSelection.ts";
import type { Platform, PlatformSocket } from "../../../shared/testing/localPlatform.ts";
import type {
  ExecutionSettings,
  InterviewExecution,
  RuntimeLanguage,
  RuntimeReasoningEffort,
} from "../../../shared/contracts/runtimeStart.ts";

/**
 * A test client of Runtime's Cascade start and media protocol, as the Lab page drives it: the
 * Cascade start through the Run's controller, the media attachment, the media-ready report and
 * the Live wait. It reaches a test platform whose Worker routes each request to the
 * controller of the Run named by the `controller` query parameter.
 */
export function cascadeRunClient(platform: () => Pick<Platform, "dispatchFetch">) {
  function request(runId: string, path: string, init?: RequestInit) {
    return platform().dispatchFetch(
      `https://probe.test${path}${path.includes("?") ? "&" : "?"}controller=${runId}`,
      init,
    );
  }

  /** A controller request: the Run identity and the fields of one of its routes. */
  function post(runId: string, path: string, body: ControllerRequest) {
    return request(runId, path, { method: "POST", body: JSON.stringify({ runId, ...body }) });
  }

  /** The settings summary each Run's Start reply carried, by run id. */
  const summaries = new Map<string, Readonly<Record<string, (typeof jsonSchema)["Type"]>>>();

  /** Starts the Run on the Cascade media profile, as the Lab Worker does. */
  async function start(runId: string, run: CascadeStart) {
    const response = await post(runId, "/connection", {
      startupExpiresAt: run.startupExpiresAt ?? Date.now() + 30_000,
      selection: run.selection,
      execution: { agentInput: run.agentInput },
      // A start without an effort sends no field: JSON leaves out an undefined value.
      executionSettings: run.executionSettings,
      reasoningEffort: run.reasoningEffort,
      language: run.language,
      profile: "cascade-media-v1",
      connection: { exchangeId: `exchange-${runId}`, input: {} },
      // A Run with a delivery target receives every callback (#1104).
      deliveryTarget: { integration: "lab", context: { runId } },
    });

    const reply = Schema.decodeUnknownOption(startReplySchema)(await response.clone().json());

    if (Option.isSome(reply)) summaries.set(runId, reply.value.diagnostics.settingsSummary);

    return response;
  }

  async function state(runId: string) {
    return decodeRunState(await (await request(runId, "/state")).json());
  }

  /** Attaches the Run's media as the browser does, keeping each server message it receives. */
  async function attach(runId: string): Promise<CascadeMedia> {
    const response = await request(runId, `/attachment?runId=${runId}`, {
      headers: { Upgrade: "websocket" },
    });

    const socket = response.webSocket;

    if (socket === null) throw new Error(`attachment refused: ${String(response.status)}`);
    const received: CascadeReceived[] = [];
    socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") throw new Error("Cascade media messages are text");
      received.push({
        at: Date.now(),
        message: decodeCascadeMediaServerMessage(JSON.parse(event.data)),
      });
    });
    socket.accept();

    return { socket, received };
  }

  /**
   * Starts the Run, attaches its media, reports media readiness and waits until the Run is
   * Live: the media attached is the execution connected, and the Run goes live once the browser
   * reports its audio ready too.
   */
  async function goLive(runId: string, run: CascadeStart) {
    expect((await start(runId, run)).status, "Runtime accepts the Cascade start").toBe(200);
    const media = await attach(runId);
    expect(
      (await post(runId, "/media-ready", {})).status,
      "the browser reports media readiness",
    ).toBe(200);
    // A Run whose opening fails at once may have ended already.
    await expect.poll(async () => (await state(runId)).phase).not.toBe("starting");

    return media;
  }

  /** The summary of the settings the Run was prepared with, as its Start reply gave it. */
  const settingsSummary = (runId: string) => summaries.get(runId);

  return { request, post, start, state, attach, goLive, settingsSummary };
}

/** The controller request fields these tests send besides the Run identity. */
type ControllerRequest = Readonly<{
  endReason?: "participant_stopped";
  mediaPresent?: boolean;
  startupExpiresAt?: number;
  selection?: ConversationSelection;
  execution?: Readonly<{ agentInput: InterviewExecution["agentInput"] }>;
  executionSettings?: ExecutionSettings | undefined;
  reasoningEffort?: RuntimeReasoningEffort | undefined;
  language?: RuntimeLanguage | undefined;
  profile?: string;
  connection?: Readonly<{ exchangeId: string; input: Readonly<Record<never, never>> }>;
  deliveryTarget?: Readonly<{ integration: string; context: Readonly<{ runId: string }> }>;
}>;

/**
 * A Cascade Start's settings naming Soniox, Cerebras and Soniox, each with its defaults, for runs
 * on the controlled stand-ins, which ignore which providers a Start names.
 */
export const standInRunProviders = {
  speechInput: { provider: "soniox" },
  languageModel: { provider: "cerebras" },
  speechOutput: { provider: "soniox" },
} as const satisfies ExecutionSettings;

export type CascadeStart = Readonly<{
  selection: ConversationSelection;
  agentInput: InterviewExecution["agentInput"];
  /** The start's execution settings, Cascade's own, naming a provider for each component. */
  executionSettings: ExecutionSettings;
  /** The Run's reasoning effort; none unless given. */
  reasoningEffort?: RuntimeReasoningEffort | undefined;
  /** The participant's language; none unless given, which is English. */
  language?: RuntimeLanguage | undefined;
  startupExpiresAt?: number;
}>;

/** One media message from Runtime, with the time the browser received it. */
export type CascadeReceived = Readonly<{
  at: number;
  message: ReturnType<typeof decodeCascadeMediaServerMessage>;
}>;

export type CascadeMedia = Readonly<{
  socket: PlatformSocket;
  received: CascadeReceived[];
}>;

const jsonSchema = Schema.Json;

/** The execution's summary of the settings the Run was prepared with, in its Start reply. */
const startReplySchema = Schema.Struct({
  diagnostics: Schema.Struct({ settingsSummary: Schema.Record(Schema.String, jsonSchema) }),
});

/** The fields of the Run's public state these tests read, as Runtime's read answers it. */
const runStateSchema = Schema.Struct({
  phase: Schema.String,
  sessionId: Schema.String.pipe(Schema.optional),
  conversation: Schema.Struct({ deadlineAt: Schema.Number.pipe(Schema.NullOr) }).pipe(
    Schema.NullOr,
    Schema.optional,
  ),
  completion: Schema.Struct({
    endReason: Schema.String,
    warnings: Schema.Array(Schema.String),
  }).pipe(Schema.NullOr, Schema.optional),
});

const decodeRunState = Schema.decodeUnknownSync(runStateSchema);
