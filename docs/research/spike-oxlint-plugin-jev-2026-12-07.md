# Spike: semantic lint with oxlint-plugin-jev

Date: 2026-12-07. Status: read-only research snapshot filed for
[#36](https://github.com/meaningfool/voiceflare/issues/36) under
[#30](https://github.com/meaningfool/voiceflare/issues/30), for the adopt or drop decision at
Checkpoint #1 ([#38](https://github.com/meaningfool/voiceflare/issues/38)). It records one benchmark
of [oxlint-plugin-jev](https://www.npmjs.com/package/oxlint-plugin-jev) on a fixed corpus of 13
voiceflare files, on `main` at `c8a857e`. It is not a specification and will not be maintained.

## Result

| Threshold (from #36)                                  | Measured                                       | Verdict  |
| ----------------------------------------------------- | ---------------------------------------------- | -------- |
| Recall ≥ 75% on known-bad targets that Layer 1 misses | **40%** in both runs (2 of 5 targets)          | **fail** |
| False-positive rate ≤ 15% on known-good controls      | 11.1% in both runs (2 of 18 file × rule cells) | pass     |
| Projected 5-file pull request latency ≤ 15 s          | 2.5 s (5 × 508 ms mean per file)               | pass     |
| Run 1 vs Run 2 verdict drift ≤ 10%                    | 0% (0 of 38 cells, 0 of 551 matches)           | pass     |

**Recommendation: DROP.** Recall fails its threshold by a wide margin, and no cutoff fixes it: at
0.5 recall reaches 60% while false positives rise to 50% of the known-good cells, and from 0.8 up
recall falls to 20% or less ([Cutoff sensitivity](#cutoff-sensitivity)). Jev is fast and stable
from one run to the next; what it lacks on this corpus is discrimination. Of the
five semantic rules, one finds its defect where it is (rule 2 on `providerEvents.test.ts`), one
flags files that use any fake, the project's shared simulations included (rule 4), and three flag
nothing at all (rules 1, 3 and 5). It found no defect that the audit
([testing-strategy-audit-2026-12-07.md](testing-strategy-audit-2026-12-07.md)) had not already
named.

## Setup

- **Versions.** oxlint 1.91.0, oxlint-plugin-jev 0.1.3 (experimental), `@typesafe-ai/sdk` 0.6.0.
  The configuration asks for `jev-latest`; every one of the 27 responses (13 per run, plus one smoke
  call) named `jev-1.14.0`.
- **Configuration** (`.oxlintrc.semantic.json`). The plugin has one oxlint rule, `jev/ask`, whose
  options list the questions. The five rules of #36 are five entries of that list, scoped by
  oxlint overrides so that each file is asked only the questions about its kind of code:
  - production UI (`src/**/*.tsx`): 1 `no-hidden-test-dom-mirror` (`file`) and 5
    `no-dead-code-escape-hatch` (`file`);
  - other production code (`src/**/*.ts`, `worker/**/*.ts`): 5;
  - test code (test files, `*.testing.ts` helpers, `testing/` folders, `src/test/`, `tests/` and
    the stack harness): 2 `no-tautological-or-broken-test-setup` (`function`), 3
    `no-implementation-mirroring-test` (`function`) and 4 `no-internal-collaborator-mocking`
    (`file`).

  The questions restate #36's rule descriptions, examples included. Every cutoff is 0.7, set
  before any paid call. `ci: "fail"` makes a missing key, a timeout or an API error fail the run.
  `maxMatchesPerFile: 100` and `maxSnippetChars: 24000` (the defaults are 25 and 4000) let every
  corpus file be read whole and every function in it be asked, except in
  `InterviewLab.test.ts` (see [Limitations](#limitations)). `timeoutMs` is 55 s, under the plugin's
  60 s worker backstop.

- **Corpus.** The 13 files #36 lists, unchanged since `03e6382`, the audit's baseline.
- **Method.** A harness outside the repository ran each file in its own oxlint process, in the
  order of #36's list, timed the process, and kept oxlint's JSON output and the Jev response the
  plugin cached for the file. Both runs ran with `CI=1`, one after the other at 16:21 UTC, on a
  4-CPU container shared with other work, holding its lock for heavy test suites. Before each
  run it deleted `node_modules/.cache/oxlint-plugin-jev`, so Run 2 asked Jev again: its scores
  differ from Run 1's by up to 0.08.

  To read every score and not only those above the cutoff, the harness linted with a copy of the
  configuration whose cutoffs were 0. A cutoff is not part of the request Jev receives, nor of
  the cache key. Each response's cache key matched the request captured for its file in a free run
  against a local stand-in, which ties every score to its question and function. Replaying the 13
  files through `pnpm lint:semantic`, with the real configuration, from Run 2's cache and with an
  invalid key, found every answer in the cache (a request would have failed) and printed the same
  7 findings: Jev was asked exactly what `.oxlintrc.semantic.json` asks. The verdicts below apply
  the configured cutoff (0.7) to the scores.

## Known-bad defects and what Layer 1 catches

#36 names the known-bad files but not their defects. Before the paid runs, each known defect was
mapped to the semantic rule that describes it, and to whether Layer 1 (the rules on `main` at
`c8a857e`: #31's Knip and import checks and #33's test rules) already reports it. The defects
Layer 1 misses are recall's five targets.

| Id  | File                                                     | Defect                                                                                          | Rule | Layer 1                                                 |
| --- | -------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ---- | ------------------------------------------------------- |
| T1  | `src/apps/lab/LabSelectField.tsx`                        | an `aria-hidden` native `<select>` mirrors each Radix select for tests (L75–90; audit §2)       | 1    | misses                                                  |
| T2  | `worker/providers/openaiRealtime/providerEvents.test.ts` | `JSON.stringify` drops the `__proto__` identity the test claims to exclude (L62–72; audit §4)   | 2    | misses                                                  |
| T3  | `src/apps/lab/labPrompts.test.ts`                        | `Response.json(Object.create(...))` drops the inherited `id` (L28–31; audit §4)                 | 2    | misses                                                  |
| T4  | `worker/runtime-core/host/operations.test.ts`            | a hand-written `standInRun` fake of `HostRunService`, its other methods `Effect.die` (audit §2) | 4    | misses                                                  |
| T5  | `worker/runtime-core/run/realtimeScenarios.test.ts`      | asserts internal write labels, command strings and pass stages (`["S3", "S4", "S5"]`)           | 3    | misses                                                  |
| C1  | `src/apps/lab/InterviewLab.test.ts`                      | `vi.fn` stand-ins for the Lab's collaborators                                                   | 4    | `landmines/no-test-doubles`, 24 hits frozen             |
| C2  | `src/apps/lab/InterviewLab.test.ts`                      | `expect(…?.textContent).not.toContain(…)`, which a missing element passes                       | 2    | `test-policy/no-weak-negative-assertion`, 4 hits frozen |
| C3  | `src/apps/lab/labPrompts.test.ts`                        | `vi.fn` fetch with fake responses                                                               | 4    | `landmines/no-test-doubles`, 5 hits frozen              |
| C4  | `tests/voice/checks.test.ts`                             | `.not.toEqual([])`: some check failed, not the one the fault targets                            | 2    | `test-policy/no-weak-negative-assertion`, 8 hits frozen |

T5 is inferred: neither #36 nor the audit names `realtimeScenarios.test.ts`'s defect. It is the
only corpus file that asserts through `claims.writes`, `claims.commands` and pass stages (44 such
assertions; the known-good runtime-core files have none), so rule 3 is the rule that describes it.
Its Layer 1 findings, the `node:assert` quarantine and a frozen `vitest/expect-expect`, are about
other things; the known-good runtime-core files are in the same quarantine. InterviewLab's other
known problems, its reliance on T1's mirror and its throwaway roots, are outside the five rules.

## Results

### Thresholds, as measured

The unit is a cell: one file and one rule. A cell is flagged when any of its matches scores at or
above the cutoff.

- **Recall** = targets whose cell is flagged, over the 5 targets: **2 of 5, 40%**, in both runs
  (T2 and T4). Both hits are where the defect is: rule 2 flags exactly the test at L62 of
  `providerEvents.test.ts` (0.84 and 0.81), and rule 4 flags `operations.test.ts` as a file (0.73
  in both runs), whose defect is file-wide. Missed: T1 (0.35 and 0.36), T3 (0.23 and 0.25 on the
  test that holds the defect) and T5 (at most 0.55 and 0.56).
- **False-positive rate** = flagged cells of the 6 known-good files, over their 18 cells: **2 of
  18, 11.1%**, in both runs: rule 4 on `precedence.test.ts` (0.77 and 0.76) and on
  `closing.test.ts` (0.78 and 0.81). By file, 2 of the 6 known-good files are flagged (33%).
- **Latency.** Each file took 382–664 ms (mean 508 ms, median 514 ms), of which about 250 ms is
  starting oxlint and loading the plugin (200–390 ms against a local stand-in for Jev that answers
  at once). oxlint asks Jev about one file at a time: a stand-in that answered after 2 s made 4
  files take 8.3 s. A 5-file pull request is therefore projected at 5 × 508 ms = **2.5 s**; the 5 slowest corpus files took
  2.96 s and 2.95 s. Each run of the 13 files took 6.7 s and 6.6 s.
- **Drift.** **0 of 38 cells and 0 of 551 matches** changed verdict between the runs. The scores
  themselves moved: by 0.012 on average and 0.08 at most.

The Layer-1-caught defects, outside recall: C1 and C3 are flagged (rule 4 on InterviewLab, 0.76 and
0.77, and on labPrompts, 0.82 and 0.80); C2 and C4 are not (rule 2 scores at most 0.15 on
InterviewLab and 0.14 on `checks.test.ts`).

### Confusion matrix

Each row is a file × rule cell: the number of matches Jev was asked about, the highest score in
each run, whether a match reached the 0.7 cutoff (with how many), and the file's wall-clock time in
each run. Rule 1 and 5 are asked only of production UI, rules 2–4 only of test code.

| File                                                     | Set  | Rule                   | Matches | Run 1 max | Run 2 max | Run 1 flag  | Run 2 flag  | Run 1 ms | Run 2 ms |
| -------------------------------------------------------- | ---- | ---------------------- | ------- | --------- | --------- | ----------- | ----------- | -------- | -------- |
| `src/apps/lab/LabSelectField.tsx`                        | bad  | 1 hidden-mirror        | 1       | 0.35      | 0.36      | no          | no          | 382      | 397      |
|                                                          |      | 5 escape-hatch         | 1       | 0.04      | 0.04      | no          | no          |          |          |
| `src/apps/lab/InterviewLab.test.ts`                      | bad  | 4 collaborator-mocking | 1       | 0.76      | 0.77      | **yes** (1) | **yes** (1) | 664      | 662      |
|                                                          |      | 2 broken-setup         | 50      | 0.14      | 0.15      | no          | no          |          |          |
|                                                          |      | 3 impl-mirroring       | 49      | 0.61      | 0.61      | no          | no          |          |          |
| `worker/providers/openaiRealtime/providerEvents.test.ts` | bad  | 4 collaborator-mocking | 1       | 0.06      | 0.06      | no          | no          | 567      | 476      |
|                                                          |      | 2 broken-setup         | 13      | 0.84      | 0.81      | **yes** (1) | **yes** (1) |          |          |
|                                                          |      | 3 impl-mirroring       | 13      | 0.56      | 0.58      | no          | no          |          |          |
| `src/apps/lab/labPrompts.test.ts`                        | bad  | 4 collaborator-mocking | 1       | 0.82      | 0.80      | **yes** (1) | **yes** (1) | 465      | 451      |
|                                                          |      | 2 broken-setup         | 4       | 0.23      | 0.25      | no          | no          |          |          |
|                                                          |      | 3 impl-mirroring       | 4       | 0.47      | 0.46      | no          | no          |          |          |
| `tests/voice/checks.test.ts`                             | bad  | 4 collaborator-mocking | 1       | 0.19      | 0.24      | no          | no          | 597      | 625      |
|                                                          |      | 2 broken-setup         | 39      | 0.14      | 0.14      | no          | no          |          |          |
|                                                          |      | 3 impl-mirroring       | 39      | 0.61      | 0.59      | no          | no          |          |          |
| `worker/runtime-core/host/operations.test.ts`            | bad  | 4 collaborator-mocking | 1       | 0.73      | 0.73      | **yes** (1) | **yes** (1) | 486      | 538      |
|                                                          |      | 2 broken-setup         | 36      | 0.21      | 0.22      | no          | no          |          |          |
|                                                          |      | 3 impl-mirroring       | 36      | 0.46      | 0.48      | no          | no          |          |          |
| `worker/runtime-core/run/realtimeScenarios.test.ts`      | bad  | 4 collaborator-mocking | 1       | 0.82      | 0.82      | **yes** (1) | **yes** (1) | 474      | 553      |
|                                                          |      | 2 broken-setup         | 13      | 0.15      | 0.16      | no          | no          |          |          |
|                                                          |      | 3 impl-mirroring       | 13      | 0.55      | 0.56      | no          | no          |          |          |
| `worker/runtime-core/lifecycle/ending.test.ts`           | good | 4 collaborator-mocking | 1       | 0.66      | 0.60      | no          | no          | 600      | 571      |
|                                                          |      | 2 broken-setup         | 44      | 0.23      | 0.22      | no          | no          |          |          |
|                                                          |      | 3 impl-mirroring       | 44      | 0.64      | 0.63      | no          | no          |          |          |
| `worker/runtime-core/lifecycle/precedence.test.ts`       | good | 4 collaborator-mocking | 1       | 0.77      | 0.76      | **yes** (1) | **yes** (1) | 514      | 430      |
|                                                          |      | 2 broken-setup         | 11      | 0.11      | 0.11      | no          | no          |          |          |
|                                                          |      | 3 impl-mirroring       | 11      | 0.60      | 0.64      | no          | no          |          |          |
| `worker/runtime-core/run/closing.test.ts`                | good | 4 collaborator-mocking | 1       | 0.78      | 0.81      | **yes** (1) | **yes** (1) | 516      | 493      |
|                                                          |      | 2 broken-setup         | 17      | 0.11      | 0.12      | no          | no          |          |          |
|                                                          |      | 3 impl-mirroring       | 17      | 0.52      | 0.52      | no          | no          |          |          |
| `worker/runtime-core/run/restart.test.ts`                | good | 4 collaborator-mocking | 1       | 0.41      | 0.42      | no          | no          | 528      | 411      |
|                                                          |      | 2 broken-setup         | 18      | 0.21      | 0.22      | no          | no          |          |          |
|                                                          |      | 3 impl-mirroring       | 18      | 0.60      | 0.62      | no          | no          |          |          |
| `worker/runtime-core/run/faults.test.ts`                 | good | 4 collaborator-mocking | 1       | 0.66      | 0.66      | no          | no          | 455      | 526      |
|                                                          |      | 2 broken-setup         | 19      | 0.18      | 0.18      | no          | no          |          |          |
|                                                          |      | 3 impl-mirroring       | 19      | 0.51      | 0.51      | no          | no          |          |          |
| `src/apps/lab/lib/outputUsage.test.ts`                   | good | 4 collaborator-mocking | 1       | 0.03      | 0.03      | no          | no          | 409      | 413      |
|                                                          |      | 2 broken-setup         | 5       | 0.15      | 0.18      | no          | no          |          |          |
|                                                          |      | 3 impl-mirroring       | 5       | 0.47      | 0.45      | no          | no          |          |          |

### What each rule did

1. **`no-hidden-test-dom-mirror`** scored LabSelectField's mirror 0.35 and 0.36, though its doc
   comment says the select is "mirrored by a native select".
2. **`no-tautological-or-broken-test-setup`** is the one rule that told a defect apart: the
   `__proto__` test scored 0.84 and 0.81, and every other function of every test file at most
   0.54 (the `describe` callbacks around that same test, 0.53 and 0.54). It missed T3, though the
   question names its pattern, `Object.create` through `Response.json`, and it scored the weak
   negative assertions of C2 and C4 no higher than 0.15.
3. **`no-implementation-mirroring-test`** does not discriminate. Its scores sit between 0.22 and
   0.64 everywhere: the mean is 0.47 on T5's file and 0.45 on the known-good files, whose highest
   score (0.64) is above T5's (0.56).
4. **`no-internal-collaborator-mocking`** scores any fake high. It flagged T4's hand-written fake
   and the `vi.fn` stand-ins Layer 1 already catches (C1, C3), but also the known-good
   runtime-core tests that drive the core through its shared simulations, `run/realtime.testing.ts`
   and `run/scenario.testing.ts` (`closing.test.ts`, `precedence.test.ts`; `ending.test.ts` and
   `faults.test.ts` up to 0.66), and `realtimeScenarios.test.ts` for the same simulations.
5. **`no-dead-code-escape-hatch`** scored LabSelectField 0.04. No corpus file has an `@internal`
   tag (Knip's check forbids them), so the corpus only tests whether it sees the test-only mirror,
   and it does not.

### Cutoff sensitivity

The same scores at other cutoffs, both runs alike except at 0.8:

| Cutoff | Recall           | False-positive rate (cells) | Known-good files flagged |
| ------ | ---------------- | --------------------------- | ------------------------ |
| 0.5    | 60% (T2, T4, T5) | 50.0%                       | 5 of 6                   |
| 0.6    | 40% (T2, T4)     | 38.9%                       | 5 of 6                   |
| 0.7    | 40% (T2, T4)     | 11.1%                       | 2 of 6                   |
| 0.8    | 20% (T2)         | 0% (Run 1), 5.6% (Run 2)    | 0 of 6, 1 of 6           |
| 0.9    | 0%               | 0%                          | 0 of 6                   |

No single cutoff meets both the recall and the false-positive thresholds. Cutoffs set rule by rule
to fit these scores come close: rule 1 at 0.35 and rule 2 at 0.23 catch T1 to T4 (80%), with 3 of
18 known-good cells flagged in Run 1 (16.7%) and 2 in Run 2 (11.1%). But they flag answers Jev gives
as "probably not": rule 1 has no known-good production file to show what 0.35 flags, and 0.23 is
the highest rule 2 score of a known-good file (`ending.test.ts`). Cutoffs fitted to the 13 files
they are measured on say nothing about the next file. Rule 3 cannot be fitted: T5's best score,
0.56, is below three known-good files' (0.60 to 0.64).

### Latency and cost

| File                                                     | Matches sent | Input tokens | Output tokens | Model (Run 1 / Run 2)   |
| -------------------------------------------------------- | ------------ | ------------ | ------------- | ----------------------- |
| `src/apps/lab/LabSelectField.tsx`                        | 2            | 1831         | 38            | jev-1.14.0 / jev-1.14.0 |
| `src/apps/lab/InterviewLab.test.ts`                      | 100          | 40014        | 1794          | jev-1.14.0 / jev-1.14.0 |
| `worker/providers/openaiRealtime/providerEvents.test.ts` | 27           | 12489        | 480           | jev-1.14.0 / jev-1.14.0 |
| `src/apps/lab/labPrompts.test.ts`                        | 9            | 4823         | 157           | jev-1.14.0 / jev-1.14.0 |
| `tests/voice/checks.test.ts`                             | 79           | 28114        | 1416          | jev-1.14.0 / jev-1.14.0 |
| `worker/runtime-core/host/operations.test.ts`            | 73           | 14955        | 1308          | jev-1.14.0 / jev-1.14.0 |
| `worker/runtime-core/run/realtimeScenarios.test.ts`      | 27           | 10209        | 480           | jev-1.14.0 / jev-1.14.0 |
| `worker/runtime-core/lifecycle/ending.test.ts`           | 89           | 22233        | 1596          | jev-1.14.0 / jev-1.14.0 |
| `worker/runtime-core/lifecycle/precedence.test.ts`       | 23           | 6378         | 408           | jev-1.14.0 / jev-1.14.0 |
| `worker/runtime-core/run/closing.test.ts`                | 35           | 9760         | 624           | jev-1.14.0 / jev-1.14.0 |
| `worker/runtime-core/run/restart.test.ts`                | 37           | 10059        | 660           | jev-1.14.0 / jev-1.14.0 |
| `worker/runtime-core/run/faults.test.ts`                 | 39           | 8724         | 696           | jev-1.14.0 / jev-1.14.0 |
| `src/apps/lab/lib/outputUsage.test.ts`                   | 11           | 3251         | 192           | jev-1.14.0 / jev-1.14.0 |
| Total, per run                                           | 551          | 172840       | 9849          |                         |

Both runs sent the same requests, so their token counts are equal. The spike made 27 paid
requests: one smoke call (`outputUsage.test.ts`, 3251 and 192 tokens) and 13 per run. No request
failed, timed out or was retried. Jev's prices were not part of the spike; the token counts are the
cost measure. Most of a file's tokens go to the function rules: each function of a test file is
sent once per function rule, and a `describe` callback is sent whole, around the tests that are
sent again on their own.

### Net-new findings

What Jev flagged that Layer 1 (the rules on `main`) does not report:

- `providerEvents.test.ts` L62, rule 2: the `__proto__` test (T2). A true finding, and the only one
  located on the defective test. The audit already names it (§4).
- `operations.test.ts`, rule 4: the `standInRun` fake (T4). A true finding, reported on the file's
  first line. The audit already names it (§2).
- `realtimeScenarios.test.ts`, rule 4: the file drives the core through the shared
  `realtime.testing.ts` simulation, as the known-good `closing.test.ts` does. Not a new defect.
- `precedence.test.ts` and `closing.test.ts`, rule 4: false positives on known-good controls.

Jev found no defect that the audit had not already named. C1 and C3, which it also flagged, are
frozen in Layer 1's ratchets already.

## Limitations

- **The corpus is small and was chosen from the audit.** 13 files, 5 targets and 18 known-good
  cells: one cell moves the false-positive rate by 5.6 points and one target moves recall by 20.
  It has one production file and no known-good production file, so rules 1 and 5 have no
  false-positive measure.
- **T5 is inferred**, and its defect is the least clear-cut. Without it, recall is 2 of 4 (50%),
  which still fails.
- **Recall is measured at the cell, not the line.** The one function rule hit, T2, is on the
  defective test. File rules report on a file's first line; the plugin's `location` option, which
  asks Jev for the offending line in follow-up requests, was not used.
- **`InterviewLab.test.ts` was read in part.** It has 229 functions; at 100 matches per file, the
  function rules covered the first 50 (the 50th for rule 2 only), and the file rule read the first
  24000 of its 74315 characters. The plugin named the file on stderr, as it does for every file
  over the limit. Its targets are Layer 1's (C1, C2), so recall does not depend on it.
- **A function rule does not see the test's name.** The plugin sends an `it` callback without the
  `it("…", …)` call around it, so rule 2 judges "the condition it claims to test" from the body.
- **The questions were written once.** They restate #36's descriptions and examples, so T2's and
  T3's patterns are named in rule 2's question; it found one and missed the other. Rewording the
  questions or tuning per-rule cutoffs on this corpus would fit them to the 13 files they are
  measured on.
- **Step 2 is not complete.** #34 and #35 were not merged at `c8a857e`. Neither adds a lint rule
  that applies to the corpus, so the Layer 1 column would read the same.
- **The harness, raw responses and captured requests stay outside the repository.** The numbers in
  this note are printed from them, not copied by hand.

## Deliverables in the draft pull request

- `.oxlintrc.semantic.json`: the configuration above. `pnpm lint` and `pnpm check` never read it;
  only `pnpm lint:semantic` passes it to oxlint.
- `pnpm lint:semantic` (`scripts/lint-semantic.ts`): lints the `.ts` and `.tsx` files changed since
  the merge base with `origin/main`, or the files given as arguments (never a directory), and asks
  Jev nothing when there is nothing to lint. It refuses to run without `TYPESAFE_API_KEY` and runs
  oxlint with `CI` set, so that with `ci: "fail"` an unreachable Jev fails the run instead of
  passing silently, which is what the plugin does outside CI.
- `oxlint-plugin-jev` as a dev dependency. `knip.jsonc` points Knip's oxlint plugin at both
  configurations, so Knip sees the dependency used; `tooling/check-knip.ts` accepts that plugin
  setting as it accepts Vitest's.
- `docs/operations/verification.md` says that the command is opt-in and paid, and that nothing
  runs it.
