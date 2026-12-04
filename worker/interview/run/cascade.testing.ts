/**
 * Test support: Runs on the Cascade execution through the simulated host, fed with the Cascade
 * drivers' recorded message sequences. Inputs are package 7's own samples
 * (`worker/interview/designs/api/inputSamples.testing.ts`), whose wording no model receives, or
 * placeholders.
 *
 * Piece: run (test support)
 * Implements: none
 * Plan: ../../../docs/plans/runtime-target-design.md#delivery
 */
import { conversationInputSamples } from "../designs/api/inputSamples.testing.ts";
import type { DesignInput } from "../catalog.ts";
import type { AnyCapability } from "../capabilities/capability.ts";
import type { ConformanceHarness } from "../capabilities/conformance.testing.ts";
import type { Design } from "../designs/api/design.ts";
import type { CascadeCommand, CascadeRaw, ModelRequest } from "../executions/cascade/messages.ts";
import { cascadeExecutionWith } from "../executions/cascade/performer.ts";
import type { Interruption } from "../executions/contract/interruption.ts";
import * as recorded from "../executions/cascade/fakeDrivers.testing.ts";
import { simulate, type Simulation } from "./simulation.testing.ts";

export { recorded };

export type CascadeSimulation = Simulation<CascadeRaw, CascadeCommand>;

/** One of package 7's input samples, by its contract. */
export function sample(contract: string): DesignInput {
  const found = conversationInputSamples[contract];

  if (found === undefined) throw new Error(`no sample for ${contract}`);

  return found;
}

/** One of package 7's input samples, by its contract, with its closing's maximum duration set. */
export function sampleWithClosingCap(
  contract: string,
  maximumClosingDurationMs: number,
): DesignInput {
  const found = sample(contract);

  if (typeof found !== "object" || found === null || Array.isArray(found))
    throw new Error(`the sample for ${contract} is not an object`);

  return { ...found, maximumClosingDurationMs };
}

export function onCascade<State, Input, Caps extends readonly AnyCapability[], Timer>(
  design: Design<State, Input, Caps, Timer>,
  input: DesignInput,
  interruption: Interruption = "not_allowed",
): CascadeSimulation {
  return simulate({ design, execution: cascadeExecutionWith(interruption), input, now: 0 });
}

/** Feeds the drivers' recorded sequences to the inbox, in order, and runs their passes. */
export function feed(sim: CascadeSimulation, ...sequences: readonly (readonly CascadeRaw[])[]) {
  sim.raw(...sequences.flat());
}

/** The session connects and browser audio is ready: the Run goes live and the opening starts. */
export function goLive(sim: CascadeSimulation): void {
  feed(sim, recorded.connected("session-1"));
  sim.send({ source: "browser", kind: "browser_audio_ready" });
}

/** Every model request sent so far, by its response id. */
export function requests(
  sim: CascadeSimulation,
): readonly Readonly<{ responseId: string; request: ModelRequest }>[] {
  return sim
    .commands()
    .flatMap((command) =>
      command.driver === "model" && command.op === "respond"
        ? [{ responseId: command.responseId, request: command.request }]
        : [],
    );
}

/** Ending's operation on input once playback was settled, by its label: the last answer settles. */
export const settleCommands = ["speech_input finalize"];

/**
 * Ending's operations Carry out holds until the last answer's settlement has an outcome, by their
 * labels: later input discarded, then the release.
 */
export const heldCommands = ["speech_input discard", "release session-1"];

export function label(command: CascadeCommand): string {
  switch (command.op) {
    case "respond":
    case "cancel":
      return command.driver === "model"
        ? `model ${command.op} ${command.responseId}`
        : `output cancel ${command.outputId}`;
    case "synthesize":
      return `synthesize ${command.outputId}: ${command.text}`;
    case "finish":
      return `finish ${command.outputId}`;
    case "stop":
      return `output stop ${command.outputId ?? "all"}`;
    case "release":
      return `release ${command.sessionId ?? "pending connection"}`;
    case "open":
    case "finalize":
    case "discard":
      return `${command.driver} ${command.op}`;
    case "listen":
      return `listen ${command.opportunityId} after ${command.afterOutputId}`;
  }
}

/**
 * The drivers answer every Ending operation sent since `count`, and those its answers lead to: the
 * browser cleared what was cancelled or stopped, speech input settled and discarded, the session
 * released.
 */
export function answerEnding(sim: CascadeSimulation, count: number): void {
  // Answers lead to more operations, such as those held until the last answer settled.
  for (let index = count; index < sim.commands().length; index += 1) {
    const command = sim.commands()[index];

    if (command === undefined || sim.stored().lifecycle.phase !== "ending") return;

    if (command.driver === "output" && (command.op === "cancel" || command.op === "stop"))
      feed(sim, recorded.cleared(command.outputId));

    if (command.driver === "speech_input" && command.op === "finalize")
      feed(sim, recorded.finalized());

    if (command.driver === "speech_input" && command.op === "discard")
      feed(sim, recorded.discarded());

    if (command.driver === "session" && command.op === "release") feed(sim, recorded.released());
  }
}

/**
 * The drivers of a restarted Runtime answer every Ending operation sent since `count`, and those
 * their answers lead to: they hold no session, so no command reaches a provider, and the release
 * finds nothing left open (package 7's Cascade kit after a restart,
 * `worker/providers/cascade/runtimeSession.ts`).
 */
export function answerEndingWithoutSession(sim: CascadeSimulation, count: number): void {
  for (let index = count; index < sim.commands().length; index += 1) {
    const command = sim.commands()[index];

    if (command === undefined || sim.stored().lifecycle.phase !== "ending") return;
    feed(
      sim,
      command.driver === "session" && command.op === "release"
        ? recorded.released()
        : recorded.unavailable(command),
    );
  }
}

/**
 * The capabilities' conformance harness on Cascade (D25): each output the drivers were asked for
 * plays out as the drivers would report it, the model answering a reply with a placeholder.
 * Cascade's requests are stateless text turns, so no call ever waits at the provider.
 */
export const cascadeConformance: ConformanceHarness = {
  run(design, input) {
    const sim = onCascade(design, input);
    let calls = 0;
    const replyIds = () => new Set(requests(sim).map(({ responseId }) => responseId));

    const inProgress = () =>
      (sim.run().memory.performer?.playback.outputs ?? []).filter(
        ({ stage }) => stage !== "played" && stage !== "cut",
      );

    const playOut = () => {
      for (let guard = 0; guard < 16; guard += 1) {
        const [output] = inProgress();

        if (output === undefined) return;

        if (replyIds().has(output.outputId) && output.stage === "requested")
          feed(sim, recorded.modelReply(output.outputId, ["<reply>"]));
        feed(sim, recorded.delivered(output.outputId, sim.now()));
        sim.advance(0);
      }
    };

    return {
      goLive() {
        goLive(sim);
      },
      participantTurn(text) {
        playOut();
        feed(sim, recorded.participantTurn([text]));
      },
      callTool(name) {
        const reply = inProgress().findLast(({ outputId }) => replyIds().has(outputId));

        if (reply === undefined) throw new Error("no reply in progress");
        calls += 1;
        feed(
          sim,
          recorded
            .modelReply(reply.outputId, [], [{ callId: `call-${String(calls)}`, name }])
            .slice(0, 1),
        );
      },
      replies: () =>
        requests(sim).map(({ request }) => ({
          instructions: request.instructions,
          tools: request.tools.map((tool) => tool.name),
          unansweredCalls: 0,
        })),
      sentences: () =>
        sim
          .commands()
          .flatMap((command) =>
            command.op === "synthesize" && !replyIds().has(command.outputId) ? [command.text] : [],
          ),
      toolCalls: () =>
        sim.stored().record.toolCalls.map(({ name, disposition }) => ({ name, disposition })),
    };
  },
};
