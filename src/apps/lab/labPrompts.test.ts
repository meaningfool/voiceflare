import { describe, expect, it } from "vitest";

import { createLabPromptStore } from "./labPrompts";
import { createFetchRecorder } from "./testing/fetchRecorder";
import { sentRequest } from "./testing/sentRequest";

describe("Interview Lab prompts", () => {
  it("decodes saved prompts and rejects malformed write responses", async () => {
    const lab = createFetchRecorder(
      Response.json({ id: "new", fileName: "new.md", content: "\nexact\n" }, { status: 201 }),
    );

    const store = createLabPromptStore("https://lab.example", lab.fetchImpl);
    expect((await store.createLabPrompt("new", "\nexact\n")).content).toBe("\nexact\n");
    await expect(sentRequest(lab.calls[0])).resolves.toEqual({
      url: "https://lab.example/_api/prompts",
      method: "POST",
      contentType: "application/json",
      body: { name: "new", content: "\nexact\n" },
    });

    for (const invalid of [
      { id: "new", fileName: 4, content: "text" },
      { id: "new", fileName: "new.md" },
      { fileName: "new.md", content: "text" },
      { id: "new", fileName: "new.md", content: "text", extra: true },
    ]) {
      const malformed = createFetchRecorder(Response.json(invalid));

      await expect(
        createLabPromptStore("https://lab.example", malformed.fetchImpl).updateLabPrompt(
          "new",
          "text",
        ),
      ).rejects.toThrow("Interview Lab Worker returned an invalid response");
    }
  });
  it("round-trips exact Worker content and validates its consumer contract", async () => {
    const content = " First line\n\nLast line\n";
    const lab = createFetchRecorder(
      Response.json([{ id: "saved", fileName: "saved.md", content }]),
    );
    const prompts = await createLabPromptStore(
      "https://lab.example",
      lab.fetchImpl,
    ).listLabPrompts();
    expect(prompts[0]?.content).toBe(content);
    // FNV-1a, 64-bit, of the content trimmed: "First line\n\nLast line".
    expect(prompts[0]?.provenance).toEqual({
      promptId: "saved",
      contentHash: "fnv1a64:4ff476704a9c0cd5",
    });
    await expect(sentRequest(lab.calls[0])).resolves.toEqual({
      url: "https://lab.example/_api/prompts",
      method: "GET",
      contentType: null,
      body: null,
    });

    for (const invalid of [
      [{ id: "saved", fileName: 42, content }],
      [{ id: "saved", content }],
      [{ id: "saved", fileName: "saved.md", content, extra: true }],
    ]) {
      const malformed = createFetchRecorder(Response.json(invalid));

      await expect(
        createLabPromptStore("https://lab.example", malformed.fetchImpl).listLabPrompts(),
      ).rejects.toThrow("Interview Lab Worker returned an invalid response");
    }
  });

  it("surfaces Worker read errors instead of falling back to bundled prompts", async () => {
    const lab = createFetchRecorder(
      Response.json({ error: "lab_prompts_unavailable" }, { status: 500 }),
    );

    await expect(
      createLabPromptStore("https://lab.example", lab.fetchImpl).listLabPrompts(),
    ).rejects.toThrow("lab_prompts_unavailable");
  });
});
