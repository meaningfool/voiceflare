import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Schema } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));

type Freeze = Readonly<{ rule: string; file: string; hits: number }>;

/**
 * The lint policy's frozen exceptions: code that broke a rule when the rule became an error, kept
 * as it is until its triage (#38) and allowed only in its own file by an override of
 * `.oxlintrc.json` that lists that file alone. Each lists how many times its file breaks the rule,
 * counted with the rule as the policy turns it on elsewhere. A frozen file that breaks the rule
 * more often fails, and so does one that breaks it less often: lower its count, or remove its
 * override and its entry here at 0.
 */
const frozen: readonly Freeze[] = [
  { rule: "no-unused-vars", file: "worker/lab/labDeliveries.ts", hits: 1 },
  // Tests that replace what they depend on, through module mocks, `vi.fn` implementations,
  // stubbed globals or fake responses (@interfere/landmines).
  { rule: "landmines/no-test-doubles", file: "src/apps/lab/InterviewLab.test.ts", hits: 24 },
  { rule: "landmines/no-test-doubles", file: "src/apps/lab/data/labRunStore.test.ts", hits: 15 },
  { rule: "landmines/no-test-doubles", file: "src/apps/lab/labPrompts.test.ts", hits: 5 },
  {
    rule: "landmines/no-test-doubles",
    file: "src/apps/lab/realtimeClient/openAiLabRealtimeClient.test.ts",
    hits: 33,
  },
  {
    rule: "landmines/no-test-doubles",
    file: "src/apps/lab/realtimeClient/realtimeSignaling.test.ts",
    hits: 10,
  },
  { rule: "landmines/no-test-doubles", file: "src/browser/conversationSession.test.ts", hits: 9 },
  { rule: "landmines/no-test-doubles", file: "worker/lab/persistence/labD1.test.ts", hits: 1 },
  { rule: "landmines/no-test-doubles", file: "worker/labRealtime.test.ts", hits: 10 },
  {
    rule: "landmines/no-test-doubles",
    file: "worker/providers/openaiRealtime/openaiRealtimeDriver.test.ts",
    hits: 4,
  },
  {
    rule: "landmines/no-test-doubles",
    file: "worker/runtime/runtimeHostDelivery.test.ts",
    hits: 8,
  },
  { rule: "landmines/no-test-doubles", file: "worker/runtimeSelections.test.ts", hits: 5 },
  { rule: "landmines/no-test-doubles", file: "worker/shared/secretsStore.test.ts", hits: 2 },
  // Tests whose body shows no assertion: these assert only through helpers (Vitest).
  {
    rule: "vitest/expect-expect",
    file: "worker/runtime-core/executions/realtime/ending.test.ts",
    hits: 3,
  },
  {
    rule: "vitest/expect-expect",
    file: "worker/runtime-core/run/realtimeScenarios.test.ts",
    hits: 1,
  },
  { rule: "vitest/expect-expect", file: "worker/runtimeTranscriptIdentity.test.ts", hits: 1 },
  // Async assertions that are not awaited (Vitest).
  {
    rule: "vitest/valid-expect",
    file: "src/apps/lab/realtimeClient/openAiLabRealtimeClient.test.ts",
    hits: 2,
  },
  { rule: "vitest/valid-expect", file: "src/browser/conversationSession.test.ts", hits: 2 },
  // Code bundled from esbuild's `stdin.contents`, which no checker reads (tools/oxlint/test-policy/).
  {
    rule: "test-policy/no-inline-bundle-source",
    file: "worker/providers/openaiRealtime/openaiRealtimeDriver.platform.test.ts",
    hits: 2,
  },
  {
    rule: "test-policy/no-inline-bundle-source",
    file: "worker/runtime-core/host/host.platform.test.ts",
    hits: 1,
  },
  {
    rule: "test-policy/no-inline-bundle-source",
    file: "worker/runtime-core/host/receivers.platform.test.ts",
    hits: 1,
  },
  {
    rule: "test-policy/no-inline-bundle-source",
    file: "worker/runtime/applicationCallbacks.platform.test.ts",
    hits: 1,
  },
  // Hand-made objects cast to a Durable Object's state or a D1 binding.
  {
    rule: "test-policy/no-platform-binding-cast",
    file: "worker/lab/testing/labDatabase.ts",
    hits: 1,
  },
  {
    rule: "test-policy/no-platform-binding-cast",
    file: "worker/runtime-core/host/realtimeHost.test.ts",
    hits: 1,
  },
  // Negative assertions that pass on a missing value.
  {
    rule: "test-policy/no-weak-negative-assertion",
    file: "src/apps/lab/InterviewLab.test.ts",
    hits: 4,
  },
  {
    rule: "test-policy/no-weak-negative-assertion",
    file: "stack/system.harness.test.ts",
    hits: 1,
  },
  { rule: "test-policy/no-weak-negative-assertion", file: "tests/voice/checks.test.ts", hits: 8 },
  {
    rule: "test-policy/no-weak-negative-assertion",
    file: "worker/providers/openaiRealtime/openaiRealtimeDriver.test.ts",
    hits: 1,
  },
  // A module-relative file URL's `pathname` used as a file path.
  { rule: "test-policy/no-url-pathname-path", file: "stack/lab.ts", hits: 1 },
  { rule: "test-policy/no-url-pathname-path", file: "stack/vitest.config.ts", hits: 1 },
  { rule: "test-policy/no-url-pathname-path", file: "tests/voice/lab.ts", hits: 1 },
];

/**
 * The quarantined imports of test code: `node:assert` (`paths`), and Runtime's former routes with
 * the test bindings that speak them (`patterns`), both banned by one `no-restricted-imports`
 * override of test code. The modules that imported them when the bans came keep them: one override
 * lifts each ban for its frozen modules and keeps the other. Each lists how many of its imports
 * the ban it is frozen for reaches.
 */
const quarantined: Readonly<Record<"paths" | "patterns", readonly Freeze[]>> = {
  paths: [
    "worker/runtime-core/designs/designs.test.ts",
    "worker/runtime-core/executions/realtime/driverMessages.test.ts",
    "worker/runtime-core/executions/realtime/ending.test.ts",
    "worker/runtime-core/executions/realtime/outcomes.test.ts",
    "worker/runtime-core/executions/realtime/providerCut.test.ts",
    "worker/runtime-core/executions/realtime/realtime.test.ts",
    "worker/runtime-core/executions/realtime/usage.test.ts",
    "worker/runtime-core/host/completeness.test.ts",
    "worker/runtime-core/lifecycle/ending.test.ts",
    "worker/runtime-core/lifecycle/lifecycle.test.ts",
    "worker/runtime-core/lifecycle/precedence.test.ts",
    "worker/runtime-core/record/record.test.ts",
    "worker/runtime-core/record/usage.test.ts",
    "worker/runtime-core/run/claims.testing.ts",
    "worker/runtime-core/run/closing.test.ts",
    "worker/runtime-core/run/faults.test.ts",
    "worker/runtime-core/run/pass.test.ts",
    "worker/runtime-core/run/realtimeScenarios.test.ts",
    "worker/runtime-core/run/restart.test.ts",
  ].map((file) => ({ rule: "no-restricted-imports", file, hits: 1 })),
  patterns: [
    { rule: "no-restricted-imports", file: "worker/lab/persistence/labStartup.test.ts", hits: 1 },
    { rule: "no-restricted-imports", file: "worker/lab/testing/labWorker.ts", hits: 1 },
    { rule: "no-restricted-imports", file: "worker/labRealtime.test.ts", hits: 1 },
    { rule: "no-restricted-imports", file: "worker/localStageSecrets.test.ts", hits: 1 },
    { rule: "no-restricted-imports", file: "worker/runtime/testing/labRuntimeBinding.ts", hits: 1 },
    { rule: "no-restricted-imports", file: "worker/runtime/testing/localRuntime.ts", hits: 1 },
    {
      rule: "no-restricted-imports",
      file: "worker/runtime/testing/localRuntimeEntrypoint.ts",
      hits: 2,
    },
    {
      rule: "no-restricted-imports",
      file: "worker/runtime/testing/runtimeWorkerBinding.ts",
      hits: 1,
    },
    { rule: "no-restricted-imports", file: "worker/runtimeSelections.test.ts", hits: 1 },
  ],
};

const lintConfiguration = Schema.Struct({
  rules: Schema.Record(Schema.String, Schema.Json),
  overrides: Schema.Array(
    Schema.Struct({
      files: Schema.Array(Schema.String),
      rules: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
    }),
  ),
  jsPlugins: Schema.Array(Schema.Struct({ name: Schema.String, specifier: Schema.String })),
});

const policy = Schema.decodeSync(Schema.fromJsonString(lintConfiguration))(
  readFileSync(join(root, ".oxlintrc.json"), "utf8"),
);

const restrictedImports = Schema.Tuple([
  Schema.Literal("error"),
  Schema.Struct({
    paths: Schema.optional(Schema.Array(Schema.Json)),
    patterns: Schema.optional(Schema.Array(Schema.Json)),
  }),
]);

/** Each override's `no-restricted-imports` options, where it sets them. */
const importBans = policy.overrides.flatMap(({ files, rules }) => {
  const setting = rules?.["no-restricted-imports"];
  if (setting === undefined) return [];
  const [, options] = Schema.decodeUnknownSync(restrictedImports)(setting);
  return [{ files, ...options }];
});

/** The quarantine's override: the one that bans both `node:assert` and the retired routes. */
const [quarantine, ...otherQuarantines] = importBans.filter(
  ({ paths, patterns }) =>
    paths !== undefined &&
    patterns !== undefined &&
    JSON.stringify(paths).includes('"node:assert"') &&
    JSON.stringify(patterns).includes("runtimeRoutes"),
);

/** The setting that turns `rule` on outside its frozen files. */
function enablingSetting(rule: string): Schema.Json {
  const files = new Set(frozen.filter((entry) => entry.rule === rule).map(({ file }) => file));

  const settings = [
    policy.rules[rule],
    ...policy.overrides
      .filter((override) => !(override.files.length === 1 && files.has(override.files[0] ?? "")))
      .map((override) => override.rules?.[rule]),
  ].filter((setting) => setting !== undefined);

  const distinct = new Set(settings.map((setting) => JSON.stringify(setting)));
  const [setting] = settings;

  if (distinct.size !== 1 || setting === undefined)
    throw new Error(`${rule} is not turned on in exactly one way`);
  return setting;
}

/** Oxlint's label for `rule` in its diagnostics, such as `landmines(no-test-doubles)`. */
function label(rule: string): string {
  const [plugin, name] = rule.includes("/") ? rule.split("/") : ["eslint", rule];
  return `${plugin}(${name})`;
}

/** The policy's JS plugins, at paths that resolve outside the checkout. */
const jsPlugins = policy.jsPlugins.map(({ name, specifier }) => ({
  name,
  specifier: specifier.startsWith(".")
    ? join(root, specifier)
    : fileURLToPath(import.meta.resolve(specifier)),
}));

const temporary: string[] = [];

afterAll(async () => {
  await Promise.all(temporary.map((path) => rm(path, { recursive: true, force: true })));
});

/** How many diagnostics `rule`, set as `setting` alone, reports in each of `files`. */
async function hitsOf(
  rule: string,
  setting: Schema.Json,
  files: readonly string[],
): Promise<ReadonlyMap<string, number>> {
  const directory = await mkdtemp(join(tmpdir(), "voiceflare-lint-freeze-"));
  temporary.push(directory);
  const configuration = join(directory, "oxlintrc.json");

  await writeFile(
    configuration,
    JSON.stringify({
      plugins: rule.startsWith("vitest/") ? ["vitest"] : [],
      jsPlugins,
      rules: { [rule]: setting },
    }),
  );

  const output = await new Promise<string>((resolve, reject) => {
    const child = spawn(
      join(root, "node_modules/.bin/oxlint"),
      ["--format=unix", `--config=${configuration}`, ...files],
      { cwd: root, stdio: ["ignore", "pipe", "pipe"], timeout: 60000 },
    );

    let text = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (text += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (text += chunk));
    child.on("error", reject);
    child.on("close", () => resolve(text));
  });

  const hits = new Map(files.map((file) => [file, 0]));

  for (const line of output.split("\n")) {
    if (!line.endsWith(`/${label(rule)}]`)) continue;
    const file = line.slice(0, line.indexOf(":"));
    hits.set(file, (hits.get(file) ?? 0) + 1);
  }

  return hits;
}

let counted = new Map<string, ReadonlyMap<string, number>>();

beforeAll(async () => {
  const rules = [...new Set(frozen.map(({ rule }) => rule))];

  const runs = [
    ...rules.map((rule) => ({
      key: rule,
      rule,
      setting: enablingSetting(rule),
      files: frozen.filter((entry) => entry.rule === rule).map(({ file }) => file),
    })),
    ...(["paths", "patterns"] as const).map((ban) => ({
      key: ban,
      rule: "no-restricted-imports",
      setting: ["error", { [ban]: quarantine?.[ban] ?? [] }],
      files: quarantined[ban].map(({ file }) => file),
    })),
  ];

  counted = new Map(
    await Promise.all(
      runs.map(
        async ({ key, rule, setting, files }) => [key, await hitsOf(rule, setting, files)] as const,
      ),
    ),
  );
}, 120000);

describe("the lint policy's frozen exceptions", () => {
  it("each freeze one file in an override of its own, and the rule is an error elsewhere", () => {
    const freezes = policy.overrides.flatMap(({ files, rules }) =>
      Object.keys(rules ?? {})
        .filter(
          (rule) =>
            files.length === 1 &&
            frozen.some((entry) => entry.rule === rule && entry.file === files[0]),
        )
        .map((rule) => `${rule} ${files[0]}`),
    );

    expect(freezes.toSorted()).toEqual(
      frozen.map(({ rule, file }) => `${rule} ${file}`).toSorted(),
    );

    for (const rule of new Set(frozen.map((entry) => entry.rule))) {
      const setting = enablingSetting(rule);
      const severity: unknown = Array.isArray(setting) ? setting[0] : setting;
      expect(severity).toBe("error");
    }
  });

  it.each(frozen)("$file still breaks $rule exactly $hits time(s)", ({ rule, file, hits }) => {
    expect(counted.get(rule)?.get(file)).toBe(hits);
  });
});

describe("the quarantined imports of test code", () => {
  /** The modules whose override lifts `ban` and keeps the quarantine's other ban. */
  const lifted = (ban: "paths" | "patterns") => {
    const kept = ban === "paths" ? "patterns" : "paths";

    return importBans
      .filter(
        (options) =>
          options[ban] === undefined &&
          JSON.stringify(options[kept]) === JSON.stringify(quarantine?.[kept]),
      )
      .flatMap(({ files }) => files)
      .toSorted();
  };

  it("are banned by one override of test code, and lifted only for their frozen modules", () => {
    expect(quarantine).toBeDefined();
    expect(otherQuarantines).toEqual([]);
    expect(lifted("paths")).toEqual(quarantined.paths.map(({ file }) => file).toSorted());
    expect(lifted("patterns")).toEqual(quarantined.patterns.map(({ file }) => file).toSorted());
  });

  it.each(quarantined.paths)(
    "$file still imports node:assert exactly $hits time(s)",
    ({ file, hits }) => {
      expect(counted.get("paths")?.get(file)).toBe(hits);
    },
  );

  it.each(quarantined.patterns)(
    "$file still imports Runtime's former routes or their bindings exactly $hits time(s)",
    ({ file, hits }) => {
      expect(counted.get("patterns")?.get(file)).toBe(hits);
    },
  );
});

describe("the lint policy's per-file allowances", () => {
  const allowance = Schema.Struct({ allow: Schema.Record(Schema.String, Schema.Finite) });

  /** Every file an `allow` count of the policy names. */
  const allowed = [
    ...Object.values(policy.rules),
    ...policy.overrides.flatMap(({ rules }) => Object.values(rules ?? {})),
  ].flatMap((setting) => {
    const options: unknown = Array.isArray(setting) ? setting[1] : undefined;
    return Schema.is(allowance)(options) ? Object.keys(options.allow) : [];
  });

  it("name files that exist", () => {
    expect(allowed.length).toBeGreaterThan(0);
    expect(allowed.filter((file) => isAbsolute(file) || !existsSync(join(root, file)))).toEqual([]);
  });
});
