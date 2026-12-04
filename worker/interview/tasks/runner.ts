/**
 * The task runner's bookkeeping: which tasks the Design started and has not cancelled. Tasks are
 * work outside the voice path; the Design starts them with a move and hears each result as an
 * event, whatever its step, and matches it by id (D10). A result for a task that was cancelled,
 * or never started, is not delivered. When the Design is dropped its running tasks are
 * cancelled. Running a task is I/O and belongs to the runner's host (`host/tasks.ts`); this
 * bookkeeping is pure and in memory, and a task kind only describes its work (R3).
 *
 * Piece: tasks
 * Implements: D10, R3
 * Plan: ../../../docs/plans/runtime-target-design.md#code-structure
 */
import { Data, type Effect } from "effect";

/** A value a task receives or returns: plain data, so it can cross to the task runner. */
export type TaskValue =
  | string
  | number
  | boolean
  | null
  | readonly TaskValue[]
  | Readonly<{ [key: string]: TaskValue }>;

/** A task's result, as it enters the inbox. */
export type TaskEvent = Readonly<{
  source: "task";
  kind: "task_result";
  taskId: string;
  result: TaskValue;
}>;

/** What the runner's host is asked to do after the pass's write. */
export type TaskOperation =
  | Readonly<{ kind: "start"; taskId: string; taskKind: string; input: TaskValue }>
  | Readonly<{ kind: "cancel"; taskId: string }>;

/** A task's work failed: it has no result to deliver. */
export class TaskFailed extends Data.TaggedError("TaskFailed")<{ readonly message: string }> {}

/**
 * A kind of task, as the host runs it: its work for one input, as an Effect the host runs and
 * this folder never does, and how long that work may take before the host gives up on it.
 */
export type TaskKind = Readonly<{
  maxDurationMs: number;
  run: (input: TaskValue) => Effect.Effect<TaskValue, TaskFailed>;
}>;

export type TaskBook = Readonly<{ running: readonly string[] }>;

export const emptyTaskBook: TaskBook = { running: [] };

export function applyTaskOperations(
  book: TaskBook,
  operations: readonly TaskOperation[],
): TaskBook {
  return operations.reduce<TaskBook>(
    (current, operation) =>
      operation.kind === "start"
        ? { running: [...current.running, operation.taskId] }
        : { running: current.running.filter((taskId) => taskId !== operation.taskId) },
    book,
  );
}

/** The cancellations that leave no task running: for when the Design is dropped (D4). */
export function cancelAll(book: TaskBook): readonly TaskOperation[] {
  return book.running.map((taskId) => ({ kind: "cancel", taskId }));
}

export type Admission = Readonly<{ book: TaskBook; delivered: boolean }>;

/** Admits a result: delivered only for a running task, which it then completes. */
export function admitResult(book: TaskBook, taskId: string): Admission {
  if (!book.running.includes(taskId)) return { book, delivered: false };

  return { book: { running: book.running.filter((id) => id !== taskId) }, delivered: true };
}
