import { spawn } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));
const workflowDirectory = join(root, ".github/workflows");

const workflowNames = readdirSync(workflowDirectory).filter((name) => /\.ya?ml$/.test(name));

const temporary: string[] = [];

afterAll(async () => {
  await Promise.all(temporary.map((path) => rm(path, { recursive: true, force: true })));
});

function workflow(name: string): string {
  return readFileSync(join(workflowDirectory, name), "utf8");
}

type Step = Readonly<{ name: string; lines: readonly string[] }>;

/**
 * The steps of `job` in a workflow's text, read by indentation as the workflows are written: jobs
 * two spaces in under `jobs:`, their steps six spaces in.
 */
function stepsOf(text: string, job: string): Step[] {
  const lines = text.split("\n");
  const start = lines.indexOf(`  ${job}:`, lines.indexOf("jobs:"));
  const end = lines.findIndex((line, index) => index > start && /^ {0,2}\S/.test(line));
  const jobLines = start < 0 ? [] : lines.slice(start + 1, end < 0 ? undefined : end);

  const steps: { name: string; lines: string[] }[] = [];
  for (const line of jobLines) {
    const opening = /^ {6}- (?:name: (.*))?/.exec(line);
    const current = steps.at(-1);
    if (opening) {
      steps.push({ name: opening[1] ?? "", lines: [line] });
    } else if (current && (line === "" || line.startsWith("        "))) {
      current.lines.push(line);
    }
  }
  return steps;
}

function stepOf(text: string, job: string, name: string): Step | undefined {
  return stepsOf(text, job).find((step) => step.name === name);
}

/** A step's `run: |` script, as the runner's shell receives it. */
function scriptOf(step: Step | undefined): string {
  const lines = step?.lines ?? [];
  const start = lines.indexOf("        run: |");
  const body: string[] = [];
  for (const line of start < 0 ? [] : lines.slice(start + 1)) {
    if (line !== "" && !line.startsWith("          ")) break;
    body.push(line.slice(10));
  }
  return body.join("\n");
}

type Outcome = Readonly<{ code: number | null; stdout: string; stderr: string }>;

/** Runs `script` as a workflow step's default shell on Linux does, `bash -e`. */
function runStep(script: string, cwd: string, env: Record<string, string>): Promise<Outcome> {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", ["--noprofile", "--norc", "-e", "-c", script], {
      cwd,
      env: { PATH: process.env.PATH ?? "", HOME: tmpdir(), ...env },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30000,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function scratch(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporary.push(directory);
  return directory;
}

const fullSha = "0123456789abcdef0123456789abcdef01234567";

describe("GitHub workflows", () => {
  it("finds the workflows", () => {
    expect(workflowNames).toEqual(
      expect.arrayContaining(["checks.yml", "oracle-deep.yml", "voice.yml"]),
    );
  });

  it.each(workflowNames)("%s pins every action to a full commit, with its version", (name) => {
    const uses = workflow(name)
      .split("\n")
      .filter((line) => /^\s*(?:- )?uses:/.test(line));
    const unpinned = uses.filter(
      (line) => !/^\s*(?:- )?uses: [\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/.test(line),
    );

    expect(uses.length).toBeGreaterThan(0);
    expect(unpinned).toEqual([]);
  });

  it("keeps the paid voice job off any pnpm cache", () => {
    const steps = stepsOf(workflow("voice.yml"), "voice");
    const setupNode = steps.filter((step) =>
      /uses: actions\/setup-node@/.test(step.lines.join("\n")),
    );

    expect(setupNode).toHaveLength(1);
    expect(setupNode[0]?.lines).toContain("          package-manager-cache: false");
    expect(
      steps.flatMap((step) => step.lines).filter((line) => /^\s+cache:|actions\/cache@/.test(line)),
    ).toEqual([]);
  });

  it.each([
    ["checks.yml", "check"],
    ["checks.yml", "lab-smoke"],
    ["oracle-deep.yml", "deep"],
  ])("%s keeps its pnpm cache in job %s", (name, job) => {
    const setupNode = stepOf(workflow(name), job, "Set up Node");

    expect(setupNode?.lines).toContain("          cache: pnpm");
  });

  describe("the voice job's input check", () => {
    const script = scriptOf(stepOf(workflow("voice.yml"), "voice", "Check the inputs"));

    it.each(["abc", fullSha.slice(1), fullSha.toUpperCase(), `${fullSha}0`, `${fullSha}\n`])(
      "refuses sha %j",
      async (sha) => {
        const outcome = await runStep(script, await scratch("voiceflare-voice-"), {
          SHA: sha,
          PR: "",
        });

        expect(outcome.code).toBe(1);
        expect(outcome.stdout).toContain("sha must be a full 40-character commit SHA");
      },
    );

    it.each(["", fullSha])("takes sha %j", async (sha) => {
      const outcome = await runStep(script, await scratch("voiceflare-voice-"), {
        SHA: sha,
        PR: "",
      });

      expect(outcome).toEqual({ code: 0, stdout: "", stderr: "" });
    });
  });

  describe("the voice job's branch check", () => {
    const step = stepOf(workflow("voice.yml"), "voice", "Check the commit is on a branch");
    const script = scriptOf(step);

    /**
     * A repository standing for this one: a commit on a branch, and a commit only a pull request's
     * ref holds, as GitHub keeps a fork's.
     */
    async function origin(): Promise<
      Readonly<{ path: string; onBranch: string; forkOnly: string }>
    > {
      const path = await scratch("voiceflare-origin-");
      const git = (command: string) => runStep(command, path, {});
      const identity = "-c user.name=t -c user.email=t@example.invalid";
      await git(
        "git init -q -b main . && git config uploadpack.allowFilter true && " +
          `git ${identity} commit -q --allow-empty -m base`,
      );
      await git(
        `git checkout -q --detach && git ${identity} commit -q --allow-empty -m fork && ` +
          "git update-ref refs/pull/1/head HEAD && git checkout -q main",
      );
      const onBranch = (await git("git rev-parse main")).stdout.trim();
      const forkOnly = (await git("git rev-parse refs/pull/1/head")).stdout.trim();
      return { path: pathToFileURL(path).href, onBranch, forkOnly };
    }

    async function check(sha: string, originPath: string): Promise<Outcome> {
      const directory = await scratch("voiceflare-reachability-");
      return runStep(script, directory, { SHA: sha, ORIGIN: originPath, RUNNER_TEMP: directory });
    }

    it("runs before the checkout, only when a sha is named", () => {
      const names = stepsOf(workflow("voice.yml"), "voice").map((entry) => entry.name);

      expect(names.indexOf("Check the commit is on a branch")).toBe(names.indexOf("Checkout") - 1);
      expect(step?.lines).toContain("        if: inputs.sha != ''");
    });

    it("takes a commit on a branch", async () => {
      const { path, onBranch } = await origin();
      const outcome = await check(onBranch, path);

      expect(outcome).toEqual({ code: 0, stdout: "", stderr: "" });
    });

    it("refuses a commit only a pull request's ref holds, as a fork's", async () => {
      const { path, forkOnly } = await origin();
      const outcome = await check(forkOnly, path);

      expect(outcome.code).toBe(1);
      expect(outcome.stdout).toContain("sha must be a commit on a branch of this repository");
    });

    it("refuses a commit the repository does not have", async () => {
      const { path } = await origin();
      const outcome = await check(fullSha, path);

      expect(outcome.code).toBe(1);
      expect(outcome.stdout).toContain("sha must be a commit on a branch of this repository");
    });
  });

  describe("the report job", () => {
    const lines = scriptOf(
      stepOf(workflow("voice.yml"), "report", "Post the results on the pull request"),
    ).split("\n");
    // Everything the step runs before it posts: the posting call and what follows are left out,
    // so that no run of this test can reach GitHub.
    const posting = lines.findIndex((line) => line.startsWith("gh api"));
    const beforePosting = lines.slice(0, posting).join("\n");

    async function prepare(sha: string): Promise<Outcome> {
      const directory = await scratch("voiceflare-report-");
      return runStep(beforePosting, directory, {
        PR: "12",
        SHA: sha,
        EXECUTION: "realtime",
        RESULT: "success",
        RUN_URL: "https://example.invalid/run",
        RUNNER_TEMP: directory,
      });
    }

    it("posts through one call, at the end of its step", () => {
      expect(posting).toBeGreaterThan(0);
      expect(lines.filter((line) => /\bgh\b|curl|GH_TOKEN/.test(line))).toEqual([lines[posting]]);
    });

    it.each(["", "abc", fullSha.slice(1), `${fullSha}0`, `$(echo ${fullSha})`])(
      "refuses sha %j before it posts",
      async (sha) => {
        const outcome = await prepare(sha);

        expect(outcome.code).toBe(1);
        expect(outcome.stdout).toContain("sha must be a full 40-character commit SHA");
      },
    );

    it("gets as far as posting with a full sha", async () => {
      const outcome = await prepare(fullSha);

      expect(outcome).toEqual({ code: 0, stdout: "", stderr: "" });
    });
  });

  describe("the check that refuses tracked personal agent config", () => {
    const script = scriptOf(
      stepOf(workflow("checks.yml"), "check", "Reject tracked personal agent config"),
    );

    /** A new repository that tracks `path` and a README, or an error if git cannot make it. */
    async function repositoryTracking(path: string): Promise<string> {
      const directory = await scratch("voiceflare-agent-config-");
      await mkdir(dirname(join(directory, path)), { recursive: true });
      await writeFile(join(directory, path), "{}\n");
      await writeFile(join(directory, "README.md"), "kept\n");
      const setup = await runStep(
        `git init -q . && git add -f -- README.md '${path}'`,
        directory,
        {},
      );
      if (setup.code !== 0) throw new Error(`git could not track ${path}: ${setup.stderr}`);
      return directory;
    }

    it.each([
      ".agents/skills/a.md",
      ".claude/settings.json",
      ".codex/config.toml",
      "docs/.claude/settings.json",
      "worker/lab/.agents/notes.md",
      "src/.codex/config.toml",
      "tools/.claude",
      "notes/me.local.md",
    ])("refuses a tracked %s", async (path) => {
      const outcome = await runStep(script, await repositoryTracking(path), {});

      expect(outcome.code).toBe(1);
      expect(outcome.stderr.split("\n")).toContain(path);
    });

    it("passes on a folder whose name only starts like one", async () => {
      const outcome = await runStep(
        script,
        await repositoryTracking("docs/.claudette/notes.md"),
        {},
      );

      expect(outcome).toEqual({ code: 0, stdout: "", stderr: "" });
    });

    it("passes on this repository", async () => {
      const outcome = await runStep(script, root, {});

      expect(outcome).toEqual({ code: 0, stdout: "", stderr: "" });
    });
  });
});
