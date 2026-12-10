# Milestone 2: `ws-media-v1` and Gemini 4 Live (shape, slices and refinement)

Parent roadmap: [m1-m2-provider-led-core.md](m1-m2-provider-led-core.md). Design note:
[ws-media-v1.md](ws-media-v1.md). Tracked under parent
[#91](https://github.com/meaningfool/voiceflare/issues/91) (`#97` -> `#98` -> `#99` -> `#100`).
Prerequisites [#67](https://github.com/meaningfool/voiceflare/issues/67) (PR
[#93](https://github.com/meaningfool/voiceflare/pull/93)),
[#81](https://github.com/meaningfool/voiceflare/issues/81) (PR
[#94](https://github.com/meaningfool/voiceflare/pull/94)), and
[#74](https://github.com/meaningfool/voiceflare/issues/74) (PR
[#96](https://github.com/meaningfool/voiceflare/pull/96)) are merged on `main`. Every slice keeps
all nine [runtime invariants](../invariants.md) and keeps all `#30` testing guardrails at `0`.

## Shaping decisions (2026-12-10)

1. **No per-turn DO input gate on speech-to-speech executions (supersedes the DO gate in
   [ws-media-v1.md](ws-media-v1.md)).**
   - On speech-to-speech models (`realtime`, `gemini-live`), the provider owns the turn loop.
     Enforcing a per-turn DO `drop` gate introduces late-close races, playhead-drift reopen races
     (376 ms vs. 138 ms `ACTIVITY_START` latency in the `#86` probe), and stale cushion-timer races,
     while creating an illusion of a guarantee Runtime cannot keep.
   - Instead, `gemini-live` uses the same honest three-layer model as `realtime`: browser mic mute
     during local playback as best-effort protection, Gemini's native
     `activityHandling: "NO_INTERRUPTION"` to ignore overlapping speech on Google's server clock,
     and Runtime Invariant 8 phantom-turn suppression plus truthful `cut: true` recording.
   - The DO browser-media layer only holds a one-way latch that drops incoming PCM frames before the
     Run goes `live`. `silence` mode, the 150 to 200 ms gate-reopen cushion, and the scoped
     keepalive timer are dropped from `#91`. Cascade will enforce `not_allowed` directly in its own
     execution later, where VoiceFlare owns the full STT, LLM, and TTS loop.
2. **Ultra-lean `worker/media/` extracted after live verification.**
   - Keep the wire contract (`worker/shared/contracts/wsMedia.ts`) and browser client
     (`src/apps/lab/wsMediaClient/`) neutral from the first vertical PR.
   - Build the Durable Object `ws-media-v1` handling concretely inside `gemini-live` first, prove it
     live, then extract only the concrete pieces both `gemini-live` and future Cascade need into
     `worker/media/` (no speculative multi-transport SFU wrapper).
3. **Execution host plugins live in `worker/runtime-core/host/executions/`.**
   - Top-level `worker/runtime-core/host/` stays strictly generic hosting (`hostedRun.ts`,
     `hostRun.ts`, `store.ts`, `delivery.ts`, `operations.ts`, `declaration.ts`).
   - Per-execution host adapters (`realtime.ts`, `geminiLive.ts`, later `cascade.ts`) live under
     `worker/runtime-core/host/executions/`, preserving the one-way lint fence from `host/` to
     `executions/`.
4. **Gemini execution settings surfaced in Runtime and Lab.**
   - `gemini-live` defines and validates its own `executionSettings` contract on Runtime and gets a
     Gemini settings panel in Lab (separate PR after the default-settings vertical call lands).
5. **Keep `"en" | "fr"` at the Start boundary in `#91`.**
   - Do not modify `runtimeStart.ts` or Realtime's language validation in `#91`. `gemini-live` maps
     `"en"` to `"en-US"` and `"fr"` to `"fr-FR"` internally. General BCP 47 language decoupling
     stays deferred to Cascade voice.
6. **One shared, trimmed live voice suite (`pnpm test:voice` and `voice.yml`).**
   - Trim the 9-test Realtime suite down to 6 shared scenarios (adding 1 Gemini-specific 1.5 s
     hesitation test in PR 2) and add an `execution` selector (`realtime` | `gemini-live` | `all`,
     defaulting to `realtime`) so paid runs target only the chosen execution.

---

## Boundary shape

### Level 1 (external boundaries)

Resources of Runtime:

- MODIFIED **Conversation catalog**: available conversation and execution combinations, their
  connection profiles, required credentials, usage declarations, and warnings.
- MODIFIED **Run**: one live conversation session with its lifecycle, setup, media connection,
  transcript Record, and terminal result.
- MODIFIED **Run diagnostics**: structured diagnostic events and per-turn usage emitted by a Run.

**Caller (Lab / Application) <-> Runtime**: MODIFIED, adds `provider-led` on `gemini-live` over
`ws-media-v1`, Gemini execution settings validation, sub-10-minute duration cap, and
Durable-Object-carried audio.

- Interfaces: Runtime HTTP and Worker RPC surface · `ws-media-v1` media WebSocket (`/attachment`,
  NEW)
- Run conversations (core)
  - MODIFIED Inspect catalog and validate input: observes **Conversation catalog** (adds
    `provider-led-gemini-live` with `ws-media-v1` and `GEMINI_API_KEY`, and validates `gemini-live`
    `executionSettings`)
  - MODIFIED Start a Run: produces **Run** (accepts `ws-media-v1` starts with `gemini-live`
    `executionSettings`, keeps `"en" | "fr"` language, returns PCM formats, and refuses
    `durationMs + maximumClosingDurationMs >= 600_000`)
  - NEW Stream live voice audio: mutates **Run** [`ws-media-v1` media WebSocket] (carries raw binary
    16 kHz / 24 kHz PCM and JSON control messages `output.*`, `media.ending`, and `output.played`,
    drops frames before `live`, trims cut replies to the playhead, and enforces `not_allowed` via
    Gemini's native `NO_INTERRUPTION` plus Runtime phantom-turn suppression)
  - MODIFIED Stop a Run: mutates **Run** (cancels active `ws-media-v1` output and closes the Gemini
    socket immediately)

**Diagnostics Consumer (Lab / Voice Suite / Operator) <-> Runtime**: MODIFIED, adds `gemini-live`
diagnostic events and per-turn token usage.

- Interfaces: Runtime diagnostics log · `/diagnostics` route
- Inspect Run diagnostics (core)
  - MODIFIED Read Run diagnostics: observes **Run diagnostics** (resolved model version,
    `output.played` drift, Gemini provider diagnostics, and per-turn `usageMetadata`)

Resources of Lab Web App:

- MODIFIED **Conversation setup**: the operator's selected catalog combination, provider-led fields,
  and execution-specific settings.
- MODIFIED **Lab Run**: a live or archived conversation run in Lab, with its browser audio session,
  transcript, and diagnostics.

**User <-> Lab Web App**: MODIFIED, lets the operator select `Provider-led · Gemini Live`, configure
Gemini execution settings, and conduct a live call over `ws-media-v1`.

- Interfaces: Lab browser UI · Lab HTTP and WebSocket API (`/_api/...`,
  `/_api/runtime/runs/:runId/media` NEW active use)
- Run live conversations (core)
  - MODIFIED Configure conversation setup: mutates **Conversation setup** (selects
    `Provider-led · Gemini Live`, shows missing `GEMINI_API_KEY` state, and exposes a Gemini
    execution settings panel)
  - MODIFIED Conduct a live voice conversation: produces **Lab Run** · mutates **Lab Run** (captures
    16 kHz PCM via `AudioWorklet`, plays 24 kHz PCM over `ws-media-v1`, mutes mic during local
    playback under `not_allowed` as best-effort protection, silences playback immediately on Stop,
    and honours `graceful_agent_completion` vs. `hard_stop`)

Resources of Local Runtime & Lab:

- MODIFIED **Local dev and test stage**: Alchemy local configuration, provider secrets
  (`OPENAI_API_KEY` and `GEMINI_API_KEY`), and build-gated local stand-ins.
- MODIFIED **Verification run**: keyless checks (`pnpm check`, `pnpm test:lab-smoke`) and paid live
  voice runs (`pnpm test:voice`, `voice.yml`).

**Operator / Automated Verification Suites <-> Local Runtime & Lab**: MODIFIED, adds keyless
`gemini-live` and `ws-media-v1` verification and a lean multi-execution paid voice suite.

- Interfaces: Local CLI and Alchemy stage (`pnpm dev`, `pnpm keys`, `pnpm check`,
  `pnpm test:lab-smoke`, `pnpm test:voice`) · GitHub Actions `voice.yml`
- Verify Runtime and Lab (core)
  - MODIFIED Run keyless checks: produces **Verification run** · observes **Local dev and test
    stage** (adds a `gemini-live` world to `histories/` and a build-gated local `gemini-live`
    stand-in for `pnpm test:stack` and `pnpm test:lab-smoke`)
  - MODIFIED Run paid live voice suite: produces **Verification run** · observes **Local dev and
    test stage** (trims the scenario matrix to 6 shared scenarios, adds an `execution` selector
    `realtime | gemini-live | all` defaulting to `realtime`, wires `GEMINI_API_KEY`, and verifies
    live `models/gemini-4-live` including a 1.5 s hesitation check under `not_allowed`)

### Level 2 (inside Runtime)

Components inside Runtime:

- MODIFIED **Run Controller**: owns durable Lifecycle, timers, Record, delivery, and catalog; moves
  execution host plugins into `worker/runtime-core/host/executions/`; serves `Caller` and
  `Diagnostics Consumer`.
- MODIFIED **Execution** (`realtime` and NEW `gemini-live` variants): translates between Run
  Controller commands/events and each provider protocol; serves `Caller › Run conversations`.
- NEW **Media Session** (`worker/media/`, extracted in Slice 4): lean `ws-media-v1` Durable Object
  browser-audio component shared by `gemini-live` and future Cascade; serves
  `Caller › Stream live voice audio`.

Resources of Media Session:

- NEW **Audio session**: one Run's attached browser audio stream, pre-live latch, single active
  output slot, and playhead position.

**Execution <-> Media Session**: NEW (extracted in Slice 4), gives `ws-media-v1` executions a
minimal browser-audio contract with no per-turn input gate or multi-transport abstraction.

- Interfaces: Durable Object internal `MediaSession` contract (`worker/media/`, backed by
  `ws-media-v1`)
- Relay and control Run audio (core)
  - NEW Exchange Run audio: mutates **Audio session** (accepts one browser attachment, drops frames
    until `live`, forwards 16 kHz participant PCM in and 24 kHz agent PCM out in non-overlapping
    outputs, tracks playhead for `PlaybackEnd`, and surfaces `output.played` diagnostics)
  - NEW Cancel active output: mutates **Audio session** (sends `output.cancelled`, drops remaining
    provider audio, and reports played duration in ms)
  - NEW Close audio session with ending strategy: mutates **Audio session** (sends
    `media.ending { strategy }` before closing the attachment)

Resources of Google Gemini Live API:

- NEW **Model metadata**: resolved version string for `models/gemini-4-live`.
- NEW **Gemini Live session**: one bidirectional voice model session on `models/gemini-4-live`.

**Execution (gemini-live) <-> Google Gemini Live API**: NEW, connects `gemini-live` to Google's
Gemini 4 Live API.

- Interfaces: `v1beta` `BidiGenerateContent` WebSocket (`x-goog-api-key` header) ·
  `GET /v1beta/models/gemini-4-live` HTTP API
- Run a Gemini Live voice session (core)
  - NEW Resolve model version: observes **Model metadata** [`GET /v1beta/models/gemini-4-live`]
  - NEW Conduct bidirectional voice session: produces **Gemini Live session** · mutates **Gemini
    Live session** [`BidiGenerateContent` WebSocket]

---

## Slicing strategy and refined slice specifications

**Chosen strategy: 4-PR hybrid (upfront Realtime enabling slice, vertical `gemini-live` in Runtime
and Lab with fixed defaults, Gemini settings in Runtime and Lab, then lean `worker/media/`
extraction).**

Tradeoff: Clears the `host/executions/` layout and live voice suite trim safely on Realtime first,
delivers a complete working browser-to-Gemini call with all 9 invariants and zero `knip
--production` dead code in Slice 2, separates tunable settings into Slice 3, and extracts only the
battle-tested `worker/media/` `Media Session` in Slice 4 once real Gemini runs have validated it.

### Slice 1: Enabling slice on Realtime (`host/executions/` layout and lean multi-execution voice suite)

- **Boundary changes:** Internal `Runtime` (`worker/runtime-core/host/executions/` layout with
  `realtime` routed through it); `Operator / Automated Verification Suites <-> Local Runtime & Lab`
  (trimmed live voice suite and `execution` selector, proven on `realtime`).
- **Expected behavior:**
  - `worker/runtime-core/host/realtimeHost.ts`, its test, and `realtimeGate.ts` live under
    `worker/runtime-core/host/executions/` with zero behavior change to Realtime.
  - `pnpm test:voice` and `.github/workflows/voice.yml` accept an `execution` selector
    (`VOICE_EXECUTION` locally, `execution` dispatch input in CI, defaulting to `realtime`).
  - The default live voice suite runs 6 shared scenarios on Realtime: `finish-with-farewell`,
    `time-limit-with-farewell`, `stop-while-agent-speaks`, `stop-mid-speech`,
    `interruption-allowed`, and `leaked-speech-ignored`.
  - Keyless `pnpm check` and `pnpm test:lab-smoke` pass with zero new ratchets or Knip findings; one
    maintainer-approved `voice.yml` run passes 6 of 6 on `realtime`.
- **Design decisions:**
  - Drop `finish-without-farewell`, `time-limit-without-farewell`, and `interruption-not-allowed`
    from the paid suite (farewell-free closings stay fuzzed by `histories.test.ts`; browser mic
    muting stays verified in unit and keyless browser tests).
  - Keep `stop-mid-speech` so live `settle_last_answer` behavior stays verified on Realtime.
  - Register only `realtime` in the execution registry in Slice 1 so `knip --production` stays at
    `0`; Slice 2 registers `gemini-live` and `all` into the same table.

### Slice 2: Vertical `gemini-live` over `ws-media-v1` in Runtime and Lab (fixed defaults)

Built in [#98](https://github.com/meaningfool/voiceflare/issues/98). One decision taken while
building it: under `not_allowed`, the agent "speaks", for the commit that speech goes into, while
Gemini's model turn is open, from its first message to its `turnComplete`. Gemini times its turn's
end to playback at real time (#86) and discards speech during its turn under `NO_INTERRUPTION`, so
speech it reports while its turn is open leaked over the agent and is filed ignored, while speech it
reports once its turn closed starts the next turn. Gemini's reply to an ignored commit is never
opened at the page. A second decision came from the first live run: Gemini's opening is asked
for with a call note, not a participant's turn. The live voice suite then passed 7 of 7 on
`models/gemini-4-live` on `68d0668`, the 1.5 s hesitation included, with
`silenceDurationMs: 2000`, which stays the default
([report](https://github.com/meaningfool/voiceflare/pull/106#issuecomment-7589117879)).

The call note did not hold every time, so a third decision replaced relying on it
([#114](https://github.com/meaningfool/voiceflare/issues/114)): Gemini's setup offers no tools, and
Runtime gives them with `contextUpdate` once the opening is over, so `finish` cannot be called during
it. The instructions still reach `systemInstruction` as the caller wrote them. A standalone probe of `models/gemini-4-live` on 2026-12-10
([research snapshot](../research/gemini-4-live-late-tools-probe-2026-12-10.md)), with the live
suite's `finish` prompt, found:

- **The defect is the offer, not the wording.** With the tools in the setup, Gemini called `finish`
  during its opening in 7 of 16 openings, each time after it had started speaking.
- **Adding tools works.** `{"contextUpdate": {"tools": {"tools": [{"functionDeclarations": […]}]}}}`
  is accepted with `BLOCKING` and sends no reply of its own. Sent at the opening's `turnComplete`,
  8 of 8 spoken calls then went through the answer, `finish`, the tools' removal and the farewell.
  `finish` came 2.3 s after the speech ended, as with the tools in the setup. The unwrapped list
  closes with `1007`.
- **Mid-turn also works, but gains nothing.** Sent at the opening's first audio frame (12 runs) or at
  `generationComplete` (1 run), it cut no audio, started no turn and did not change the next turn's
  delay. `turnComplete` is kept: no turn is open then that could use the tools.
- **Speech has to bring the tools too.** When the participant speaks before the opening starts, Gemini
  drops it, sometimes without ever sending its turn: waiting for `turnComplete` alone left 2 of 8 such
  calls with no tools and no reply. Giving the tools as that speech starts left none in 10, and
  10 of 10 barge-ins on an opening being spoken reached `finish`.
- **`toolConfig` does not exist here.** `functionCallingConfig` is refused with `1007` in `setup`, in
  `contextUpdate` and in its `tools`.

So the tools go out at the first of: the opening's turn ending, Gemini cutting it, or the participant
starting to speak, other than over the agent under `not_allowed`. A Run that closes or ends first
never gives them. Each output records as `offered` the tools the session had when its turn started:
none for the opening.

- **Boundary changes:** `Caller <-> Runtime` (catalog, default Start and `<10 min` cap,
  `ws-media-v1` `/attachment`, Stop), `Diagnostics Consumer <-> Runtime`, `User <-> Lab Web App`
  (select `Provider-led · Gemini Live` and `wsMediaClient/` live browser call),
  `Execution (gemini-live) <-> Google Gemini Live API` (concrete DO `ws-media-v1` handling inside
  `gemini-live` for now, plus local stand-in), and `Operator / Automated Verification Suites <->
  Local Runtime & Lab` (`histories/` `gemini-live` world, `stack/` and `lab-smoke` stand-in,
  `GEMINI_API_KEY`, and `gemini-live` in `pnpm test:voice` / `voice.yml`).
- **Expected behavior:**
  - Runtime's catalog lists `provider-led-gemini-live` (`ws-media-v1`, `GEMINI_API_KEY`, usage
    declarations, warnings). `OPENAI_API_KEY` is not required for `gemini-live` runs.
  - Runtime refuses any `gemini-live` Start or `checkConversationInput` whose
    `durationMs + maximumClosingDurationMs >= 600_000` with `invalid_conversation_input` before
    opening a Gemini socket.
  - A `gemini-live` Run goes live only after `setupComplete`, the single browser `/attachment`
    WebSocket, and `/media-ready` arrive; binary PCM received before `live` is dropped.
  - Lab's neutral `src/apps/lab/wsMediaClient/` captures 16 kHz PCM16 LE in 20 ms chunks via an
    `AudioWorklet` (resampling inside the worklet, `echoCancellation: true`), plays 24 kHz PCM16 LE
    audio frames, mutes its mic track during local playback under `not_allowed` as best-effort
    protection, silences playback immediately on Stop before the HTTP request completes, clears
    playback on `output.cancelled`, and follows `media.ending { strategy }`
    (`graceful_agent_completion` lets queued farewell audio finish; `hard_stop` or an unannounced
    close clears immediately).
  - Under `interruption: "allowed"`, `gemini-live` sets
    `activityHandling: "START_OF_ACTIVITY_INTERRUPTS"` and barge-in cancels playback immediately.
    Under `interruption: "not_allowed"`, `gemini-live` sets
    `activityHandling: "NO_INTERRUPTION"` and suppresses any leaked participant turn per Invariant 8.
  - On `finish`, `gemini-live` removes tools via `{"contextUpdate": {"tools": {"tools": []}}}` and
    prompts the verbatim farewell via `clientContent` (`turnComplete: true`). On Stop, playback
    silences immediately and the Gemini socket closes at once, reporting uncommitted speech
    truthfully in `finalInput`. On `goAway` or unexpected provider close, the Run ends as a provider
    failure.
  - `output_text_final` is withheld until an output finishes uncut; cut replies are marked
    `cut: true` with heard text trimmed by spreading each `outputTranscription` delta evenly across
    its audio span up to the DO playhead.
  - `GET /v1beta/models/gemini-4-live` resolved `version`, browser `output.played` drift, and
    per-turn `usageMetadata` are recorded in diagnostics and usage.
  - All 9 invariants pass deterministically in `worker/runtime-core/run/histories/geminiLive.testing.ts`
    with compile-time exhaustiveness over Gemini wire messages.
  - Keyless `pnpm check` (including `pnpm test:stack` over `ws-media-v1`) passes; keyless
    `pnpm test:lab-smoke` passes in Chromium on one stage (`realtimeStandIn: false`,
    `geminiLiveStandIn: true`, zero keys) verifying both Realtime `(missing OPENAI_API_KEY)` and a
    full keyless `gemini-live` call over `ws-media-v1`.
  - After maintainer approval, `voice.yml` (`execution: gemini-live`) passes on real
    `models/gemini-4-live` across the 6 shared scenarios (with `stop-mid-speech` checking instant
    silence and truthful `finalInput`) plus the 1.5 s hesitation test under `not_allowed`.
- **Design decisions:**
  - Keep `worker/shared/contracts/wsMedia.ts` and `src/apps/lab/wsMediaClient/` neutral so Cascade
    reuses both directly; keep DO-side `ws-media-v1` handling concrete inside `gemini-live` until
    Slice 4 extracts it.
  - Fixed PR 2 defaults: `models/gemini-4-live`, `thinkingLevel: "MINIMAL"`, `behavior: "BLOCKING"`
    on `finish`, `voiceName: "Kore"`, `"en" -> "en-US"` and `"fr" -> "fr-FR"`, and
    `automaticActivityDetection: { endOfSpeechSensitivity: "END_SENSITIVITY_LOW", silenceDurationMs: 2000 }`
    (tuned during live verification if needed).
  - Set `ws.binaryType = "arraybuffer"` before `accept()` on both the browser attachment socket and
    the Gemini socket; decode Gemini binary frames as UTF-8 JSON and ignore `{}` heartbeats.
  - Keep Runtime as the single authority for the `< 10 min` cap (Lab keeps its existing duration
    presets and displays Runtime's refusal if an operator chooses 15 min on Gemini).
  - Add `GEMINI_API_KEY` to `runtimeSecretNames` in `stack/environment.ts` and `voice.yml`, and add
    Google API key redaction (`/\bAIza[A-Za-z0-9_-]{20,}/g`) to `tests/voice/report.ts`.
  - Stored handle holds pending input (`inputBuffered`, `awaitedCommit`) and diagnostic ids only
    (`storesCalls: false`, no resumption handle).

### Slice 3: Gemini execution settings in Runtime and Lab

Built in [#99](https://github.com/meaningfool/voiceflare/issues/99). One decision taken while
building it: each setting is optional, and one a Start leaves out takes its default, so a Start
that names none, or names `{}` as #98 allowed, still takes them all. Gemini Live's Start reply
reports its settings in its diagnostics' `settingsSummary`, as Realtime's does, which is where Lab
reads `executionModel` from.

- **Boundary changes:** `Caller <-> Runtime` (`gemini-live` `executionSettings` validation on
  `checkConversationInput` and `Start`); `User <-> Lab Web App` (Gemini settings panel in
  `src/apps/lab/executionPanels.tsx` and `executionModel` on `LabRunDetail`).
- **Expected behavior:**
  - Runtime accepts optional `executionSettings` for `gemini-live` with `voice`,
    `endOfSpeechSensitivity`, and `silenceDurationMs`; omitting `executionSettings` applies
    `gemini-live`'s defaults, and unknown fields or out-of-range values fail strictly with
    `invalid_execution_settings`.
  - Selecting `Provider-led · Gemini Live` in Lab shows a Gemini settings panel with controls for
    Voice, End-of-speech sensitivity, and Silence duration (ms), replacing Realtime-only controls,
    and sends those settings on Start.
  - Saved Gemini runs in Lab record `executionModel: "gemini-4-live"` (leaving `maxOutputTokens`
    omitted).
  - Keyless `pnpm check` and `pnpm test:lab-smoke` pass with zero new ratchets.
- **Design decisions:**
  - Editable fields only: `voice` (`Aoede`, `Charon`, `Fenrir`, `Kore`, `Leda`, `Orus`, `Puck`,
    `Zephyr`; default `Kore`), `endOfSpeechSensitivity` (`END_SENSITIVITY_LOW` |
    `END_SENSITIVITY_HIGH`; default `END_SENSITIVITY_LOW`), and `silenceDurationMs` (integer 300 to
    5000 ms, step 100; default `2000` or Slice 2's tuned value).
  - Keep `models/gemini-4-live` and `thinkingLevel: "MINIMAL"` pinned (non-editable); reuse Lab's
    existing shared `language` and `interruption` controls rather than duplicating them.

### Slice 4: Enabling slice to extract lean `worker/media/` `Media Session`

Built in [#100](https://github.com/meaningfool/voiceflare/issues/100), as
`worker/media/mediaSession.ts`. One decision taken while building it: an output that holds the
slot with audio written refuses the next until it is ended, cancelled or failed, but an output
given no audio is followed by the next at once. Carry out never settles an opened output whose
turn brought no audio, such as the turn of a `finish` call Gemini makes before speaking, and the
farewell's output follows it; it has no frame that could interleave, and the page settles it when
the next output starts, as it did before the extraction.

- **Boundary changes:** Internal Level 2 `Execution <-> Media Session` (NEW, established by
  extracting concrete `ws-media-v1` DO media handling from `gemini-live` into `worker/media/` and
  routing `gemini-live` through it).
- **Expected behavior:**
  - All external behavior stays unchanged: every `gemini-live` unit test, `histories/` oracle check,
    `pnpm test:stack`, and `pnpm test:lab-smoke` passes unchanged, with zero Knip or lint findings.
  - `worker/media/` exposes one concrete, lean `ws-media-v1` `MediaSession` module ready for Cascade
    voice to consume next.
- **Design decisions:**
  - Extract only what both `gemini-live` and Cascade need: `attach` (single socket,
    `binaryType = "arraybuffer"`, drop incoming PCM until `markLive()`, forward 16 kHz PCM in,
    surface `output.played` diagnostics), single output slot (`openOutput`, `sendAudio` updating
    playhead, `endOutput` returning `PlaybackEnd` time, `failOutput`), `cancelOutput` (sends
    `output.cancelled`, drops remaining frames, returns played ms), and `close(strategy)` (sends
    `media.ending { strategy }` before close).
  - Do not add a per-turn input gate, `silence` mode, cushion timer, keepalive loop, or abstract
    multi-transport SFU wrapper.
  - Allow `worker/media/**` imports from `worker/runtime-core/executions/*/driver*.ts` and
    `worker/runtime-core/host/**` in `.oxlintrc.json`, keeping pure core modules unable to import
    it.

---

## Out of scope

- Per-turn DO `drop` or `silence` input gate, 150 to 200 ms gate-reopen cushion, and keepalive
  timer.
- Abstract multi-transport Cloudflare Realtime SFU wrapper.
- General BCP 47 language tag decoupling on `Start` (deferred to Cascade voice).
- Gemini live socket swaps via `sessionResumptionUpdate` and runs `>= 10` minutes.
- Phonic 1.1 and Cascade voice implementation.
