// Lab's `.md` prompts load as text when an Effect-native Worker brings them into the stack's Node
// import graph: in Node, where Alchemy's plan imports the Worker's module, and in the Worker
// Alchemy bundles from it.
import * as Test from "@alchemy.run/test/Vitest";
import * as Effect from "effect/Effect";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { expect } from "vitest";
import TextImportsStack from "./textImports/alchemy.run.ts";
import { loaded } from "./textImports/worker.ts";
import { harnessOptions, request } from "./harness.ts";

const { test, beforeAll, afterAll, deploy, destroy } = Test.make(
  harnessOptions("harness-text-imports"),
);

const deployed = beforeAll(deploy(TextImportsStack), { timeout: 180_000 });

afterAll(destroy(TextImportsStack), { timeout: 60_000 });

const prompts = "src/apps/lab/content/prompts";

const files = {
  prompts: Object.fromEntries(
    readdirSync(prompts)
      .filter((name) => name.endsWith(".md"))
      .map((name) => [name, readFileSync(`${prompts}/${name}`, "utf8")]),
  ),
};

test(
  "the stack's Node import graph holds the prompts as written",
  Effect.sync(() => expect(loaded).toEqual(files)),
);

test(
  "the Alchemy command line's Node loader holds them too, with the text modules `pnpm dev` registers",
  Effect.sync(() => {
    // The loader `alchemy dev` imports a stack with (alchemy/bin/cli.js), as its child does.
    const imported = execFileSync(
      process.execPath,
      [
        "--import",
        new URL("../node_modules/alchemy/bin/register-oxc.js", import.meta.url).href,
        "--import",
        import.meta.resolve("./textModules.register.ts"),
        "--input-type=module",
        "--eval",
        `const { loaded } = await import(${JSON.stringify(import.meta.resolve("./textImports/worker.ts"))});
        process.stdout.write(JSON.stringify(loaded));`,
      ],
      { encoding: "utf8" },
    );

    expect(JSON.parse(imported)).toEqual(files);
  }),
);

test(
  "the Worker bundled from that graph serves the prompts as written",
  Effect.gen(function* () {
    const { url } = yield* deployed;

    if (url === undefined) return yield* Effect.die("the Worker has no local URL");
    const served = yield* request(url);

    expect(served.status).toBe(200);
    expect(JSON.parse(served.body)).toEqual(files);
  }),
);
