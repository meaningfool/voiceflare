# Verification

What checks voiceflare has, what each one covers, and when it runs. Setting up and running the
stack on your machine is in [local development](local-dev.md).

| Check            | Command               | Provider key     | Cost | On GitHub                             |
| ---------------- | --------------------- | ---------------- | ---- | ------------------------------------- |
| Keyless checks   | `pnpm check`          | none             | free | every pull request into `main`        |
| Lab smoke test   | `pnpm test:lab-smoke` | none             | free | every pull request into `main`        |
| Live voice suite | `pnpm test:voice`     | `OPENAI_API_KEY` | paid | started by hand, on a reviewed commit |

## `pnpm check`

`pnpm check` needs no provider key and no Cloudflare account. It runs these steps in order and
stops at the first failure:

1. `pnpm lint`: oxfmt checks the formatting (files listed in `.formatignore` excepted), then oxlint
   runs with `.oxlintrc.json`, through `effect-tsgo` so that Effect's rules run too.
2. `pnpm architecture:check` (`tooling/check-typescript-foundation.ts`): no hand-written
   JavaScript, no type-checker evasion (explicit `any`, non-null and double assertions, definite
   assignments, suppressions), and Runtime and Lab on the same compatibility settings, which their
   shared `worker/generated/runtime.d.ts` needs. It also checks the configuration's paths:
   - every path a TypeScript project (`tsconfig*.json`) names without a wildcard, and every file
     the checks list (`expectErrorContractPaths` and the Effect check's `effectEdges`), exists;
   - the projects of what ships, `tsconfig.browser.json`, `worker/tsconfig.runtime.json` and
     `worker/tsconfig.lab.json`, resolve no test code, neither as a file they include nor as one
     those files import. Test code is test and spec files, `*.testing.*` helpers, `testing/`
     folders and the test folders, such as `src/test/` and `tests/`. Runtime's project is the one
     exception: it holds the build-gated Realtime stand-in (described under `pnpm test:stack`
     below) and the test driver it builds on.
3. `pnpm effect:check` (`scripts/check-effect-diagnostics.ts`): the lint policy names every rule
   `@effect/tsgo` ships and says why each one it turns off is off; Runtime code reads the time only
   from Effect's Clock and crosses between promises and Effect only at its listed edges.
4. `pnpm knip:check` (`tooling/check-knip.ts`): [Knip](https://knip.dev), configured in
   `knip.jsonc`, looks for unused files, exports, types and dependencies twice: on the whole
   repository, and with `--production` on what ships alone (Runtime's and Lab's Workers, the Lab
   page, the stack, `pnpm dev` and `pnpm keys`). An export used only within its own module counts
   as unused. Its findings must be exactly those frozen in `tooling/knip-baseline.json`, each by
   category, Knip's issue type, file and symbol. The categories are `unused` (nothing uses it),
   `usedOnlyInOwnFile` (an export only its own module uses) and `usedOnlyByTests` (unused in what
   ships, used only by tests, their helpers or tooling). A new finding fails, and so does a frozen
   one that no longer holds, which then leaves the baseline. Nothing may hide a finding instead:
   `knip.jsonc` sets only the entries, the project files, the plugins and the dependencies that
   only a tool runs, and no source carries a JSDoc tag Knip skips exports for (`@public`, `@beta`,
   `@alias`, `@internal`). `node tooling/check-knip.ts --print` prints the current findings in the
   baseline's form.
5. `pnpm worker:types:check`: `worker/generated/runtime.d.ts` is up to date
   ([how to regenerate it](../../worker/generated/README.md)).
6. `pnpm typecheck`: `tsc -b`.
7. `pnpm build`: the Lab page.
8. `pnpm test:run`: the unit and platform suites (Vitest), including the live voice suite's
   keyless self-tests of its judgments and report.
9. `pnpm test:stack`: the stack's harness tests (`stack/*.harness.test.ts`), one file at a time.
   Each starts Runtime and the Lab locally with Alchemy on a stage of its own, with Runtime built
   on a stand-in for OpenAI Realtime, and checks Lab-to-Runtime health, the prompt library, a
   Realtime Run going Start, Live and Stop with its result delivered to Lab, a refused Start
   recorded as `failed_to_start`, Lab's startup deadline ending a Run through its required stop,
   and a restart's recovery as `runtime_failed`, delivered to Lab.

   The stand-in sits at OpenAI's edge alone (`worker/providers/openaiRealtime/testing/standInDriver.ts`):
   it accepts a valid offer without a key and answers it with a stub, opens an in-memory side
   connection that acknowledges what Runtime sends, and answers the hang-up. For the offer the
   startup deadline's test sends, it opens that side connection 7.5 s before Runtime would stop
   waiting for it, so Lab's deadline passes well before Runtime's own. Everything above it,
   from the engine to Lab, runs as in a real Run. Only the harness selects it, through the build
   constant `LOCAL_REALTIME_STAND_IN` (`stack/harness.setup.ts`); `pnpm dev`, the Lab smoke test
   and the live voice suite never do.

Besides the TypeScript and Effect rules, the lint policy holds:

- the boundary rules (`tools/oxlint/boundary-aware/`): raw data, such as a request, a provider's
  message or a stored row, becomes a typed value once, through an Effect Schema decode;
- a fence around the runtime core in `worker/runtime-core/`: outside `host/` and the execution
  drivers (`executions/<execution>/driver*.ts`), a module reads no clock, timer, random source or
  I/O global and keeps no module-level `let` or `var` (`tools/oxlint/runtime-core/`). This
  enforces invariant 2 of the [runtime invariants](../invariants.md);
- the core's import rules, one `no-restricted-imports` override per folder:
  - a design imports only `designs/api/`, and only `catalog.ts` imports individual designs;
  - `lifecycle/` and `record/` import nothing from `executions/` or `designs/`;
  - an execution imports only its contract (`executions/contract/`), and only its driver reaches
    the provider connections;
  - outside `host/` and the drivers, the core imports no package but `effect`, neither `host/` nor
    a driver, and from outside the folder only types from `worker/shared/` and the lifecycle
    numbers (`worker/shared/contracts/runtimeLifecyclePolicy.ts`); `host/` and the drivers may
    also import the provider connections and Runtime's delivery code;
  - outside the folder, only tests and Runtime's entry files (`worker/runtime.ts`,
    `worker/runtime.*.ts`, `worker/runtimeWorker.ts`, `worker/runtimeHost.ts`) import it, and
    the entry files import only its `host/`;
- no module imports test code (`*.test.*` files, `*.testing.*` helpers, `*.typecheck.ts`
  contracts, `testing/` folders and the test folders, such as `src/test/`), except test code
  itself and the stack harness's own modules (`stack/harness*.ts`). The one exception is the
  build-gated Realtime stand-in, which `worker/runtimeLocalConfiguration.ts` alone imports.

  `scripts/runtime-core-lint.test.ts` lints fixture modules with the real policy to show which
  imports pass and which fail;

- `no-unused-vars` as an error. Code that broke it when it became one is frozen, until its
  triage, in an override of its own file. `scripts/lint-freezes.test.ts` lists each frozen file
  and fails when the file breaks the rule more often, or no longer breaks it, so that its override
  is removed.

`pnpm install` sets up a git pre-commit hook (husky and lint-staged) that formats and lints the
staged files. Do not bypass it.

## Lab smoke test

`pnpm test:lab-smoke` runs the Lab in Chromium with Playwright. It builds the Lab page, starts
Runtime and the Lab on a stage of their own as `pnpm dev` runs them, with no stand-in and no
provider key, and checks that:

- the Lab page boots and reads Runtime's catalog through the Lab;
- the catalog lists only the one combination, Provider-led · Realtime, disabled as
  `(missing OPENAI_API_KEY)`;
- the page shows the provider-led setup form, its farewell optional and blank;
- the page blocks Start.

It runs no interview: the stack tests run a Realtime Run end to end on the stand-in, and the live
voice suite on OpenAI. It reaches no provider and no Cloudflare account. Install the browser once with
`pnpm exec playwright install chromium`. Arguments go to Playwright, such as `--trace off`.

## Checks on GitHub

The Checks workflow (`.github/workflows/checks.yml`) runs on every pull request into `main`, drafts
included, with two jobs in parallel on Node 24. Neither gets a secret.

- **pnpm check.** It first rejects tracked personal agent config: the job fails if git tracks any
  file under `.agents/`, `.claude/` or `.codex/`, or any `*.local.md` file. Then it runs
  `pnpm check`.
- **Lab smoke test.** It installs Chromium and runs `pnpm test:lab-smoke`.

## Live voice suite

`pnpm test:voice` runs real interviews on OpenAI Realtime through the Lab page and Runtime, in the
Chromium of [@meaningfool/browser-audio-testkit](https://github.com/meaningfool/browser-audio-testkit),
which plays recorded answers into the page's microphone and measures what the page sends and
plays. **It is paid**: every test is a Realtime call on the key's account.

It needs `OPENAI_API_KEY`, from the environment or else from `.dev.vars`, and outbound UDP for
WebRTC. Only the stack gets the key; Playwright and the browser run without it. Cloud sessions
without outbound UDP, such as Claude Code's cloud containers, cannot run Realtime locally: use the
Voice workflow there.

The runner builds the Lab page and runs the stack twice, one stage after the other: an ordinary
Runtime for the normal finishes, which need the model's `finish`, then a Runtime built
with the voice Gate's no-tools option, so that no model decision ends the other scenarios. Eight
tests cover four scenarios, each on Provider-led · Realtime:

1. Normal finish after one answer: without a farewell, then with one, which is spoken word for
   word.
2. The participant presses End in the middle of a long answer: the microphone goes off with the
   click, no interviewer audio plays after it, and the words said before End are kept.
3. A one-minute time limit is reached while the interviewer reads a long passage: its words
   finish, then the farewell plays when the run sets one, and nothing does when it sets none.
4. The participant answers over the interviewer. With interruption `allowed`, the answer cuts the
   interviewer and counts. With `not_allowed`, the page switches its microphone off while the
   interviewer speaks: the answer never reaches the call (OpenAI hears no speech, and the
   transcript holds none), and the interviewer's reply plays in full, its audio uninterrupted and
   its turn not cut. Still with `not_allowed`, the test then makes the microphone leak past the
   switch-off: the answer reaches the call (OpenAI hears it) and counts as no turn, the transcript
   keeping its words marked ignored. If OpenAI cleared or truncated the interviewer's audio on
   hearing it, as Realtime WebRTC does even with `interrupt_response` off, the transcript marks
   the interviewer's reply cut; if it did not, the reply plays through, not cut
   ([#10](https://github.com/meaningfool/voiceflare/issues/10)).

Every Run must also settle cleanly: the Lab stores it as ended for the expected reason, Runtime's
result is completed with a complete transcript, and Runtime's completion carries no warning. The
interviewer's instructions are the suite's own (`tests/voice/prompts.ts`); the recorded answers
(`tests/voice/audio/`) are synthetic speech.

Arguments go to Playwright, as in `pnpm test:voice --grep @stop-mid-speech`. The run writes
`test-results/voice/report.md`, each scenario's result and finding, and keeps each test's
`evidence.json` and the page's recorded audio. It removes the key from every text file it writes.
`pnpm check` and the Checks workflow run the suite's judgments and report without a key, never
the suite itself.

### The Voice workflow

The Voice workflow (`.github/workflows/voice.yml`) runs `pnpm test:voice` with the repository's
`OPENAI_API_KEY`. It has no `pull_request` trigger, so a pull request can neither start a paid run
nor read the key. A maintainer starts it by hand (`workflow_dispatch`) on a reviewed branch, or
names a reviewed commit. Its inputs:

- `sha`: the full 40-character SHA of the reviewed commit to test; empty tests the branch the run
  starts on.
- `pr`: a pull request number; the run posts its result, commit, run link and report table on that
  pull request.
- `known_gaps`: also run the known gaps' tests (off by default).

Only the suite's step sees the key. The job that posts on the pull request checks nothing out,
never sees the key, and refuses to post anything key-shaped. Runs go one at a time. Each keeps its
evidence as the `voice-evidence` artifact for 14 days.

Run it for a change that can affect a live call, such as Runtime's behavior or the Lab page's audio
and Realtime client, once the change is reviewed, and only with the maintainer's approval.

### Known gaps

A known gap's test, tagged `@known-gap`, fails until its issue is fixed, so the default run leaves
it out and the report lists it apart, outside its count. `VOICE_KNOWN_GAPS=1` adds it to the run,
and so does the workflow's `known_gaps` input. To run the known gaps alone:
`VOICE_KNOWN_GAPS=1 pnpm test:voice --grep @known-gap`.

There is none today. The last one,
[#10](https://github.com/meaningfool/voiceflare/issues/10)'s leaked-speech test, "4. Interruption
not allowed ignores leaked speech", is in the default run since #10's fix, so the default run has
all eight tests.
