/**
 * What every decision model shares: the three static answer schemas, the evaluation's framing,
 * the conversation with the participant's runs joined, the answer's strict reading, and the one
 * retry policy, on the test's clock: 2,550 ms for the observation, each attempt bounded by what is
 * left of them, one retry after 150 ms for a passing failure only, when 1,200 ms are still left
 * then, and nothing left running once interrupted.
 */
import { describe, expect, it } from "@effect/vitest";
import { Clock, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import {
  answerFormatOf,
  decisionTurns,
  DecisionModelFailed,
  evaluationFraming,
  joinedTurns,
  readAnswers,
  transientStatus,
  withObservationRetry,
  type DecisionModelAnswered,
  type DecisionModelRequest,
} from "./decisionModel.ts";

const question = (description: string) => ({ kind: "boolean" as const, description });

const request = (questions: DecisionModelRequest["questions"]): DecisionModelRequest => ({
  instructions: "Demande à la personne quel est son outil préféré.",
  history: [
    { role: "agent", text: "Quel est votre outil préféré ?" },
    { role: "participant", text: "Mon marteau." },
  ],
  questions,
});

const both = request({
  wantsToStop: question("La personne veut arrêter l'entretien."),
  stepComplete: question("La personne a nommé un outil."),
});

describe("the decision model's answer formats", () => {
  it("are three static strict schemas, for stepComplete, wantsToStop or both, whatever the descriptions or the order asked", () => {
    const complete = answerFormatOf(request({ stepComplete: question("<a>") }));
    const stop = answerFormatOf(request({ wantsToStop: question("<b>") }));
    const each = answerFormatOf(both);

    expect([complete?.name, stop?.name, each?.name]).toEqual([
      "step_complete",
      "wants_to_stop",
      "step_complete_and_wants_to_stop",
    ]);
    expect(each?.schema).toEqual({
      type: "object",
      properties: { stepComplete: { type: "boolean" }, wantsToStop: { type: "boolean" } },
      required: ["stepComplete", "wantsToStop"],
      additionalProperties: false,
    });
    // Other descriptions never change a schema.
    expect(answerFormatOf(request({ stepComplete: question("<other>") }))).toEqual(complete);
  });

  it.each([
    ["no question", {}],
    ["another question", { mood: question("<mood>") }],
    ["one more question", { stepComplete: question("<a>"), mood: question("<mood>") }],
  ])("has none for %s, which no request is sent for", (_case, questions) => {
    expect(answerFormatOf(request(questions))).toBeNull();
  });
});

describe("the decision model's request", () => {
  it("frames the evaluation once, then gives the caller's instructions and descriptions as written", () => {
    const format = answerFormatOf(both);

    expect(format === null ? null : evaluationFraming(both, format)).toBe(
      [
        "You evaluate a conversation between an agent and a participant. You never take part in it.",
        "The agent follows these instructions in the current step:",
        "Demande à la personne quel est son outil préféré.",
        "After the conversation that follows, answer each question about it with true or false, as JSON with exactly these keys:",
        "- stepComplete: La personne a nommé un outil.",
        "- wantsToStop: La personne veut arrêter l'entretien.",
      ].join("\n\n"),
    );
  });

  it("joins each run of the participant's turns with a line break, leaving the Run's own conversation as it is", () => {
    const history = [
      { role: "agent", text: "Bonjour." },
      { role: "participant", text: "Bonjour." },
      { role: "participant", text: "Je réfléchis." },
      { role: "participant", text: "Un marteau." },
      { role: "agent", text: "Merci." },
      { role: "agent", text: "Autre chose ?" },
      { role: "participant", text: "Non." },
    ] as const;
    const kept = structuredClone(history);

    expect(decisionTurns(history)).toEqual([
      { role: "assistant", content: "Bonjour." },
      { role: "user", content: "Bonjour.\nJe réfléchis.\nUn marteau." },
      { role: "assistant", content: "Merci." },
      { role: "assistant", content: "Autre chose ?" },
      { role: "user", content: "Non." },
    ]);
    // TypeSafe's Jev takes the same turns, the agent's and the participant's by those names.
    expect(joinedTurns(history)).toEqual([
      { role: "agent", text: "Bonjour." },
      { role: "participant", text: "Bonjour.\nJe réfléchis.\nUn marteau." },
      { role: "agent", text: "Merci." },
      { role: "agent", text: "Autre chose ?" },
      { role: "participant", text: "Non." },
    ]);
    expect(history).toEqual(kept);
  });

  it("ends with an empty participant turn for a language model when the participant said nothing yet, and adds none for TypeSafe's Jev", () => {
    expect(decisionTurns([{ role: "agent", text: "Bonjour." }])).toEqual([
      { role: "assistant", content: "Bonjour." },
      { role: "user", content: "" },
    ]);
    expect(joinedTurns([{ role: "agent", text: "Bonjour." }])).toEqual([
      { role: "agent", text: "Bonjour." },
    ]);
  });
});

describe("the decision model's answer", () => {
  const format = answerFormatOf(both);

  it("reads one boolean per question asked", () => {
    expect(
      format === null ? null : readAnswers('{"stepComplete":true,"wantsToStop":false}', format),
    ).toEqual({
      stepComplete: { kind: "boolean", value: true },
      wantsToStop: { kind: "boolean", value: false },
    });
  });

  it.each([
    ["text that is no JSON", "yes"],
    ["a question left out", '{"stepComplete":true}'],
    ["a key it did not ask", '{"stepComplete":true,"wantsToStop":false,"mood":true}'],
    ["a value that is no boolean", '{"stepComplete":"true","wantsToStop":false}'],
    ["an empty answer", ""],
  ])("refuses %s", (_case, text) => {
    expect(format === null ? undefined : readAnswers(text, format)).toBeNull();
  });

  it("takes a 429 and a 5xx as passing, and any other status as final", () => {
    expect([429, 500, 503, 400, 401, 422].map(transientStatus)).toEqual([
      true,
      true,
      true,
      false,
      false,
      false,
    ]);
  });
});

const answered: DecisionModelAnswered = {
  answers: { stepComplete: { kind: "boolean", value: true } },
  usage: { model: "qwen-3.8-27b", inputTokens: 90, outputTokens: 6 },
};

const passing = new DecisionModelFailed({ code: "cerebras_http_503", transient: true });
const final = new DecisionModelFailed({ code: "cerebras_http_400", transient: false });

/**
 * An attempt that answers `outcomes` in turn, each after its own time on the clock in `takesMs`,
 * 100 ms when it names none, recording when each started and whether it was interrupted.
 */
function attempts(
  outcomes: readonly (DecisionModelAnswered | DecisionModelFailed)[],
  takesMs: readonly number[] = [],
) {
  const started: number[] = [];
  const interrupted: number[] = [];

  const attempt = Effect.gen(function* () {
    const at = yield* Clock.currentTimeMillis;
    started.push(at);
    const outcome = outcomes[started.length - 1];

    yield* Effect.sleep(takesMs[started.length - 1] ?? 100).pipe(
      Effect.onInterrupt(() => Effect.sync(() => interrupted.push(at))),
    );

    if (outcome === undefined || outcome instanceof DecisionModelFailed)
      return yield* outcome ?? final;

    return outcome;
  });

  return { attempt, started, interrupted };
}

/** Runs the policy over `attempt` in a fiber, moving the clock on `ms`, and returns its exit. */
const runFor = <A, E>(effect: Effect.Effect<A, E>, ms: number) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(effect);
    yield* TestClock.adjust(ms);

    return yield* Fiber.await(fiber);
  });

describe("the decision models' retry policy", () => {
  it.effect("answers with the first attempt's answer, asking nothing more", () =>
    Effect.gen(function* () {
      const { attempt, started } = attempts([answered]);
      const retries: unknown[] = [];
      const exit = yield* runFor(
        withObservationRetry(attempt, (failed, waitMs) => retries.push([failed.code, waitMs])),
        5_000,
      );

      expect({ exit, started, retries }).toEqual({
        exit: Exit.succeed(answered),
        started: [0],
        retries: [],
      });
    }),
  );

  it.effect("asks again once, 150 ms after a passing failure, and says so first", () =>
    Effect.gen(function* () {
      const { attempt, started } = attempts([passing, answered]);
      const retries: unknown[] = [];
      const exit = yield* runFor(
        withObservationRetry(attempt, (failed, waitMs) => retries.push([failed.code, waitMs])),
        5_000,
      );

      expect({ exit, started, retries }).toEqual({
        exit: Exit.succeed(answered),
        started: [0, 250],
        retries: [["cerebras_http_503", 150]],
      });
    }),
  );

  it.effect("fails on a second passing failure, asking no third time", () =>
    Effect.gen(function* () {
      const { attempt, started } = attempts([passing, passing, answered]);
      const exit = yield* runFor(
        withObservationRetry(attempt, () => undefined),
        5_000,
      );

      expect({ exit, started }).toEqual({ exit: Exit.fail(passing), started: [0, 250] });
    }),
  );

  it.effect("never asks again after a final failure", () =>
    Effect.gen(function* () {
      const { attempt, started } = attempts([final, answered]);
      const exit = yield* runFor(
        withObservationRetry(attempt, () => undefined),
        5_000,
      );

      expect({ exit, started }).toEqual({ exit: Exit.fail(final), started: [0] });
    }),
  );

  it.effect(
    "waits for a slow answer as long as the observation's 2,550 ms allow, not 1,200 ms",
    () =>
      Effect.gen(function* () {
        const { attempt, started, interrupted } = attempts([answered], [2_549]);
        const fiber = yield* Effect.forkChild(withObservationRetry(attempt, () => undefined));
        yield* TestClock.adjust(2_548);
        const before = fiber.pollUnsafe();
        yield* TestClock.adjust(1);
        const exit = yield* Fiber.await(fiber);

        expect({ before, exit, started, interrupted }).toEqual({
          before: undefined,
          exit: Exit.succeed(answered),
          started: [0],
          interrupted: [],
        });
      }),
  );

  it.effect(
    "fails an observation still unanswered at 2,550 ms as timed out, interrupting its attempt, and never asks again",
    () =>
      Effect.gen(function* () {
        const { attempt, started, interrupted } = attempts([answered, answered], [5_000]);
        const fiber = yield* Effect.forkChild(withObservationRetry(attempt, () => undefined));
        yield* TestClock.adjust(2_549);
        const before = fiber.pollUnsafe();
        yield* TestClock.adjust(1);
        const exit = yield* Fiber.await(fiber);

        expect({ before, exit, started, interrupted }).toEqual({
          before: undefined,
          exit: Exit.fail(
            new DecisionModelFailed({ code: "decision_model_timeout", transient: false }),
          ),
          started: [0],
          interrupted: [0],
        });
      }),
  );

  it.effect(
    "gives the second attempt what is left of the 2,550 ms, past 1,200 ms, and times it out at their end",
    () =>
      Effect.gen(function* () {
        // A passing failure at 100 ms: the second attempt starts at 250 ms and may take 2,300 ms.
        const slow = attempts([passing, answered], [100, 2_299]);
        const slowExit = yield* runFor(
          withObservationRetry(slow.attempt, () => undefined),
          5_000,
        );
        const late = attempts([passing, answered], [100, 5_000]);
        const lateFiber = yield* Effect.forkChild(
          withObservationRetry(late.attempt, () => undefined),
        );
        yield* TestClock.adjust(2_549);
        const before = lateFiber.pollUnsafe();
        yield* TestClock.adjust(1);
        const lateExit = yield* Fiber.await(lateFiber);

        expect({
          slow: [slowExit, slow.started],
          late: [before, lateExit, late.started, late.interrupted],
        }).toEqual({
          slow: [Exit.succeed(answered), [0, 250]],
          late: [
            undefined,
            Exit.fail(
              new DecisionModelFailed({ code: "decision_model_timeout", transient: false }),
            ),
            [5_000, 5_250],
            [5_250],
          ],
        });
      }),
  );

  it.effect(
    "asks again after a passing failure only when 1,200 ms of the 2,550 are still left once it waited",
    () =>
      Effect.gen(function* () {
        // At 1,200 ms, the second attempt starts at 1,350 ms with 1,200 ms left: it is asked.
        const inTime = attempts([passing, answered], [1_200]);
        const inTimeRetries: unknown[] = [];
        const inTimeExit = yield* runFor(
          withObservationRetry(inTime.attempt, (failed, waitMs) =>
            inTimeRetries.push([failed.code, waitMs]),
          ),
          5_000,
        );
        // A millisecond later, it would have 1,199 ms: the passing failure fails the observation.
        const tooLate = attempts([passing, answered], [1_201]);
        const tooLateRetries: unknown[] = [];
        const tooLateExit = yield* runFor(
          withObservationRetry(tooLate.attempt, (failed, waitMs) =>
            tooLateRetries.push([failed.code, waitMs]),
          ),
          5_000,
        );

        expect({
          inTime: [inTimeExit, inTime.started, inTimeRetries],
          tooLate: [tooLateExit, tooLate.started, tooLateRetries],
        }).toEqual({
          inTime: [Exit.succeed(answered), [0, 1_350], [["cerebras_http_503", 150]]],
          tooLate: [Exit.fail(passing), [5_000], []],
        });
      }),
  );

  it.effect(
    "interrupted, aborts the attempt in flight, or the wait before the next, and asks nothing more",
    () =>
      Effect.gen(function* () {
        const inFlight = attempts([answered]);
        const asking = yield* Effect.forkChild(
          withObservationRetry(inFlight.attempt, () => undefined),
        );
        yield* TestClock.adjust(50);
        yield* Fiber.interrupt(asking);

        const waiting = attempts([passing, answered]);
        const retrying = yield* Effect.forkChild(
          withObservationRetry(waiting.attempt, () => undefined),
        );
        yield* TestClock.adjust(150);
        yield* Fiber.interrupt(retrying);
        yield* TestClock.adjust(5_000);

        expect({
          inFlight: [inFlight.started, inFlight.interrupted],
          waiting: waiting.started,
        }).toEqual({ inFlight: [[0], [0]], waiting: [50] });
      }),
  );
});
