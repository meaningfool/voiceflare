import { describe, expect, it } from "vitest";
import type { LifecyclePlayback } from "./directives.ts";
import {
  createLifecycle,
  failAtStart,
  lifecycleStep,
  timerAt,
  type LifecycleEvent,
  type LifecycleOutput,
  type LifecycleState,
} from "./lifecycle.ts";

// How Ending settles what it asked the execution to do, and what the Lifecycle does at the edges
// of a Run's end: a Design that faults before the Run starts, a session lost in Ending, a restart
// while starting, and a Stop, a restart or a lost session once the result froze or was delivered.

const limits = { timeLimitMs: 60_000, closingAllowanceMs: 10_000, silenceLimitMs: null };
const silent: LifecyclePlayback = { outputs: [], audioPlaying: false };

/** The agent's reply out-1 still being produced, and its audio playing. */
const speaking: LifecyclePlayback = {
  outputs: [{ outputId: "out-1", stage: "started" }],
  audioPlaying: true,
};

function step(
  state: LifecycleState,
  event: LifecycleEvent,
  now: number,
  playback: LifecyclePlayback = silent,
): LifecycleOutput<never> {
  return lifecycleStep<never>(state, { kind: "event", event, proposal: null }, { now, playback });
}

/** A Run live from 0 s on the execution `session-1`. */
function live(): LifecycleState {
  const connected = step(
    createLifecycle(limits, 0),
    { kind: "execution_connected", handle: "session-1" },
    0,
  );

  return step(connected.state, { kind: "browser_audio_ready" }, 0).state;
}

/** The participant pressed Stop at 1 s while the agent was speaking: Ending asked for all. */
function ending(): LifecycleState {
  return step(live(), { kind: "stop", cause: "participant_stopped" }, 1_000, speaking).state;
}

const statuses = (state: LifecycleState) =>
  state.attempts.map(({ operation, status }) => `${operation}: ${status}`);

const answer = (directiveId: string, outcome: "done" | "failed" | "uncertain") =>
  ({
    kind: "ending_operation_outcome",
    directiveId,
    outcome,
    timedOut: false,
    settlement: null,
  }) as const;

/** Every one of Ending's operations answered done, so the Run has ended at 2 s. */
function ended(): LifecycleState {
  return [
    "ending:cancel_reply#1",
    "ending:stop_output#1",
    "ending:settle_last_answer#1",
    "ending:discard_later_input#1",
    "ending:release_session#1",
  ].reduce((state, id) => step(state, answer(id, "done"), 2_000).state, ending());
}

describe("a Design that faulted while the Run was created", () => {
  it("ends the Run at once as runtime_failed: no execution was asked to connect, so Ending has nothing to do, and the result goes out", () => {
    expect(failAtStart<never>("design_fault in start", limits, 5_000)).toEqual({
      state: {
        phase: "ended",
        readiness: { browserAudio: false, execution: false },
        executionRequested: false,
        limits,
        timers: [{ id: "DeliveryRetry", at: 11_000, body: { _tag: "DeliveryRetry", attempt: 2 } }],
        inputClosed: true,
        finalOutput: null,
        end: {
          reason: "runtime_failed",
          outcome: "failed",
          cause: "design_fail: design_fault in start",
          interrupted: true,
        },
        attempts: [],
        executionHandle: null,
        mediaPresent: null,
        delivery: { status: "pending", attempts: 1, frozenAt: 5_000 },
        liveAt: null,
        endingAt: 5_000,
      },
      moves: [],
      directives: [],
      warnings: [],
      deliver: true,
    });
  });

  it("keeps no limits when the declarations themselves faulted", () => {
    expect(failAtStart<never>("design_fault in limits", null, 5_000).state.limits).toEqual({
      timeLimitMs: 0,
      closingAllowanceMs: 0,
      silenceLimitMs: null,
    });
  });
});

describe("Ending's attempts", () => {
  it("are recorded as sent, in order, before their directives go out", () => {
    const stopped = step(live(), { kind: "stop", cause: "participant_stopped" }, 1_000, speaking);

    expect(statuses(stopped.state)).toEqual([
      "cancel_reply: sent",
      "stop_output: sent",
      "settle_last_answer: sent",
      "discard_later_input: sent",
      "release_session: sent",
    ]);
    expect(
      stopped.directives.map(
        (directive) => directive.kind === "ending_operation" && directive.directiveId,
      ),
    ).toEqual([
      "ending:cancel_reply#1",
      "ending:stop_output#1",
      "ending:settle_last_answer#1",
      "ending:discard_later_input#1",
      "ending:release_session#1",
    ]);
  });

  it("settle each on the outcome that names it, once: done, or failed with what may not be true", () => {
    const cancelled = step(ending(), answer("ending:cancel_reply#1", "done"), 1_500);
    const again = step(cancelled.state, answer("ending:cancel_reply#1", "failed"), 1_600);
    const unknown = step(cancelled.state, answer("ending:cancel_reply#2", "failed"), 1_600);
    const leaked = step(cancelled.state, answer("ending:stop_output#1", "failed"), 1_700);

    expect([cancelled.warnings, statuses(cancelled.state).slice(0, 2)]).toEqual([
      [],
      ["cancel_reply: done", "stop_output: sent"],
    ]);
    expect([again.state, again.warnings, unknown.state, unknown.warnings]).toEqual([
      cancelled.state,
      [],
      cancelled.state,
      [],
    ]);
    expect([leaked.warnings, statuses(leaked.state).slice(0, 2), leaked.state.phase]).toEqual([
      ["post_end_output_leaked"],
      ["cancel_reply: done", "stop_output: failed"],
      "ending",
    ]);
  });

  it("count an uncertain outcome as failed, warning only when there was input to settle", () => {
    const uncertain = step(ending(), answer("ending:settle_last_answer#1", "uncertain"), 1_500);

    const nothing = step(
      ending(),
      { ...answer("ending:settle_last_answer#1", "uncertain"), settlement: "nothing_to_settle" },
      1_500,
    );

    expect([uncertain.warnings, statuses(uncertain.state)[2]]).toEqual([
      ["final_input_may_be_incomplete"],
      "settle_last_answer: failed",
    ]);
    expect([nothing.warnings, statuses(nothing.state)[2]]).toEqual([
      [],
      "settle_last_answer: failed",
    ]);
  });

  it("end the Run once the last of them settles: the result freezes and its first delivery goes out", () => {
    const state = ended();

    expect({
      phase: state.phase,
      attempts: statuses(state),
      delivery: state.delivery,
      timers: state.timers.map(({ id }) => id),
    }).toEqual({
      phase: "ended",
      attempts: [
        "cancel_reply: done",
        "stop_output: done",
        "settle_last_answer: done",
        "discard_later_input: done",
        "release_session: done",
      ],
      delivery: { status: "pending", attempts: 1, frozenAt: 2_000 },
      timers: ["DeliveryRetry"],
    });
  });

  it("still outstanding at Ending's cutoff, fail with their timeout warnings, and the Run ends", () => {
    const answered = step(ending(), answer("ending:cancel_reply#1", "done"), 1_500).state;
    const cutoff = timerAt(answered, "EndingCutoff");

    const output = step(
      answered,
      {
        kind: "timer_fired",
        timer: {
          id: "EndingCutoff",
          owner: "lifecycle",
          body: { _tag: "EndingCutoff" },
        },
      },
      cutoff ?? 0,
    );

    expect({
      cutoff,
      phase: output.state.phase,
      attempts: statuses(output.state),
      warnings: output.warnings,
      deliver: output.deliver,
    }).toEqual({
      cutoff: 11_000,
      phase: "ended",
      attempts: [
        "cancel_reply: done",
        "stop_output: failed",
        "settle_last_answer: failed",
        "discard_later_input: failed",
        "release_session: failed",
      ],
      warnings: [
        "drain_timed_out",
        "post_end_output_leaked",
        "final_input_may_be_incomplete",
        "post_end_input_leaked",
        "session_close_unconfirmed",
      ],
      deliver: true,
    });
  });

  it("still outstanding when the provider fails, fail with their warnings: the Runtime failed while finalizing, and the Run ends", () => {
    const answered = step(ending(), answer("ending:cancel_reply#1", "done"), 1_500).state;
    const output = step(answered, { kind: "provider_failure", code: "server_error" }, 1_800);

    expect({
      phase: output.state.phase,
      reason: output.state.end?.reason,
      attempts: statuses(output.state),
      warnings: output.warnings,
    }).toEqual({
      phase: "ended",
      reason: "participant_stopped",
      attempts: [
        "cancel_reply: done",
        "stop_output: failed",
        "settle_last_answer: failed",
        "discard_later_input: failed",
        "release_session: failed",
      ],
      warnings: [
        "runtime_failed_during_finalization",
        "post_end_output_leaked",
        "final_input_may_be_incomplete",
        "post_end_input_leaked",
        "session_release_failed",
      ],
    });
  });
});

describe("a provider session lost in Ending", () => {
  it("settles what the closed session held: the last answer still outstanding is lost with it, the rest is done, and the Run ends", () => {
    const output = step(ending(), { kind: "connection_lost" }, 1_500);

    expect({
      phase: output.state.phase,
      reason: output.state.end?.reason,
      attempts: statuses(output.state),
      warnings: output.warnings,
      directives: output.directives,
      deliver: output.deliver,
    }).toEqual({
      phase: "ended",
      reason: "participant_stopped",
      attempts: [
        "cancel_reply: done",
        "stop_output: done",
        "settle_last_answer: failed",
        "discard_later_input: done",
        "release_session: done",
      ],
      warnings: ["final_input_may_be_incomplete", "session_closed_with_pending_input"],
      directives: [],
      deliver: true,
    });
  });

  it("loses nothing once the last answer was settled, and keeps what already failed", () => {
    const settled = [
      answer("ending:settle_last_answer#1", "done"),
      answer("ending:stop_output#1", "failed"),
    ].reduce((state, outcome) => step(state, outcome, 1_200).state, ending());

    const output = step(settled, { kind: "connection_lost" }, 1_500);

    expect([output.state.phase, statuses(output.state), output.warnings]).toEqual([
      "ended",
      [
        "cancel_reply: done",
        "stop_output: failed",
        "settle_last_answer: done",
        "discard_later_input: done",
        "release_session: done",
      ],
      [],
    ]);
  });
});

describe("a restart while starting", () => {
  it("before the execution connected, ends the Run at once as runtime_failed: the connection being made died with the Runtime, so nothing is released", () => {
    const output = step(createLifecycle(limits, 0), { kind: "restart" }, 2_000);

    expect({
      phase: output.state.phase,
      end: output.state.end,
      attempts: output.state.attempts,
      directives: output.directives,
      deliver: output.deliver,
    }).toEqual({
      phase: "ended",
      end: {
        reason: "runtime_failed",
        outcome: "failed",
        cause: "restart",
        interrupted: true,
      },
      attempts: [],
      directives: [],
      deliver: true,
    });
  });

  it("unlike a Stop then, which releases the execution it asked to connect, since it may still connect", () => {
    const output = step(
      createLifecycle(limits, 0),
      { kind: "stop", cause: "participant_stopped" },
      2_000,
    );

    expect([output.state.phase, statuses(output.state)]).toEqual([
      "ending",
      ["release_session: sent"],
    ]);
  });

  it("after the execution connected, releases it by its handle in Ending", () => {
    const connected = step(
      createLifecycle(limits, 0),
      { kind: "execution_connected", handle: "session-1" },
      500,
    ).state;

    const output = step(connected, { kind: "restart" }, 2_000);

    expect([output.state.phase, output.state.executionHandle, statuses(output.state)]).toEqual([
      "ending",
      "session-1",
      ["settle_last_answer: sent", "discard_later_input: sent", "release_session: sent"],
    ]);
  });
});

describe("once the result froze", () => {
  const outcome = (attempt: number, result: "permanent_refusal" | "temporary_failure") =>
    ({ kind: "delivery_outcome", attempt, outcome: result }) as const;

  /** Delivery refused for good at 3 s. */
  const blocked = () => step(ended(), outcome(1, "permanent_refusal"), 3_000).state;

  /** Delivery failing for now until its retries ran out, 30 s after the result froze at 2 s. */
  function expired(): LifecycleState {
    const failed = step(ended(), outcome(1, "temporary_failure"), 3_000).state;
    const retry = timerAt(failed, "DeliveryRetry") ?? 0;

    return step(
      failed,
      {
        kind: "timer_fired",
        timer: {
          id: "DeliveryRetry",
          owner: "lifecycle",
          body: { _tag: "DeliveryRetry", attempt: 2 },
        },
      },
      Math.max(retry, 32_000),
    ).state;
  }

  it.each([
    ["blocked", blocked],
    ["expired", expired],
  ])("a restart after a delivery %s sends the result no more", (status, stopped) => {
    const state = stopped();
    const output = step(state, { kind: "restart" }, 40_000);

    expect([state.delivery?.status, output.state, output.deliver, output.directives]).toEqual([
      status,
      state,
      false,
      [],
    ]);
  });

  it("a restart while a delivery is pending leaves it to its retry, already set", () => {
    const state = ended();
    const output = step(state, { kind: "restart" }, 2_500);

    expect([output.state, output.deliver, timerAt(output.state, "DeliveryRetry")]).toEqual([
      state,
      false,
      8_000,
    ]);
  });

  it.each([
    ["a Stop", { kind: "stop", cause: "participant_stopped" }],
    ["a Stop for a failed application start", { kind: "stop", cause: "runtime_failed" }],
    ["a restart", { kind: "restart" }],
    ["a lost session", { kind: "connection_lost" }],
    ["a provider failure", { kind: "provider_failure", code: "server_error" }],
  ] as const)("%s after delivery changes nothing", (_case, event) => {
    const delivered = step(
      ended(),
      { kind: "delivery_outcome", attempt: 1, outcome: "delivered" },
      3_000,
    ).state;

    const output = step(delivered, event, 4_000);

    expect([delivered.phase, output]).toEqual([
      "delivered",
      { state: delivered, moves: [], directives: [], warnings: [], deliver: false },
    ]);
  });
});
