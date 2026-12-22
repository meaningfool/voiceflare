/**
 * Creating a Run, and resuming one after a restart. A design runs only on an execution that
 * supports what it declares, its reply mode and, when it declares it, observing; otherwise the
 * start is refused, naming what the execution lacks, before the input is read. A design runs only
 * with an input its strict, versioned contract accepts; otherwise the start is refused. The
 * Performer is created with the design's reply mode. The Design is created with
 * the Run from the parsed input; its first view sets up the call, and its opening moves wait
 * until the Run goes live. A Run created from stored state after a restart has no Design,
 * no Performer and no timers: memory is lost, and the restart event, taken first from its
 * inbox, ends the Run.
 *
 * Piece: run
 * Implements: none
 */
import { Result } from "effect";
import type { Design } from "../designs/api/design.ts";
import { decodeStrictly } from "../designs/api/strict.ts";
import type { Execution } from "../executions/contract/performer.ts";
import { createLifecycle, failAtStart } from "../lifecycle/lifecycle.ts";
import { createRecord, recordStep, type RecordInput } from "../record/record.ts";
import { clearTimer, idleClock, setTimer } from "./clock.ts";
import { hostDesign } from "./faultHarness.ts";
import { emptyInbox, enqueue } from "./inbox.ts";
import type { Act, Run, RunMemory, Stored } from "./pass.ts";

export type StartSpec<State, Input, Timer, Raw, Command> = Readonly<{
  design: Design<State, Input, Timer>;
  execution: Execution<Raw, Command>;
  /** The design's input as the application sent it; the design's contract parses it. */
  input: unknown;
  /**
   * The silence limit the application's Start set, in milliseconds: the Run ends when the
   * participant has not spoken that long after it went live. None when omitted or null.
   */
  silenceLimitMs?: number | null;
  now: number;
}>;

/** A capability a design declares that an execution may lack: a reply mode, or observing. */
type Capability = "replies:automatic" | "replies:gated" | "observe";

type Refusal =
  | Readonly<{ kind: "refused"; cause: "input"; problems: readonly string[] }>
  | Readonly<{ kind: "refused"; cause: "capability"; missing: readonly Capability[] }>;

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

export function startRun<State, Input, Timer, Raw, Command>(
  spec: StartSpec<State, Input, Timer, Raw, Command>,
): Started<Raw, Command> {
  const missing = missingCapabilities(spec.design, spec.execution);

  if (missing.length > 0) return { kind: "refused", cause: "capability", missing };
  const parsed = decodeStrictly(spec.design.input.schema, spec.input, "input");

  if (Result.isFailure(parsed))
    return { kind: "refused", cause: "input", problems: parsed.failure };
  const hosted = hostDesign(spec.design, parsed.success);
  const silenceLimitMs = spec.silenceLimitMs ?? null;

  const memory: RunMemory<Raw, Command> = {
    execution: spec.execution,
    performer: null,
    design: null,
    opening: [],
    inbox: emptyInbox<Raw>(),
    clock: idleClock,
  };

  if (!hosted.ok) {
    const { fault, limits } = hosted.failure;
    const failed = failAtStart(
      `design_fault in ${fault.stage}`,
      limits === null ? null : { ...limits, silenceLimitMs },
      spec.now,
    );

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
      act: { commands: [], deliver: record.result },
    };
  }

  const setup = spec.execution.create(spec.design.declarations.replies).carryOut({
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
    lifecycle: createLifecycle({ ...hosted.value.limits, silenceLimitMs }, spec.now),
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
    act: { commands: setup.commands, deliver: null },
  };
}

/**
 * What the design declares that the execution does not support: its reply mode, and observing
 * when it declares it. Empty when the execution supports it all.
 */
function missingCapabilities<State, Input, Timer, Raw, Command>(
  design: Design<State, Input, Timer>,
  execution: Execution<Raw, Command>,
): readonly Capability[] {
  const { replies, observe } = design.declarations;
  const { capabilities } = execution;

  return [
    ...(capabilities.replies.includes(replies) ? [] : [`replies:${replies}` as const]),
    ...(observe === true && !capabilities.observe ? ["observe" as const] : []),
  ];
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
    },
  };
}
