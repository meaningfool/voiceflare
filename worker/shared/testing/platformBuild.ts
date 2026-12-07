import type { BuildOptions } from "esbuild";

/**
 * How platform tests bundle a Worker for workerd: one ES module with the Workers resolution
 * conditions, Markdown as text and the platform's own modules left to workerd. Each test adds the
 * typed entry module it bundles (`*.worker.testing.ts`).
 */
export const platformBuildOptions = {
  bundle: true,
  write: false,
  format: "esm",
  platform: "neutral",
  conditions: ["workerd", "worker", "browser"],
  mainFields: ["browser", "module", "main"],
  external: ["cloudflare:*", "node:*"],
  loader: { ".md": "text" },
} satisfies BuildOptions;
