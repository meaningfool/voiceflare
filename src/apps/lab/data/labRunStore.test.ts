import { describe, expect, it, vi } from "vitest";

import { createInterviewPromptProvenance } from "./interviewPrompt";
import { createWorkerLabRunStore, readLabOutcome } from "./labRunStore";
import { sentRequest } from "../testing/sentRequest";

describe("Lab run store", () => {
  it("creates Lab Runs through the Lab Worker and keeps prompt provenance out of the returned run identity", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json(
        {
          runId: "run-1",
          startedAt: 1_700_000_000_000,
        },
        {
          status: 201,
        },
      ),
    );

    const store = createWorkerLabRunStore("http://127.0.0.1:8795", { fetchImpl });

    const promptProvenance = createInterviewPromptProvenance({
      promptId: "sample-prompt",
      content: "Sample prompt",
    });

    await expect(
      store.createLabRun({
        promptProvenance,
      }),
    ).resolves.toEqual({
      runId: "run-1",
      startedAt: 1_700_000_000_000,
    });
    await expect(sentRequest(fetchImpl.mock.calls[0])).resolves.toEqual({
      url: "http://127.0.0.1:8795/_api/runs",
      method: "POST",
      contentType: "application/json",
      body: { promptProvenance },
    });
  });

  it("records setup failure through its intent-shaped Worker route", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(() => {
      return Promise.resolve(Response.json({ ok: true }));
    });

    const store = createWorkerLabRunStore("http://127.0.0.1:8795", { fetchImpl });

    await store.recordSetupFailureEnd({
      runId: "run-1",
      endedAt: 1_700_000_030_000,
    });

    await expect(sentRequest(fetchImpl.mock.calls[0])).resolves.toEqual({
      url: "http://127.0.0.1:8795/_api/runs/run-1/setup-failure",
      method: "PATCH",
      contentType: "application/json",
      body: { endedAt: 1_700_000_030_000 },
    });
  });

  it("lists and opens clean Lab Run projections", async () => {
    const list = [
      {
        runId: "run-1",
        startedAt: 1_700_000_000_000,
        endedAt: 1_700_000_030_000,
        outcome: "ended" as const,
        endReason: "participant_stopped" as const,
        transcriptTurnCount: 1,
      },
    ];

    const detail = {
      ...list[0],
      transcriptTurnCount: 3,
      executionModel: "gpt-realtime-2.1",
      maxOutputTokens: 1024,
      transcript: {
        turns: [
          {
            role: "conversationAgent",
            text: "How did it go?",
            step: "interviewing",
            outputId: "reply-1",
            replyId: "resp_1",
            cut: false,
            outputTokens: 81,
          },
          {
            role: "participant",
            text: "It worked.",
            step: "interviewing",
            commitId: "item_1",
            ignored: false,
          },
          // A turn saved before turns carried their details.
          { role: "conversationAgent", text: "Thank you." },
        ],
      },
    };

    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(list))
      .mockResolvedValueOnce(Response.json(detail));

    const store = createWorkerLabRunStore("http://127.0.0.1:8795", { fetchImpl });

    await expect(store.listLabRuns()).resolves.toEqual(list);
    // The Lab keeps each turn's words and the output tokens it shows.
    await expect(store.getLabRun("run-1")).resolves.toEqual({
      ...detail,
      transcript: {
        turns: [
          { role: "conversationAgent", text: "How did it go?", outputTokens: 81 },
          { role: "participant", text: "It worked." },
          { role: "conversationAgent", text: "Thank you." },
        ],
      },
    });
    await expect(sentRequest(fetchImpl.mock.calls[0])).resolves.toMatchObject({
      url: "http://127.0.0.1:8795/_api/runs",
      method: "GET",
    });
    await expect(sentRequest(fetchImpl.mock.calls[1])).resolves.toMatchObject({
      url: "http://127.0.0.1:8795/_api/runs/run-1",
      method: "GET",
    });
  });

  it("returns null when the Worker reports a missing Lab Run", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ error: "lab_run_not_found" }, { status: 404 }));

    const store = createWorkerLabRunStore("http://127.0.0.1:8795", { fetchImpl });

    await expect(store.getLabRun("missing")).resolves.toBeNull();
  });

  it("rejects malformed successful Lab Run responses with endpoint-owned errors", async () => {
    const createStore = createWorkerLabRunStore("http://127.0.0.1:8795", {
      fetchImpl: vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          Response.json({ runId: "run-1", startedAt: "unchecked" }, { status: 201 }),
        ),
    });

    await expect(createStore.createLabRun()).rejects.toThrow(
      "Interview Lab Worker returned an invalid response for POST /_api/runs.",
    );

    const listStore = createWorkerLabRunStore("http://127.0.0.1:8795", {
      fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(
        Response.json([
          {
            runId: "run-1",
            startedAt: 1_700_000_000_000,
            transcriptTurnCount: 0,
            callerSelected: true,
          },
        ]),
      ),
    });

    await expect(listStore.listLabRuns()).rejects.toThrow(
      "Interview Lab Worker returned an invalid response for GET /_api/runs.",
    );

    const detailStore = createWorkerLabRunStore("http://127.0.0.1:8795", {
      fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(
        Response.json({
          runId: "run-1",
          startedAt: 1_700_000_000_000,
          transcriptTurnCount: 1,
          transcript: { turns: [{ role: "system", text: "Unchecked role" }] },
        }),
      ),
    });

    await expect(detailStore.getLabRun("run-1")).rejects.toThrow(
      "Interview Lab Worker returned an invalid response for GET /_api/runs/:runId.",
    );

    const reply = {
      role: "conversationAgent",
      text: "How did it go?",
      step: "interviewing",
      outputId: "reply-1",
      replyId: null,
      cut: false,
      outputTokens: 81,
    };

    for (const turn of [
      { ...reply, outputTokens: "81" },
      { ...reply, outputTokens: -1 },
      { role: "conversationAgent", text: "How did it go?", outputTokens: 81 },
      { ...reply, role: "participant" },
    ]) {
      const malformedTurnStore = createWorkerLabRunStore("http://127.0.0.1:8795", {
        fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(
          Response.json({
            runId: "run-1",
            startedAt: 1_700_000_000_000,
            transcriptTurnCount: 1,
            transcript: { turns: [turn] },
          }),
        ),
      });

      await expect(malformedTurnStore.getLabRun("run-1")).rejects.toThrow(
        "Interview Lab Worker returned an invalid response for GET /_api/runs/:runId.",
      );
    }

    const setupFailureStore = createWorkerLabRunStore("http://127.0.0.1:8795", {
      fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(Response.json({ ok: false })),
    });

    await expect(
      setupFailureStore.recordSetupFailureEnd({
        runId: "run-1",
        endedAt: 1_700_000_030_000,
      }),
    ).rejects.toThrow(
      "Interview Lab Worker returned an invalid response for PATCH /_api/runs/:runId/setup-failure.",
    );
  });

  it("normalizes malformed JSON from successful Lab Worker responses", async () => {
    const store = createWorkerLabRunStore("http://127.0.0.1:8795", {
      fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(
        new Response("not-json", {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    });

    await expect(store.listLabRuns()).rejects.toThrow(
      "Interview Lab Worker returned an invalid response for GET /_api/runs.",
    );
  });
});

describe("Lab canonical outcome reads", () => {
  const detail = {
    runId: "lab_retained",
    startedAt: 100,
    transcriptTurnCount: 0,
    transcript: { turns: [] },
  };

  const failed = {
    runId: "lab_retained",
    outcome: "failed_to_start",
    endedAt: 150,
    runtimeUsage: { completeness: "complete", observations: [] },
  };

  it("retains failed startup without inventing live evidence", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ ...detail, terminalResult: failed }));

    await expect(
      readLabOutcome({
        endpointBaseUrl: "https://lab.test",
        runId: "lab_retained",
        timeoutMs: 2000,
        fetchImpl,
      }),
    ).resolves.toMatchObject({ terminalResult: failed });
    await expect(sentRequest(fetchImpl.mock.calls[0])).resolves.toMatchObject({
      url: "https://lab.test/_api/runs/lab_retained",
      method: "GET",
    });
  });
  it("bounds a stalled result transport independently of participation", async () => {
    const fetchImpl = vi.fn<typeof fetch>(() => new Promise(() => {}));
    await expect(
      readLabOutcome({
        endpointBaseUrl: "https://lab.test",
        runId: "lab_retained",
        timeoutMs: 10,
        fetchImpl,
      }),
    ).rejects.toMatchObject({ name: "TimeoutError" });
  });
  it("preserves actual live timing when startup failed in the browser", async () => {
    const terminalResult = {
      runId: "lab_retained",
      outcome: "interrupted",
      liveAt: 120,
      endedAt: 150,
      transcriptSnapshot: { revision: 0, digest: "sha256:" + "a".repeat(64), turnCount: 0 },
      transcriptCompleteness: "complete",
      transcriptIncompleteReasons: [],
      runtimeUsage: { completeness: "complete", observations: [] },
    };

    const store = createWorkerLabRunStore("https://lab.test", {
      fetchImpl: vi
        .fn<typeof fetch>()
        .mockResolvedValue(Response.json({ ...detail, terminalResult })),
    });

    await expect(store.getLabRun("lab_retained")).resolves.toMatchObject({ terminalResult });
  });
  it.each([
    { ...failed, endedAt: "unchecked" },
    { ...failed, runId: "lab_replacement" },
    { ...failed, runtimeUsage: { completeness: "complete", observations: [{ quantity: "bad" }] } },
    { ...failed, liveAt: 120 },
  ])("rejects malformed or unrelated terminal evidence", async (terminalResult) => {
    const store = createWorkerLabRunStore("https://lab.test", {
      fetchImpl: vi
        .fn<typeof fetch>()
        .mockResolvedValue(Response.json({ ...detail, terminalResult })),
    });

    await expect(store.getLabRun("lab_retained")).rejects.toThrow("invalid response");
  });
});
