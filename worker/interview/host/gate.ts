/**
 * The voice Gate's test option (#1059) on the host, as package 7's sessions applied it: only a
 * local build selects it (`worker/runtimeLocalConfiguration.ts`), and only the full Runtime
 * (`worker/runtime.ts`) plugs it into its host (`gateLayer`). A deployed Runtime has none, and
 * no interview input or Start names it. A Run under it records `gate.test_options` once, as it
 * starts, and its execution's provider sees:
 *
 * - `noTools`: no tools and no tool choice; the instructions are unchanged.
 *
 * The option is applied at the provider's edge, where package 7's sessions applied it: the Run
 * and its execution see a provider that offers no tools, as the provider would.
 *
 * Piece: host
 * Implements: none
 * I/O: the Realtime side connection's messages.
 * Plan: ../../../docs/plans/runtime-target-design.md#delivery
 */
import { Layer } from "effect";
import {
  gateTestOptionsRecord,
  type GateTestOptions,
} from "../../shared/contracts/gateTestOptions.ts";
import type { ClientEvent } from "../executions/realtime/messages.ts";
import { HostGate, type GateSession, type RealtimeGate } from "./services.ts";

/** The host's Gate under these options, which every Run applies. */
export function gateLayer(options: GateTestOptions): Layer.Layer<HostGate> {
  const session: GateSession = {
    record: gateTestOptionsRecord(options),
    realtime: () => realtimeGate(options),
  };

  return Layer.succeed(HostGate, () => session);
}

/** Realtime under a Run's options. */
function realtimeGate(options: GateTestOptions): RealtimeGate {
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
