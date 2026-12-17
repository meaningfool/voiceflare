/**
 * Test support: the invariants every execution keeps, checked over the trace of a generated
 * history (`runner.testing.ts`). Each takes a plain readable name and cites the
 * [runtime invariants](../../../../docs/invariants.md) it checks. They read only what holds on
 * every execution: the passes with the stored state before and after each, the restarts, the
 * deliveries, the commands that ask for speech or cut the agent, and what the fake provider says
 * it cut on its own, still owed the Run, and played on the page's playhead.
 *
 * The expected values come from the plan, not from the core: the delivery contract's lists of
 * outcomes and end reasons, the phase order, 30 s for delivery, the closing's declared cap and
 * Ending's 10 s cutoff; and from what the fake provider says, never from the core under test.
 *
 * Piece: run (test support)
 * Implements: none
 */
import {
  isRuntimeEndReason,
  runtimeTerminalOutcomes,
} from "../../../shared/runtimeControllerCallback.ts";
import type { Phase } from "../../lifecycle/phases.ts";
import type { Stored } from "../pass.ts";
import {
  active,
  agentEntry,
  firstFailure,
  json,
  owedAt,
  passName,
  replyEntry,
  type Debt,
  type Invariant,
} from "./runner.testing.ts";

/** The plan's phases, in their order. */
const planPhases: readonly Phase[] = [
  "starting",
  "live",
  "closing",
  "ending",
  "ended",
  "delivered",
];

const phaseIndex = (phase: Phase) => planPhases.indexOf(phase);

/** How long a frozen result may take to settle: 30 s, as the plan's defaults say. */
const deliveryLimitMs = 30_000;

/** How long Ending may wait for its operations: 10 s, as the plan's defaults say. */
const endingCutoffMs = 10_000;

/**
 * What the provider owed while Ending ran, from pass `started` until pass `left`, each with when it
 * was paid, if it was.
 */
function debtsDuring(debts: readonly Debt[], started: number, left: number): string {
  const during = debts.filter(
    (debt) => debt.from <= left && (debt.until === null || debt.until > started),
  );

  if (during.length === 0) return "none";

  return during
    .map(
      ({ what, until }) =>
        `${what} → ${until === null || until > left ? "still owed" : `paid after ${String(until)} passes`}`,
    )
    .join("; ");
}

/** The invariants every execution keeps, by name. */
export const coreInvariants = {
  /**
   * Invariant 6 · every Run has one outcome and one end reason from the delivered lists, set once
   * when it leaves live and kept, and every delivery carries them.
   */
  single_terminal_outcome: {
    check: (trace) =>
      firstFailure(trace.passes, (record, index) => {
        const { before, pass } = record;
        const end = pass.stored.lifecycle.end;
        const phase = pass.stored.lifecycle.phase;
        const where = passName(record, index);

        if (phase === "starting" || phase === "live")
          return end === null ? null : `${where}: an end is set while ${phase}`;

        if (end === null) return `${where}: no end is set in ${phase}`;

        if (!isRuntimeEndReason(end.reason))
          return `${where}: ${String(end.reason)} is not one of the delivered end reasons`;

        if (!runtimeTerminalOutcomes.some((outcome) => outcome === end.outcome))
          return `${where}: ${String(end.outcome)} is not one of the delivered outcomes`;
        const first = before.lifecycle.end;

        if (first !== null && (first.reason !== end.reason || first.outcome !== end.outcome))
          return `${where}: the end changed from ${first.outcome}/${first.reason} to ${end.outcome}/${end.reason}`;

        return firstFailure(pass.outputs, (output) =>
          output.kind === "delivery" &&
          (output.result.outcome !== end.outcome || output.result.endReason !== end.reason)
            ? `${where}: delivered ${output.result.outcome}/${output.result.endReason} for a Run that ended ${end.outcome}/${end.reason}`
            : null,
        );
      }),
  },

  /**
   * Invariant 6 · the phase only moves forward through starting, live, closing, ending, ended and
   * delivered.
   */
  monotonic_phases: {
    check: (trace) =>
      firstFailure(trace.passes, (record, index) => {
        const from = record.before.lifecycle.phase;
        const to = record.pass.stored.lifecycle.phase;

        if (phaseIndex(to) === -1) return `${passName(record, index)}: ${to} is not a phase`;

        return phaseIndex(to) < phaseIndex(from)
          ? `${passName(record, index)}: the phase went back from ${from} to ${to}`
          : null;
      }),
  },

  /**
   * Invariant 4 · a restart is handled first and ends the Run, as runtime_failed unless closing
   * had set the reason, and no decided step runs after it.
   */
  restart_ends_run: {
    check: (trace) =>
      firstFailure(trace.restarts, (restart) => {
        const record = trace.passes[restart.passIndex];

        if (record === undefined) return "a restart ran no pass";

        if (record.pass.report.event !== "restart")
          return `the first pass after a restart handled ${String(record.pass.report.event)}`;
        const phaseBefore = restart.stored.lifecycle.phase;
        const after = record.pass.stored.lifecycle;

        if (active.includes(after.phase))
          return `a restart in ${phaseBefore} left the Run ${after.phase}`;

        if (
          (phaseBefore === "starting" || phaseBefore === "live") &&
          after.end?.reason !== "runtime_failed"
        )
          return `a restart in ${phaseBefore} ended the Run as ${String(after.end?.reason)}`;

        if (phaseBefore === "closing" && after.end?.reason !== restart.stored.lifecycle.end?.reason)
          return `a restart in closing changed the reason to ${String(after.end?.reason)}`;

        return firstFailure(trace.passes.slice(restart.passIndex), (later, offset) => {
          const where = passName(later, restart.passIndex + offset);

          if (later.pass.report.stages.includes("S2"))
            return `${where}: the Design ran after a restart`;

          return later.spoke ? `${where}: speech was asked for after a restart` : null;
        });
      }),
  },

  /** Invariant 7 · at most one Lifecycle timer of each type is armed, and its id is its type. */
  unique_typed_timers: {
    check: (trace) =>
      firstFailure(trace.passes, (record, index) => {
        const timers = record.pass.stored.lifecycle.timers;
        const ids = timers.map(({ id }) => id);

        if (new Set(ids).size !== ids.length)
          return `${passName(record, index)}: timers ${ids.join(", ")} are armed`;

        return firstFailure(timers, ({ id, body }) =>
          id === body._tag ? null : `${passName(record, index)}: timer ${id} holds ${body._tag}`,
        );
      }),
  },

  /**
   * Invariant 3 · a pass that changed stored state writes it once, before its commands; one that
   * did not writes nothing.
   */
  write_before_commands: {
    check: (trace) =>
      firstFailure(trace.passes, (record, index) => {
        const { before, pass } = record;
        const changed = json(before) !== json(pass.stored);
        const writes = pass.outputs.filter((output) => output.kind === "write");
        const where = passName(record, index);

        if (!changed)
          return writes.length === 0 ? null : `${where}: wrote without changing stored state`;

        if (writes.length !== 1)
          return `${where}: changed stored state with ${String(writes.length)} writes`;

        if (pass.outputs[0]?.kind !== "write") return `${where}: sent something before its write`;
        const [write] = writes;

        return write?.kind === "write" && json(write.stored) === json(pass.stored)
          ? null
          : `${where}: wrote something other than the stored state it left`;
      }),
  },

  /**
   * Invariant 9 · the frozen result is delivered unchanged and settles as delivered, blocked or
   * expired within 30 s.
   */
  delivery_settles_within_limit: {
    check: (trace) => {
      const [first] = trace.deliveries;
      const changed = trace.deliveries.find((result) => json(result) !== json(first));

      if (changed !== undefined) return "a later delivery differs from the frozen result";

      const late = firstFailure(trace.passes, (record, index) => {
        const delivery = record.pass.stored.lifecycle.delivery;
        const sent = record.pass.outputs.some((output) => output.kind === "delivery");

        return sent && delivery !== null && record.pass.at >= delivery.frozenAt + deliveryLimitMs
          ? `${passName(record, index)}: delivered ${String(record.pass.at - delivery.frozenAt)} ms after the result froze`
          : null;
      });

      if (late !== null) return late;

      if (trace.stuck) return `the Run never ended: it is ${trace.final.lifecycle.phase}`;
      const delivery = trace.final.lifecycle.delivery;

      if (delivery === null || delivery.status === "pending")
        return `delivery is ${String(delivery?.status ?? "not started")} after every attempt was answered`;

      const settledBy = trace.passes.find(
        ({ pass }) => (pass.stored.lifecycle.delivery?.status ?? "pending") !== "pending",
      );

      if (settledBy === undefined) return "no pass settled the delivery";

      // A Runtime that was down at the limit settles it when it runs again, at once.
      const firstAfterLimit = trace.passes.find(
        ({ pass }) => pass.at >= delivery.frozenAt + deliveryLimitMs,
      );

      return settledBy.pass.at <= delivery.frozenAt + deliveryLimitMs ||
        settledBy.pass.at === firstAfterLimit?.pass.at
        ? null
        : `delivery settled ${String(settledBy.pass.at - delivery.frozenAt)} ms after the result froze`;
    },
  },

  /**
   * Invariant 6 · a closing cuts no agent output, asks for no reply without a farewell and at
   * most one with one, and ends within its declared cap, or at once when the Runtime runs again
   * after being down past it.
   */
  closing_rules_and_cap: {
    check: (trace) => {
      const entered = trace.passes.findIndex(
        ({ pass }) => pass.stored.lifecycle.phase === "closing",
      );

      const start = trace.passes[entered];

      if (start === undefined) return null;

      /** Whether the reply is the output's, as the Record names it. */
      const repliesFor = (stored: Stored, replyId: string, outputId: string) =>
        (replyEntry(stored, replyId)?.outputId ?? replyId) === outputId;

      /**
       * Whether the fake provider cut the output's reply on its own, before the Runtime cut it, or
       * on a command the Runtime sent before the closing began for another reply, which played
       * then: a clear sent while live for the reply playing clears whatever plays when it reaches
       * the provider, which may be the next reply, once the closing began. A clear sent while
       * nothing played, or one that cut the very reply playing when it was sent, excuses nothing.
       */
      const cutOutsideClosing = (stored: Stored, outputId: string) =>
        trace.providerCuts.some(
          ({ replyId, runtimeFirst }) => !runtimeFirst && repliesFor(stored, replyId, outputId),
        ) ||
        trace.commandedCuts.some(
          ({ replyId, sentInPass, playingWhenSent }) =>
            sentInPass < entered &&
            playingWhenSent !== null &&
            playingWhenSent !== replyId &&
            repliesFor(stored, replyId, outputId),
        );

      let asked = 0;
      let index = entered;

      for (; index < trace.passes.length; index += 1) {
        const record = trace.passes[index];

        if (record === undefined || record.pass.stored.lifecycle.phase !== "closing") break;

        if (record.spoke) asked += 1;

        // No closing cuts the agent; only the provider may, on its own or on a command sent before
        // the closing began for another reply, which played then. The witnesses are the fake
        // provider's log of its cuts and the pass's commands, not how the core classed the pass.
        const cut = record.pass.stored.record.transcript.find(
          (entry) =>
            entry.role === "agent" &&
            entry.cut &&
            agentEntry(record.before, entry.outputId)?.cut !== true &&
            (record.stopped || !cutOutsideClosing(record.pass.stored, entry.outputId)),
        );

        if (cut?.role === "agent")
          return record.stopped
            ? `${passName(record, index)}: the closing cut ${cut.outputId}`
            : `${passName(record, index)}: ${cut.outputId} was filed cut while closing, yet the provider cut it neither on its own nor on a command sent before the closing for another reply that played then`;
      }

      if (trace.closing.farewell ? asked > 1 : asked > 0)
        return `the closing asked for a reply ${String(asked)} times ${trace.closing.farewell ? "for its one farewell" : "without a farewell"}`;
      const left = trace.passes[index];

      if (left === undefined)
        return `the closing that began at ${String(start.pass.at)} ms never ended`;
      const tookMs = left.pass.at - start.pass.at;

      // A Runtime that was down at the cap ends the closing when it runs again, at once.
      return tookMs <= trace.closing.capMs || left.pass.report.event === "restart"
        ? null
        : `${passName(left, index)}: the closing ended ${String(tookMs)} ms after it began, past its ${String(trace.closing.capMs)} ms cap`;
    },
  },

  /**
   * Invariant 6 · an Ending that runs to its 10 s cutoff waited then for work its provider still
   * owed: an answer to a command the Runtime sent since it last started, or what the provider said
   * it would still deliver while its connection could carry it. The witness is what the fake
   * provider says it owed when the cutoff came (`debts`); which of those waits Ending should have
   * stopped sooner is for each execution's focused tests, such as `ending.test.ts`.
   */
  ending_waits_only_for_provider: {
    check: (trace) => {
      const started = trace.passes.findIndex(
        ({ pass }) => pass.stored.lifecycle.phase === "ending",
      );
      const start = trace.passes[started];
      const left = trace.passes.findIndex(
        ({ pass }, index) => index > started && pass.stored.lifecycle.phase !== "ending",
      );
      const end = trace.passes[left];

      // A Run that never ended is `delivery_settles_within_limit`'s to report.
      if (start === undefined || end === undefined) return null;

      // A Runtime that was down at the cutoff ends Ending when it runs again, at once.
      if (end.pass.at - start.pass.at < endingCutoffMs || end.pass.report.event === "restart")
        return null;

      if (trace.debts.some((debt) => owedAt(debt, left))) return null;

      return `${passName(end, left)}: Ending, from ${passName(start, started)}, ran to its ${String(endingCutoffMs)} ms cutoff, yet the provider owed nothing it could still deliver; what it owed during Ending: ${debtsDuring(trace.debts, started, left)}`;
    },
  },

  /**
   * Invariant 6 · the Lifecycle counts the final output played only once the page's playhead says
   * its audio ended: the output's end of playback is the only signal that it played. The witness is
   * when the fake provider's playhead says each output's audio ended (`playback`).
   */
  played_at_playhead_end: {
    check: (trace) => {
      const ends = new Map(trace.playback.map(({ outputId, endsAt }) => [outputId, endsAt]));

      return firstFailure(trace.passes, (record, index) => {
        const { before, pass } = record;
        const final = pass.stored.lifecycle.finalOutput;
        const earlier = before.lifecycle.finalOutput;

        if (final?.played !== true || earlier?.played === true || final.outputId === null)
          return null;
        const endsAt = ends.get(final.outputId);

        return endsAt === undefined || pass.at >= endsAt
          ? null
          : `${passName(record, index)}: ${final.outputId} counted played before its audio ended at ${String(endsAt)} ms`;
      });
    },
  },
} satisfies Readonly<Record<string, Invariant<unknown>>>;
