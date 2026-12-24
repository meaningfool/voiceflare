# Testing policy

How agents and maintainers respond when a test rule, a ratchet or an oracle fires, and which
check is responsible for what. What each check covers is in [verification](verification.md); the
rules every Run keeps are the [runtime invariants](../invariants.md).

## The core rule: diagnose the production code first

When a test rule or a ratchet fires, or a review finds one of the smells below, treat it first as a
finding about the production code's design and testability, not as a test to patch or a rule to
get around. The smells:

- mocks and test doubles, stubbed globals and patched prototypes
  (`landmines/no-test-doubles`), and casts to a platform binding
  (`test-policy/no-platform-binding-cast`);
- fixed sleeps and polling (`landmines/no-fixed-sleep`, `landmines/no-unsignaled-poll`), and
  retries or raised timeouts (`landmines/no-flake-masking`, `test-policy/no-test-retries`);
- state shared between tests: module-level singletons, globals overwritten and not restored.
  `pnpm check` runs the unit and platform suites in a random order, which brings such a test
  down;
- exports that only tests use, or that nothing uses (`pnpm knip:check`);
- hidden UI mirrors: markup that exists only so that a test can read or drive it. Tests drive the
  controls a participant uses, as the Playwright tests do, never a copy of them;
- assertions that pass whatever happens (`test-policy/no-weak-negative-assertion`).

Each of these usually means the code under test has no seam a test can use: it reads a clock or a
global, owns its I/O, keeps module state, or hides what it decided. Before you change the test:

1. Name the production module and the missing seam: what the test needs to provide, observe or
   control, and why it cannot.
2. Prefer changing the production code so the seam exists: inject the dependency, return the
   decision as data, take the clock from Effect's `Clock`, give the module a teardown. The runtime
   core already works this way (invariant 2): its tests drive it through the simulated host with
   no mock.
3. Only when the seam is right and the test is still wrong, fix the test.

Never silence a finding instead: no `oxlint-disable`, no `@ts-expect-error` outside a
`*.typecheck.ts` contract, no JSDoc tag that hides an export from Knip, no new override, no
raised ceiling, no retry and no longer timeout. If the fix is out of scope, leave the finding
failing and say so in the pull request, or record it for the next checkpoint; do not freeze it
yourself.

## Real seams over mocks and shims

- Drive code through the interface it really has: Runtime through its typed RPC methods, the
  runtime core through the simulated host (`worker/runtime-core/run/simulation.testing.ts`), the
  Workers through workerd in the platform tests and through Alchemy in the stack tests.
- A fake stands in for the outside world at its edge only, as the fake OpenAI
  (`worker/runtime-core/run/realtime.testing.ts`) and the Realtime stand-in do. It answers as the
  provider would, and the code above it runs as in a real Run.
- Do not add a module that translates a retired interface into the current one for tests.
  Runtime's former HTTP routes and their bindings were the last ones: they are deleted
  ([#50](https://github.com/meaningfool/voiceflare/issues/50)), and importing them stays banned.
- Assert with Vitest's `expect`. `node:assert` is banned in all test code, with no exception.
- Helpers return values; tests call `expect(...)` on them directly. Never hide assertions inside
  custom `expect*` wrappers, and never add `assertFunctionNames` exceptions to
  `vitest/expect-expect`. The runtime core's output claims (`claims.testing.ts`) return what they
  claim for that reason, and fail a test only for what it left unclaimed.

## Public client contracts are not dead code

voiceflare is an upstream library for application clients, EventPulse first, not only the code
behind its own Lab page. Runtime's wire events (such as `runtime.ending` and its `strategy`), its
RPC contracts and the browser session's hooks (such as `BrowserConversationSession`'s
`onPlaybackSettled`) are public API, even where the Lab does not use them: never delete one
solely because the Lab does not consume it. Removing or changing one is a contract change, which
needs the maintainer's decision and the clients' upgrade.

The public client contract module, `src/browser/clientContract.ts`, names them, one by one. Knip
reads it as an entry of what ships, so a name it exports stays public API, while every other
export of the same modules stays under Knip's check. Add a name there only for a contract an
application client uses, and test the contract's behavior, as `conversationSession.test.ts` tests
both ending strategies; never add one only to quiet Knip about an export no client uses.

## Ratchets only shrink

Debt that existed when a rule became an error is frozen, file by file, at its exact count:
`tooling/knip-baseline.json` for Knip, landmines' `allow` counts, the per-file overrides that
`scripts/lint-freezes.test.ts` holds to their counts, and the Effect check's `effectFreezes`
(`scripts/check-effect-diagnostics.ts`), by declaration ([verification](verification.md) lists
them).
Each ratchet fails when its file breaks the rule more often, and also when it breaks it less often.

- When your change removes a frozen finding, lower its count, or remove the entry at 0, in the same
  change. That is the only edit a change may make to a ratchet on its own.
- A ratchet never grows, and no new file is frozen, without the maintainer's review in the pull
  request. New code meets the rules.
- Burning frozen debt down follows the triage of
  [Checkpoint #1](https://github.com/meaningfool/voiceflare/issues/38): production seams first,
  then the tests, until each ratchet reaches 0.

Every ratchet is at 0. Since [#53](https://github.com/meaningfool/voiceflare/issues/53) the Knip
baseline and `effectFreezes` are empty, landmines' `allow` names no file, and no override freezes a
file; since [#142](https://github.com/meaningfool/voiceflare/issues/142) no quarantine is left
either: the 18 test modules of `worker/runtime-core/` that kept `node:assert` assert with `expect`,
and its override is gone. A new freeze or quarantine needs the maintainer's review, as above.

## The property-based oracle

`worker/runtime-core/run/histories.test.ts` checks the runtime invariants over histories that
`effect/Arbitrary` generates, seeded so that a failure reproduces and shrunk to a counterexample
when one breaks. Its modules are in `worker/runtime-core/run/histories/`:

- `runner.testing.ts`, the shared runner: it holds the lifecycle's actions, which every execution
  has (audio ready, Stop, presence, a clock advance, a restart, a delivery outcome), runs a
  history in an execution's world, keeps its trace and falsifies an invariant over it. Besides
  the commands that ask for speech or cut the agent and what the provider cut on its own, each
  world reports three witnesses of its fake provider: what it cut on a command the Runtime sent,
  from which pass and what played when it was sent (`commandedCuts`), since a Realtime clear cuts
  whatever plays when it arrives; what it still owed the Run, from when to when (`debts`); and
  when each output's audio ended on the page's playhead (`playback`);
- `coreInvariants.testing.ts`, the invariants every execution keeps, which import nothing of
  any execution. Among them, from those witnesses: an Ending that runs to its 10 s cutoff waited
  only for work its provider still owed (`ending_waits_only_for_provider`), and the final output
  counts as played only once its audio ended (`played_at_playhead_end`). A law that holds on every
  execution is stated here once, not copied into each execution's module; a law about what one
  model chooses to do, such as offering no tool on the opening, stays with the execution it
  guards;
- one module per execution, `realtime.testing.ts` for OpenAI Realtime, `geminiLive.testing.ts`
  for Gemini Live and `cascade.testing.ts` for Cascade: its world, with its fake provider and its
  own actions (`Action<ExecAction>`), which feed only what its drivers deliver, how its provider
  answers each history (its refusals, failures and late or partial answers, drawn once per
  history, so that no world always succeeds), its coverage table, whose variants hold the
  histories to feeding those faults, the invariants only it has, and the designs it runs. A design
  that runs on one execution alone, as ordered steps on Cascade, may run in histories of its own
  there, with the actions only it needs, such as its decision model's answers, so that the other
  designs' histories stay as they were.

Each execution brings its own module, with its world, its coverage table and its compile-time
check of that table, and the core invariants are checked on it too. `histories.typecheck.ts` holds
the compile-time cases of the three tables, Realtime's, Gemini Live's and Cascade's.

- The expected values come from the plan and the invariants, and from what the fake OpenAI says
  happened, never from the core under test.
- The oracle checks coarse laws that cut across a whole trace, judged by outside witnesses: what
  the fake OpenAI says happened, the commands the Run sent and the state it stored. Exact command
  sequences, wording and an execution's narrow branches belong in focused unit tests. If a check
  would need the execution's internal branching to decide what is allowed, leave it to those
  tests. A lint fence holds the oracle to this: its modules import nothing from `executions/`
  but the execution contract, an execution's raw and command messages (`messages.ts`), its
  performer and its test helpers ([verification](verification.md#pnpm-check)).
- `pnpm check` runs the oracle at a committed depth and seed, 300 histories per invariant and
  pairing and five times as many for Ending's cutoff, on seed 1087, so that it gives the same
  answer on every run. Each invariant every execution keeps is a test of its own on each pairing,
  Ending's cutoff five, each checking a fifth of the same histories, so that each test stays well
  within Vitest's 5 s. The deep oracle, `pnpm test:oracle:deep`, runs it at 2000 histories on a
  fresh seed each time, which it prints first. It runs on demand, when a change can alter what the
  oracle judges ([verification](verification.md#when-to-run-the-deep-oracle)). Its failure is
  handled as any oracle failure, below: `ORACLE_SEED=<seed>` repeats it.
- Invariants and tests take plain readable names, or cite `Invariant 1` to `Invariant 9` of the
  [runtime invariants](../invariants.md), as the oracle's do (`restart_ends_run` cites
  Invariant 4). They never cite the `D*`, `R*`, `X*` and `E*` identifiers of the retired
  EventPulse target design: since [#142](https://github.com/meaningfool/voiceflare/issues/142) no
  comment or test title of the runtime core carries one, and `vitest/valid-title` refuses a test
  title that cites one.
- Every message type an execution's drivers deliver (Realtime's `RealtimeRaw`, and Gemini Live's
  and Cascade's own) has an entry in that execution's coverage table, which the compiler holds to
  the type, saying which action or answer feeds it, or why no history does. A test fails when the
  seeded runs feed none of a variant the table expects. A provider event added later therefore
  fails `tsc` until the histories feed it, and the test until they actually do.
- When a stronger oracle finds a new bug in the runtime core, do not weaken the oracle and do not
  bundle a hurried fix into the change that found it. Record the seed and the shrunk
  counterexample, stop checking only the condition that fails, with a comment that names the
  issue, and file the issue for a dedicated fix. A failure the oracle or its fake caused is fixed
  there instead.

## Three layers

1. **Deterministic and keyless: `pnpm check`.** Format, lint (with the test rules above), types,
   Knip, the Effect checks, the unit, platform and stack tests, and the property-based oracle. It
   needs no key and no network beyond installing, gives the same answer on every run, whatever
   order its shuffled suites take, and runs on every pull request. A rule that cannot be
   deterministic does not belong here.
2. **Semantic linting, outside `pnpm check`.** Judgments a syntax rule cannot make, such as a test
   that mirrors its implementation or restates a constant. None is adopted.
   [Checkpoint #1](https://github.com/meaningfool/voiceflare/issues/38) dropped
   `oxlint-plugin-jev` ([#36](https://github.com/meaningfool/voiceflare/issues/36)) and Stryker's
   mutation testing ([#37](https://github.com/meaningfool/voiceflare/issues/37)), and
   [Checkpoint #2](https://github.com/meaningfool/voiceflare/issues/39) kept both dropped: the
   defects that escaped were behavior, which a test rubric does not reach, and the oracle's depth
   is a better use of the time than mutation testing. If one is adopted later, it runs on changed
   files only, as its own command, and never in `pnpm check` or the commit hook.
3. **Empirical, end to end.** `pnpm test:lab-smoke` boots the Lab in Chromium without a key and
   runs on every pull request. `pnpm test:voice` runs real interviews on OpenAI Realtime, Gemini
   Live or Cascade: it is paid, and runs only on a reviewed commit with the maintainer's approval,
   in the session itself for Gemini Live and Cascade and through
   [the Voice workflow](verification.md#the-voice-workflow) for Realtime.

A defect belongs to the cheapest layer that can catch it. When a lower layer could have caught a
defect that a higher one found, add the check there.

## Review cadence

A checkpoint reviews this policy and its rules after a run of pull requests has merged under them:
which defects escaped, which rules caused friction or workarounds, whether this policy was
followed, and which tools to add or drop.
[Checkpoint #1](https://github.com/meaningfool/voiceflare/issues/38) did so before Milestone 2,
and [Checkpoint #2](https://github.com/meaningfool/voiceflare/issues/39) after it; Checkpoint #2's
review and triage are on [#30](https://github.com/meaningfool/voiceflare/issues/30), and its
follow-ups are [#141](https://github.com/meaningfool/voiceflare/issues/141) (the oracle's depth,
fault variety and shared laws) and [#142](https://github.com/meaningfool/voiceflare/issues/142)
(this test debt).
