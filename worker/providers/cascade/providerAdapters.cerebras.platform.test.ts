import { Schema } from "effect";
import { read, loose } from "../../shared/testing/schemaReads.ts";
import { describe, expect, it } from "vitest";
import { createInterviewConversationInput } from "../../runtime/testing/interviewConversationPreset.ts";
import {
  finishDescription,
  firstOpportunity,
  kinds,
  namedProviders,
  originalCascadeSelection,
  outputIds,
  promptFor,
  providerAdaptersPlatform,
  sendAudio,
  settle,
} from "./testing/providerAdaptersPlatform.ts";

/**
 * The Cerebras adapter's protocol, on the real adapter, through the Runtime's interview host on
 * workerd, with the network controlled (`testing/providerAdaptersPlatform.ts`).
 */
const { platform, client, readState, fakes, attachLive, records, readResult, stop, waitPresent } =
  providerAdaptersPlatform();

describe("Cascade's language model on Cerebras qwen", () => {
  const onCerebras = { languageModel: { provider: "cerebras" } } as const;
  const spoken = (scenario: string) => `Welcome. [${scenario}] What worked well at the event?`;

  const cerebrasSchema = Schema.Record(
    Schema.String,
    Schema.Struct({
      requests: Schema.Array(
        Schema.Struct({
          authorization: Schema.String.pipe(Schema.NullOr),
          body: loose({ messages: Schema.Array(Schema.Json) }),
          at: Schema.Number,
        }),
      ),
      cancelledAt: Schema.Number.pipe(Schema.NullOr),
    }),
  );

  async function allCerebras() {
    const response = await platform.dispatchFetch("https://probe.test/cerebras");

    return cerebrasSchema.pipe(read)(await response.json());
  }

  /** What the fake Cerebras endpoint received for the scenario: no request is none. */
  async function cerebras(scenario: string) {
    return (await allCerebras())[scenario] ?? { requests: [], cancelledAt: null };
  }

  /** Runs the scenario on Cerebras until the Run ends, reporting the page's presence. */
  async function failedRun(scenario: string) {
    const { received } = await attachLive(scenario, { executionSettings: onCerebras });
    const until = Date.now() + 40_000;

    while ((await readState(scenario)).phase !== "ended" && Date.now() < until)
      await waitPresent(scenario, 1_000);
    expect(await readState(scenario)).toMatchObject({
      phase: "ended",
      completion: { endReason: "runtime_failed" },
    });
    const failed = received.find(({ message }) => message.type === "output.failed");
    const [record] = await records(scenario, "cascade.output_failed");

    return { failed, record, seen: await cerebras(scenario) };
  }

  /** A Cascade record of one output, without the fields every such record carries. */
  const outputRecord = (record: Awaited<ReturnType<typeof records>>[number] | undefined) => {
    const { source: _source, provider: _provider, outputId: _outputId, ...rest } = record ?? {};

    return rest;
  };

  it("runs a Start naming Cerebras: sends the instructions, the opening's empty user message, tools, effort and cap, then speaks the answer and the closing with its finish", async () => {
    const scenario = "cerebras-speaks";

    const { received, socket } = await attachLive(scenario, {
      executionSettings: onCerebras,
      reasoningEffort: "low",
    });

    const first = await firstOpportunity(received);
    sendAudio(socket, first.opportunityId, `cmd:say:${scenario}:The talks were clear.`);
    await expect
      .poll(async () => readState(scenario), { timeout: 20_000 })
      .toMatchObject({ phase: "ended", completion: { endReason: "agent_requested_end" } });
    const [opening, closing] = outputIds(received);

    const { requests } = await cerebras(scenario);
    expect(requests).toHaveLength(2);
    expect(requests[0]?.authorization).toBe("Bearer fake-cerebras");
    expect(requests[0]?.body).toEqual({
      model: "qwen-3.8-27b",
      stream: true,
      messages: [
        { role: "system", content: promptFor(scenario) },
        { role: "user", content: "" },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "finish_interview",
            description: finishDescription,
            parameters: { type: "object", properties: {}, additionalProperties: false },
            strict: false,
          },
        },
      ],
      tool_choice: "auto",
      reasoning_effort: "low",
      max_completion_tokens: 1024,
    });
    // Once the participant spoke, the history follows the instructions with no empty message.
    expect(requests[1]?.body.messages).toEqual([
      { role: "system", content: promptFor(scenario) },
      { role: "assistant", content: spoken(scenario) },
      { role: "user", content: "The talks were clear." },
    ]);

    // The blank lines after reasoning reach neither speech output nor the transcript.
    const texts = (await fakes(scenario)).soniox.flatMap((message) =>
      typeof message === "object" && message !== null && "text" in message ? [message.text] : [],
    );

    expect(texts).toEqual([
      `Welcome. [${scenario}] `,
      "What worked ",
      "well at ",
      "the event?",
      "",
      `Thank you. [${scenario}] `,
      "Goodbye.",
      "",
    ]);
    const saved = await readResult(scenario);
    expect(saved.turns).toEqual([
      { role: "conversationAgent", text: spoken(scenario) },
      { role: "participant", text: "The talks were clear." },
      { role: "conversationAgent", text: `Thank you. [${scenario}] Goodbye.` },
    ]);
    // Output items derived from the stream, per output and in order.
    expect(
      (await records(scenario, "cascade.model_output_item")).map(
        ({ outputId, itemType, characters }) => ({ outputId, itemType, characters }),
      ),
    ).toEqual([
      { outputId: opening, itemType: "reasoning", characters: null },
      { outputId: opening, itemType: "message", characters: spoken(scenario).length },
      { outputId: closing, itemType: "reasoning", characters: null },
      { outputId: closing, itemType: "message", characters: 37 },
      { outputId: closing, itemType: "function_call", characters: null },
    ]);
    // Each response's usage account, naming the model that answered; Runtime sums the two.
    expect(
      (await records(scenario, "cascade.model_usage")).map(
        ({ outputId, model, inputTokens, outputTokens }) => ({
          outputId,
          model,
          inputTokens,
          outputTokens,
        }),
      ),
    ).toEqual([
      { outputId: opening, model: "qwen-fake", inputTokens: 40, outputTokens: 12 },
      { outputId: closing, model: "qwen-fake", inputTokens: 61, outputTokens: 9 },
    ]);

    const languageModel = Schema.Array(loose({ componentRole: Schema.String }))
      .pipe(read)(saved.result.runtimeUsage.observations)
      .filter(({ componentRole }) => componentRole === "language_model");

    const entry = { componentRole: "language_model", provider: "cerebras", model: "qwen-fake" };
    expect(languageModel).toEqual([
      { ...entry, measure: "input_text", unit: "token", quantity: 101 },
      { ...entry, measure: "output_text", unit: "token", quantity: 21 },
    ]);
    expect(saved.result.runtimeUsage.completeness).toBe("complete");
    expect(client.settingsSummary(scenario)).toMatchObject({
      languageModel: { provider: "cerebras", model: "qwen-3.8-27b" },
      reasoningEffort: "low",
    });
  }, 60_000);

  it.each([
    ["cerebras-length", "cerebras_response_incomplete:length"],
    ["cerebras-dropped", "cerebras_stream_closed"],
  ])(
    "fails the output and ends the Run as a Runtime failure on %s",
    async (scenario, code) => {
      const { failed, record, seen } = await failedRun(scenario);
      expect(failed?.message).toMatchObject({ type: "output.failed", code });
      expect(outputRecord(record)).toEqual({ code });
      expect(seen.requests).toHaveLength(1);
    },
    60_000,
  );

  it("fails at once on a quota refusal, naming it, with no retry", async () => {
    const { failed, record, seen } = await failedRun("cerebras-quota");
    expect(failed?.message).toMatchObject({ type: "output.failed", code: "cerebras_http_429" });
    expect(outputRecord(record)).toEqual({
      code: "cerebras_http_429",
      refusal: "token_quota_exceeded",
      attempts: 1,
    });
    expect(seen.requests).toHaveLength(1);
    expect(await records("cerebras-quota", "cascade.model_retry")).toEqual([]);
    await settle();
    expect((await cerebras("cerebras-quota")).requests).toHaveLength(1);
  }, 60_000);

  it("retries a capacity refusal after its wait and speaks the answer", async () => {
    const scenario = "cerebras-queue-once";
    const { received } = await attachLive(scenario, { executionSettings: onCerebras });
    await expect
      .poll(() => kinds(received).includes("output.ended"), { timeout: 15_000 })
      .toBe(true);
    expect(kinds(received)).not.toContain("output.failed");
    const [refused, answered] = (await cerebras(scenario)).requests;
    expect((answered?.at ?? 0) - (refused?.at ?? Infinity)).toBeGreaterThanOrEqual(500);
    expect(answered?.body).toEqual(refused?.body);
    expect(
      (await records(scenario, "cascade.model_retry")).map((record) => outputRecord(record)),
    ).toEqual([{ refusal: "queue_exceeded", attempt: 1, waitMs: 500 }]);
    await stop(scenario);
    expect((await readResult(scenario)).turns).toEqual([
      { role: "conversationAgent", text: spoken(scenario) },
    ]);
  }, 60_000);

  it("retries a capacity refusal four times after waits of 0.5, 1, 2 and 4 s, then fails naming it", async () => {
    const scenario = "cerebras-queue-always";
    const { failed, record, seen } = await failedRun(scenario);
    expect(failed?.message).toMatchObject({ type: "output.failed", code: "cerebras_http_429" });
    expect(outputRecord(record)).toEqual({
      code: "cerebras_http_429",
      refusal: "queue_exceeded",
      attempts: 5,
    });
    const at = seen.requests.map((request) => request.at);
    expect(at).toHaveLength(5);
    const gaps = at.slice(1).map((time, index) => time - (at[index] ?? time));
    [500, 1_000, 2_000, 4_000].forEach((wait, index) => {
      expect(gaps[index]).toBeGreaterThanOrEqual(wait);
      expect(gaps[index]).toBeLessThan(wait + 400);
    });
    expect(
      (await records(scenario, "cascade.model_retry")).map((retry) => outputRecord(retry)),
    ).toEqual(
      [500, 1_000, 2_000, 4_000].map((waitMs, index) => ({
        refusal: "queue_exceeded",
        attempt: index + 1,
        waitMs,
      })),
    );
    // The fifth refusal fails the output: no sixth request follows.
    expect(failed?.at ?? 0).toBeGreaterThanOrEqual(at[4] ?? Infinity);
    await settle();
    expect((await cerebras(scenario)).requests).toHaveLength(5);
  }, 60_000);

  // The Run's own wait for the answer to start (`modelAnswerStartMs`, X8) has the adapter's 15 s
  // too: whichever fires first fails the Run, so these name no failure code, only what the
  // adapter does at the provider by then.
  it("stops retrying at the answer-start limit, with the attempt in flight abandoned at the provider", async () => {
    // Each refusal takes 3 s: the fourth attempt is still unanswered at 15 s.
    const scenario = "cerebras-queue-slow";
    const { seen } = await failedRun(scenario);
    const firstAt = seen.requests[0]?.at ?? 0;
    expect(seen.requests).toHaveLength(4);
    expect(seen.cancelledAt).not.toBeNull();
    expect((seen.cancelledAt ?? 0) - firstAt).toBeGreaterThanOrEqual(15_000 - 500);
    expect((seen.cancelledAt ?? Infinity) - firstAt).toBeLessThan(15_000 + 3_000);
  }, 60_000);

  it("abandons a response that has not started to answer at its 15 s limit", async () => {
    const scenario = "cerebras-stall";
    const { seen } = await failedRun(scenario);
    expect(seen.requests).toHaveLength(1);
    expect(seen.cancelledAt).not.toBeNull();
    expect((seen.cancelledAt ?? 0) - (seen.requests[0]?.at ?? 0)).toBeGreaterThanOrEqual(
      15_000 - 500,
    );
  }, 60_000);

  it.each(["minimal", "xhigh"] as const)(
    "refuses effort %s before any provider request",
    async (reasoningEffort) => {
      const scenario = `cerebras-effort-${reasoningEffort}`;

      const response = await client.start(scenario, {
        selection: originalCascadeSelection,
        agentInput: createInterviewConversationInput(promptFor(scenario), finishDescription),
        executionSettings: namedProviders(onCerebras),
        reasoningEffort,
      });

      expect({ status: response.status, body: await response.json() }).toEqual({
        status: 400,
        body: {
          runId: scenario,
          exchangeId: `exchange-${scenario}`,
          acceptance: "not_accepted",
          error: "invalid_execution_settings",
        },
      });
      await settle();
      expect((await cerebras(scenario)).requests).toEqual([]);
    },
    30_000,
  );
});
