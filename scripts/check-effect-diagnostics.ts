import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "@typescript/typescript6";
import { Schema } from "effect";
import effectRuleSchema from "../node_modules/@effect/tsgo/oxlint-schema.json" with { type: "json" };

// What the Effect-TS lint rules in the lint policy cannot express: that the policy names every
// rule `@effect/tsgo` ships, the clock reads tsgo's `global-date` does not see, and the places
// where Runtime and Lab Worker code crosses between promises and Effect.

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));

const lintConfigurationSchema = Schema.Struct({
  extends: Schema.optional(Schema.Array(Schema.String)),
  rules: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});

/**
 * The lint policy's top-level rules: those of `.oxlintrc.json` and of each configuration it
 * extends, a later one overriding an earlier one, as oxlint reads them. VoiceFlare's
 * `.oxlintrc.json` is the whole policy and extends nothing.
 */
function lintPolicyRules(file: string): Readonly<Record<string, unknown>> {
  const configuration = Schema.decodeUnknownSync(lintConfigurationSchema)(
    JSON.parse(readFileSync(file, "utf8")),
  );

  const rules: Record<string, unknown> = {};

  for (const name of configuration.extends ?? [])
    Object.assign(rules, lintPolicyRules(path.resolve(path.dirname(file), name)));

  return Object.assign(rules, configuration.rules ?? {});
}

/**
 * Why each `@effect/tsgo` rule the lint policy turns off is off. A rule that is off at the top
 * level and on in an override says where it applies.
 */
export const effectRulesOff = {
  "effecttsgo/api-stability-leak":
    "Guards a published library's exports; the repository's exports have no outside consumers.",
  "effecttsgo/async-function":
    "Worker entries, Durable Object methods and browser code are async functions by contract.",
  "effecttsgo/crypto-random-uuid":
    "Workers, browsers, tests and scripts mint identifiers with the platform's crypto.randomUUID.",
  "effecttsgo/crypto-random-uuid-in-effect":
    "Runtime, Lab Worker and stack test harness Effect code mints identifiers with the " +
    "platform's crypto.randomUUID (3 places); moving them to Effect's Random is a separate change.",
  "effecttsgo/deterministic-keys":
    "Service identifiers follow the repository's <area>/<Name> scheme, not the " +
    "file-path scheme this rule derives (17 identifiers).",
  "effecttsgo/effect-try-without-catch":
    "Effect 4 types a failure without catch as UnknownError; the one use discards its failure.",
  "effecttsgo/extends-native-error":
    "On in Runtime and Lab Worker code (override). Elsewhere, one error class in the Lab page's " +
    "Realtime client extends Error for promise code; converting it is a separate change.",
  "effecttsgo/global-console":
    "Worker, browser and script logging outside Effect code is console by design; " +
    "global-console-in-effect covers Effect code.",
  "effecttsgo/global-date":
    "On in Runtime and Lab Worker code (override). Browser, test and script code reads the " +
    "platform clock.",
  "effecttsgo/global-date-in-effect":
    "On in Runtime and Lab Worker code (override). Effect code elsewhere may read the platform " +
    "clock; none does today.",
  "effecttsgo/global-fetch":
    "On in Runtime and Lab Worker code (override). Browser, test and script code calls the " +
    "platform's fetch.",
  "effecttsgo/global-fetch-in-effect":
    "On in Runtime and Lab Worker code (override). The stack test harness's Effect code calls " +
    "the platform's fetch.",
  "effecttsgo/global-json":
    "JSON.parse and JSON.stringify serialize at wire and storage edges, where Effect Schema " +
    "decodes validate what they parse.",
  "effecttsgo/global-json-in-effect":
    "Effect code serializes at wire and storage edges, where Effect Schema decodes validate " +
    "what it parses (13 places).",
  "effecttsgo/global-random":
    "On in Runtime and Lab Worker code (override). Code elsewhere may call Math.random; none " +
    "does today.",
  "effecttsgo/global-timers":
    "On in Runtime and Lab Worker code (override). Browser and test code sets platform timers " +
    "outside Effect code; global-timers-in-effect covers Effect code.",
  "effecttsgo/missing-pipeable-signature":
    "Asks exported functions for data-last overloads, a library convention; the repository's " +
    "functions are called directly.",
  "effecttsgo/new-promise":
    "Worker, browser and test code wraps platform callbacks in promises; Runtime's crossings " +
    "into Effect are checked by effectEdges.",
  "effecttsgo/node-builtin-import":
    "On in Runtime and Lab Worker code (override). Scripts, tests and Node tooling import Node " +
    "built-ins.",
  "effecttsgo/prefer-barrel-import":
    "Reports only packages listed in barrelImportPackages; the repository lists none, and " +
    "choosing one Effect import style is a separate decision.",
  "effecttsgo/prefer-effect-array":
    "The codebase uses native Array methods; the rule would rewrite 1,577 call sites.",
  "effecttsgo/prefer-effect-record":
    "The codebase uses native Object methods; the rule would rewrite 175 call sites.",
  "effecttsgo/prefer-effect-string":
    "The codebase uses native String methods; the rule would rewrite 988 call sites.",
  "effecttsgo/prefer-namespace-import":
    "Reports only packages listed in namespaceImportPackages; the repository lists none, and " +
    "choosing one Effect import style is a separate decision.",
  "effecttsgo/prefer-schema-over-json":
    "Deprecated by @effect/tsgo in favor of global-json and global-json-in-effect.",
  "effecttsgo/prefer-schema-tagged-error":
    "Errors are Data.TaggedError values; Schema.TaggedError adds the encoding only an error " +
    "that crosses a serialization boundary needs, and moving 58 errors is a separate change.",
  "effecttsgo/process-env":
    "On in Runtime and Lab Worker code (override). Scripts, tests and Vite and Playwright " +
    "configuration read process.env.",
  "effecttsgo/schema-sync":
    "Runtime decodes stored rows and timer bodies inside synchronous storage reads and the pure " +
    "core, where no Effect runs.",
  "effecttsgo/strict-boolean-expressions":
    "A type-level style rule over all code that the TypeScript policy does not adopt.",
  "effecttsgo/strict-effect-provide":
    "Tests provide layers to each Effect under test; production provides them at its runtime.",
  "effecttsgo/unnecessary-arrow-block": "Arrow body style is left to oxfmt and the author.",
  "effecttsgo/yield-in-call-argument":
    "Passing yield* straight to a call is the codebase's style in Effect generators (16 places).",
} as const satisfies Readonly<Record<`effecttsgo/${string}`, string>>;

/** The rules `@effect/tsgo` ships, as its oxlint schema lists them. */
export const shippedEffectRules = Object.keys(effectRuleSchema.definitions.DummyRuleMap.properties)
  .filter((rule) => rule.startsWith("effecttsgo/"))
  .toSorted();

/**
 * The policy names a severity for every rule `@effect/tsgo` ships and for no other, and states
 * why each rule it turns off is off.
 */
export function collectEffectRuleCatalogViolations({
  configured = lintPolicyRules(path.join(repositoryRoot, ".oxlintrc.json")),
  shipped = shippedEffectRules,
  reasons = effectRulesOff,
}: {
  configured?: Readonly<Record<string, unknown>>;
  shipped?: readonly string[];
  reasons?: Readonly<Record<string, string>>;
} = {}): string[] {
  if (shipped.length === 0)
    return ["The @effect/tsgo oxlint schema lists no effecttsgo rules; its layout has changed."];
  const named = Object.keys(configured).filter((rule) => rule.startsWith("effecttsgo/"));

  return [
    ...shipped
      .filter((rule) => !named.includes(rule))
      .map((rule) => `${rule} ships with @effect/tsgo, but the lint policy names no severity.`),
    ...named
      .filter((rule) => !shipped.includes(rule))
      .map((rule) => `${rule} is in the lint policy, but @effect/tsgo no longer ships it.`),
    ...named
      .filter((rule) => configured[rule] === "off" && reasons[rule] === undefined)
      .map((rule) => `${rule} is off without a reason in effectRulesOff.`),
    ...Object.keys(reasons)
      .filter((rule) => configured[rule] !== "off")
      .map((rule) => `effectRulesOff gives a reason for ${rule}, which the lint policy keeps on.`),
  ];
}

const relativeTo = (root: string, file: string) =>
  path.relative(root, file).split(path.sep).join("/");

/**
 * Production Worker files: tests, type checks, declarations and test support (`*.testing.ts`
 * helpers and `testing/` folders, as the lint policy's override excludes them) are not.
 */
function productionWorkerFiles(root: string): string[] {
  return readdirSync(path.join(root, "worker"), { recursive: true, encoding: "utf8" })
    .filter(
      (file) =>
        file.endsWith(".ts") &&
        !file.endsWith(".test.ts") &&
        !file.endsWith(".testing.ts") &&
        !file.endsWith(".typecheck.ts") &&
        !file.endsWith(".d.ts") &&
        !file.split(path.sep).includes("testing"),
    )
    .map((file) => path.join(root, "worker", file));
}

// Runtime and Lab Worker code, as the lint policy's override for their Effect rules names it: the
// runtime core, Runtime's own modules and entries, the media session, the providers, and the Lab
// Worker's modules and entries (`worker/runtime-core/**`, `worker/runtime/**`, `worker/runtime*.ts`,
// `worker/media/**`, `worker/providers/**`, `worker/lab/**`, `worker/lab*.ts`). Shared contracts
// and browser code are not part of it.
const runtimeOwner = (relative: string): boolean =>
  /^worker\/(?:(?:runtime-core|runtime|media|providers|lab)\/|(?:runtime|lab)[^/]*\.ts$)/u.test(
    relative,
  );

/**
 * The declaration a node sits in: `Class.member` inside a class, otherwise the outermost
 * function or variable around it.
 */
function enclosingName(node: ts.Node): string {
  let name = "(module)";

  for (let current = node.parent; current !== undefined; current = current.parent) {
    const declared = ts.isConstructorDeclaration(current)
      ? "constructor"
      : (ts.isMethodDeclaration(current) ||
            ts.isPropertyDeclaration(current) ||
            ts.isGetAccessorDeclaration(current) ||
            ts.isSetAccessorDeclaration(current) ||
            ts.isFunctionDeclaration(current) ||
            ts.isVariableDeclaration(current)) &&
          current.name !== undefined &&
          (ts.isIdentifier(current.name) || ts.isPrivateIdentifier(current.name))
        ? current.name.text
        : null;

    if (declared === null) continue;
    name =
      ts.isClassLike(current.parent) && current.parent.name !== undefined
        ? `${current.parent.name.text}.${declared}`
        : declared;
  }

  return name;
}

/** Each node of a file that `matches` describes, with its line and declaration. */
function findings<Match>(file: string, matches: (node: ts.Node) => Match | null) {
  const source = ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );

  const found: Array<Readonly<{ line: number; within: string; match: Match }>> = [];

  const visit = (node: ts.Node) => {
    const match = matches(node);

    if (match !== null)
      found.push({
        line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
        within: enclosingName(node),
        match,
      });
    ts.forEachChild(node, visit);
  };

  visit(source);

  return found;
}

/** A global's name, read bare or through `globalThis`. */
function globalName(expression: ts.Expression): string | null {
  if (ts.isIdentifier(expression)) return expression.text;

  if (
    ts.isPropertyAccessExpression(expression) &&
    ts.isIdentifier(expression.expression) &&
    expression.expression.text === "globalThis"
  )
    return expression.name.text;

  return null;
}

/** `Date.now` or `performance.now`, read bare or through `globalThis`. */
function clockNow(expression: ts.Expression): string | null {
  if (!ts.isPropertyAccessExpression(expression) || expression.name.text !== "now") return null;
  const owner = globalName(expression.expression);

  return owner === "Date" || owner === "performance" ? owner : null;
}

/**
 * A read of the time that tsgo's `global-date` rule does not report: `Date.now` or
 * `performance.now` passed on as a value, a `performance.now()` call and a `Date()` call.
 */
function unseenClockRead(node: ts.Node): string | null {
  if (ts.isPropertyAccessExpression(node)) {
    const owner = clockNow(node);
    const called = ts.isCallExpression(node.parent) && node.parent.expression === node;

    if (owner === null) return null;

    if (!called) return `passes ${owner}.now as a value`;

    return owner === "performance" ? "calls performance.now()" : null;
  }

  return ts.isCallExpression(node) && globalName(node.expression) === "Date"
    ? "calls Date()"
    : null;
}

// Runtime and Lab Worker code reads the time only from Effect's Clock. Lint's `global-date` rules
// refuse `Date.now()` and `new Date()` there; this refuses the reads they do not see.
export function collectRuntimeClockViolations({
  root = repositoryRoot,
  freezes = effectFreezes,
}: { root?: string; freezes?: readonly EffectFreeze[] } = {}): string[] {
  const reads = productionWorkerFiles(root).flatMap((file) => {
    const relative = relativeTo(root, file);

    return runtimeOwner(relative)
      ? findings(file, unseenClockRead).map((read) => ({
          ...read,
          file: relative,
          finding: "clock" as const,
        }))
      : [];
  });

  return ratchet(
    reads,
    ["clock"],
    freezes,
    (read) =>
      `${read.file}:${read.line} (${read.within}) ${read.match}; Runtime and Lab Worker code ` +
      "reads the time from Effect's Clock.",
  );
}

/**
 * The three kinds of crossing between Effect and the code around it that Runtime and Lab Worker
 * code keeps to its edge:
 *
 * - `promise`: a promise becomes Effect (`Effect.promise`, `Effect.tryPromise`);
 * - `launch`: Effect is launched (`runPromise`, `runSync`, `runFork`, `runCallback` and their
 *   `…Exit` and `…With` variants, on `Effect` or on a `ManagedRuntime`);
 * - `escape`: an `…Unsafe` escape hatch, such as `Deferred.doneUnsafe` or a Clock's
 *   `currentTimeMillisUnsafe`.
 */
export type EffectCrossing = "promise" | "launch" | "escape";

/**
 * A listed place where crossings are allowed: a module, or one declaration within it (named as
 * `Class.member` or the outermost function or variable around the crossing), with the kinds of
 * crossing it makes and why that place is an edge. Each listed kind must still occur there.
 */
export type EffectEdge = Readonly<{
  file: string;
  within?: string;
  crossings: readonly EffectCrossing[];
  reason: string;
}>;

/**
 * The places in Runtime and Lab Worker code where a promise may become Effect, Effect may be
 * launched and an escape hatch may be used. Code anywhere else goes through one of them, or is
 * frozen in effectFreezes until its triage; a new crossing elsewhere is rewritten rather than
 * listed.
 */
export const effectEdges: readonly EffectEdge[] = [
  {
    file: "worker/runtime-core/host/hostLayer.ts",
    crossings: ["launch"],
    reason:
      "The host's Durable Object opens it here: the restart of a stored Run runs " +
      "synchronously, so the work it forks goes as far as it can before the first request.",
  },

  {
    file: "worker/runtime-core/host/hostedRun.ts",
    crossings: ["promise", "launch"],
    reason:
      "The Run's native edges: the delivery host's authorization, its callbacks and the " +
      "transcript digest are promises, and the platform's ReadableStream releases the event " +
      "stream's bound.",
  },
  {
    file: "worker/runtime-core/host/diagnosticLog.ts",
    crossings: ["launch"],
    reason:
      "The Run's diagnostic log: records arrive from synchronous calls, so the 2-second wait " +
      "for records no state write carried, and the warning for a failed storage step, are " +
      "launched on the host's runtime.",
  },
  {
    file: "worker/runtime-core/host/executions/realtime.ts",
    crossings: ["launch"],
    reason: "Realtime's side connection: its events re-enter the pass loop from native callbacks.",
  },
  {
    file: "worker/runtime-core/host/executions/geminiLive.ts",
    crossings: ["launch"],
    reason:
      "Gemini Live's two sockets, Gemini's session and the page's media attachment: their " +
      "messages re-enter the pass loop from native callbacks, which read the host's clock.",
  },
  {
    file: "worker/runtime-core/host/executions/cascade.ts",
    crossings: ["launch"],
    reason:
      "Cascade's providers' streams and the page's media attachment: their messages re-enter the " +
      "pass loop from native callbacks, which read the host's clock, and each provider operation " +
      "and pacing tick runs in a fiber of its own on the host's runtime.",
  },
  {
    file: "worker/runtimeWorker.ts",
    within: "validateConnection",
    crossings: ["promise"],
    reason:
      "The check of a connection before any Run: a connection setup decodes and fingerprints " +
      "its input in a promise, since a setup may digest it with the platform's WebCrypto " +
      "(crypto.subtle).",
  },
  {
    file: "worker/runtime-core/host/alarm.ts",
    crossings: ["promise"],
    reason: "The host's alarm: the Durable Object's alarm storage is a promise API.",
  },
  {
    file: "worker/lab/labApi.ts",
    within: "pageAsset",
    crossings: ["promise"],
    reason: "The page's built files: the Workers assets binding's fetch is a promise API.",
  },
  {
    file: "worker/lab/routes/labRuntime.ts",
    within: "forwardMediaAttachment",
    crossings: ["promise"],
    reason:
      "A Run's media WebSocket upgrade: RPC cannot carry a socket, so it is forwarded to " +
      "Runtime over its service binding's fetch, a promise API.",
  },
  {
    file: "worker/lab/persistence/labTranscriptDigest.ts",
    crossings: ["promise"],
    reason:
      "Lab's transcript digests: the platform's WebCrypto digest (crypto.subtle) is a " +
      "promise API, as it is for the Run's own (hostedRun.ts).",
  },
];

/** What a finding of these checks is: an unseen clock read, or one kind of crossing. */
export type EffectFinding = "clock" | EffectCrossing;

/**
 * A finding frozen untouched until its triage: code that broke these checks when their scope
 * grew. Each freeze names a declaration (`Class.member`, or the outermost function or variable
 * around the finding), the kind of finding and exactly how many the declaration makes. A
 * declaration that makes more fails, and so does one that makes fewer: lower the count, and
 * remove the freeze at 0. A new freeze needs the maintainer's review.
 */
export type EffectFreeze = Readonly<{
  file: string;
  within: string;
  finding: EffectFinding;
  count: number;
}>;

/**
 * The frozen findings: none. The Lab Worker's, frozen when these checks' scope grew to its code
 * (#34), were resolved in #51: its code stays in Effect, and its native promises cross at its
 * listed edges.
 */
export const effectFreezes: readonly EffectFreeze[] = [];

type Located = Readonly<{ file: string; line: number; within: string; finding: EffectFinding }>;

/**
 * The findings no freeze of their kinds covers, reported by `report`, and each freeze of those
 * kinds whose count no longer matches what its declaration makes.
 */
function ratchet<Found extends Located>(
  found: readonly Found[],
  kinds: readonly EffectFinding[],
  freezes: readonly EffectFreeze[],
  report: (found: Found) => string,
): string[] {
  const relevant = freezes.filter((freeze) => kinds.includes(freeze.finding));

  const frozenBy = (found: Found) =>
    relevant.find(
      (freeze) =>
        freeze.file === found.file &&
        freeze.within === found.within &&
        freeze.finding === found.finding,
    );

  const violations = found.filter((item) => frozenBy(item) === undefined).map(report);

  for (const freeze of relevant) {
    const made = found.filter((item) => frozenBy(item) === freeze);

    if (made.length > freeze.count)
      violations.push(
        ...made.map(report),
        `${freeze.file} (${freeze.within}) is frozen at ${String(freeze.count)} ` +
          `${freeze.finding} finding(s) but makes ${String(made.length)}; the debt can only shrink.`,
      );
    else if (made.length < freeze.count)
      violations.push(
        `${freeze.file} (${freeze.within}) is frozen at ${String(freeze.count)} ` +
          `${freeze.finding} finding(s) but makes ${String(made.length)}; lower its count in ` +
          "effectFreezes, or remove it at 0.",
      );
  }

  return violations;
}

const launchName = /^run(?:Promise|Sync|Fork|Callback)(?:Exit)?(?:With)?$/u;

/**
 * The names a file's imports give to Effect: `Effect` itself and its aliases (`import { Effect
 * as E } from "effect"`, `import * as E from "effect/Effect"`), and each member imported by name
 * from a module (`import { runPromise } from "effect/Effect"`), with that module's name.
 */
type EffectImports = Readonly<{
  effect: ReadonlySet<string>;
  members: ReadonlyMap<string, Readonly<{ module: string; name: string }>>;
}>;

const importsByFile = new WeakMap<ts.SourceFile, EffectImports>();

function effectImports(source: ts.SourceFile): EffectImports {
  const known = importsByFile.get(source);

  if (known !== undefined) return known;
  const effect = new Set(["Effect"]);
  const members = new Map<string, Readonly<{ module: string; name: string }>>();

  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      continue;
    const from = statement.moduleSpecifier.text;

    if (from !== "effect" && !from.startsWith("effect/")) continue;
    const module = from === "effect" ? null : from.slice("effect/".length);
    const bindings = statement.importClause?.namedBindings;

    if (bindings === undefined) continue;

    if (ts.isNamespaceImport(bindings)) {
      if (module === "Effect") effect.add(bindings.name.text);
      continue;
    }

    for (const element of bindings.elements) {
      const imported = (element.propertyName ?? element.name).text;

      if (module === null && imported === "Effect") effect.add(element.name.text);
      else if (module !== null) members.set(element.name.text, { module, name: imported });
    }
  }

  const imports = { effect, members };
  importsByFile.set(source, imports);

  return imports;
}

/**
 * The member a node reads, with its receiver when that is a name: a property access, an
 * element access by a literal name, a property taken by destructuring (`const { runSync } =
 * Effect`), or a member imported by name from an Effect module, at its import.
 */
function memberRead(node: ts.Node): Readonly<{ name: string; receiver: string | null }> | null {
  const named = (expression: ts.Expression | undefined) =>
    expression !== undefined && ts.isIdentifier(expression) ? expression.text : null;

  if (ts.isPropertyAccessExpression(node))
    return { name: node.name.text, receiver: named(node.expression) };

  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression))
    return { name: node.argumentExpression.text, receiver: named(node.expression) };

  if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
    const property = node.propertyName ?? node.name;

    if (!ts.isIdentifier(property) && !ts.isStringLiteralLike(property)) return null;
    const declaration = node.parent.parent;

    return {
      name: property.text,
      receiver: ts.isVariableDeclaration(declaration) ? named(declaration.initializer) : null,
    };
  }

  if (ts.isImportSpecifier(node)) {
    const member = effectImports(node.getSourceFile()).members.get(node.name.text);

    return member === undefined ? null : { name: member.name, receiver: member.module };
  }

  return null;
}

/**
 * The crossing a node makes, read from the syntax as the other rules here are: a member read,
 * called or passed on as a value, through whatever name the file's imports give it.
 * `Effect.promise` and `Effect.tryPromise` turn a promise into Effect; a `run…` launcher on
 * `Effect`, or on any other receiver such as a `ManagedRuntime`, launches it; any member whose
 * name ends in `Unsafe` is an escape hatch.
 */
function effectCrossing(
  node: ts.Node,
): Readonly<{ crossing: EffectCrossing; text: string }> | null {
  const member = memberRead(node);

  if (member === null) return null;
  const { name, receiver } = member;
  const onEffect = receiver !== null && effectImports(node.getSourceFile()).effect.has(receiver);

  if (onEffect && (name === "promise" || name === "tryPromise"))
    return { crossing: "promise", text: `turns a promise into Effect with Effect.${name}` };

  if (launchName.test(name))
    return {
      crossing: "launch",
      text: `launches Effect with ${onEffect ? "Effect." : "a runtime's "}${name}`,
    };

  if (name.endsWith("Unsafe"))
    return {
      crossing: "escape",
      text: `uses the escape hatch ${receiver === null ? "" : `${receiver}.`}${name}`,
    };

  return null;
}

/**
 * Runtime and Lab Worker code turns promises into Effect, launches Effect and uses `…Unsafe`
 * escape hatches only at its listed edges. Each other crossing fails unless it is frozen, as does
 * an edge that no longer makes a crossing it lists and a freeze whose count no longer matches.
 */
export function collectEffectEdgeViolations({
  root = repositoryRoot,
  edges = effectEdges,
  freezes = effectFreezes,
}: {
  root?: string;
  edges?: readonly EffectEdge[];
  freezes?: readonly EffectFreeze[];
} = {}): string[] {
  const crossings = productionWorkerFiles(root).flatMap((file) => {
    const relative = relativeTo(root, file);

    return runtimeOwner(relative)
      ? findings(file, effectCrossing).map((found) => ({ ...found, file: relative }))
      : [];
  });

  const at = (edge: EffectEdge, found: (typeof crossings)[number]) =>
    edge.file === found.file && (edge.within === undefined || edge.within === found.within);

  const allows = (edge: EffectEdge, found: (typeof crossings)[number]) =>
    at(edge, found) && edge.crossings.includes(found.match.crossing);

  const violations: string[] = [];

  for (const edge of edges)
    for (const crossing of edge.crossings)
      if (!crossings.some((found) => at(edge, found) && found.match.crossing === crossing))
        violations.push(
          `${edge.file}${edge.within === undefined ? "" : ` (${edge.within})`} is listed for ` +
            `${crossing} crossings but makes none; remove it from the list.`,
        );

  const unlisted = crossings
    .filter((found) => !edges.some((edge) => allows(edge, found)))
    .map((found) => ({ ...found, finding: found.match.crossing }));

  return [
    ...violations,
    ...ratchet(
      unlisted,
      ["promise", "launch", "escape"],
      freezes,
      (found) =>
        `${found.file}:${found.line} (${found.within}) ${found.match.text}; Runtime and Lab ` +
        "Worker code crosses between promises and Effect only at a listed edge (effectEdges).",
    ),
  ];
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const refused = [
    ...collectEffectRuleCatalogViolations(),
    ...collectRuntimeClockViolations(),
    ...collectEffectEdgeViolations(),
  ];

  if (refused.length > 0) {
    throw new Error(`Effect code rules:\n${refused.join("\n")}`);
  }

  console.log(
    `Effect checks passed: the lint policy names all ${shippedEffectRules.length} ` +
      "@effect/tsgo rules; Runtime and Lab Worker code reads no unseen clock and crosses into " +
      `Effect only at its listed edges${effectFreezes.length === 0 ? "" : ", apart from its frozen findings"}.`,
  );
}
