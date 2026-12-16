# Milestone 2: Turn timing diagnostics (shape and refinement)

Parent roadmap: [m1-m2-provider-led-core.md](m1-m2-provider-led-core.md). Preceding M2 plans:
[m2-ws-media-gemini-live.md](m2-ws-media-gemini-live.md) (`#91`) and
[m2-cascade-voice.md](m2-cascade-voice.md) (`#107`).

Status: **parked on 2026-12-15.** The boundary shape and single-PR refinement below were confirmed
on 2026-12-10, tracked in [#117](https://github.com/meaningfool/voiceflare/issues/117), and
built in [#121](https://github.com/meaningfool/voiceflare/pull/121), which was not merged. They stay as the record of
what was planned; the [outcome](#outcome-2026-12-15) says what the build and its paid runs showed
and why the work was parked.

## Outcome (2026-12-15)

- **Built, not merged.** [#121](https://github.com/meaningfool/voiceflare/pull/121) implements this plan on branch
  `claude/beautiful-galileo-5q85xl-117` (head `2354d03`; the PR is a draft). Its keyless checks
  and the paid voice suite on `realtime` and `gemini-live` passed.
- **The pairing rule below was wrong for Gemini Live.** It assumed Realtime's order, where a turn's
  commit is filed by the pass that ends it. Gemini Live files the commit when the participant's
  words are first heard, so the first build (`7cbc303`) never timed a Gemini Live turn; `5372248`
  fixed it on the branch.
- **The measure does not hold.** Neither provider tells Runtime when the participant stopped
  speaking: both "turn end" marks are provider messages sent after end-of-speech detection, which
  is most of what the participant waits.
  - Gemini Live's `activity_end` arrives in the same burst as the reply's first audio: both timed
    turns read 5 ms, while the participant waited about 2.2 s after the microphone went quiet,
    2 s of it the Run's own `silenceDurationMs`.
  - Realtime's `input_audio_buffer.committed` does precede the reply, but no scenario of the voice
    suite has a live turn answered by live audio, so its report always reads `n/a (0 turns)`.
  - So the two numbers are neither meaningful nor comparable, and shaping decision 2's "same
    physical milestone on every voice execution" does not hold.
- **Decision.** The maintainer parked the work ([#121](https://github.com/meaningfool/voiceflare/pull/121#issuecomment-7742870089),
  [#117](https://github.com/meaningfool/voiceflare/issues/117#issuecomment-7742873342)). Latency is approached
  from the browser instead, as part of the eval work: end of participant speech to first agent
  audio heard, measured in the voice suite for any setup, which this plan had left out of scope.
  The branch's `host/turnTiming.ts` and its tests remain available if Cascade's stages ever need
  timing inside Runtime.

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

- MODIFIED **Run Controller**: observes non-ignored `participant_turn_ended` passes and each
  execution host adapter's first-audio observation in `hostedRun.ts`, recording `run.turn_timing`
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
    `result.report.event === "participant_turn_ended"` and
    `fact?.kind === "participant_commit" && !fact.ignored`.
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

---

## Out of scope

- Displaying turn latency in Lab's UI or storing it in Lab's D1 database.
- Adding turn timing to `RuntimeTerminalResult` delivered to applications.
- Cascade internal stage breakdown (`llm_first_token` / `tts_first_audio`).
- Browser-perceived audio-to-audio latency measurement in Chromium (includes VAD silence wait and
  network RTT; stays outside Runtime diagnostics).
