/**
 * The Realtime stand-in: OpenAI's edge replaced for the stack's harness tests, which run Runtime
 * with no real provider key, only the placeholder their stage binds (`stack/environment.ts`), which
 * this stand-in never reads (`LOCAL_REALTIME_STAND_IN`, `worker/runtimeLocalConfiguration.ts`).
 * Only a harness stage's build selects it: `pnpm dev` and a deployed Runtime never can.
 *
 * It stands in for OpenAI's three operations alone, as the Realtime kit's test driver replaces
 * them (`testDriver.ts`); the rest of the driver, OpenAI's event readers and command senders, is
 * OpenAI's own:
 *
 * - the call's creation accepts the browser's offer without a key, reports a call named for its
 *   creation and answers with a stub session description;
 * - the call's side connection is in memory: it acknowledges each client event as OpenAI does
 *   when no audio reaches the call, one event at a time after the send returned;
 * - the call's hang-up succeeds.
 *
 * An offer whose session is named `lateSideConnectionSession` gets its call, but OpenAI opens that
 * call's side connection late, `lateSideConnectionLeadMs` before the session would stop waiting
 * for it. The stack's harness tests use it for a Run Runtime accepts that stays starting past
 * Lab's startup deadline: Runtime's own starting deadline falls a startup budget after it created
 * the Run (`applicationStartupBudgetMs`, a harness stage's 2 s), moments after Lab's, and the late
 * connection replaces it with the browser-audio deadline, 15 s after the connection opened, so
 * that Lab's deadline is the first by seconds rather than by the moments between Lab's Start and
 * Runtime's.
 *
 * No participant speaks: a reply OpenAI is asked for is created and completed with no words and
 * no audio, a commit finds the buffer empty, and a cancel finds no reply in progress.
 */
import { Clock, Effect, Option, Schema } from "effect";
import { providerSuccess } from "../../../runtime/providerOutcomes.ts";
import { applicationStartupBudgetMs } from "../../../shared/contracts/runtimeLifecyclePolicy.ts";
import type { ProviderWebSocket, RealtimeDriverLayer } from "../openaiRealtimeDriver.ts";
import { realtimeTestDriver, type ProviderSocketEvent } from "./testDriver.ts";

/** The stand-in's answer to the browser's offer: a session description with no media. */
const standInAnswerSdp = "v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=realtime-stand-in\r\nt=0 0\r\n";

/**
 * The session name (`s=` line) of an offer whose call's side connection opens late
 * (`sdpOfferLateSideConnection` in stack/harness.ts).
 */
const lateSideConnectionSession = "stand-in-side-connection-late";

/**
 * How long before the session stops waiting for it a late side connection opens: a quarter of the
 * startup budget, 7.5 s of the full 30 s and 0.5 s of a harness stage's 2 s.
 */
const lateSideConnectionLeadMs = applicationStartupBudgetMs / 4;

/** The prefix of the call ids whose side connection the stand-in opens late. */
const lateCall = "rtc_stand_in_late_";

/** What the stand-in reads of a client event: its type and the fields it answers with. */
const ClientEvent = Schema.Struct({
  type: Schema.String,
  event_id: Schema.optional(Schema.String),
  session: Schema.optional(Schema.Unknown),
  response: Schema.optional(Schema.Struct({ metadata: Schema.optional(Schema.Unknown) })),
});

const decodeClientEvent = Schema.decodeUnknownOption(Schema.fromJsonString(ClientEvent));

/** OpenAI's account of a reply no model produced: no token in or out. */
const noTokens = {
  total_tokens: 0,
  input_tokens: 0,
  output_tokens: 0,
  input_token_details: {
    text_tokens: 0,
    audio_tokens: 0,
    image_tokens: 0,
    cached_tokens: 0,
    cached_tokens_details: { text_tokens: 0, audio_tokens: 0, image_tokens: 0 },
  },
  output_token_details: { text_tokens: 0, audio_tokens: 0 },
};

type Listener = (event: ProviderSocketEvent) => void;

/**
 * An open side connection in memory, answering each client event with OpenAI's server events
 * once the send returned, as a socket delivers them.
 */
function standInSideConnection(callId: string): ProviderWebSocket {
  const listeners = {
    message: new Set<Listener>(),
    close: new Set<Listener>(),
    error: new Set<Listener>(),
  };

  let readyState = 1;
  let served = 0;
  let replies = 0;

  const later = (deliver: () => void) => {
    setTimeout(deliver, 0);
  };

  const emit = (...events: readonly Readonly<Record<string, unknown>>[]) =>
    later(() => {
      for (const event of events) {
        if (readyState !== 1) return;
        served += 1;
        const data = JSON.stringify({ event_id: `${callId}_event_${String(served)}`, ...event });

        for (const listener of listeners.message) listener({ data });
      }
    });

  const refused = (eventId: string | undefined, code: string) =>
    emit({
      type: "error",
      error: { type: "invalid_request_error", code, event_id: eventId ?? null },
    });

  const answer = (event: typeof ClientEvent.Type) => {
    switch (event.type) {
      case "session.update":
        return emit({ type: "session.updated", session: event.session ?? {} });
      case "response.create": {
        replies += 1;
        const id = `${callId}_response_${String(replies)}`;

        return emit(
          {
            type: "response.created",
            response: { id, metadata: event.response?.metadata ?? null },
          },
          { type: "response.done", response: { id, status: "completed", usage: noTokens } },
        );
      }

      // Every reply completed as it was created: none is in progress to cancel.
      case "response.cancel":
        return refused(event.event_id, "response_cancel_not_active");
      // No audio reaches the call: its input buffer is always empty.
      case "input_audio_buffer.commit":
        return refused(event.event_id, "input_audio_buffer_commit_empty");
      case "input_audio_buffer.clear":
        return emit({ type: "input_audio_buffer.cleared" });
      case "output_audio_buffer.clear":
        return emit({ type: "output_audio_buffer.cleared" });
      default:
        return undefined;
    }
  };

  return {
    get readyState() {
      return readyState;
    },
    accept() {
      // Accepted as it opened.
    },
    send(data) {
      if (readyState !== 1) throw new Error("the stand-in's side connection is closed");
      Option.map(decodeClientEvent(data), answer);
    },
    addEventListener(type, listener) {
      listeners[type].add(listener);
    },
    removeEventListener(type, listener) {
      listeners[type].delete(listener);
    },
    close(code = 1000) {
      if (readyState !== 1) return;
      readyState = 3;
      later(() => {
        for (const listener of listeners.close) listener({ code });
      });
    },
  };
}

/** The Realtime driver with OpenAI's call, side connection and hang-up stood in for. */
export const realtimeStandInDriver: RealtimeDriverLayer = realtimeTestDriver({
  createCall: (input) =>
    Effect.promise(async () => {
      const late = input.sdp.includes(`\r\ns=${lateSideConnectionSession}\r\n`);
      const callId = `${late ? lateCall : "rtc_stand_in_"}${crypto.randomUUID()}`;

      const identity = {
        status: 201,
        responseContentType: "application/sdp",
        sessionLocation: `/v1/realtime/calls/${callId}`,
        sessionId: callId,
        upstreamRequestId: null,
      };

      await input.onCallIdentified?.(identity);

      return providerSuccess({ ...identity, answerSdp: standInAnswerSdp });
    }),
  connectSideband: (input) =>
    Effect.gen(function* () {
      // A late side connection opens its lead before the session would stop waiting for it.
      if (input.callId.startsWith(lateCall) && input.retryDeadlineAt !== undefined) {
        const now = yield* Clock.currentTimeMillis;

        yield* Effect.sleep(Math.max(0, input.retryDeadlineAt - lateSideConnectionLeadMs - now));
      }

      return providerSuccess(standInSideConnection(input.callId));
    }),
  hangUp: () => Effect.succeed(providerSuccess({ status: 200, upstreamRequestId: null })),
});
