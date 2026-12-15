// The platform of Cascade's provider adapter tests (`providerAdapters.*.platform.test.ts`): the
// real adapters on workerd in a probe Worker (`cascadeProbe.worker.testing.ts`), and Soniox's and
// Cerebras's endpoints, as their wires answer, in another (`fakeProviders.worker.testing.ts`),
// which keeps what it received. Only the network is controlled: the adapters call the platform's
// own `fetch`, as in Runtime's Worker, and the platform sends the probe's outbound requests to the
// fake providers. Each test file starts its own platform, so the files run in parallel.
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { startPlatform, type Platform } from "../../../shared/testing/localPlatform.ts";
import { platformBuildOptions } from "../../../shared/testing/platformBuild.ts";

async function bundle(entry: URL): Promise<string> {
  const built = await build({ ...platformBuildOptions, entryPoints: [fileURLToPath(entry.href)] });

  return built.outputFiles[0]?.text ?? "";
}

export type ProvidersPlatform = Readonly<{
  /** Runs one probe against the fake providers, under the scenario, and answers its report. */
  probe(params: Readonly<Record<string, string>>): Promise<unknown>;
  /** What the fake providers received under the scenario, in order. */
  received(scenario: string): Promise<unknown>;
  dispose(): Promise<void>;
}>;

export async function providersPlatform(): Promise<ProvidersPlatform> {
  const module = async (name: string, entry: URL) => ({
    name: `${name}.js`,
    type: "ESModule" as const,
    content: await bundle(entry),
  });

  const platform: Platform = await startPlatform({
    workers: [
      {
        name: "probe",
        modules: [
          await module("probe", new URL("../cascadeProbe.worker.testing.ts", import.meta.url)),
        ],
        compatibilityDate: "2026-06-05",
        compatibilityFlags: ["nodejs_compat"],
        // Every `fetch` the adapters make, to whichever provider's host, reaches the fakes.
        outboundService: "providers",
      },
      {
        name: "providers",
        modules: [
          await module("providers", new URL("../fakeProviders.worker.testing.ts", import.meta.url)),
        ],
        compatibilityDate: "2026-06-05",
      },
    ],
  });

  return {
    probe: async (params) => {
      const query = new URLSearchParams(params);
      const answer = await platform.dispatchFetch(`https://probe.test/?${query.toString()}`);

      return await answer.json();
    },
    received: async (scenario) => {
      const evidence: unknown = await (
        await fetch(new URL(`/evidence?scenario=${scenario}`, platform.url("providers")))
      ).json();

      return typeof evidence === "object" && evidence !== null && "received" in evidence
        ? evidence.received
        : null;
    },
    dispose: () => platform.dispose(),
  };
}
