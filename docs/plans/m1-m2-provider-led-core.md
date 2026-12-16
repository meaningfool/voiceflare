# Provider-led core (M0, M1, M2)

Status: M0 is done. M1's VoiceFlare scope (items 1–8 under
[#13](https://github.com/meaningfool/voiceflare/issues/13)) landed in PRs #20–#25, and its
post-review follow-ups [#26](https://github.com/meaningfool/voiceflare/issues/26) and
[#27](https://github.com/meaningfool/voiceflare/issues/27) are done. The M1 hardening under
[#61](https://github.com/meaningfool/voiceflare/issues/61) is done, with its follow-ups
[#73](https://github.com/meaningfool/voiceflare/issues/73),
[#75](https://github.com/meaningfool/voiceflare/issues/75) and
[#76](https://github.com/meaningfool/voiceflare/issues/76), and the M1 exit gate below passed: the
live voice suite passed 9 of 9 on OpenAI Realtime on
[#68](https://github.com/meaningfool/voiceflare/pull/68). Next is the one-time port back to
EventPulse (item 9), which EventPulse tracks. M2 is not built yet.

M0, M1 and M2 introduce **no runtime-led concepts**. They establish a clean, tested, provider-led
runtime on voiceflare. Do not add speculative hooks for post-M2 features during these milestones;
the [runtime-led direction](runtime-led-direction.md) note holds what comes after, unshaped. Every
milestone keeps the [runtime invariants](../invariants.md).

## Decisions this plan follows

- **voiceflare is the upstream repository** for all runtime plans, research and code. Runtime
  issues are tracked here.
- **One-time port back to EventPulse after M1.** Once M1 finishes, its pure provider-led Realtime
  core ports back to EventPulse once. EventPulse stays Realtime-only after that. Any sync after M2
  is optional and not assumed.
- **Core names drop "interview" in M1**, before the port-back, since voiceflare covers more than
  interviews: for example the core's folder is `worker/runtime-core/`, like its lint plugin,
  `tools/oxlint/runtime-core/`. [#76](https://github.com/meaningfool/voiceflare/issues/76)
  finished it on the Runtime side, Lab keeping its own names: the speaker is the agent, the session
  the conversation or the Run, and the Run's SQLite tables are `run_*`. The store renames an
  object's tables from their former `interview_*` names in place when it opens, the path
  EventPulse's objects take at the port-back.
- **Local secrets stay in `.dev.vars`**, managed with `pnpm keys`. Varlock was dropped.

---

## Milestone 0: Cutover from EventPulse (done)

Delivered under [#1](https://github.com/meaningfool/voiceflare/issues/1):

1. **Code transfer:** [#2](https://github.com/meaningfool/voiceflare/issues/2). EventPulse's
   post-Alchemy Runtime and Lab, running locally under Alchemy, with voiceflare's Worker and
   database names. The pure Vitest core tests are kept, the `stack/` Alchemy harness is trimmed to
   Runtime and Lab, and one keyless Lab Playwright smoke test replaces the two Lab browser suites.
   Cascade is kept.
2. **Home setup:**
   - [#4](https://github.com/meaningfool/voiceflare/issues/4): the lint policy in one
     `.oxlintrc.json` (oxfmt, `effect-tsgo oxlint`, the boundary rules, the `runtime-core` fence,
     and `no-restricted-imports` folder rules in place of the old interview design check), a husky
     and lint-staged pre-commit hook, and the `checks.yml` and `voice.yml` workflows.
   - [#3](https://github.com/meaningfool/voiceflare/issues/3): the curated
     [research](../research/README.md), the [invariants](../invariants.md), this plan, `AGENTS.md`
     and the [operations guides](../operations/).
   - Varlock was dropped: local development keeps `.dev.vars` and `pnpm keys`.
3. **Lean live voice gate:** [#5](https://github.com/meaningfool/voiceflare/issues/5). A small
   Playwright suite on `@meaningfool/browser-audio-testkit` covers four scenarios (normal finish
   with and without farewell, Stop mid-speech, time limit, interruption). It passed 7 of 7 on
   OpenAI Realtime in
   [voice run 47384721686](https://github.com/meaningfool/voiceflare/actions/runs/47384721686).
   The leaked-speech test found
   [#10](https://github.com/meaningfool/voiceflare/issues/10) and stays outside the default run as a
   known gap.

**M0 exit gate:** `pnpm check` passes (pure tests, the slim Alchemy Durable Object harness, lints,
types), the keyless Lab smoke test passes, `pnpm dev` runs a live local call,
`alchemy-cutover-baseline` is tagged, and the four-scenario live voice suite passes on OpenAI
Realtime.

**M0 is done.** `alchemy-cutover-baseline` is an annotated tag on `db5f05a`, the merge of
[#2](https://github.com/meaningfool/voiceflare/issues/2), after a live local call through
`pnpm dev` was confirmed. It keeps Cascade's provider wire code reachable after M1 deletes Cascade,
because M2 takes that code from it.

---

## Milestone 1: Pure provider-led core on Realtime

Goal: shrink the core down to a clean, minimal provider-led Realtime runtime and port it back to
EventPulse once. See [m1-provider-led-core.md](m1-provider-led-core.md) for M1's boundary shape,
chosen slices, and refinement decisions.

1. **One provider-led set-up** (done in [#16](https://github.com/meaningfool/voiceflare/issues/16)).
   - Merge Original and Goodbye into one set-up contract (`provider-led-input/v1`): `instructions`,
     `finishToolDescription` (tool `finish`), `durationMs`, optional `farewell`, and optional
     `maximumClosingDurationMs` (default 45 s). No backward compatibility with the old contracts.
2. **Delete Cascade from the core** (done in
   [#14](https://github.com/meaningfool/voiceflare/issues/14)).
   - Remove Cascade execution, Cascade providers, Cascade stand-ins, Lab Cascade panel, catalog
     entries, and Cascade tests.
   - The Alchemy stack tests run keyless on a local-only fake Realtime driver, and the Chromium Lab
     smoke test verifies boot, catalog, and missing `OPENAI_API_KEY` state without WebRTC.
3. **Delete capability layer and unused preemptive machinery** (done in
   [#15](https://github.com/meaningfool/voiceflare/issues/15)).
   - Remove `capabilities/`, per-capability conformance tests, `requires`, `View<Caps>`,
     `held_reply`, live `verbatim_sentence`, and the unused `tasks/` runner (`tasks/runner.ts`,
     `host/tasks.ts`).
4. **Retire old Questions** (done in [#15](https://github.com/meaningfool/voiceflare/issues/15)).
   - Delete `designs/questions/`, its Lab preset, and catalog entry.
5. **Simplify Realtime execution** (done in
   [#15](https://github.com/meaningfool/voiceflare/issues/15)).
   - Remove `moveProcedure`, `suppressed` turns, and cutting `speak` (`inFlight: "cut"`). Keep
     `reply`, `closing`, and `X2` cancellation for the finish hand-off only.
6. **Fix [#10](https://github.com/meaningfool/voiceflare/issues/10)** (done in
   [#10](https://github.com/meaningfool/voiceflare/issues/10), follow-up fixes in
   [#26](https://github.com/meaningfool/voiceflare/issues/26)).
   - Accept OpenAI Realtime WebRTC's server-side audio-clear behavior (keeping browser microphone
     switch-off as Realtime WebRTC's audio-continuity protection and Runtime's phantom-turn
     suppression), fix Runtime's Record so unexpected `output_audio_buffer.cleared` or
     `conversation.item.truncated` events mark the reply `cut: true` without overwriting streamed
     text, and clarify Invariant 8 in [invariants.md](../invariants.md) accordingly.
   - Update the known-gap test "4. Interruption not allowed ignores leaked speech" to verify zero
     counted participant turns and truthful `cut: true` on OpenAI truncation, pass it on OpenAI
     Realtime, drop its `@known-gap` tag, and return it to the default voice run.
7. **Neutral core naming** (done in [#17](https://github.com/meaningfool/voiceflare/issues/17)).
   - The core lives in `worker/runtime-core/`, with its overrides in `.oxlintrc.json`; its
     diagnostics are `run.*`, and its Record's speaker is `agent`.
   - The comments in the core's modules, elsewhere in `worker/` and in
     `scripts/check-effect-diagnostics.ts` no longer refer to EventPulse's earlier runtime or to
     its application code, neither of which voiceflare has. The test suite audit
     ([#18](https://github.com/meaningfool/voiceflare/issues/18), second pass in
     [#27](https://github.com/meaningfool/voiceflare/issues/27)) removed its last two traces: the
     tests' comparisons with it, and the code that ended a Run it stored in a Durable Object,
     which no voiceflare object holds. The port back to EventPulse (step 9) decides whether
     EventPulse still needs that code.
8. **Retire the runtime target design** (done in
   [#17](https://github.com/meaningfool/voiceflare/issues/17)).
   - The design inherited from EventPulse is deleted, together with the header comments in the
     core that pointed to it. It stays readable at the `alchemy-cutover-baseline` tag.
9. **One-time port back to EventPulse.**
   - Port M1's clean provider-led Realtime core into EventPulse and verify EventPulse's Realtime
     voice gate passes.
   - EventPulse's receiver of terminal results must accept the `lost` outcome
     ([#75](https://github.com/meaningfool/voiceflare/issues/75)): Runtime sends it for a Run whose
     stored state no longer decodes once the Run got its provider call, so that whether it went
     live is unknown. It carries a failed start's fields and no transcript, and is filed as a
     failure. A receiver from before it refuses the result.

**M1 exit gate:** `pnpm check` passes, keyless Lab smoke test passes, and the four-scenario live
voice suite passes on OpenAI Realtime (locally or via `voice.yml`), with #10's test back in the
default run.

---

## Milestone 2: Provider-led everywhere

Goal: fill out the remaining provider-led voice executions (WebSocket speech-to-speech and Cascade
voice) cleanly without adding runtime-led concepts. Cross-execution turn timing diagnostics were
part of this goal until they were parked on 2026-12-15 (item 3).

0. **Shared WebSocket media (`ws-media-v1`) and Gemini 4 Live (decided in [#89](https://github.com/meaningfool/voiceflare/issues/89)).**
   - Once the EventPulse M1 port-back gate opens and prerequisites
     [#67](https://github.com/meaningfool/voiceflare/issues/67) and
     [#81](https://github.com/meaningfool/voiceflare/issues/81) land, shape and build the neutral
     full-duplex browser-to-DO media layer (`ws-media-v1`) together with `gemini-live` as its first
     consumer, following [ws-media-v1.md](ws-media-v1.md).
   - Cascade voice below then plugs into the same `ws-media-v1` media layer instead of rebuilding a
     Cascade-specific media contract. Phonic 1.1 stays parked until data retention is settled.
   - #67 decouples the shared host from Realtime: each execution brings its own drivers and
     diagnostic kinds and applies the voice Gate's options at its own edge, the host reads the
     provider keys its declared executions name, the stored Start's reply is a union by connection
     profile (`storedVersion` 10), and Lab's start answer is one variant per profile, `realtime-v1`
     or `ws-media-v1`.
   - #81 splits the property-based oracle in `worker/runtime-core/run/histories/`: a shared runner
     with the lifecycle's actions, the invariants every execution keeps, and one module per
     execution with its world, its own actions, its coverage table and its own invariants, Realtime
     first. `gemini-live` brings its own module
     ([#91](https://github.com/meaningfool/voiceflare/issues/91)).
   - See [m2-ws-media-gemini-live.md](m2-ws-media-gemini-live.md) for `#91`'s confirmed boundary
     shape, four-PR slicing (`#97` -> `#98` -> `#99` -> `#100`), and refined decisions (including
     dropping the per-turn DO input gate in favor of Gemini's native `NO_INTERRUPTION` plus browser
     mic mute and Runtime phantom-turn suppression).

1. **Cascade with voice (rebuilt clean for provider-led).**
   - Smallest working form: one default provider per part (Soniox STT/TTS + Cerebras LLM, pulling
     proven wire adapters from `alchemy-cutover-baseline`), runtime-enforced `interruption`
     (`allowed` | `not_allowed`), and decoupled language validation (Start accepts a language tag;
     each execution validates support against its chosen provider and voice).
   - Additions: optional second providers (Gradium STT/TTS, OpenAI Responses LLM) with
     voice/language validation, free stand-in providers (restoring a free path for the live voice
     E2E suite), and the Lab Cascade panel.
   - See [m2-cascade-voice.md](m2-cascade-voice.md) for
     [#107](https://github.com/meaningfool/voiceflare/issues/107)'s confirmed Cascade voice
     boundary shape, three-PR slicing (`#108` -> `#109` -> `#110`, after `#91`), and refined
     decisions (strict explicit `executionSettings` with uniform per-provider catalog discovery
     across every execution, moving `reasoningEffort` into `executionSettings`, required decoupled
     BCP 47 language validation, 1x real-time `MediaSession` pacing, core `GateOpen` + reconnect
     buffering, native TTS timestamps, Stop STT flush, and lean stand-ins scoped to `stack/` and
     `lab-smoke` rather than `pnpm test:voice`).
2. **Text channels (dropped from M2 on 2026-12-10).**
   - **Realtime and Gemini Live text (dropped):** retrofitting text onto audio-coupled speech-to-speech
     executions adds significant complexity to test a different turn path and modality than live
     voice, and runtime-led does not live on them.
   - **Cascade text (deferred to runtime-led):** provider-led prompt evals need no Runtime
     machinery and stay simpler outside VoiceFlare. Cascade text simulation (`text-v1`) moves to
     [runtime-led-direction.md](runtime-led-direction.md), where multi-node designs and decision
     models will actually shape and exercise it.
3. **Turn timing diagnostics (parked on 2026-12-15, out of M2).**
   - Asked for: record turn-end to first audio output on every voice execution (`realtime`,
     `gemini-live`, and `cascade`) to compare speech-to-speech and Cascade latency directly
     ([#117](https://github.com/meaningfool/voiceflare/issues/117), shaped in
     [m2-turn-timing.md](m2-turn-timing.md)).
   - Built in [#121](https://github.com/meaningfool/voiceflare/pull/121) and not merged. Paid runs showed that a
     Runtime-side "turn end" is a provider message sent after end-of-speech detection: Gemini Live's
     arrives with its reply's first audio, so its turns measured about 5 ms while the participant
     waited about 2.2 s, and the Realtime suite never produced a timed turn. The numbers were
     neither meaningful nor comparable ([outcome](m2-turn-timing.md#outcome-2026-12-15),
     [decision](https://github.com/meaningfool/voiceflare/pull/121#issuecomment-7742870089)).
   - Next: latency is approached from the browser, as part of the eval work: end of participant
     speech to first agent audio heard, measured in the voice suite for any setup. #117 is to be
     re-shaped from there ([#117 comment](https://github.com/meaningfool/voiceflare/issues/117#issuecomment-7742873342)).

**Explicitly out of M2 (deferred until runtime-led needs them):**

- Text channels (`text-v1` on Cascade) and simulated LLM participant personas (revisit when
  runtime-led designs and decision models exist to exercise them).
- Browser typing UI in the Lab for text channels.
- Dedicated capstone projects for M1 or M2 (one realistic Lab preset is enough).

**M2 exit gate:** `pnpm check` passes (including `pnpm test:stack` across `realtime`, `gemini-live`,
and `cascade` stand-ins), keyless `pnpm test:lab-smoke` passes (Realtime missing-key state,
keyless `ws-media-v1` call on Gemini Live stand-in, and Cascade catalog-driven settings plus
missing-credential state), and approved paid live voice runs pass on `realtime` (through
`voice.yml`), and on `gemini-live` and `cascade` (in the session itself: Soniox + Cerebras full
suite, plus a Gradium + OpenAI Responses spot-check). Turn timing diagnostics left the gate when item 3 was parked on 2026-12-15.
