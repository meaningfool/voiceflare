/**
 * Test support: the pass runner over a simulated host, with a manual clock, an in-memory store
 * and recorded acts. It does what the Runtime's host will do, without I/O: take one entry from
 * the inbox, run its pass, apply the write, then record the commands (R2). Clock items fire at
 * their own due time as time advances (R1, R11). A restart drops every in-memory thing and
 * rebuilds the Run from the last write (R12, D14). Tests drive executions and designs end to end
 * through it.
 *
 * Its browser reports its presence as the Lab's page does, every 5 s while the Run is live or
 * closing, with the participant's media present, after whatever else falls due at that time
 * (`sendPresence` in `src/apps/lab/realtimeClient/openAiLabRealtimeClient.ts`). A test changes
 * what it reports, or stops it, with `presence`.
 *
 * Piece: run (test support)
 * Implements: none
 */
import type { RecordInput } from "../record/record.ts";
import type { DeliveredResult } from "../record/result.ts";
import { nextDueAt } from "./clock.ts";
import type { OutsideEvent, RouteKey } from "./events.ts";
import { enqueue, type InboxItem } from "./inbox.ts";
import { runNextPass, type Act, type PassResult, type Run, type Stored } from "./pass.ts";
import { resumeAfterRestart, startRun, type StartSpec, type Started } from "./start.ts";

/**
 * One thing the host sent out, in the order it sends them: a pass's write, then its commands and
 * the result it delivers (R2). `source` is the event of the pass that sent
 * it, `start` for the Run's creation, or null for a pass whose raw message held no event.
 */
export type SimulatedOutput<Command> = Readonly<{ source: OutputSource }> &
  (
    | Readonly<{ kind: "write"; stored: Stored }>
    | Readonly<{ kind: "command"; command: Command }>
    | Readonly<{ kind: "delivery"; result: DeliveredResult }>
  );

type OutputSource = RouteKey | "start" | null;

export type SimulatedPass<Command, Raw = unknown> = Readonly<{
  at: number;
  report: PassResult<unknown, unknown>["report"];
  /** The driver message the pass handled, itself or one of its events; null for none. */
  message: Raw | null;
  /** What the pass filed in the Record, when it changed it. */
  recordChange: RecordInput | null;
  wrote: boolean;
  commands: readonly Command[];
  /** What this pass sent out, in order. */
  outputs: readonly SimulatedOutput<Command>[];
  /** The Run's stored state after this pass, whether or not the pass wrote it. */
  stored: Stored;
}>;

export interface Simulation<Raw, Command> {
  now(): number;
  run(): Run<Raw, Command>;
  /** The store's content: the last write. */
  stored(): Stored;
  writes(): readonly Stored[];
  passes(): readonly SimulatedPass<Command, Raw>[];
  /** Every command sent, creation's included, in order. */
  commands(): readonly Command[];
  deliveries(): readonly DeliveredResult[];
  /** Everything sent out, creation's included, in the order the host sent it. */
  outputs(): readonly SimulatedOutput<Command>[];
  /** Puts items in the inbox without running passes. */
  enqueue(...items: readonly InboxItem<Raw>[]): void;
  /** Runs passes until nothing is due now. */
  drain(): void;
  raw(...messages: readonly Raw[]): void;
  send(...events: readonly OutsideEvent[]): void;
  /** Moves the clock forward, firing each clock item at its own due time. */
  advance(ms: number): void;
  /**
   * Loses memory, keeps the store, and handles the restart; with a downtime, the clock moves on
   * by that much while the Runtime is down, so deadlines may fall due before the restart.
   */
  restart(downtimeMs?: number): void;
  /** What the browser's presence reports say from now on, or null when it stops reporting. */
  presence(report: Readonly<{ mediaPresent: boolean }> | null): void;
}

/** How often the simulated browser reports its presence, as the Lab's page does. */
const presenceReportEveryMs = 5_000;

const passLimit = 1_000;

function refusalDetail(refusal: Extract<Started<unknown, unknown>, { kind: "refused" }>): string {
  return refusal.problems.join("; ");
}

export function simulate<State, Input, Timer, Raw, Command>(
  spec: StartSpec<State, Input, Timer, Raw, Command>,
): Simulation<Raw, Command> {
  const started = startRun(spec);

  if (started.kind === "refused") throw new Error(`start refused: ${refusalDetail(started)}`);

  let run = started.run;
  let now = spec.now;
  let store = started.write;
  const writes: Stored[] = [started.write];
  const passes: SimulatedPass<Command, Raw>[] = [];
  const commands: Command[] = [...started.act.commands];
  const deliveries: DeliveredResult[] = started.act.deliver === null ? [] : [started.act.deliver];
  const outputs: SimulatedOutput<Command>[] = sentOut("start", started.write, started.act);
  let reporting: Readonly<{ mediaPresent: boolean }> | null = { mediaPresent: true };
  let nextReportAt = spec.now + presenceReportEveryMs;

  const drain = (): void => {
    for (let count = 0; count < passLimit; count += 1) {
      const result = runNextPass(run, now);

      if (result === null) return;
      run = result.run;

      if (result.write !== null) {
        store = result.write;
        writes.push(result.write);
      }

      commands.push(...result.act.commands);

      if (result.act.deliver !== null) deliveries.push(result.act.deliver);
      const sent = sentOut(result.report.event, result.write, result.act);
      outputs.push(...sent);
      passes.push({
        at: now,
        report: result.report,
        message: result.message,
        recordChange: result.recordChange,
        wrote: result.write !== null,
        commands: result.act.commands,
        outputs: sent,
        stored: result.run.stored,
      });
    }

    throw new Error(`more than ${passLimit} passes without the inbox emptying`);
  };

  const put = (...items: readonly InboxItem<Raw>[]): void => {
    for (const item of items)
      run = { ...run, memory: { ...run.memory, inbox: enqueue(run.memory.inbox, item) } };
  };

  return {
    now: () => now,
    run: () => run,
    stored: () => store,
    writes: () => writes,
    passes: () => passes,
    commands: () => commands,
    deliveries: () => deliveries,
    outputs: () => outputs,
    enqueue: put,
    drain,
    raw(...messages) {
      put(...messages.map((raw) => ({ kind: "raw" as const, raw })));
      drain();
    },
    send(...events) {
      put(...events.map((event) => ({ kind: "event" as const, event })));
      drain();
    },
    advance(ms) {
      const target = now + ms;

      for (let count = 0; count < passLimit; count += 1) {
        const due = nextDueAt(run.memory.clock, run.stored.lifecycle.timers);
        const reportAt = reporting === null ? Infinity : nextReportAt;
        const dueFirst = due !== null && due <= reportAt;
        const at = dueFirst ? due : reportAt;

        if (at > target) break;
        now = Math.max(now, at);
        drain();

        if (dueFirst) continue;
        nextReportAt += presenceReportEveryMs;
        const phase = run.stored.lifecycle.phase;

        if (reporting !== null && (phase === "live" || phase === "closing")) {
          put({
            kind: "event",
            event: {
              source: "browser",
              kind: "browser_presence_report",
              mediaPresent: reporting.mediaPresent,
            },
          });
          drain();
        }
      }

      now = target;
      drain();
    },
    restart(downtimeMs = 0) {
      run = resumeAfterRestart(store, spec.execution);
      now += downtimeMs;

      while (nextReportAt <= now) nextReportAt += presenceReportEveryMs;
      drain();
    },
    presence(report) {
      reporting = report;

      // The browser keeps its rhythm: its next report is at the next multiple after now.
      while (nextReportAt <= now) nextReportAt += presenceReportEveryMs;
    },
  };
}

/** What one pass, or the Run's creation, sends out: the write first, then the acts (R2). */
function sentOut<Command>(
  source: OutputSource,
  write: Stored | null,
  act: Act<Command>,
): SimulatedOutput<Command>[] {
  return [
    ...(write === null ? [] : [{ source, kind: "write" as const, stored: write }]),
    ...act.commands.map((command) => ({ source, kind: "command" as const, command })),
    ...(act.deliver === null ? [] : [{ source, kind: "delivery" as const, result: act.deliver }]),
  ];
}
