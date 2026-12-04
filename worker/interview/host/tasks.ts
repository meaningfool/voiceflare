/**
 * The task runner's I/O half: it runs the tasks a pass starts, after that pass's write, and
 * interrupts those a pass cancels. Each task runs in its own fiber, bounded by its kind's maximum
 * duration, and its result enters the inbox as an event, whatever the step by then (D10, R1). A
 * task that fails, outlasts its bound or is of a kind the host does not run delivers nothing, and
 * a diagnostic names it; the Design's own timer is its fallback, as in E4. Running tasks live in
 * memory only: a restart drops them with the object, and nothing it started runs after it (D14).
 * A cancelled task, such as one still running when the Design is dropped, is interrupted, and a
 * result already on its way is not admitted by the pass (D4). The bookkeeping of which tasks are
 * running is `tasks/`'s, which does no I/O (R3).
 *
 * Piece: host
 * Implements: D10, R1, R3, D4, D14
 * I/O: the tasks' work.
 * Plan: ../../../docs/plans/runtime-target-design.md#code-structure
 */
import { Cause, Context, Effect, Exit, Fiber, Layer, Option } from "effect";
import type { TaskEvent, TaskFailed, TaskKind, TaskOperation, TaskValue } from "../tasks/runner.ts";

/** The task kinds the host runs, by name. */
export class HostTaskKinds extends Context.Service<HostTaskKinds, ReadonlyMap<string, TaskKind>>()(
  "interview/host/HostTaskKinds",
) {
  /** No production design starts a task yet, so production runs no kind. */
  static readonly layer = Layer.succeed(HostTaskKinds, new Map<string, TaskKind>());
}

/** A task that delivered no result, and why. */
export type TaskFailure = Readonly<{
  taskId: string;
  taskKind: string;
  reason: "unknown_kind" | "failed" | "timed_out";
}>;

/** Where a task's ending goes: its result to the inbox, its failure to the diagnostics. */
export type TaskSettlement = Readonly<{
  result: (event: TaskEvent) => Effect.Effect<void>;
  failed: (failure: TaskFailure) => Effect.Effect<void>;
}>;

export type TaskRunner = Readonly<{
  /** Carries out a pass's task operations, in order. */
  carryOut: (operations: readonly TaskOperation[]) => Effect.Effect<void>;
}>;

export function taskRunner(
  kinds: ReadonlyMap<string, TaskKind>,
  settle: TaskSettlement,
): TaskRunner {
  const running = new Map<string, Fiber.Fiber<void>>();

  const start = (operation: Extract<TaskOperation, { kind: "start" }>) =>
    Effect.gen(function* () {
      const { taskId, taskKind } = operation;
      const kind = kinds.get(taskKind);

      if (kind === undefined)
        return yield* settle.failed({ taskId, taskKind, reason: "unknown_kind" });

      const ended = (
        exit: Exit.Exit<Option.Option<TaskValue>, TaskFailed>,
      ): Effect.Effect<void> => {
        // A later task may reuse the id once this one was cancelled: only this one leaves.
        if (running.get(taskId) === fiber) running.delete(taskId);

        if (Exit.isSuccess(exit))
          return Option.match(exit.value, {
            onNone: () => settle.failed({ taskId, taskKind, reason: "timed_out" }),
            onSome: (result) =>
              settle.result({ source: "task", kind: "task_result", taskId, result }),
          });

        return Cause.hasInterrupts(exit.cause)
          ? Effect.void
          : settle.failed({ taskId, taskKind, reason: "failed" });
      };

      // Forked work starts once this step yields, so the fiber is in `running` before it ends.
      const fiber: Fiber.Fiber<void> = yield* Effect.forkDetach(
        kind
          .run(operation.input)
          .pipe(Effect.timeoutOption(kind.maxDurationMs), Effect.exit, Effect.flatMap(ended)),
      );

      running.set(taskId, fiber);
    });

  const cancel = (taskId: string) =>
    Effect.gen(function* () {
      const fiber = running.get(taskId);

      if (fiber === undefined) return;
      running.delete(taskId);
      // Interrupted beside the pass, which never waits on a task's own clean-up.
      yield* Effect.forkDetach(Fiber.interrupt(fiber));
    });

  return {
    carryOut: (operations) =>
      Effect.forEach(
        operations,
        (operation) => (operation.kind === "start" ? start(operation) : cancel(operation.taskId)),
        { discard: true },
      ),
  };
}
