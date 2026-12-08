import { describe, expect, it } from "vitest";

import { createWorkerLabRunStore, readLabOutcome } from "./labRunStore";
import { createFetchRecorder } from "../testing/fetchRecorder";
import { sentRequest } from "../testing/sentRequest";

describe("Lab run store", () => {
  it("records setup failure through its intent-shaped Worker route", async () => {
    const lab = createFetchRecorder(Response.json({ ok: true }));
    const store = createWorkerLabRunStore("http://127.0.0.1:8795", { fetchImpl: lab.fetchImpl });

    await store.recordSetupFailureEnd({
      runId: "run-1",
      endedAt: 1_700_000_030_000,
    });

    await expect(sentRequest(lab.calls[0])).resolves.toEqual({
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
            step: "conversation",
            outputId: "reply-1",
            replyId: "resp_1",
            cut: false,
            outputTokens: 81,
          },
          {
            role: "participant",
            text: "It worked.",
            step: "conversation",
            commitId: "item_1",
            ignored: false,
          },
          // A turn saved before turns carried their details.
          { role: "conversationAgent", text: "Thank you." },
        ],
      },
    };

    const lab = createFetchRecorder(Response.json(list), Response.json(detail));
    const store = createWorkerLabRunStore("http://127.0.0.1:8795", { fetchImpl: lab.fetchImpl });

    await expect(store.listLabRuns()).resolves.toEqual(list);
    // The Lab keeps each turn's words, step and flags, and the output tokens it shows.
    await expect(store.getLabRun("run-1")).resolves.toEqual({
      ...detail,
      transcript: {
        turns: [
          {
            role: "conversationAgent",
            text: "How did it go?",
            step: "conversation",
            cut: false,
            outputTokens: 81,
          },
          { role: "participant", text: "It worked.", step: "conversation", ignored: false },
          { role: "conversationAgent", text: "Thank you." },
        ],
      },
    });
    await expect(sentRequest(lab.calls[0])).resolves.toMatchObject({
      url: "http://127.0.0.1:8795/_api/runs",
      method: "GET",
    });
    await expect(sentRequest(lab.calls[1])).resolves.toMatchObject({
      url: "http://127.0.0.1:8795/_api/runs/run-1",
      method: "GET",
    });
  });

  it("returns null when the Worker reports a missing Lab Run", async () => {
    const lab = createFetchRecorder(Response.json({ error: "lab_run_not_found" }, { status: 404 }));

    const store = createWorkerLabRunStore("http://127.0.0.1:8795", { fetchImpl: lab.fetchImpl });

    await expect(store.getLabRun("missing")).resolves.toBeNull();
  });

  it("rejects malformed successful Lab Run responses with endpoint-owned errors", async () => {
    const listStore = createWorkerLabRunStore("http://127.0.0.1:8795", {
      fetchImpl: createFetchRecorder(
        Response.json([
          {
            runId: "run-1",
            startedAt: 1_700_000_000_000,
            transcriptTurnCount: 0,
            callerSelected: true,
          },
        ]),
      ).fetchImpl,
    });

    await expect(listStore.listLabRuns()).rejects.toThrow(
      "Interview Lab Worker returned an invalid response for GET /_api/runs.",
    );

    const detailStore = createWorkerLabRunStore("http://127.0.0.1:8795", {
      fetchImpl: createFetchRecorder(
        Response.json({
          runId: "run-1",
          startedAt: 1_700_000_000_000,
          transcriptTurnCount: 1,
          transcript: { turns: [{ role: "system", text: "Unchecked role" }] },
        }),
      ).fetchImpl,
    });

    await expect(detailStore.getLabRun("run-1")).rejects.toThrow(
      "Interview Lab Worker returned an invalid response for GET /_api/runs/:runId.",
    );

    const reply = {
      role: "conversationAgent",
      text: "How did it go?",
      step: "conversation",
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
        fetchImpl: createFetchRecorder(
          Response.json({
            runId: "run-1",
            startedAt: 1_700_000_000_000,
            transcriptTurnCount: 1,
            transcript: { turns: [turn] },
          }),
        ).fetchImpl,
      });

      await expect(malformedTurnStore.getLabRun("run-1")).rejects.toThrow(
        "Interview Lab Worker returned an invalid response for GET /_api/runs/:runId.",
      );
    }

    const setupFailureStore = createWorkerLabRunStore("http://127.0.0.1:8795", {
      fetchImpl: createFetchRecorder(Response.json({ ok: false })).fetchImpl,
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
      fetchImpl: createFetchRecorder(
        new Response("not-json", {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ).fetchImpl,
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
    const lab = createFetchRecorder(Response.json({ ...detail, terminalResult: failed }));

    await expect(
      readLabOutcome({
        endpointBaseUrl: "https://lab.test",
        runId: "lab_retained",
        timeoutMs: 2000,
        fetchImpl: lab.fetchImpl,
      }),
    ).resolves.toMatchObject({ terminalResult: failed });
    await expect(sentRequest(lab.calls[0])).resolves.toMatchObject({
      url: "https://lab.test/_api/runs/lab_retained",
      method: "GET",
    });
  });

  it("retains a Run whose state Runtime lost without inventing live evidence", async () => {
    const lost = { ...failed, outcome: "lost" };
    const lab = createFetchRecorder(Response.json({ ...detail, terminalResult: lost }));

    await expect(
      readLabOutcome({
        endpointBaseUrl: "https://lab.test",
        runId: "lab_retained",
        timeoutMs: 2000,
        fetchImpl: lab.fetchImpl,
      }),
    ).resolves.toMatchObject({ terminalResult: lost });
  });
  it("interrupts a stalled result transport when the read's signal aborts", async () => {
    let markSent = () => {};

    const sent = new Promise<void>((resolve) => {
      markSent = resolve;
    });

    const lab = createFetchRecorder(() => {
      markSent();

      // Lab never answers.
      return new Promise<never>(() => {});
    });

    const controller = new AbortController();

    const read = readLabOutcome({
      endpointBaseUrl: "https://lab.test",
      runId: "lab_retained",
      timeoutMs: 60_000,
      signal: controller.signal,
      fetchImpl: lab.fetchImpl,
    });

    await sent;
    controller.abort(new DOMException("The read was stopped.", "TimeoutError"));
    await expect(read).rejects.toMatchObject({
      name: "TimeoutError",
      message: "The read was stopped.",
    });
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
      fetchImpl: createFetchRecorder(Response.json({ ...detail, terminalResult })).fetchImpl,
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
      fetchImpl: createFetchRecorder(Response.json({ ...detail, terminalResult })).fetchImpl,
    });

    await expect(store.getLabRun("lab_retained")).rejects.toThrow("invalid response");
  });
});
