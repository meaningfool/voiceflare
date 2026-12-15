// The platform of Cascade's provider adapter tests (`providerAdapters.*.platform.test.ts`): the
// real adapters on workerd in a probe Worker (`cascadeProbe.worker.testing.ts`), and Soniox's and
// Cerebras's endpoints, as their wires answer, in another (`fakeProviders.worker.testing.ts`),
// which keeps what it received. Only the network is controlled: the probe's transport is the
// platform's own `fetch`, sent to the fake providers' loopback origin. Each test file starts its
// own platforms, so the files run in parallel.
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { startPlatform, type Platform } from "../../../shared/testing/localPlatform.ts";
import { platformBuildOptions } from "../../../shared/testing/platformBuild.ts";

async function bundle(entry: URL): Promise<string> {
  const built = await build({ ...platformBuildOptions, entryPoints: [fileURLToPath(entry.href)] });

  return built.outputFiles[0]?.text ?? "";
}

async function worker(name: string, entry: URL): Promise<Platform> {
  return await startPlatform({
    workers: [
      {
        name,
        modules: [{ name: `${name}.js`, type: "ESModule", content: await bundle(entry) }],
        compatibilityDate: "2026-06-05",
        compatibilityFlags: ["nodejs_compat"],
      },
    ],
  });
}

export type ProvidersPlatform = Readonly<{
  /** Runs one probe against the fake providers, under the scenario, and answers its report. */
  probe(params: Readonly<Record<string, string>>): Promise<unknown>;
  /** What the fake providers received under the scenario, in order. */
  received(scenario: string): Promise<unknown>;
  dispose(): Promise<void>;
}>;

export async function providersPlatform(): Promise<ProvidersPlatform> {
  const fake = await worker(
    "providers",
    new URL("../fakeProviders.worker.testing.ts", import.meta.url),
  );
  const probe = await worker(
    "probe",
    new URL("../cascadeProbe.worker.testing.ts", import.meta.url),
  );
  const origin = fake.url().origin;

  return {
    probe: async (params) => {
      const query = new URLSearchParams({ ...params, fake: origin });
      const answer = await probe.dispatchFetch(`https://probe.test/?${query.toString()}`);

      return await answer.json();
    },
    received: async (scenario) => {
      const answer = await fake.dispatchFetch(
        `https://providers.test/evidence?scenario=${scenario}`,
      );
      const evidence: unknown = await answer.json();

      return typeof evidence === "object" && evidence !== null && "received" in evidence
        ? evidence.received
        : null;
    },
    dispose: async () => {
      await probe.dispose();
      await fake.dispose();
    },
  };
}
