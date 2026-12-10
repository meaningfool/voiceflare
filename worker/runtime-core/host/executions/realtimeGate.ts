/**
 * The voice Gate's test option (#1059) at OpenAI Realtime's edge (`gate.ts`): the call's session
 * and each client message as OpenAI gets them under a Run's options. Under `noTools`, OpenAI is
 * offered no tools and no tool choice; the instructions are unchanged.
 *
 * Piece: host
 * Implements: none
 * I/O: none; Realtime's part sends what it returns (`realtime.ts`).
 */
import type { PreparedModelSession } from "../../../providers/openaiRealtime/preparedModelSession.ts";
import type { GateTestOptions } from "../../../shared/contracts/gateTestOptions.ts";
import type { ClientEvent } from "../../executions/realtime/messages.ts";

/** What the Realtime edge does with each client message under a Run's Gate options. */
export type RealtimeGate = Readonly<{
  /** The session the call is created with. */
  callSession(session: PreparedModelSession): PreparedModelSession;
  /** A client event as OpenAI gets it. */
  outgoing(event: ClientEvent): ClientEvent;
}>;

/** No Gate options: every Realtime message passes as it is. */
export const openRealtime: RealtimeGate = {
  callSession: (session) => session,
  outgoing: (event) => event,
};

/** Realtime under a Run's options. */
export function realtimeGate(options: GateTestOptions): RealtimeGate {
  const outgoingSession = (event: Extract<ClientEvent, { type: "session.update" }>) => {
    if (!options.noTools) return event;
    const { tool_choice: _choice, ...withoutChoice } = event.session;
    const tools = event.session.tools !== undefined ? { tools: [] } : {};

    return { ...event, session: { ...withoutChoice, ...tools } };
  };

  return {
    callSession: (session) =>
      options.noTools ? { ...session, tools: [], toolChoice: null } : session,
    outgoing: (event) => (event.type === "session.update" ? outgoingSession(event) : event),
  };
}
