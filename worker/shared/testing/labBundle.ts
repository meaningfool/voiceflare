// Lab's Worker as the local platform's compositions host it (#1328, #1380): Alchemy builds it as a
// local stage's deploy would (stack/bundle.ts), with its bridges, its startup-deadline object and
// its RPC methods, and a composition runs the bundle's modules (./localPlatform.ts). Lab is an
// Effect Worker, which no plain bundle of its entry module can host.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath, URL as NodeUrl } from "node:url";
import { localStageEnvironment } from "../../../stack/environment.ts";

const checkout = fileURLToPath(new NodeUrl("../../../", import.meta.url));

/** The build's own reports beside the bundle, which are not Worker modules. */
const reports = new Set(["modules.json", "compatibility.json", "entry.json"]);

export type LabBundle = Readonly<{
  /** The bundle's modules by their path in it, its entry module first. */
  modules: { name: string; type: "ESModule" | "Text"; content: string }[];
  compatibilityDate: string;
  compatibilityFlags: string[];
}>;

/**
 * One module of the bundle: JavaScript, or a text module, which Lab's build makes of each Markdown
 * prompt.
 */
const moduleOf = (outdir: string, name: string) => ({
  name,
  type: name.endsWith(".js") ? ("ESModule" as const) : ("Text" as const),
  content: readFileSync(join(outdir, name), "utf8"),
});

/**
 * Lab's Worker built for a local stage, read into memory. With `substitute`, a module Lab imports
 * from one folder is built from the same place in another.
 */
export function buildLabBundle(substitute?: Readonly<{ from: string; to: string }>): LabBundle {
  const outdir = mkdtempSync(join(tmpdir(), "lab-bundle-"));

  try {
    const run = spawnSync(
      process.execPath,
      [
        "--import",
        join(checkout, "stack/textModules.register.ts"),
        join(checkout, "stack/bundle.ts"),
        "platform",
        "Lab",
        outdir,
        ...(substitute === undefined ? [] : [substitute.from, substitute.to]),
      ],
      {
        cwd: checkout,
        env: localStageEnvironment(process.env, checkout, { realtimeStandIn: false }),
        encoding: "utf8",
      },
    );

    if (run.status !== 0) throw new Error(`Lab's build failed:\n${run.stderr.slice(-2_000)}`);
    const entry: unknown = JSON.parse(readFileSync(join(outdir, "entry.json"), "utf8"));

    const compatibility: unknown = JSON.parse(
      readFileSync(join(outdir, "compatibility.json"), "utf8"),
    );

    if (
      typeof entry !== "string" ||
      typeof compatibility !== "object" ||
      compatibility === null ||
      !("date" in compatibility) ||
      typeof compatibility.date !== "string" ||
      !("flags" in compatibility) ||
      !Array.isArray(compatibility.flags)
    )
      throw new Error("Lab's build reported no entry or compatibility");

    // The entry module first, which the runtime runs, then every other module, source maps aside.
    const files = [
      entry,
      ...readdirSync(outdir, { recursive: true, withFileTypes: true }).flatMap((file) => {
        const path = relative(outdir, join(file.parentPath, file.name));

        return file.isFile() && path !== entry && !reports.has(path) && !path.endsWith(".map")
          ? [path]
          : [];
      }),
    ];

    return {
      modules: files.map((file) => moduleOf(outdir, file)),
      compatibilityDate: compatibility.date,
      compatibilityFlags: compatibility.flags.map(String),
    };
  } finally {
    rmSync(outdir, { recursive: true, force: true });
  }
}
