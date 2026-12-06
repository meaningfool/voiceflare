import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { expect, test } from "vitest";

const promptsDirectory = "src/apps/lab/content/prompts";

const expectedPrompts = Object.fromEntries(
  readdirSync(promptsDirectory)
    .filter((name) => name.endsWith(".md"))
    .map((name) => [name, readFileSync(`${promptsDirectory}/${name}`, "utf8")]),
);

test("Node's Alchemy loader with stack/textModules.register.ts loads Lab's .md prompts as written", () => {
  const imported = execFileSync(
    process.execPath,
    [
      "--import",
      new URL("../node_modules/alchemy/bin/register-oxc.js", import.meta.url).href,
      "--import",
      import.meta.resolve("./textModules.register.ts"),
      "--input-type=module",
      "--eval",
      `const { promptLibrarySeed } = await import(${JSON.stringify(import.meta.resolve("../src/apps/lab/content/promptLibrary.ts"))});
      process.stdout.write(JSON.stringify(Object.fromEntries(promptLibrarySeed.map((prompt) => [prompt.fileName, prompt.content]))));`,
    ],
    { encoding: "utf8" },
  );

  expect(JSON.parse(imported)).toEqual(expectedPrompts);
});
