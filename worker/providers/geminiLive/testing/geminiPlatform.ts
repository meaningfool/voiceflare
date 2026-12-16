// The platform of Gemini Live's connection test (`connection.platform.test.ts`): the real
// connection on workerd in a probe Worker (`geminiProbe.worker.testing.ts`), and Google's Live
// endpoints, as their wire answers, in another (`fakeGoogle.worker.testing.ts`), which keeps what
// it received. Only the network is controlled: the connection calls the platform's own `fetch`,
// as in Runtime's Worker, and the platform sends the probe's outbound requests to the fake Google.
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { startPlatform, type Platform } from "../../../shared/testing/localPlatform.ts";
import { platformBuildOptions } from "../../../shared/testing/platformBuild.ts";

async function bundle(entry: URL): Promise<string> {
  const built = await build({ ...platformBuildOptions, entryPoints: [fileURLToPath(entry.href)] });

  return built.outputFiles[0]?.text ?? "";
}

export type GeminiPlatform = Readonly<{
  /** Runs one probe against the fake Google, under the scenario, and answers its report. */
  probe(params: Readonly<Record<string, string>>): Promise<unknown>;
  /** What the fake Google received under the scenario, in order. */
  received(scenario: string): Promise<unknown>;
  dispose(): Promise<void>;
}>;

export async function geminiPlatform(): Promise<GeminiPlatform> {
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
          await module("probe", new URL("../geminiProbe.worker.testing.ts", import.meta.url)),
        ],
        compatibilityDate: "2026-06-05",
        compatibilityFlags: ["nodejs_compat"],
        // Every `fetch` the connection makes, to Google's host, reaches the fake.
        outboundService: "google",
      },
      {
        name: "google",
        modules: [
          await module("google", new URL("../fakeGoogle.worker.testing.ts", import.meta.url)),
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
        await fetch(new URL(`/evidence?scenario=${scenario}`, platform.url("google")))
      ).json();

      return typeof evidence === "object" && evidence !== null && "received" in evidence
        ? evidence.received
        : null;
    },
    dispose: () => platform.dispose(),
  };
}
