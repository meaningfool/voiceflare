# Milestone 2: Turn timing diagnostics (shape and refinement)

Parent roadmap: [m1-m2-provider-led-core.md](m1-m2-provider-led-core.md). Preceding M2 plans:
[m2-ws-media-gemini-live.md](m2-ws-media-gemini-live.md) (`#91`) and
[m2-cascade-voice.md](m2-cascade-voice.md) (`#107`).

Status: boundary shape and single-PR refinement confirmed on 2026-12-10; tracked in
[#117](https://github.com/meaningfool/voiceflare/issues/117). Keeps all nine
[runtime invariants](../invariants.md) and keeps all `#30` testing guardrails at `0`.

## Shaping decisions (2026-12-10)

1. **Runtime diagnostics log and `voice.yml` report only (Lab UI unchanged).**
   - Modifies `Diagnostics Consumer <-> Runtime` and
     `Operator / Automated Verification Suites <-> Local Runtime & Lab`.
   - Leaves `Caller (Lab / Application) <-> Runtime`, `User <-> Lab Web App`, and Lab's D1 store
     unchanged. Diagnostics stay out of `RuntimeTerminalResult`.
2. **Shared `turn_end -> first_output` timing only (no Cascade stage breakdown in M2).**
   - Measures the same physical milestone on every voice execution (participant turn-end to first
     audio output) with no dependency on `#109`.
   - Cascade-specific stage timings (`llm_first_token` / `tts_first_audio`) remain a small optional
     follow-up if Cascade latency ever needs debugging later.
3. **True first audio via a tiny host-level hook on `ExecutionHost`, keeping pure `runtime-core`
   untouched.**
   - On OpenAI Realtime, `output_started` fires on `response.created` (before any audio is
     generated), whereas actual audio starts on `output_audio_buffer.started`. On Gemini Live, the
     turn's first audio frame is `{ type: "model.audio", turn, startsAt }`.
   - Measuring first audio through a tiny read-only method on `ExecutionHost`
     (`worker/runtime-core/host/execution.ts`) keeps `worker/runtime-core/executions/contract/`,
     `lifecycle/`, `run/`, `storedState.ts`, and `histories.test.ts` completely untouched, while
     ensuring apples-to-apples latency across `realtime`, `gemini-live`, and future `cascade`.

---

## Boundary shape

Unchanged external boundaries: `Caller (Lab / Application) <-> Runtime` and `User <-> Lab Web App`.

### Level 1 (external boundaries)

Resources of Runtime:

- MODIFIED **Run diagnostics**: structured diagnostic events and usage emitted by a Run, now
  including per-turn latency from participant turn-end to first agent audio output.

**Diagnostics Consumer (Lab / Voice Suite / Operator) <-> Runtime**: MODIFIED, exposes per-turn
response latency in Runtime's diagnostic log across every voice execution (`realtime`,
`gemini-live`, and future `cascade`).

- Interfaces: Runtime diagnostics log · `/diagnostics` route
- Inspect Run diagnostics (core)
  - MODIFIED Read Run diagnostics: observes **Run diagnostics** (adds `run.turn_timing` per-turn
    latency records and a compact `turnLatency` rollup on `run.summary`, with no participant words
    or prompt text)

Resources of Local Runtime & Lab:

- MODIFIED **Verification run**: keyless checks (`pnpm check`, `pnpm test:lab-smoke`) and paid live
  voice runs (`pnpm test:voice`, `voice.yml`).

**Operator / Automated Verification Suites <-> Local Runtime & Lab**: MODIFIED, verifies
turn-timing recording and formatting keylessly in `pnpm check` and surfaces turn latency summaries
in `pnpm test:voice` and `voice.yml` reports.

- Interfaces: Local CLI (`pnpm check`, `pnpm test:voice`) · GitHub Actions `voice.yml`
- Verify Runtime and Lab (core)
  - MODIFIED Run keyless checks: produces **Verification run** · observes **Local dev and test
    stage** (adds keyless host tests for turn-timing hooks, pairing edge cases, and `run.summary`
    rollup, plus report-formatting unit tests in `tests/voice/report.test.ts`)
  - MODIFIED Run paid live voice suite: produces **Verification run** · observes **Local dev and
    test stage** [`pnpm test:voice` · `voice.yml`] (reads `run.turn_timing` rows from `/diagnostics`
    and prints one latency summary line per execution in `report.md`)

### Level 2 (inside Runtime)

Components inside Runtime:

- MODIFIED **Run Controller**: observes each non-ignored participant turn's end
  (`participant_turn_ended`, with the commit filed last before it) and each execution host
  adapter's first-audio observation in `hostedRun.ts`, recording `run.turn_timing`
  and rolling up `turnLatency` on `run.summary`, with zero changes to pure `runtime-core` or
  `storedState.ts`; serves `Diagnostics Consumer › Inspect Run diagnostics`.
- MODIFIED **Execution** (host adapters in `worker/runtime-core/host/executions/` only): `realtime`
  and `gemini-live` implement the tiny `firstAudioOutput(raw)` hook on `ExecutionHost` (`#109` wires
  the same 3-line hook for `cascade`); pure `executions/` Performers stay unchanged.

---

## Single-PR specification (refined)

Fits cleanly into one PR with no upstream dependency on `#109` (can land anytime on `main`; when
`#109` lands, `host/executions/cascade.ts` implements the same `firstAudioOutput(raw)` hook).

### Expected behavior

- `diagnosticCatalog.ts` and `hostDiagnostics.ts` add `run.turn_timing` (version `2`) with payload:
  `{ commitId: string, outputId: string, step: string, turnEndedAt: number, firstOutputAt: number, latencyMs: number }`
  (non-negative integer timestamps and `latencyMs = Math.max(0, firstOutputAt - turnEndedAt)`),
  holding no participant words and no prompt text.
- `run.summary` adds optional `turnLatency: { count: number, medianMs: number, maxMs: number }`
  (omitted when `count === 0`) and bumps `run.summary`'s diagnostic version from `2` to `3` per
  `diagnosticCatalog.ts`'s versioning contract.
- `ExecutionHost<Raw, Command>` (`worker/runtime-core/host/execution.ts`) adds a read-only
  `firstAudioOutput(raw: Raw): string | null` hook returning an output identifier when `raw` marks
  the first audio of an agent reply:
  - `realtime` (`host/executions/realtime.ts`): matches `raw.type === "output_audio_buffer.started"`
    and returns `raw.response_id`.
  - `gemini-live` (`host/executions/geminiLive.ts`): matches `raw.type === "model.audio"` and
    returns a stable turn identifier (for example `turn:${raw.turn}`).
  - `cascade` (wired in `#109` or follow-up once `#109` merges): matches the first TTS audio chunk
    of an output and returns its `outputId`.
- Pairing rules in `hostedRun.ts`:
  - Records a pending turn `{ commitId, step, turnEndedAt: at }` on a live pass where
    `result.report.event === "participant_turn_ended"`, from the participant commit filed last
    since the previous turn's end, when it is not ignored: in that same pass on Realtime, or in an
    earlier pass on Gemini Live (corrected on 2026-12-15, see below).
  - Ignores `ignored: true` commits (leaked speech under `not_allowed`), ignores the opening agent
    reply (no pending turn), and ignores outputs while `phase !== "live"` (so `closing` farewells
    triggered by `finish` or `timebox_reached` are never paired with an earlier live turn).
  - If two non-ignored participant commits occur before first audio arrives, replaces the pending
    turn with the latest commit; once `firstAudioOutput(raw)` fires during `live`, emits one
    `run.turn_timing` record, feeds `latencyMs` into `runSummary`, and clears the pending turn so
    the turn is never double-counted.
  - Keeps pending turn state in memory only, so a Durable Object restart resets it cleanly and never
    emits fake latency across a restart.
- `tests/voice/voice.pw.ts` extracts `latencyMs` values from `run.turn_timing` rows in the
  diagnostics it already reads, annotates them for `tests/voice/reporter.ts` into
  `ScenarioResult.turnLatenciesMs`, and `tests/voice/report.ts` prints one concise latency summary
  line per execution in `report.md` (for example,
  `Turn latency (turn-end to first audio): median 620 ms, max 940 ms (9 turns)` or `n/a` when zero
  timed turns), without widening the scenario table columns.
- Keyless `pnpm check` passes with zero new ratchets or Knip findings: host tests verify Realtime
  and Gemini Live first-audio hooks, all pairing edge cases, restart clearing, and `run.summary`
  rollup; `tests/voice/report.test.ts` verifies Markdown summary formatting across timed and
  zero-turn scenarios.

### Design decisions

- Keep pure `worker/runtime-core/` (`executions/contract/events.ts`, `routeTable.ts`, `lifecycle/`,
  `record/`, `storedState.ts`, and `histories.test.ts`) untouched: turn timing is purely a host
  diagnostic observation (`D15`), never Run state.
- Use `ExecutionHost.firstAudioOutput(raw)` rather than `output_started` (which fires on OpenAI's
  `response.created` before inference begins) or `output_words_produced` (which fires at different
  stages on Realtime, Gemini Live, and Cascade).
- Compute `medianMs` as the rounded middle value (or rounded average of the two middle values for an
  even count) across the Run's recorded `latencyMs` samples in `runSummary.ts`, and compute the
  execution-level median and max across all scenarios' `turnLatenciesMs` in `tests/voice/report.ts`.
- Keep `ScenarioResult.turnLatenciesMs` optional in `tests/voice/report.ts` so decoding stays
  backwards-tolerant for any scenario that failed before diagnostics were read.
- Take both timestamps from the host's passes (`turnEndedAt` is the time of the pass that handled
  the turn's end, `firstOutputAt` the time of the pass that handled the first-audio message), never
  from an execution's own clock such as Gemini Live's playhead `startsAt`, so every execution is
  timed from the same observation point. A pass counts as live when the Run is live once the pass
  is done: a pass that leaves `live` clears the pending turn. The pairing lives in
  `host/turnTiming.ts`, and each execution's first-audio match in its own small module beside its
  host part (`host/executions/realtimeFirstAudio.ts`, `host/executions/geminiLiveFirstAudio.ts`).

### Correction: the pairing rule on Gemini Live (2026-12-15)

The pairing rule above was first written from Realtime's event order: a turn waited only when the
pass that handled `participant_turn_ended` also filed its non-ignored `participant_commit`. That
holds on Realtime, which files the commit as the turn ends. Gemini Live files the commit earlier,
on `participant_words_heard`, as soon as it hears the turn's first words, and its turn's end files
nothing new, so no Gemini Live turn was ever timed: the paid `gemini-live` voice run on the PR's
first head reported `n/a (0 turns)`, with a live turn and its reply in its hesitation scenario.

The rule now reads the turn from the commit filed last since the previous turn's end, whichever
pass filed it, and every other rule stays:

- `turnEndedAt` is still the time of the pass that handled `participant_turn_ended`, not of the
  pass that filed the commit.
- An ignored commit never counts, whichever pass filed it: Realtime marks it ignored as the turn
  ends, Gemini Live as it hears the first words. A commit filed again, as Gemini Live does with the
  step its turn ended in, stays ignored once it was, as the Record keeps it.
- A turn's end with no commit filed since the previous end times nothing: an older commit never
  ends twice.
- The opening reply is never timed, back-to-back turns are timed from the latest, first audio
  clears the turn waiting, nothing outside `live` is timed (a pass that leaves `live` also clears a
  commit heard and not yet ended), and a restart clears what is held in memory.

The keyless tests now also run Runs on Gemini Live and on Realtime through the simulated host, with
their real performers and fake providers, and feed every pass they ran to the timer, so each
execution's own order is checked (`host/turnTiming.test.ts`). For that, the simulated host's
passes (`run/simulation.testing.ts`, test support) also show the driver message each handled and
what each filed in the Record, as the host sees them, and the property-based oracle's runner reads
those passes as of any execution (`Host` in `run/histories/runner.testing.ts`, whose raw message
type goes from `never` to `unknown`). No production module of `run/` changes, and the oracle checks
what it checked.

---

## Out of scope

- Displaying turn latency in Lab's UI or storing it in Lab's D1 database.
- Adding turn timing to `RuntimeTerminalResult` delivered to applications.
- Cascade internal stage breakdown (`llm_first_token` / `tts_first_audio`).
- Browser-perceived audio-to-audio latency measurement in Chromium (includes VAD silence wait and
  network RTT; stays outside Runtime diagnostics).
