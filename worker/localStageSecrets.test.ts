import { describe, expect, it } from "vitest";
import { runtimeSecretNames } from "../stack/environment.ts";
import { fullRuntime } from "./runtime.local.ts";
import { localRuntimeHarness } from "./runtime/testing/localRuntime.ts";
import { decodeConversationCatalog } from "./shared/contracts/conversationSelection.ts";

const runtimeWorkerTestHarness = localRuntimeHarness(fullRuntime);

describe("a local stage's Runtime secrets", () => {
  // A local stage binds Runtime only the provider keys the stack names (alchemy.run.ts), and the
  // full Runtime it runs reads every key its catalog names.
  it("are the keys the full Runtime's providers declare, and no other", async () => {
    const response = await runtimeWorkerTestHarness.fetch(
      new Request("https://runtime.test/_runtime/conversation-selections"),
      {},
    );

    const declared = new Set(
      decodeConversationCatalog(await response.json()).selections.flatMap(({ availability }) =>
        availability.parts.flatMap(({ providers }) =>
          providers.map(({ credential }) => credential),
        ),
      ),
    );

    expect([...runtimeSecretNames].sort()).toEqual([...declared].sort());
  });

  // Cascade is retired (#14): OpenAI's key is the only one a stage binds and `pnpm dev` asks for.
  it("are OpenAI's key alone", () => {
    expect(runtimeSecretNames).toEqual(["OPENAI_API_KEY"]);
  });
});
