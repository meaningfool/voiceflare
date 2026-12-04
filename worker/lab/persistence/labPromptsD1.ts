// Lab's prompt library (#1328): the prompts Lab's page edits and starts Runs with.
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { selectFirst, selectRows, write, type LabStatements } from "./labDatabase.ts";

/** A prompt as Lab stores it. */
const PromptRow = Schema.Struct({
  id: Schema.String,
  file_name: Schema.String,
  content: Schema.String,
});

const labPrompt = (row: typeof PromptRow.Type) => ({
  id: row.id,
  fileName: row.file_name,
  content: row.content,
});

export type LabPrompt = ReturnType<typeof labPrompt>;

/** Every prompt, by file name. */
export const listLabPrompts = (): LabStatements<LabPrompt[]> =>
  Effect.map(
    selectRows(PromptRow, "SELECT id, file_name, content FROM lab_prompts ORDER BY file_name", []),
    (rows) => rows.map(labPrompt),
  );

/**
 * Puts `prompts` in Lab's prompt library when the library holds no prompt. One statement checks
 * and inserts, so a library that gains a prompt in between keeps only that prompt.
 */
export const fillEmptyLabPromptLibrary = (prompts: readonly LabPrompt[]): LabStatements<number> =>
  write(
    "INSERT INTO lab_prompts (id, file_name, content) SELECT json_extract(value, '$.id'), json_extract(value, '$.fileName'), json_extract(value, '$.content') FROM json_each(?) WHERE NOT EXISTS (SELECT 1 FROM lab_prompts) RETURNING id",
    [JSON.stringify(prompts)],
  );

/** A new prompt under `fileName`; null when another prompt has that name in any case. */
export const createLabPrompt = (
  fileName: string,
  content: string,
): LabStatements<LabPrompt | null> =>
  Effect.gen(function* () {
    const id = crypto.randomUUID();

    const created = yield* write(
      "INSERT INTO lab_prompts (id, file_name, content) SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM lab_prompts WHERE lower(file_name) = lower(?)) ON CONFLICT DO NOTHING RETURNING id",
      [id, fileName, content, fileName],
    );

    return created === 1 ? { id, fileName, content } : null;
  });

/** The prompt `id` with new content; null when Lab holds no such prompt. */
export const updateLabPrompt = (id: string, content: string): LabStatements<LabPrompt | null> =>
  Effect.gen(function* () {
    const updated = yield* write("UPDATE lab_prompts SET content = ? WHERE id = ? RETURNING id", [
      content,
      id,
    ]);

    if (updated !== 1) return null;

    const row = yield* selectFirst(
      PromptRow,
      "SELECT id, file_name, content FROM lab_prompts WHERE id = ?",
      [id],
    );

    return row === null ? null : labPrompt(row);
  });
