import { describe, expect, it } from "vitest";
import { runLab } from "../testing/labDatabase.ts";
import { promptLibrarySeed } from "../../../src/apps/lab/content/promptLibrary.ts";
import { createTestLabD1Database } from "../../shared/testing/d1.ts";
import { listLabPrompts, type LabPrompt } from "./labPromptsD1.ts";
import { labWorkerTestHarness } from "../testing/labWorker.ts";

const byId = (prompts: readonly LabPrompt[]) =>
  prompts.toSorted((a, b) => a.id.localeCompare(b.id));

describe("Lab prompt migration", () => {
  it("creates, updates, rejects name collisions, and round-trips exact text", async () => {
    const database = createTestLabD1Database();

    try {
      const before = (await runLab(database.d1, listLabPrompts())).length;

      const first = await labWorkerTestHarness.fetch(
        new Request("http://localhost:8795/_api/prompts", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: "Experiment", content: " line 1\n\nline 3\n" }),
        }),
        { LAB_DB: database.d1 },
      );

      expect(first.status).toBe(201);
      const created: unknown = await first.json();

      if (
        typeof created !== "object" ||
        created === null ||
        !("id" in created) ||
        typeof created.id !== "string"
      )
        throw new Error("Missing created prompt ID");
      expect(created).toMatchObject({ fileName: "Experiment", content: " line 1\n\nline 3\n" });

      const collision = await labWorkerTestHarness.fetch(
        new Request("http://localhost:8795/_api/prompts", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: "experiment", content: "different" }),
        }),
        { LAB_DB: database.d1 },
      );

      expect(collision.status).toBe(409);

      const updated = await labWorkerTestHarness.fetch(
        new Request(`http://localhost:8795/_api/prompts/${created.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content: "\nreplacement\n" }),
        }),
        { LAB_DB: database.d1 },
      );

      expect(updated.status).toBe(200);
      expect(await updated.json()).toMatchObject({ id: created.id, content: "\nreplacement\n" });
      expect(
        (await runLab(database.d1, listLabPrompts())).find((prompt) => prompt.id === created.id)
          ?.content,
      ).toBe("\nreplacement\n");
      expect(await runLab(database.d1, listLabPrompts())).toHaveLength(before + 1);
    } finally {
      database.close();
    }
  });
  it("refuses a stored prompt whose columns break its contract", async () => {
    const database = createTestLabD1Database();

    try {
      await database.d1
        .prepare("INSERT INTO lab_prompts (id, file_name, content) VALUES (?, ?, ?)")
        .bind("a", new Uint8Array([1]), "text")
        .run();

      await expect(runLab(database.d1, listLabPrompts())).rejects.toThrow();
    } finally {
      database.close();
    }
  });
  it("fills an empty library from the content folder's prompts", async () => {
    const database = createTestLabD1Database();

    try {
      await database.d1.prepare("DELETE FROM lab_prompts").run();

      const response = await labWorkerTestHarness.fetch(
        new Request("http://localhost:8795/_api/prompts"),
        { LAB_DB: database.d1 },
      );

      expect(response.status).toBe(200);
      const library = await runLab(database.d1, listLabPrompts());
      expect(byId(library)).toEqual(byId(promptLibrarySeed));
      await expect(response.json()).resolves.toEqual(library);
    } finally {
      database.close();
    }
  });

  it("keeps a library that holds a prompt as it is", async () => {
    const database = createTestLabD1Database();

    try {
      await database.d1.prepare("DELETE FROM lab_prompts").run();

      const saved = await labWorkerTestHarness.fetch(
        new Request("http://localhost:8795/_api/prompts", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: "Experiment", content: "Sample prompt" }),
        }),
        { LAB_DB: database.d1 },
      );

      expect(saved.status).toBe(201);

      const response = await labWorkerTestHarness.fetch(
        new Request("http://localhost:8795/_api/prompts"),
        { LAB_DB: database.d1 },
      );

      await expect(response.json()).resolves.toEqual([
        expect.objectContaining({ fileName: "Experiment", content: "Sample prompt" }),
      ]);
      expect(await runLab(database.d1, listLabPrompts())).toHaveLength(1);
    } finally {
      database.close();
    }
  });

  it("returns a bounded error when the database read fails", async () => {
    const response = await labWorkerTestHarness.fetch(
      new Request("http://localhost:8795/_api/prompts"),
      {
        LAB_DB: {
          prepare() {
            throw new Error("database failure");
          },
        },
      },
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: "lab_prompts_unavailable" });
  });

  it("serves exact migrated text from the Lab Worker", async () => {
    const database = createTestLabD1Database();

    try {
      const response = await labWorkerTestHarness.fetch(
        new Request("http://localhost:8795/_api/prompts"),
        { LAB_DB: database.d1 },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual(await runLab(database.d1, listLabPrompts()));
    } finally {
      database.close();
    }
  });
});
