/**
 * The voice Gate's test options (#1059) on the host, as package 7's sessions applied them: only a
 * local build selects them (`worker/runtimeLocalConfiguration.ts`), and only the full Runtime
 * (`worker/runtime.ts`) plugs them into its host (`gateLayer`). A deployed Runtime has none, and
 * no interview input or Start names them. A Run under them records `gate.test_options` once, as
 * it starts, and its execution's provider sees:
 *
 * - `noTools`: no tools and no tool choice, on every execution; the instructions are unchanged.
 * - `suppliedNextQuestion`, in a Questions interview: the reply to the opening step's first
 *   participant turn is `next_question` with no speech, in place of the model's. On Realtime the
 *   call's turn detection starts no reply while it is due, so none competes with it, and OpenAI,
 *   which never saw the supplied call, gets no answer to it. On Cascade the model is not asked.
 *
 * The options are applied at the provider's edge, where package 7's sessions applied them: the
 * Run and its execution see a provider that offers no tools and a reply with one tool call, as
 * the provider would give them.
 *
 * Piece: host
 * Implements: none
 * I/O: the Realtime side connection's messages and the Cascade language model's requests.
 * Plan: ../../../docs/plans/runtime-target-design.md#delivery
 */
import { Context, Effect, Layer, Stream } from "effect";
import {
  CascadeLanguageModel,
  type CascadeProviders,
  type LanguageModelEvent,
} from "../../providers/cascade/adapters.ts";
import {
  gateTestOptionsRecord,
  type GateSessionOptions,
  type GateTestOptions,
} from "../../shared/contracts/gateTestOptions.ts";
import type { ClientEvent } from "../executions/realtime/messages.ts";
import { HostGate, type GateSession, type RealtimeGate } from "./services.ts";

/** The Questions design's tool the Gate supplies, and the input contract it answers. */
const suppliedTool = "next_question";
const questionsContract = "questions-interview-input/v1";

/** The options one Run applies: its tools withheld, and the reply supplied, if any. */
function sessionOptions(options: GateTestOptions, contract: string): GateSessionOptions {
  const supplied = options.suppliedNextQuestion && contract === questionsContract;

  return {
    noTools: options.noTools,
    suppliedReply: supplied ? { toolName: suppliedTool } : null,
  };
}

/** The host's Gate under these options, which every Run applies. */
export function gateLayer(options: GateTestOptions): Layer.Layer<HostGate> {
  return Layer.succeed(HostGate, (contract): GateSession => {
    const applied = sessionOptions(options, contract);

    return {
      record: gateTestOptionsRecord(applied),
      realtime: () => realtimeGate(applied),
      cascade: (providers) => cascadeGate(providers, applied),
    };
  });
}

/**
 * Realtime under a Run's options. The supplied reply is due from the call's creation to the
 * opening step's first turn that ended on its own while input is open: neither a commit the Run
 * asked for (Ending's or a closing's) nor one after input closed, and not once the step moved.
 */
function realtimeGate(options: GateSessionOptions): RealtimeGate {
  let due = options.suppliedReply;
  let openingInstructions: string | null = null;
  let commitAsked = false;
  const suppliedCalls = new Set<string>();
  const suppliedResponses = new Set<string>();

  const outgoingSession = (event: Extract<ClientEvent, { type: "session.update" }>) => {
    const { session } = event;
    const turns = session.audio.input.turn_detection;

    // Input closed, or the step moved: the opening step's turn is no longer to be answered.
    if (
      turns === null ||
      (session.instructions !== undefined && session.instructions !== openingInstructions)
    )
      due = null;
    const { tool_choice: _choice, ...withoutChoice } = session;
    const tools = options.noTools && session.tools !== undefined ? { tools: [] } : {};
    const kept = options.noTools ? withoutChoice : session;

    return {
      ...event,
      session: {
        ...kept,
        ...tools,
        audio: {
          input: {
            turn_detection:
              turns !== null && due !== null ? { ...turns, create_response: false } : turns,
          },
        },
      },
    };
  };

  return {
    callSession(session) {
      openingInstructions =
        session.instructions.kind === "literal" ? session.instructions.text : null;
      const tools = options.noTools ? { tools: [], toolChoice: null } : {};
      const { turnDetection } = session.inputAudio;

      const inputAudio =
        due === null
          ? session.inputAudio
          : { ...session.inputAudio, turnDetection: { ...turnDetection, createResponse: false } };

      return { ...session, ...tools, inputAudio };
    },
    outgoing(event) {
      switch (event.type) {
        case "session.update":
          return outgoingSession(event);
        case "input_audio_buffer.commit":
          commitAsked = true;
          due = null;

          return event;
        case "conversation.item.create":
          // OpenAI never saw the supplied call: its answer has nowhere to go.
          return suppliedCalls.has(event.item.call_id) ? null : event;
        case "response.cancel":
          // Nor the supplied reply, which has nothing left to cancel.
          return suppliedResponses.has(event.response_id) ? null : event;
        case "response.create":
        case "conversation.item.delete":
        case "input_audio_buffer.clear":
        case "output_audio_buffer.clear":
          return event;
      }
    },
    incoming(raw) {
      if (raw.type !== "input_audio_buffer.committed" || due === null || commitAsked)
        return { raws: [raw], supplied: null };
      const toolName = due.toolName;
      due = null;
      const responseId = `supplied_${crypto.randomUUID()}`;
      const callId = `supplied_call_${crypto.randomUUID()}`;
      suppliedCalls.add(callId);
      suppliedResponses.add(responseId);

      return {
        raws: [
          raw,
          { type: "response.created", response: { id: responseId, metadata: null } },
          {
            type: "response.function_call_arguments.done",
            response_id: responseId,
            call_id: callId,
            name: toolName,
            arguments: "{}",
          },
          {
            type: "response.done",
            response: {
              id: responseId,
              status: "completed",
              // No model answered it: nothing was used.
              usage: { status: "valid", observations: [] },
            },
          },
        ],
        supplied: { responseId, toolName },
      };
    },
  };
}

/**
 * Cascade's providers under a Run's options: the language model gets no tools and no tool
 * choice, and the supplied reply answers the first request that follows a participant turn,
 * with its one tool call and no text, asking no model. It accounts for no tokens, under the
 * model the Run's earlier responses named.
 */
function cascadeGate(providers: CascadeProviders, options: GateSessionOptions): CascadeProviders {
  let due = options.suppliedReply;
  let model: string | null = null;

  const gated = Layer.effectContext(
    Effect.map(
      Effect.context<Layer.Success<CascadeProviders>>(),
      (context): Context.Context<Layer.Success<CascadeProviders>> => {
        const inner = Context.get(context, CascadeLanguageModel);

        return Context.add(context, CascadeLanguageModel, {
          usage: inner.usage,
          respond(request) {
            const supplied = due;

            if (supplied !== null && request.history.some((turn) => turn.role === "participant")) {
              due = null;

              const events: LanguageModelEvent[] = [
                {
                  kind: "tool_call",
                  callId: `cascade_supplied_${crypto.randomUUID()}`,
                  name: supplied.toolName,
                  arguments: "{}",
                },
              ];

              if (model !== null)
                events.push({ kind: "usage", model, inputTokens: 0, outputTokens: 0 });

              return Stream.fromIterable(events);
            }

            const sent = options.noTools ? { ...request, tools: [], toolChoice: null } : request;

            return inner.respond(sent).pipe(
              Stream.tap((event) =>
                Effect.sync(() => {
                  if (event.kind === "usage") model = event.model;
                }),
              ),
            );
          },
        });
      },
    ),
  );

  return Layer.provide(gated, providers);
}
