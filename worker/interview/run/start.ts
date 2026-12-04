/**
 * Creating a Run, and resuming one after a restart. A design that requires no reply mode is
 * refused (D7). A design runs only on an execution that offers every capability it requires, by
 * name and version, given the execution's settings (D25), and only with an input its strict,
 * versioned contract accepts; otherwise the start is refused (D11). The Design is created with
 * the Run from the parsed input; its first view sets up the call, and its opening moves wait
 * until the Run goes live (D4). A Run created from stored state after a restart has no Design,
 * no Performer and no timers: memory is lost, and the restart event, taken first from its
 * inbox, ends the Run (D14, D21, R12).
 *
 * Piece: run
 * Implements: D4, D7, D11, D14, R12, X10, E6, D25, E7
 * Plan: ../../../docs/plans/runtime-target-design.md#decisions
 */
import { Result } from "effect";
import {
  decodeStrictly,
  missingCapabilities,
  type AnyCapability,
} from "../capabilities/capability.ts";
import { requiresReplyMode } from "../capabilities/replyMode.ts";
import type { Design } from "../designs/api/design.ts";
import type { Execution } from "../executions/contract/performer.ts";
import { createLifecycle, failAtStart } from "../lifecycle/lifecycle.ts";
import { createRecord, recordStep, type RecordInput } from "../record/record.ts";
import { emptyTaskBook } from "../tasks/runner.ts";
import { clearTimer, idleClock, setTimer } from "./clock.ts";
import { hostDesign } from "./faultHarness.ts";
import { emptyInbox, enqueue } from "./inbox.ts";
import type { Act, Run, RunMemory, Stored } from "./pass.ts";

export type StartSpec<
  State,
  Input,
  Caps extends readonly AnyCapability[],
  Timer,
  Raw,
  Command,
> = Readonly<{
  design: Design<State, Input, Caps, Timer>;
  execution: Execution<Raw, Command>;
  /** The design's input as the Lab or Product sent it; the design's contract parses it. */
  input: unknown;
  now: number;
}>;

export type Refusal =
  | Readonly<{ kind: "refused"; cause: "reply_mode" }>
  | Readonly<{ kind: "refused"; cause: "capabilities"; missing: readonly string[] }>
  | Readonly<{ kind: "refused"; cause: "input"; problems: readonly string[] }>;

export type Started<Raw, Command> =
  | Refusal
  | Readonly<{
      kind: "started";
      run: Run<Raw, Command>;
      write: Stored;
      /** What the Record holds beyond an empty one, as a pass's Record change (`pass.ts`). */
      recordChange: RecordInput | null;
      act: Act<Command>;
    }>;

export function startRun<State, Input, Caps extends readonly AnyCapability[], Timer, Raw, Command>(
  spec: StartSpec<State, Input, Caps, Timer, Raw, Command>,
): Started<Raw, Command> {
  if (!requiresReplyMode(spec.design.declarations.requires))
    return { kind: "refused", cause: "reply_mode" };

  const missing = missingCapabilities(
    spec.design.declarations.requires,
    spec.execution.capabilities,
  );

  if (missing.length > 0) return { kind: "refused", cause: "capabilities", missing };
  const parsed = decodeStrictly(spec.design.input.schema, spec.input, "input");

  if (Result.isFailure(parsed))
    return { kind: "refused", cause: "input", problems: parsed.failure };
  const hosted = hostDesign(spec.design, parsed.success);

  const memory: RunMemory<Raw, Command> = {
    execution: spec.execution,
    performer: null,
    design: null,
    opening: [],
    inbox: emptyInbox<Raw>(),
    clock: idleClock,
    tasks: emptyTaskBook,
  };

  if (!hosted.ok) {
    const { fault, limits } = hosted.failure;
    const failed = failAtStart(`design_fault in ${fault.stage}`, limits, spec.now);

    const recordChange: RecordInput = {
      fact: null,
      cut: [],
      warnings: failed.warnings,
      diagnostic: { kind: "design_fault", ...fault },
      ended:
        failed.state.end === null
          ? null
          : { reason: failed.state.end.reason, outcome: failed.state.end.outcome },
    };

    const record = recordStep(createRecord(), recordChange);
    const stored: Stored = { lifecycle: failed.state, record };

    return {
      kind: "started",
      run: { stored, memory },
      write: stored,
      recordChange,
      act: { commands: [], tasks: [], deliver: record.result },
    };
  }

  const setup = spec.execution.create().carryOut({
    phase: "starting",
    event: null,
    moves: [],
    directives: [],
    view: hosted.value.host.view,
    now: spec.now,
  });

  const clock = setup.clock.reduce(
    (current, request) =>
      request.kind === "set"
        ? setTimer(current, { at: request.at, timer: { ...request.timer, owner: "performer" } })
        : clearTimer(current, "performer", request.timerId),
    idleClock,
  );

  const stored: Stored = {
    lifecycle: createLifecycle(hosted.value.limits, spec.now),
    record: createRecord(),
  };

  return {
    kind: "started",
    run: {
      stored,
      memory: {
        ...memory,
        performer: setup.performer,
        design: hosted.value.host,
        opening: hosted.value.opening,
        clock,
      },
    },
    write: stored,
    recordChange: null,
    act: { commands: setup.commands, tasks: [], deliver: null },
  };
}

/** The Run as a restarted Runtime rebuilds it: stored state only, and the restart to handle. */
export function resumeAfterRestart<Raw, Command>(
  stored: Stored,
  execution: Execution<Raw, Command>,
): Run<Raw, Command> {
  return {
    stored,
    memory: {
      execution,
      performer: null,
      design: null,
      opening: [],
      inbox: enqueue(emptyInbox<Raw>(), {
        kind: "event",
        event: { source: "runtime", kind: "restart" },
      }),
      clock: idleClock,
      tasks: emptyTaskBook,
    },
  };
}
