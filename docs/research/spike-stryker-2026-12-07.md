# Spike: scoped mutation testing with Stryker

Date: 2026-12-07. Status: read-only research snapshot filed for
[#37](https://github.com/meaningfool/voiceflare/issues/37) under
[#30](https://github.com/meaningfool/voiceflare/issues/30), for the adopt or drop decision at
Checkpoint #1 ([#38](https://github.com/meaningfool/voiceflare/issues/38)). It records one benchmark
of [StrykerJS](https://stryker-mutator.io) on the two targets #37 fixes, on `main` at `c42bbda`. It
is not a specification and will not be maintained.

## Result

| Target                                                   | Mutants | Killed | Survived | No coverage | Score  | Wall clock                      |
| -------------------------------------------------------- | ------- | ------ | -------- | ----------- | ------ | ------------------------------- |
| A: `tests/voice/checks.ts`                               | 1,018   | 548    | 402      | 68          | 53.83% | 141.4 s                         |
| B: `worker/runtime-core/lifecycle/` (benchmark run)      | 878     | n/a    | n/a      | n/a         | n/a    | **stopped at the 5-minute cap** |
| B: `worker/runtime-core/lifecycle/` (diagnostic, no cap) | 878     | 647    | 207      | 23          | 73.80% | 502.3 s                         |

The score is Stryker's: killed and timed out (B had one timeout) over all valid mutants. The
benchmark run of B had tested 507 of its 878 mutants when the cap stopped it, 88 of them
surviving; Stryker then estimated three more minutes. The diagnostic run, outside the benchmark,
gives B's survivors to classify.

| Threshold (from #37)                                                    | Measured                                                                                     | Verdict  |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | -------- |
| ADOPT: both targets run cleanly in ≤ 3 minutes combined                 | 141.4 s + 300 s (B stopped at its cap) = 441.4 s; with B's full run, 643.7 s                 | **fail** |
| ADOPT: equivalent or noisy mutants < 30%                                | 57.0% of A's 470 survivors, 40.4% of B's 230, 51.6% of all 700                               | **fail** |
| ADOPT: catches real gaps (already known + net-new)                      | all three known false-pass holes, and 266 net-new real gaps (129 in A, 137 in B)             | pass     |
| DROP: runner incompatible                                               | runs, after two workarounds; static mutants are unreliable ([Runner](#runner-compatibility)) | partly   |
| DROP: combined runtime > 3 minutes                                      | 441.4 s, B alone past its 5-minute cap                                                       | **met**  |
| DROP: > 50% noisy or equivalent with zero net-new value beyond 2 and 3a | 51.6% noisy, but 266 net-new gaps that neither Step 2's checks nor #36's Jev reported        | not met  |

**Recommendation: DROP.** The runtime clause decides it: B alone runs past the 5-minute cap that
#37 sets per target, and A takes 141 s of the 180 s that both targets may take together. The
noise bar is missed too, as classified here; it is met only if the mutants that change a
finding's text alone count as gaps ([Classification](#classification)). What Stryker does find is worth having: it
points at every one of the three known false-pass holes in `tests/voice/checks.ts`, and at
untested branches in both targets that no Step 2 check and no #36 rule reports
([Net-new findings](#net-new-findings)). Those findings can be filed at #38 from this report
without adopting the tool.

## Setup

- **Versions.** `@stryker-mutator/core` and `@stryker-mutator/vitest-runner` 10.1.1, Vitest 5.1.2,
  Node 24.22.3, on `main` at `c42bbda` (after #31, #33 and #35; #34's Vitest projects landed
  after the runs, see [After #34](#after-34)).
- **Configuration** (`stryker.config.json`). The Vitest runner on `vite.config.ts` with
  `related: false`, so that only the named test files run; per-test coverage analysis; all of
  Stryker's default mutators; static mutants not ignored; `concurrency: 3`; `timeoutMS: 10000` and
  `timeoutFactor: 2`, so that a mutant that slows the seeded property tests in `histories.test.ts`
  is not counted a timeout too early (B had one timeout); the JSON, HTML and text reporters. Its
  own `mutate` and `testFiles` are the two targets together, so that even a bare `stryker run`
  never mutates more.
- **Command.** `pnpm test:mutate:scoped` (`scripts/mutate-scoped.ts`) runs one Stryker process per
  target, with that target's `--mutate` and `--testFiles`, kills it with its workers at 5 minutes,
  and keeps each target's reports as `reports/mutation/<target>.json` and `.html`. Stryker's
  sandbox is `.stryker-tmp/`. Git ignores both. Nothing in `pnpm check`, the commit hook or the
  Checks workflow runs it.
- **Targets**, as #37 fixes them:
  - A: `tests/voice/checks.ts` against `tests/voice/checks.test.ts` (33 tests; Stryker's dry run
    took 13 ms net);
  - B: `directives.ts`, `endReasons.ts`, `lifecycle.ts`, `phases.ts` and `timers.ts` in
    `worker/runtime-core/lifecycle/` against `lifecycle/ending.test.ts`, `lifecycle.test.ts`,
    `precedence.test.ts` and `run/histories.test.ts` (52 tests; the dry run took 3.1 to 3.4 s net,
    almost all of it the seeded histories).
- **Machine.** A 4-CPU container shared with other agents. Every run held the shared lock that
  keeps heavy test suites apart; the one-minute load average was 2.15 when the benchmark started
  and 5.81 when it ended, with Stryker's three workers running.
- **Runs.**
  1. The benchmark: `pnpm test:mutate:scoped`, 442.1 s in all.
  2. Diagnostic, outside the benchmark: B alone, without the cap, for its survivors.
  3. Diagnostic: the lines of B's survivors again (418 mutants, 401.5 s), with the four other
     tests that drive the Lifecycle added (`executions/realtime/ending.test.ts`,
     `host/completeness.test.ts`, `host/storedState.test.ts`, `run/closing.test.ts`), to separate
     a real gap from one these tests cover.

## Runner compatibility

The Vitest runner works with this repository's plain-Node tests, but not out of the box:

- **TypeScript 7.** Before mutating, Stryker rewrites `tsconfig.json`'s paths that would leave its
  sandbox, through TypeScript's JavaScript API (`ts.parseConfigFileTextToJson`). TypeScript 7, the
  repository's compiler, has no such API, so the first run crashed. `tsconfigFile` names a file
  that does not exist (`no-tsconfig-rewrite`), which makes Stryker skip the rewrite; no voiceflare
  `tsconfig` points outside the checkout, so nothing needed rewriting.
- **pnpm.** Stryker looks for its plugins next to its own package, which under pnpm is the store,
  not `node_modules/@stryker-mutator/`, so it found no test runner. `plugins` names the Vitest
  runner's entry by its path.
- **Static mutants.** A static mutant changes code that runs when a module loads, so Stryker must
  reload the module to test it. Here 40 static mutants survived (24 in A, 16 in B), and the one
  checked by hand is false: A's #147 makes `interviewer` return nothing, which fails 30 of the 33
  tests when applied to the file, yet Stryker reports it survived. This report counts every static
  survivor as noise; their verdicts cannot be trusted.
- No workerd and no Cloudflare pool is involved: every target test runs in Node.

## Classification

Every surviving mutant and every mutant no test covers falls in one of #37's three buckets.
The ids are Stryker's, from the run's JSON report; they are the same for the same code and version.

- **Already known**: in a check the audit
  ([testing-strategy-audit-2026-12-07.md](testing-strategy-audit-2026-12-07.md), section 4)
  names as a false-pass hole, or masked by the `.not.toEqual([])` assertions it also names.
- **Net-new real gap**: a change to what a judgment decides, or to what the Lifecycle does, that
  the fixed tests let through, in code no finding above names. For B, only when none of the four
  other Lifecycle tests kills it either.
- **Equivalent or noisy**: a change no reachable input tells apart, an exact-equality boundary on
  a measured time, diagnostic text alone, an unreliable static mutant, or, for B, a mutant one of
  the other Lifecycle tests kills.

| Target | Survivors and uncovered | Already known | Net-new real gap | Equivalent or noisy |
| ------ | ----------------------- | ------------- | ---------------- | ------------------- |
| A      | 470                     | 73 (15.5%)    | 129 (27.4%)      | 268 (57.0%)         |
| B      | 230                     | 0             | 137 (59.6%)      | 93 (40.4%)          |
| Both   | 700                     | 73 (10.4%)    | 266 (38.0%)      | 361 (51.6%)         |

**How much the noise rate depends on one choice.** 179 of A's noisy mutants change only a
`finding` text: what the report says, not whether a check passes. Counted as gaps instead, the
noise falls to 18.9% in A, 40.0% in B and 25.9% overall, under the 30% bar. The runtime clause
still decides DROP.

### Target A: `tests/voice/checks.ts`

Already known (73):

| Group | Mutants | What survives                                                                                                                                              | Ids                                                                         |
| ----- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| K1    | 4       | `judgeStop`'s playback check passes without a last-audio time, or not at all (`(playback.lastAudioAt ?? 0) <= click.doneAt`)                               | 358, 360, 362, 365                                                          |
| K2    | 6       | `judgeStop`'s `kept` compares character counts within 5%, so a wrong spoken prefix of similar length, or nothing expected, passes                          | 121, 123, 135, 372, 377, 378                                                |
| K3    | 23      | `judgeTimeLimit`'s `limit` bounds the Run and the closing from below only, and reads null times as 0 (`endedAt + liveAt` passes)                           | 389, 391–394, 396, 398, 400, 402–404, 406, 408, 410, 412–417, 419, 422, 424 |
| K4    | 10      | `judgeTimeLimit`'s `inFlight`: speaking before and audio after the closing, the window's end, the first interviewer turn only (`closingAt - 2_000` passes) | 437, 439, 440, 442, 443, 445, 446, 448, 455, 456                            |
| K5    | 21      | `judgeMicrophoneOff`'s `off`: `microphoneOnDuring` and `sent` pass vacuously on empty transitions or no sent audio                                         | 884, 886, 893–895, 897–903, 908, 912, 925–928, 930, 933, 936                |
| K6    | 6       | `judgeMicrophoneOff`'s `played`: its playback window and its first interviewer turn                                                                        | 988, 989, 992, 993, 995, 1007                                               |
| K7    | 3       | `judgeFinish`'s `nothingCut` switched off: the cut-farewell test still fails on `farewell`, and asserts only `.not.toEqual([])`                            | 259, 260, 267                                                               |

Net-new real gaps (129):

| Group | Mutants | What survives                                                                                                                                                                                                                                                  | Ids                                                                                                                              |
| ----- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| N1    | 5       | `settledCleanly`: no test varies Lab's outcome, Runtime's outcome or reason, or gives a null result or null warnings; the outcome and reason checks can each be dropped                                                                                        | 178, 183, 185, 187, 192                                                                                                          |
| N2    | 3       | `answerCounted`: no test has the answer missing or only partly heard; any counted turn passes as the answer                                                                                                                                                    | 239, 244, 247                                                                                                                    |
| N3    | 3       | `wordRecall`: one shared word reaches 100%, or a repeated word counts every time; `transcriptCharacters` can merge words                                                                                                                                       | 77, 94, 98                                                                                                                       |
| N4    | 2       | `judgeStop`'s `microphone`: the branch for a Stop that never cut the microphone is uncovered and can pass; going off before the click passes                                                                                                                   | 341, 347                                                                                                                         |
| N5    | 2       | `playedDuring` and `silenceStarting`: audio that starts after the window counts as speaking in it, and a silence that starts before the window counts                                                                                                          | 40, 62                                                                                                                           |
| N6    | 2       | `interviewer()`: a participant turn before the first interviewer turn becomes `first`                                                                                                                                                                          | 148, 150                                                                                                                         |
| N7    | 10      | Runtime-cut attribution (`cutsActiveReply`, `commandResponseId`): no test sends a non-cut command, a null command id, an unknown target, or a cancel of the active reply under an `unexpected.` id, which then passes under `not_allowed`                      | 488, 493, 507, 508, 510, 512, 513, 518, 520, 524                                                                                 |
| N8    | 57      | Provider-cut attribution (`targetCutEvents`): no test has the target's `output_audio_buffer.stopped` (that whole exclusion is uncovered), an unnamed clear of the target, a named clear with no matching command, or an item with a null response id           | 543, 546, 548, 550, 555–559, 561, 562, 564–570, 585–592, 596, 602–607, 609–622, 624, 626, 630, 633, 635, 636, 649, 657, 661, 663 |
| N9    | 44      | `judgeInterruption`: no test where the page cut the microphone, where audio stopped but the reply is not marked cut under `allowed`, with no `replyId`, with a Runtime cut after End, with only non-speech events, or with the answer both ignored and counted | 668, 670, 671, 695, 698, 712, 718, 744–761, 763–768, 770–772, 776, 782, 784, 786–788, 791, 827, 842, 862                         |
| N10   | 1       | `judgeMicrophoneOff`'s `reached`: OpenAI hearing the participant passes when the Record holds no participant turn                                                                                                                                              | 971                                                                                                                              |

Equivalent or noisy (268):

| Group | Mutants | Why                                                                                                                                                                                                                 | Ids                                                                                                                                                                                                                                                                                                                                                              |
| ----- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q1    | 179     | Diagnostic text only: a `finding`, the text helpers (`quoted`, `seconds`, `eventTypes`, `formatCommand`, `findingOf`), the `incomplete` suffix, or a failing `{ ok: false, finding }` emptied to `{}`, still not ok | 0–8, 139, 140, 142, 143, 145, 146, 196, 197, 199–236, 246, 248–254, 257, 265, 266, 268, 288, 289, 291–297, 313, 314, 316, 319–327, 340, 342, 354–357, 367–369, 385, 428–436, 460–469, 673–680, 691, 693, 700–708, 799, 802, 806, 814, 816, 830, 832, 834, 847, 850, 851, 853, 870, 871, 879–881, 921, 922, 944–948, 951, 952, 975, 977, 980–987, 1011, 1014–1019 |
| Q2    | 24      | Static mutants, unreliable ([Runner](#runner-compatibility)); they include all nine of `activityOf`'s                                                                                                               | 10, 15, 16, 24, 26–28, 30, 32, 34, 136, 144, 147, 154, 473–482                                                                                                                                                                                                                                                                                                   |
| Q3    | 32      | `<` against `<=` on a measured time, a recall or a ratio: different only at exact equality                                                                                                                          | 41, 44, 57, 63, 66, 104, 110, 128, 241, 348, 351, 363, 381, 420, 425, 560, 563, 608, 623, 628, 662, 730, 738, 741, 762, 778, 890, 896, 915, 931, 934, 957                                                                                                                                                                                                        |
| Q4    | 33      | Equivalent: trimmed spaces, guards on keys nothing reads, a defensive sort of commands that arrive in time order, empty farewells, the cutoff's two fields the page always reports together, and the like           | 50, 70, 75, 79, 96, 108, 118, 122, 124, 130, 133, 299, 301, 334–336, 338, 501, 503, 535–537, 539, 571, 573, 574, 637, 639, 640, 642, 723, 724, 774                                                                                                                                                                                                               |

### Target B: `worker/runtime-core/lifecycle/`

Nothing here is already known: neither the audit nor the Knip baseline names a Lifecycle defect.

Net-new real gaps (137), none killed by the four other Lifecycle tests. Ten of them (38, 119, 149,
150, 177, 751, 753, 787, 841, 842) span more than one line and were not rechecked with those tests.
The other suites that reach the Lifecycle through the pass or the host were not run, so 137 is an
upper bound.

| Group | Mutants | What survives                                                                                                                                                                                                                                            | Ids                                                                      |
| ----- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| B-N1  | 3       | Ending's operations: a Run with no connection gets the full set of operations; an uncertain cancel or stop after a restart warns `undefined`                                                                                                             | 38, 49, 51                                                               |
| B-N2  | 9       | End reasons: every reason counts as completing; a provider failure that ends the closing no longer interrupts it once `interruptsClosing`'s body is emptied; the cause text the host maps to a source (`connection_lost` becomes `session_disconnected`) | 116, 118, 119, 134, 136, 469–472                                         |
| B-N3  | 4       | `createLifecycle`'s state: readiness emptied, input closed from creation, a bogus attempt, input left open in Ending; the Lifecycle reads them as before, but the stored row and the pass's input gate would differ                                      | 141, 147, 148, 580                                                       |
| B-N4  | 8       | `failAtStart` (X10): no fixed test fails a Run whose Design faulted at creation                                                                                                                                                                          | 149–156                                                                  |
| B-N5  | 4       | Routing and timers: an `output_cut` handled as played, a timer no longer armed acted on, any timer counted as armed                                                                                                                                      | 177, 195, 198, 823                                                       |
| B-N6  | 5       | Phantom moves and leftover timers: every unchanged pass or opening carries a bogus move, `TimeLimit` stays armed in closing, an expired delivery keeps its retry timer                                                                                   | 225, 279, 360, 362, 743                                                  |
| B-N7  | 6       | A late connection: the late release sent in other phases, never in `delivered`                                                                                                                                                                           | 288, 290, 291, 296–298                                                   |
| B-N8  | 23      | The closing: nothing to hear never ends at the margin, the closing output id sent without a farewell, a cut or played output matched to the wrong output or phase, a played or cut output retained as the reply in flight                                | 351, 372, 377, 378, 383–392, 400, 401, 404, 863, 865, 866, 868, 869, 871 |
| B-N9  | 5       | Stop and failure in Ending: `runtime_failed_during_finalization` warned when the Run already failed, or never; a Stop after delivery crashes                                                                                                             | 424, 440, 451, 454, 455                                                  |
| B-N10 | 14      | A lost connection in Ending: which attempts fail, and the lost-answer warnings                                                                                                                                                                           | 475, 478–484, 487, 489, 490, 493, 494, 499                               |
| B-N11 | 8       | Restart bookkeeping: a restart while starting still releases the connection it lost; the final-input warning for a Run never live                                                                                                                        | 530, 532, 545, 546, 561, 571, 573, 576                                   |
| B-N12 | 21      | Ending's attempts: an Ending with nothing to do never finishes, a settled attempt settles again, outcomes recorded with the wrong status, outstanding attempts not failed at the cutoff or on a failure                                                  | 584, 592, 605–610, 615, 630–634, 638, 640, 645–649                       |
| B-N13 | 7       | Delivery (D27): the retry's attempt number, an outcome for a delivery already delivered, blocked or expired, a restart after a blocked delivery sending it again                                                                                         | 684, 689–691, 694, 729, 733                                              |
| B-N14 | 11      | A restart in Ending or after the end: attempts no longer sent again, the frozen result never sent again, a restart after delivery crashes                                                                                                                | 751, 753, 758, 771, 772, 787, 789, 793–795, 797                          |
| B-N15 | 9       | What only the pass reads: the execution handle kept, the outstanding operation found, `beforeEnded`                                                                                                                                                      | 834, 841, 842, 845, 847, 848, 851, 873, 875                              |

Equivalent or noisy (93):

| Group | Mutants | Why                                                                                                                                                                                    | Ids                                                                                                                                                               |
| ----- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| B-Q1  | 1       | Diagnostic text: the provider failure's code in the cause, which the host maps by its kind                                                                                             | 183                                                                                                                                                               |
| B-Q2  | 16      | Static mutants, unreliable                                                                                                                                                             | 97–100, 132, 133, 135, 137, 157–159, 536, 537, 878, 879, 883                                                                                                      |
| B-Q3  | 1       | `>=` against `>` on the delivery limit's millisecond                                                                                                                                   | 739                                                                                                                                                               |
| B-Q4  | 29      | Equivalent: a guard no reachable state fails (the phase or timer is fixed wherever the function is called, `end` and `finalOutput` are always set in closing and Ending, and the like) | 41, 43, 126, 128, 203, 219, 220, 327, 333, 426, 453, 504–506, 509, 514, 523–526, 560, 570, 600, 620, 677, 696, 728, 730, 735                                      |
| B-Q5  | 46      | Covered elsewhere: killed by `executions/realtime/ending.test.ts` (32), `host/completeness.test.ts` (13) or `run/closing.test.ts` (1), a false positive of the fixed test set          | 13, 15, 20, 60, 66–68, 77, 120–123, 269, 367, 406, 474, 476, 477, 517, 754, 756, 759, 760, 762–766, 768, 769, 773–775, 777, 779, 781–786, 844, 846, 849, 850, 852 |

None of the 29 mutants called equivalent was killed by the wider test set, which supports that
call.

## Net-new findings

Each one is a change that keeps every existing test green.

- **The live suite's judgments (A).** The ones that would pass a broken live Run:
  - a Runtime cancel of the active reply under an `unexpected.<id>` command id passes
    `noRuntimeCut` under `not_allowed` (#493);
  - `judgeInterruption`'s `reached` passes with any provider event in the window, speech or not
    (#791), and its precondition passes when the page cut the microphone (#668, #671);
  - a run whose answer is kept as ignored and also counted passes (#862);
  - the whole "target stopped" exclusion of `targetCutEvents` is uncovered: no test feeds the
    target's `output_audio_buffer.stopped` (N8);
  - `settledCleanly` would pass without checking Lab's outcome, Runtime's outcome or Runtime's
    reason (#178, #183, #187);
  - `answerCounted` and `wordRecall`: no test has a missing or partly heard answer, so the 0.75
    recall bar is never tested from below (#239, #247, #98);
  - `judgeStop` passes a Stop that never cut the microphone if its failing branch is changed, as no
    test covers it (#341).
- **The Lifecycle (B).** The fixed tests leave untested:
  - `failAtStart`, the X10 path (B-N4);
  - a lost provider session during Ending (B-N10);
  - Ending's attempt bookkeeping: settling, cutoff, failures (B-N12);
  - D27's delivery: a restart after a blocked delivery sends the result again (#729, #733);
  - a Stop or a restart after delivery returns no output and crashes the pass (#440, #797);
  - a restart while starting releases a connection it lost (#571, #576).

  The cross-check shows `executions/realtime/ending.test.ts` and `host/completeness.test.ts`
  already cover much of a restart in Ending and of #1154's interruption; whether the pass's and
  the host's own tests cover the rest was not measured.

## After #34

#34 split Vitest into a `dom` and a `node` project in `vite.config.ts` after these runs. The
targets and their tests did not change. Stryker's Vitest runner starts Vitest on the whole
configuration, adds its setup file to every project, and `--testFiles` selects files across
projects, so the configuration needs no change: every target test lands in the `node` project.
Stryker's dry run on this branch after merging #34 confirms it: the same 1,018 and 878 mutants,
and the same 33 and 52 tests, passing. To keep Stryker away from the DOM project entirely, the
config could name a Vitest configuration of its own with the `node` project alone.

## Limitations

- One benchmark run per target, on a shared machine; under contention the times would be longer,
  not shorter.
- The classification is by hand, by group, from the mutant's code and the tests. Equivalence was
  argued, not proved. The B-Q4 calls held against the wider test set; `tests/voice/checks.ts` has
  no other test to check the A-Q4 calls against.
- B's survivors come from the diagnostic run without the cap, not from the capped benchmark.
