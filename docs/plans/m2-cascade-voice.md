# Milestone 2: Cascade voice (shape, slices and refinement)

Parent roadmap: [m1-m2-provider-led-core.md](m1-m2-provider-led-core.md). Media design note:
[ws-media-v1.md](ws-media-v1.md). Preceding M2 plan:
[m2-ws-media-gemini-live.md](m2-ws-media-gemini-live.md). Tracked under parent
[#107](https://github.com/meaningfool/voiceflare/issues/107) (`#108` -> `#109` -> `#110`).

Status: boundary shape, Option A slicing, and slice refinement updated and confirmed on 2026-12-10
after dual-model plan review; GitHub issues updated under
[#107](https://github.com/meaningfool/voiceflare/issues/107) on top of `#91`. Every slice keeps all
nine [runtime invariants](../invariants.md) and keeps all `#30` testing guardrails at `0`.

## Shaping decisions (2026-12-10)

1. **Scope: Cascade voice only, on top of `#91`'s `ws-media-v1` baseline.**
   - Covers M2 item 1 only. OpenAI Realtime and Gemini Live text channels were dropped and Cascade
     text simulation (`text-v1`) was deferred to post-M2 runtime-led in PR #118. Cross-execution
     turn-timing diagnostics are tracked separately in
     [#117](https://github.com/meaningfool/voiceflare/issues/117) ([m2-turn-timing.md](m2-turn-timing.md));
     `#109` implements `ExecutionHost.firstAudioOutput(raw)` if `#117` lands first; `#117` was
     parked on 2026-12-15 ([m2-turn-timing.md](m2-turn-timing.md#outcome-2026-12-15)), so it does
     not.
   - Builds on the post-`#91` baseline (`ws-media-v1`, `src/apps/lab/wsMediaClient/`, and
     `worker/media/` `Media Session` from `#100`).
2. **1x real-time outbound pacing in `worker/media/` `Media Session` (paving the way for WebRTC).**
   - `Media Session` buffers outbound 24 kHz PCM and paces frames out at 1x real-time speed
     (20 ms cadence, priming a short initial jitter cushion for WebSockets, and clearing the queue
     immediately on `output.cancelled` or Stop). This serves both `gemini-live` and `cascade`,
     prevents fast-than-real-time Cascade TTS from truncating back-to-back outputs (such as reply
     followed by farewell), and prepares `Media Session` for a future WebRTC transport.
   - `src/apps/lab/wsMediaClient/wsMediaSession.ts` avoids cancelling a draining ended output's
     ~60 ms jitter tail when a subsequent `output.started` arrives, and `labWsMediaClient.ts` widens
     `executionSettings` typing for nested Cascade objects.
   - Abrupt browser tab disconnects keep the existing 15-second `PresenceGrace` behavior so
     `participant_disconnected` stays uniform across Realtime, Gemini Live, and Cascade.
3. **All four Cascade providers in scope, rebuilt clean without EventPulse baggage.**
   - Covers Soniox STT and TTS, Gradium STT and TTS, Cerebras LLM, and OpenAI Responses LLM.
   - Cuts inherited EventPulse assumptions from `alchemy-cutover-baseline`: `cascade-media-v1`,
     wire listening-opportunity IDs, `ScriptProcessorNode`, `src/apps/lab/cascadeClient/`, pre-M1
     capabilities (`heldReply`, `moveProcedure`, `inFlight: "cut"`, `questions-interview`), OpenAI
     stored prompt references in `openaiResponses.ts`, and storage-migration shims (`storedUnnamed`,
     `#1020`, `#1225`). `executions/cascade/` rebuilds clean for `provider-led-input/v1` only.
4. **Cascade turn lifecycle: per-turn STT rotation, core `GateOpen` cushion, native TTS timestamps,
   and Stop STT flush.**
   - Under `interruption: "not_allowed"`, Cascade closes its STT stream while an agent output is in
     flight or playing, schedules a named core timer (`GateOpen` in
     `worker/runtime-core/executions/contract/timers.ts`, ~150 to 200 ms after `PlaybackEnd` on the
     single durable clock, never sleeping in the driver), and when `GateOpen` fires starts buffering
     incoming 20 ms mic PCM frames in memory while opening the fresh STT WebSocket, flushing the
     buffered frames in order once STT sends `ready` so opening syllables are never dropped.
   - Under `interruption: "allowed"`, the gate stays open continuously while live for barge-in, and
     Cascade rotates to a fresh STT stream after each finalized participant turn (buffering mic
     frames during the brief swap) so Gradium stays well under its 300-second session cap. A single
     unbroken monologue exceeding 5 minutes on Gradium is documented as a known provider limit
     (mid-turn endless rotation deferred).
   - Both Soniox TTS (`return_timestamps: true`, character timestamps grouped into words) and
     Gradium TTS (`text`/`start_s`/`stop_s` word/segment timestamps) return alignment timestamps.
     Cascade stores `(word, startMs, endMs)` spans and `output.startsAt` in pure core state so S4
     trims cut replies at `Math.max(0, input.now - output.startsAt)` purely in state (preserving
     Invariants 2 and 3), keeping both the Record (`cut: true`) and Cascade's LLM history aligned
     with what the participant actually heard (falling back to full submitted text if timestamps are
     absent).
   - On Stop, browser playback silences immediately, active LLM/TTS cancel immediately, new mic
     audio stops forwarding, and Cascade briefly finalizes/flushes STT (`finalize` on Soniox,
     `flush` on Gradium) during Ending (`settle_last_answer`, bounded by Lifecycle's Ending cutoff)
     so the participant's spoken prefix lands truthfully in `finalInput` and passes strict
     `judgeStop`.
5. **Strict explicit `executionSettings` with uniform per-provider catalog discovery.**
   - Runtime never silently picks providers, models, voices, or settings on a caller's behalf. Every
     `Start` and `checkConversationInput` across `realtime`, `gemini-live`, and `cascade` requires
     explicit `executionSettings` with every declared field present, and required BCP 47 `language`.
     Selection versions stay at `1` (no external caller is pinned to v1 on `main`), and
     `interruption` stays optional defaulting to `"not_allowed"`.
   - Every catalog entry on `/_runtime/conversation-selections` keeps always-populated execution
     `parts` (separate from stand-in credential readiness so stand-ins never wipe `parts`). Every
     provider inside a part (whether alone in Realtime or Gemini Live, or one of several in Cascade)
     publishes its own flat strict JSON Schema (`settingsSchema` via `Schema.toJsonSchemaDocument`
     with `{ onExcessProperty: "error" }` -> `additionalProperties: false`), its `recommended`
     starter settings, and optional `languages: { supported, voicesByLanguage? }`. Each catalog
     entry also publishes top-level composed `executionSettings: { schema, recommended }` for
     external callers.
   - Removes the need for any Cascade-only `GET /_api/cascade-providers` route and replaces
     hand-duplicated Realtime and Gemini Live option lists in `src/apps/lab/executionPanels.tsx`.
   - Lab lets operators select unavailable combinations in the dropdown so they can inspect settings
     and see per-part missing credentials, disabling only Start.
6. **Move `reasoningEffort` out of top-level `Start` into `executionSettings`.**
   - Each execution declares only the reasoning effort values its models accept inside its
     `executionSettings` schema: `realtime` on its settings, and `cascade` per `languageModel`
     provider. `gemini-live` omits it and pins `thinkingLevel: "MINIMAL"`.
7. **Decouple `Start.language` to strict BCP 47 syntax and per-execution validation.**
   - `Start` and `checkConversationInput` require `language`, validate BCP 47 primary-subtag syntax
     (`/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})*$/`, refusing invalid tags with `invalid_language`), and
     delegate support and voice compatibility checks to each execution (`unsupported_language:<tag>`
     and `unsupported_voice:<voice>:<lang>`). All four executions/providers advertise `["en", "fr"]`
     today with case-insensitive exact-tag matching (`gemini-live` maps `"en"` -> `"en-US"` and
     `"fr"` -> `"fr-FR"` internally).
8. **Balanced keyless and paid verification.**
   - Adds a `cascade` world to `worker/runtime-core/run/histories/`, a lean build-gated
     `LOCAL_CASCADE_STAND_IN` with one built-in synthetic turn for `pnpm test:stack` (exercising the
     real Durable Object turn loop, 1x `Media Session` pacing, `GateOpen`, and TTS timestamps
     keylessly on every PR, with zero `LOCAL_CASCADE_STAND_IN_UTTERANCES` env plumbing and zero
     `cascade-stand-in` target in `pnpm test:voice`), and real `cascade` in `#97`'s shared
     `execution` switcher in `pnpm test:voice`, run in the session itself and never in
     `.github/workflows/voice.yml`, which stays Realtime-only.
   - Both `#109` (Soniox + Cerebras + Soniox full suite) and `#110` (one manual paid spot-check on
     `CASCADE_STT=gradium CASCADE_LLM=openai CASCADE_TTS=gradium`) verify real provider wire
     behavior before closing.

---

## Boundary shape

### Level 1 (external boundaries)

Resources of Runtime:

- MODIFIED **Conversation catalog**: available conversation and execution combinations, their
  connection profiles, required credentials, usage declarations, warnings, always-populated
  per-part provider declarations (`settingsSchema`, `recommended`, `languages` with optional
  `voicesByLanguage`), and composed top-level `executionSettings: { schema, recommended }`.
- MODIFIED **Run**: one live conversation session with its lifecycle, setup, explicit
  `executionSettings`, decoupled BCP 47 language, media connection, transcript Record, and terminal
  result (`storedVersion = 11`).
- MODIFIED **Run diagnostics**: structured diagnostic events and per-provider usage emitted by a
  Run.

**Caller (Lab / Application) <-> Runtime**: MODIFIED, adds `provider-led` on `cascade` over
`ws-media-v1`, enforces strict explicit `executionSettings` and uniform per-provider catalog
discovery across every execution, moves `reasoningEffort` out of top-level `Start` into
`executionSettings`, and decouples `Start.language` to strict BCP 47 syntax with per-execution
language and voice validation.

- Interfaces: Runtime HTTP and Worker RPC surface · `ws-media-v1` media WebSocket (`/attachment`)
- Run conversations (core)
  - MODIFIED Inspect catalog and validate input: observes **Conversation catalog** (adds
    `provider-led-cascade` with `ws-media-v1` and three parts across Soniox, Gradium, Cerebras, and
    OpenAI; publishes always-populated per-part provider `settingsSchema`, `recommended`, and
    `languages` with optional `voicesByLanguage` alongside composed top-level
    `executionSettings: { schema, recommended }`; requires every declared `executionSettings` field
    and BCP 47 `language` on validation; decodes `invalid_language`, `unsupported_language:<tag>`,
    and `unsupported_voice:<voice>:<lang>` cleanly)
  - MODIFIED Start a Run: produces **Run** (routes by `selection.execution.id` as well as `profile`;
    accepts `provider-led-cascade` over `ws-media-v1`; requires explicit `executionSettings` with
    every declared field present on every execution; removes top-level `reasoningEffort` in favour
    of execution-owned settings; accepts BCP 47 `language` validated per execution against its
    providers and chosen voice)
  - MODIFIED Stream live voice audio: mutates **Run** [`ws-media-v1` media WebSocket] (carries raw
    16 kHz / 24 kHz PCM paced at 1x real-time speed by `Media Session` for `gemini-live` and
    `cascade`; `cascade` enforces `interruption` with a core `GateOpen` timer and reconnect PCM
    buffer, trims cut replies using native TTS timestamps in pure core state, and synthesizes
    optional `farewell` directly via TTS)
  - MODIFIED Stop a Run: mutates **Run** (silences playback immediately, clears `Media Session`'s
    outbound queue, cancels active Cascade LLM/TTS streams, and briefly finalizes/flushes STT during
    Ending to preserve uncommitted speech truthfully in `finalInput`)

**Diagnostics Consumer (Lab / Voice Suite / Operator) <-> Runtime**: MODIFIED, removes top-level
`reasoningEffort` from `run.started`, and adds Cascade diagnostic events plus per-provider STT, LLM,
and TTS usage.

- Interfaces: Runtime diagnostics log · `/diagnostics` route
- Inspect Run diagnostics (core)
  - MODIFIED Read Run diagnostics: observes **Run diagnostics** (Cascade provider and step
    diagnostics, plus declared usage across Soniox, Gradium, Cerebras, and OpenAI Responses)

Resources of Lab Web App:

- MODIFIED **Conversation setup**: the operator's selected catalog combination (including
  unavailable combinations for inspection), provider-led fields, language, and catalog-driven
  execution settings.
- MODIFIED **Lab Run**: a live or archived conversation run in Lab, with its browser audio session,
  transcript, and diagnostics.

**User <-> Lab Web App**: MODIFIED, lets the operator select any combination (including unavailable
ones to inspect settings and missing credentials, disabling only Start), drives every execution's
settings panel from Runtime's per-provider catalog contract without a Cascade-only provider route,
and conducts Cascade calls over `ws-media-v1`.

- Interfaces: Lab browser UI · Lab HTTP and WebSocket API (`/_api/...`,
  `/_api/runtime/runs/:runId/media`)
- Run live conversations (core)
  - MODIFIED Configure conversation setup: mutates **Conversation setup** (reads per-provider
    `settingsSchema`, `recommended`, and `languages`/`voicesByLanguage` from Runtime's catalog
    across `realtime`, `gemini-live`, and `cascade`; lets the operator inspect unavailable
    combinations, pick Cascade's STT, LLM, and TTS providers and settings, filter voices by
    language, and see missing credentials per part)
  - MODIFIED Conduct a live voice conversation: produces **Lab Run** · mutates **Lab Run** (reuses
    `wsMediaClient/` over `ws-media-v1` for Cascade calls, widened for nested `executionSettings` and
    without clipping an ended output's ~60 ms jitter tail when a following output starts)

Resources of Local Runtime & Lab:

- MODIFIED **Local dev and test stage**: Alchemy local configuration, provider secrets
  (`OPENAI_API_KEY`, `GEMINI_API_KEY`, `SONIOX_API_KEY`, `CEREBRAS_API_KEY`, `GRADIUM_API_KEY`),
  and build-gated local stand-ins.
- MODIFIED **Verification run**: keyless checks (`pnpm check`, `pnpm test:lab-smoke`) and paid live
  voice runs (`pnpm test:voice`, `voice.yml`).

**Operator / Automated Verification Suites <-> Local Runtime & Lab**: MODIFIED, adds keyless
Cascade oracle, stack (including one built-in synthetic turn over real Durable Objects), and smoke
verification, registers real `cascade` in the shared multi-execution paid voice suite, and adds a
manual paid spot-check for Gradium + OpenAI Responses.

- Interfaces: Local CLI and Alchemy stage (`pnpm dev`, `pnpm keys`, `pnpm check`,
  `pnpm test:lab-smoke`, `pnpm test:voice`) · GitHub Actions `voice.yml`
- Verify Runtime and Lab (core)
  - MODIFIED Run keyless checks: produces **Verification run** · observes **Local dev and test
    stage** (adds a `cascade` world to `histories/` and a lean build-gated `LOCAL_CASCADE_STAND_IN`
    with one built-in synthetic turn for `pnpm test:stack`, with no `LOCAL_CASCADE_STAND_IN_UTTERANCES`
    plumbing and no `cascade-stand-in` target in `pnpm test:voice`)
  - MODIFIED Run paid live voice suite: produces **Verification run** · observes **Local dev and
    test stage** (registers `cascade` in `#97`'s shared `execution` switcher alongside `realtime`,
    `gemini-live`, and `all`, wires `SONIOX_API_KEY`,
    `CEREBRAS_API_KEY`, and `GRADIUM_API_KEY` into `stack/environment.ts` but not `voice.yml`,
    which stays Realtime-only, adds report redaction for their keys, and supports dynamic override
    keys for Gradium + OpenAI spot-checks; Cascade's paid runs happen in the session itself)

### Level 2 (inside Runtime)

Components inside Runtime:

- MODIFIED **Run Controller**: owns durable Lifecycle, timers (adding core `GateOpen`), Record,
  delivery, catalog, uniform per-provider settings-contract exposure, execution-ID Start routing,
  and decoupled language routing; adds `cascade` host plugin in
  `worker/runtime-core/host/executions/cascade.ts`; serves `Caller` and `Diagnostics Consumer`.
- MODIFIED **Execution** (`realtime`, `gemini-live`, and NEW `cascade` variants): `cascade`
  coordinates STT, LLM, and TTS over `Media Session`, enforces `interruption` via `GateOpen` and a
  reconnect PCM buffer, trims cut replies in pure state from TTS timestamps, flushes STT on Stop,
  and speaks optional `farewell` directly through TTS; serves `Caller › Run conversations`.
- MODIFIED **Media Session** (`worker/media/`, extracted in `#100`): buffers outbound 24 kHz PCM and
  paces frames at 1x real-time speed (20 ms cadence, clearing immediately on cancel/Stop), shared by
  `gemini-live` and `cascade`.

Resources of Soniox:

- NEW **Soniox recognition stream**: one real-time speech-to-text stream with endpoint detection and
  explicit `finalize`.
- NEW **Soniox synthesis stream**: one real-time text-to-speech audio stream with character
  timestamps (`return_timestamps: true`).

**Execution (cascade) <-> Soniox**: NEW, transcribes participant speech and synthesizes agent
speech with timestamps on Soniox.

- Interfaces: Soniox STT WebSocket (NEW) · Soniox TTS WebSocket (NEW)
- Transcribe and synthesize speech (core)
  - NEW Transcribe participant speech: produces **Soniox recognition stream** · mutates **Soniox
    recognition stream** [Soniox STT WebSocket]
  - NEW Synthesize agent speech: produces **Soniox synthesis stream** · mutates **Soniox synthesis
    stream** [Soniox TTS WebSocket]

Resources of Gradium:

- NEW **Gradium recognition stream**: one real-time speech-to-text stream with semantic turn
  detection and explicit `flush`.
- NEW **Gradium synthesis stream**: one real-time text-to-speech audio stream with word/segment
  timestamps (`start_s`/`stop_s`).

**Execution (cascade) <-> Gradium**: NEW, transcribes participant speech and synthesizes agent
speech with timestamps on Gradium.

- Interfaces: Gradium STT WebSocket (NEW) · Gradium TTS WebSocket (NEW)
- Transcribe and synthesize speech (core)
  - NEW Transcribe participant speech: produces **Gradium recognition stream** · mutates **Gradium
    recognition stream** [Gradium STT WebSocket]
  - NEW Synthesize agent speech: produces **Gradium synthesis stream** · mutates **Gradium synthesis
    stream** [Gradium TTS WebSocket]

Resources of Cerebras:

- NEW **Cerebras completion**: one streamed chat completion with tool calls.

**Execution (cascade) <-> Cerebras**: NEW, generates streamed agent replies and `finish` tool calls
on Cerebras Chat Completions.

- Interfaces: Cerebras Chat Completions HTTP SSE API (NEW)
- Generate agent replies (core)
  - NEW Stream chat completion: produces **Cerebras completion**

Resources of OpenAI Responses:

- NEW **OpenAI response**: one streamed non-stored response with tool calls.

**Execution (cascade) <-> OpenAI Responses**: NEW, generates streamed agent replies and `finish`
tool calls on OpenAI Responses.

- Interfaces: OpenAI Responses HTTP SSE API (NEW)
- Generate agent replies (core)
  - NEW Stream model response: produces **OpenAI response**

---

## Slicing strategy and refined slice specifications

**Chosen strategy: Option A, shared contract first after `#91`, then vertical Cascade by provider
tier.**

Tradeoff: Unifies explicit `executionSettings`, uniform per-provider catalog discovery,
`reasoningEffort`, BCP 47 language, Start execution-ID routing, and Lab selectable unavailable
combinations across Realtime and Gemini Live before Cascade starts, so Cascade plugs straight into
one proven contract without duplicating panels or carrying temporary settings shims. Accepts a
larger Slice 1 that migrates existing `realtime` and `#99`'s `gemini-live` settings and Lab panels
before Cascade code lands.

Sequencing with `#91`: `#91` (`#97` -> `#98` -> `#99` -> `#100`) delivered first unchanged, then
Slice 1 (`#108`) -> Slice 2 (`#109`) -> Slice 3 (`#110`) runs cleanly on top of it.

### Slice 1 (`#108`): Unified explicit `executionSettings`, uniform per-provider catalog discovery, `reasoningEffort` move, and BCP 47 language across Realtime and Gemini Live

Built in [#108](https://github.com/meaningfool/voiceflare/issues/108). Decisions taken while
building it:

- A catalog entry lists its execution's `parts` at its top level, always, each provider with its
  credential, whether Runtime holds it (`held`), its `settingsSchema`, its `recommended` settings
  and its `languages`, and says apart whether the combination runs on stand-ins (`standIns`), in
  place of the former `availability`, which stand-ins emptied. A combination can start on
  stand-ins, or when each part has a provider whose credential Runtime holds. (Superseded by
  [#151](https://github.com/meaningfool/voiceflare/issues/151): the catalog has no `standIns`, and
  a combination starts only when each part has a provider whose credential Runtime holds; a stage
  that selects a stand-in binds placeholder keys for it.)
- `settingsSchema` and `executionSettings.schema` are generated once from the Effect Schema the
  execution decodes a Start's settings with (`worker/runtime-core/host/executionSettings.ts`),
  which also checks that they describe a strict object with every field required, its references'
  definitions under `$defs` when it has any.
- `checkConversationInput` takes the Start's `executionSettings` and `language` and refuses a check
  without them as Start does (`invalid_execution_settings`, `invalid_language`). Lab parses the
  page's Start first, then asks for the check with the parsed settings and language, and fills in
  neither, so a Start without them is refused before Runtime is asked.
- An execution's refusal of a Start's settings, language or voice names the Run and its exchange,
  as every refusal of a Start Runtime could read does; a refusal of the Start's own syntax names
  neither.
- `run.started` moves to diagnostic version 3, as the diagnostic catalog's rule requires of a
  changed payload: `requested` names no reasoning effort, and always names the language and the
  settings.
- `HostRun.start()` runs a Start on the execution its selection names, whose part checks the
  execution before the profile: it refuses another execution's profile with
  `connection_profile_unavailable`, and a Start naming an execution Runtime does not declare runs
  on the first declared one, which refuses it with `conversation_selection_unavailable`.
- Lab picks an entry's panel and client by its execution's id, no longer by its connection
  profile, which Cascade will share with Gemini Live. An entry whose settings Lab cannot read says
  so and cannot start. The Language list offers the tags
  every provider that declares languages supports, named in English.

- **Depends on:** `#91` (`#97`, `#98`, `#99`, `#100`).
- **Boundary changes:** `Caller (Lab / Application) <-> Runtime` (uniform per-provider catalog
  contract, strict explicit `executionSettings`, `reasoningEffort` move, required BCP 47 `language`,
  typed language/voice refusal decoding, `HostRun.start()` execution-ID routing, `storedVersion = 11`);
  `Diagnostics Consumer <-> Runtime` (remove top-level `reasoningEffort` from `run.started`);
  `User <-> Lab Web App` (selectable unavailable combinations and catalog-driven Realtime and Gemini
  Live panels).
- **Expected behavior:**
  - Every entry in `GET /_runtime/conversation-selections` keeps always-populated execution `parts`
    (separate from stand-in credential readiness so stand-ins never wipe `parts`). Every provider
    within a part publishes its flat strict JSON Schema (`settingsSchema`, `additionalProperties: false`),
    its `recommended` starter settings, and optional `languages: { supported, voicesByLanguage? }`.
    Each catalog entry also publishes composed top-level `executionSettings: { schema, recommended }`.
  - `Start` and `checkConversationInput` require explicit `executionSettings` with every declared
    field present on `realtime` and `gemini-live`. Omitting `executionSettings`, omitting any
    declared field, or passing unknown or out-of-range fields fails strictly with
    `invalid_execution_settings` before any provider work.
  - `HostRun.start()` dispatches by `request.selection.execution.id` as well as `profile` (refusing
    unknown execution IDs cleanly), ready for multiple `ws-media-v1` executions.
  - Top-level `reasoningEffort` is removed from `Start` and `run.started` diagnostics and moves into
    `realtime`'s `executionSettings` (`none | minimal | low | medium | high | xhigh`). `gemini-live`
    omits `reasoningEffort` and keeps `thinkingLevel: "MINIMAL"` fixed in code. Selection versions
    stay at `1` and `interruption` remains optional defaulting to `"not_allowed"`.
  - `gemini-live` requires explicit `model` (`"gemini-4-live"`), `voice` (`Aoede`, `Charon`,
    `Fenrir`, `Kore`, `Leda`, `Orus`, `Puck`, `Zephyr`), `endOfSpeechSensitivity`
    (`END_SENSITIVITY_LOW | END_SENSITIVITY_HIGH`), and `silenceDurationMs` (integer `300` to
    `5000`). Saved Gemini runs in Lab record `executionModel: "gemini-4-live"` with
    `maxOutputTokens` omitted.
  - `language` is required on both `Start` and `checkConversationInput` with no silent `"en"`
    default. Syntax validation uses `/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})*$/` (`invalid_language`
    when missing or malformed, refusing words like `"english"`), and delegates support and voice
    checks to each execution (`unsupported_language:<tag>`, `unsupported_voice:<voice>:<lang>`).
    `realtime` and `gemini-live` advertise `["en", "fr"]` with case-insensitive exact-tag matching
    (`gemini-live` maps `"en"` to `"en-US"` and `"fr"` to `"fr-FR"` internally).
  - `conversationInputRefusals` and `decodeConversationInputRefusal` accept `invalid_language`,
    `unsupported_language:<tag>`, and `unsupported_voice:<voice>:<lang>` so `checkConversationInput`
    returns HTTP 400 cleanly instead of HTTP 503. `ExecutionSelection` and `checkSelectionInput` take
    `language` and return typed refusals instead of catching thrown errors as
    `invalid_execution_settings`.
  - Lab allows selecting unavailable combinations in its dropdown (disabling only Start and showing
    per-part missing credentials) and drives Realtime and Gemini Live dropdown choices, numeric
    bounds, supported languages, and initial `recommended` values from Runtime's catalog (exposing
    `"none"` on Realtime's reasoning effort dropdown from the catalog).
  - Keyless `pnpm check` and `pnpm test:lab-smoke` pass with zero new ratchets or Knip findings.
- **Design decisions:**
  - Generate `settingsSchema` / `executionSettings.schema` directly from each provider/execution
    Effect Schema via `Schema.toJsonSchemaDocument` with `{ onExcessProperty: "error" }` (unwrapping
    bare schema + definitions as needed so `additionalProperties: false` matches strict decoding).
    Keep thin per-execution React panels in `src/apps/lab/executionPanels.tsx` owning UI labels and
    slider steps rather than inventing a custom schema DSL or generic form renderer.
  - Bump `storedVersion` cleanly from `10` to `11` in `worker/runtime-core/host/storedState.ts`
    (matching the clean 9 -> 10 bump policy) so persisted `GeminiLiveSettings` can store `model`
    and future language codes cleanly without strict-decode crashes on v10 rows.
  - Remove top-level `reasoningEffort`, silent defaults, and hardcoded `en | fr` assumptions across
    `worker/shared/contracts/runtimeStart.ts`, `worker/shared/contracts/labApi.ts`,
    `worker/shared/contracts/conversationSelection.ts`, `worker/runtime-core/host/declaration.ts`,
    `worker/runtime-core/host/selections.ts`, `worker/runtime-core/host/execution.ts` (`languageOf`),
    `worker/runtime-core/host/hostRun.ts`, `worker/runtime-core/host/hostedRun.ts`,
    `worker/runtime-core/host/hostDiagnostics.ts`, `worker/runtime-core/host/diagnosticCatalog.ts`,
    `worker/runtime/nativeContracts.ts`, `worker/shared/testing/runtimeStartRequests.ts`,
    `worker/lab/routes/labRuntime.ts` (remove `defaultLabRealtimeSettings` fallback),
    `worker/lab/persistence/labD1.ts` (widen `SavedStartRequest.language` to BCP 47 and keep old
    `reasoningEffort` optional on read), `src/apps/lab/interviewClient.ts`,
    `src/apps/lab/InterviewLab.ts`, `src/apps/lab/LiveInterviewSurface.tsx`, and
    `src/apps/lab/realtimeClient/`.
  - Update existing `realtime` and `gemini-live` tests, `stack/` harness requests,
    `tests/lab-smoke/`, and `tests/voice/` to send explicit `executionSettings` and explicit
    `language`.

### Slice 2 (`#109`): 1x `Media Session` pacing and vertical Cascade voice with Soniox and Cerebras

Built in [#109](https://github.com/meaningfool/voiceflare/issues/109). Decisions taken while
building it:

- `Media Session` cuts the agent's audio into 20 ms frames (960 bytes at 24 kHz) and sends each
  when its place on the playhead is less than 60 ms away; control messages wait in the same queue,
  so they keep their order among the frames, and `output.ended` leaves after the output's last
  frame. A cut removes the output's queued frames and sends `output.cancelled` or `output.failed`
  only when the page was sent `output.started`; a graceful close flushes the queue, any other
  drops it. Its port gains `after(delayMs, tick)`, which each host part runs on Effect's clock.
- The execution contract gains two driver events, which only make a pass run Carry out at that
  moment (one row of the route table): `output_audio_complete`, an output's speech arrived whole,
  ahead of its playback, and `input_gate_opened`, the `GateOpen` timer fired. `GateOpen` names
  its output and fires 180 ms after its `PlaybackEnd`; only `not_allowed` sets it.
- Cascade files an output at its `PlaybackEnd`: `output_ended` with its whole text once it played
  uncut, then `output_played`. A cut keeps the words whose middle the page played, from Soniox's
  timestamps and the output's start on the playhead, all of its text without timestamps, and none
  when no audio reached the page; the same text goes into the model's history.
- Each Soniox text-to-speech stream is a connection of its own, with one stream id
  (`cascade-output`), configured with its first text. Under `allowed`, Carry out asks for a fresh
  recognition stream (`listen`) at each turn's end.
- While live, a turn's end closes or replaces the recognition stream that heard it, so words Soniox
  sends after `<end>` in the same message are dropped: they open no turn, cut no reply and are not
  in the transcript. Soniox's documentation does not say whether it sends any. A turn that a closed
  stream left open is over once a fresh stream opens; in Ending it still names the answer whose
  words never came.
- Lab's voice picker offers the recommended voice first, under "Recommended", then the others
  grouped by initial; `LabSelectField` takes labelled groups.
- Ending sends settling the last answer and the release in one pass. Cascade holds the release
  while Soniox's finalization is awaited, as Realtime holds its hang-up, bounded by a `last_answer`
  `Wait` of 5 s whose expiry fails the settlement, timed out; releasing at once closed the stream
  before `<fin>` and lost the answer.
- Soniox speech-to-text is recommended at `stt-rt-v6` (Soniox removes v5 on 2027-02-01) with the
  turn detection Soniox's docs suggest for speakers who pause mid-sentence, as an interview's
  participant does: sensitivity -0.3, latency adjustment 0, up to 3000 ms.
- The maintainer removed `hesitation-not-allowed` from the live voice suite on 2026-12-16, on every
  execution, Gemini Live included: under `provider-led-input/v1` the provider decides when the
  participant's turn ends, as Realtime's semantic VAD does, and no requirement asks Runtime to hold
  a turn through a pause. Soniox's endpointing is semantic and ended a complete sentence about
  0.3 s into a pause at every setting tried. Each execution keeps its provider's turn-detection
  settings, whose recommended values are starting points; Runtime adds no hold.
- The opening offers no tools. A live run on `6bc5976` found Cerebras calling `finish` on the
  opening request, before the participant had spoken, as Gemini Live once did
  ([#114](https://github.com/meaningfool/voiceflare/issues/114)). A reply whose conversation holds
  no words of the participant's is now offered no tools, and every later reply the view's, one
  that takes the place of a cut or dropped opening included. Each output records what its own
  request offered, and the voice Gate's `noTools` still withholds them all. The opening keeps its
  empty `user` message: Cerebras's API reference requires `messages` and says nothing of their
  roles, the pre-M1 adapter recorded that qwen refuses a request with no user message, and the
  maintainer approved the empty one on 2026-11-05.
- `#117` was parked on 2026-12-15, so Cascade's host part has no `firstAudioOutput(raw)`.

- **Depends on:** Slice 1 (`#108`).
- **Boundary changes:** `Caller (Lab / Application) <-> Runtime` (`provider-led-cascade` catalog
  entry, Start, 1x-paced `ws-media-v1` streaming, Stop with STT flush); `Diagnostics Consumer <->
  Runtime` (Cascade diagnostics and Soniox and Cerebras usage); `User <-> Lab Web App` (Cascade
  selection, catalog-driven settings panel, nested settings in `labWsMediaClient.ts`, jitter-tail
  safety in `wsMediaSession.ts`); `Operator / Automated Verification Suites <-> Local Runtime & Lab`
  (`histories/` world, `LOCAL_CASCADE_STAND_IN` with one built-in synthetic turn, `SONIOX_API_KEY`,
  `CEREBRAS_API_KEY`, `cascade` in `pnpm test:voice`); Level 2 `Run
  Controller` (core `GateOpen` timer), `Media Session` (1x real-time pacing), `Execution (cascade)`,
  `Execution (cascade) <-> Soniox`, and `Execution (cascade) <-> Cerebras`.
- **Expected behavior:**
  - `worker/media/` `Media Session` buffers outbound 24 kHz PCM and paces frames out at 1x real-time
    speed (20 ms cadence, priming a short initial jitter cushion for WebSockets, clearing the queue
    immediately on `output.cancelled` or Stop), shared across `gemini-live` and `cascade`.
    `wsMediaSession.ts` does not cancel a draining ended output's ~60 ms jitter tail when a new
    `output.started` arrives, so back-to-back reply + farewell never truncates the reply.
  - Runtime's catalog lists `provider-led-cascade` (`ws-media-v1`, three always-populated parts:
    `speechInput` on Soniox with `SONIOX_API_KEY`, `languageModel` on Cerebras with
    `CEREBRAS_API_KEY`, `speechOutput` on Soniox with `SONIOX_API_KEY`, each with its flat
    `settingsSchema`, `recommended`, and `languages`, plus composed top-level
    `executionSettings: { schema, recommended }`, `usage`, and `warnings`).
  - `cascade` requires explicit `executionSettings` covering every declared field:
    - `speechInput`: `provider: "soniox"`, `model: "stt-rt-v5" | "stt-rt-v6"`,
      `endpointSensitivity` (`-1` to `1`), `maxEndpointDelayMs` (integer `500` to `3000`), and
      `endpointLatencyAdjustmentLevel` (integer `0` to `3`).
    - `languageModel`: `provider: "cerebras"`, `model: "qwen-3.8-27b"`, and `reasoningEffort`
      (`"none" | "low" | "medium" | "high"`).
    - `speechOutput`: `provider: "soniox"`, `model: "tts-rt-v2"`, and `voice` from Soniox's
      `tts-rt-v2` voice catalog.
  - Under `interruption: "allowed"`, participant speech cancels active LLM and TTS generation and
    clears playback immediately via `Media Session.cancelOutput`, rotating to a fresh STT socket
    after each finalized participant turn (buffering mic frames during the brief swap). Under
    `interruption: "not_allowed"`, Cascade closes its STT stream while agent output is in flight or
    playing, schedules a named core timer (`GateOpen`, ~150 to 200 ms after `PlaybackEnd` on the
    durable clock), buffers incoming 20 ms mic frames from `GateOpen` until the new STT socket sends
    `ready`, flushes those buffered frames in order, and suppresses any leaked participant turn per
    Invariant 8.
  - Soniox TTS runs with `"return_timestamps": true` (character timestamps grouped into words).
    `output_text_final` is withheld until an output finishes uncut; cut replies record `cut: true`
    with heard text trimmed purely in S4 from `output.startsAt` and `input.now` (updating both the
    Record and Cascade's LLM history, falling back to full submitted text if timestamps are absent).
  - On `finish`, optional `farewell` synthesizes directly through TTS with no LLM round trip,
    files under step `closing`, announces media ending strategy `graceful_agent_completion`, and
    ends with reason `agent_requested_end`. On Stop, browser playback silences immediately, active
    LLM/TTS cancel and `Media Session`'s queue clears immediately, new mic frames stop forwarding,
    and Cascade briefly calls Soniox `finalize` during Ending (`settle_last_answer`, bounded by
    Lifecycle's Ending cutoff) so uncommitted participant speech lands truthfully in `finalInput`.
  - Lab shows `Provider-led · Cascade` with a thin catalog-driven Cascade panel in
    `src/apps/lab/executionPanels.tsx` (no `/_api/cascade-providers` route; sorted/grouped Soniox
    voice picker with recommended voice preselected), surfaces missing credentials per part even
    when unstartable, runs live calls over `wsMediaClient/`, and records Cascade's three-part
    summary string in `LabRunDetail.executionModel` (for example
    `"soniox/stt-rt-v5 · cerebras/qwen-3.8-27b · soniox/tts-rt-v2"`) with `maxOutputTokens` omitted.
  - All nine invariants pass deterministically in
    `worker/runtime-core/run/histories/cascade.testing.ts` (including `GateOpen` and timestamped cut
    trimming). Platform wire-contract tests verify Soniox STT, Soniox TTS (including timestamps),
    and Cerebras Chat Completions adapters.
  - Keyless `pnpm check` passes, including `pnpm test:stack` exercising Cascade over real Workers,
    Durable Objects, and `ws-media-v1` on `LOCAL_CASCADE_STAND_IN` (including one built-in synthetic
    audio turn through the full STT -> LLM -> 1x-paced TTS -> `PlaybackEnd` -> `GateOpen` loop).
    Keyless `pnpm test:lab-smoke` stays on one stage (`realtimeStandIn: false`,
    `geminiLiveStandIn: true`, `cascadeStandIn: false`) verifying Realtime missing-key state, a full
    keyless `ws-media-v1` call on Gemini Live (exercising 1x pacing), and Cascade's selectable
    catalog-driven panel plus missing-credential state.
  - After maintainer approval, `VOICE_EXECUTION=cascade pnpm test:voice`, run in the session
    itself (never in GitHub Actions), passes all shared scenarios on real Soniox STT, Cerebras
    LLM, and Soniox TTS.
- **Design decisions:**
  - Rebuild `worker/runtime-core/executions/cascade/` and
    `worker/runtime-core/host/executions/cascade.ts` (including `HostGate` for `noTools: true` /
    `gate.test_options`, and `firstAudioOutput(raw)` if `#117` has already landed) clean for
    `provider-led-input/v1` only.
  - Rewrite Soniox STT and Soniox TTS WebSocket adapters onto `geminiLive/connection.ts`'s
    `callUntilDeadline` + synchronous listener callback pattern so `pnpm effect:check` stays at
    `effectFreezes: 0` (do not port baseline `Queue.*Unsafe` / `Deferred.doneUnsafe`). Send
    `"pcm_s16le"` explicitly to Soniox rather than reading `wsMedia*Format.encoding` (`"pcm16le"`).
  - Scale Cerebras `max_completion_tokens` with `reasoningEffort` (`1024` for `none`/`low`, `2048`
    for `medium`, `4096` for `high`) and keep Cerebras's `queue_exceeded` retry waits (`500 ms`,
    `1 s`, `2 s`, `4 s`) inside the Cerebras adapter.
  - Keep `LOCAL_CASCADE_STAND_IN` lean with one built-in synthetic turn for `pnpm test:stack` and
    zero `LOCAL_CASCADE_STAND_IN_UTTERANCES` env plumbing or `cascade-stand-in` target in
    `pnpm test:voice`.
  - Register `cascade` (and include it in `all`) in
    `tests/voice/scenarios.ts`, generalize `leaked-speech-ignored` and `checks.ts` (`cancel_output`)
    beyond hardcoded `gemini-live`, wire `SONIOX_API_KEY` and `CEREBRAS_API_KEY` into
    `stack/environment.ts`, `pnpm keys`, and `docs/operations/local-dev.md`, and add secret
    redaction for Cerebras (`csk-...`) and Soniox keys in `tests/voice/report.ts`. Leave
    `.github/workflows/voice.yml` alone: it stays Realtime-only.

### Slice 3 (`#110`): Second Cascade providers (Gradium STT and TTS plus OpenAI Responses LLM)

Built in [#110](https://github.com/meaningfool/voiceflare/issues/110). Decisions taken while
building it:

- Each part lists its two providers, its first the one the whole recommended settings name:
  Soniox then Gradium for speech, Cerebras then OpenAI for the model. A Start's group for a part
  names its provider in `provider`, with that provider's settings, every one. A Run needs the keys
  of the providers its settings name and only those, so the input check's `missing_credentials`
  names them; the catalog still says a part can run when any of its providers' keys is held.
- The language is checked against each speech part's provider, the speech-to-text's first, and the
  voice against the text-to-speech's `voicesByLanguage`, so a Gradium voice in the other language
  is refused as `unsupported_voice:<voice>:<language>`, the language as the Start named it.
- Gradium's sockets carry the key in `x-api-key`, and a stream opens once Gradium answers its
  `setup` with `ready`, within the opening's 10 s deadline: the driver holds the page's audio until
  then, as it does while Soniox's stream opens. Each of the page's 20 ms frames goes to Gradium in
  an `audio` message of its own, base64, with no regrouping into Gradium's 80 ms frames.
- Gradium's speech-to-text sends no end of turn. Cascade's turn rule reads the probability, at the
  chosen horizon, that the participant stopped, in each 80 ms `step`; once it exceeds the
  threshold on enough steps in a row while words are pending, the stream sends a `flush`, and its
  `flushed`, after the words it settled, ends the turn. Settling the last answer at Stop sends a
  `flush` of its own. The recommended rule is the one Gradium's documentation suggests, the 2 s
  horizon above 0.5, held on 3 steps, with Gradium's default delay of 10 frames.
- Gradium's text-to-speech times what it speaks: each `text` it sends, with `start_s` and
  `stop_s`, is one timed word of the output, which trims a cut reply as Soniox's words do. Gradium
  joins its text messages with a space, so only whole words are sent, the last with the text's
  end; it has no cancel message, so a cancel closes the connection.
- Gradium's WebSocket reference caps a session at 300 seconds (its limits page allows longer on
  paid plans). Cascade opens a fresh recognition stream for each turn, so only a single turn
  longer than that reaches it, and is then lost at Gradium's limit.
- OpenAI Responses streams with `store: false`, the instructions as written as its first input, a
  `developer` message, and no `max_output_tokens`. Its request offers the tools Carry out gives
  the reply and none else, so the opening, which Carry out offers no tools since #109, sends no
  `tools`. Its recommended reasoning effort is `none`, as Cerebras's is. A refused request fails
  the reply at once: Cascade asks OpenAI no reply again.
- Lab's Cascade panel offers each part's providers, and starts each part on its first provider
  whose key Runtime holds, else its first. Each provider keeps its settings while another is
  chosen. The Language list, the keys the page names missing and whether Start is enabled follow
  the chosen providers, refining #108's intersection of every provider's languages to the chosen
  ones; the voice picker offers the voices that speak the language, and switches to one that does
  when the language or the provider changes.
- The voice suite stays on Soniox, Cerebras and Soniox by default. `CASCADE_STT`, `CASCADE_LLM`
  and `CASCADE_TTS` choose another provider for a part, and `CASCADE_REASONING_EFFORT` another
  reasoning effort, for a manual spot-check; the run binds the chosen providers' keys, and its
  report names the providers. Gradium's keys (`gd_…`) are redacted by shape as well as by value.

- **Depends on:** Slice 2 (`#109`).
- **Boundary changes:** `Caller (Lab / Application) <-> Runtime` (multi-provider `parts`,
  per-provider `settingsSchema`/`recommended`/`languages`, `voicesByLanguage` for Gradium, and
  `unsupported_voice:<voice>:<lang>` validation); `Diagnostics Consumer <-> Runtime` (Gradium and
  OpenAI Responses usage); `User <-> Lab Web App` (multi-provider selection and language-filtered
  voices rendered from Runtime's catalog); `Operator / Automated Verification Suites <-> Local
  Runtime & Lab` (`GRADIUM_API_KEY` in `stack/environment.ts`, `pnpm keys`, and `local-dev.md`,
  dynamic override keys in `tests/voice/run.ts`, plus one maintainer-approved paid
  spot-check on Gradium + OpenAI Responses); Level 2 `Execution (cascade) <-> Gradium` and
  `Execution (cascade) <-> OpenAI Responses`.
- **Expected behavior:**
  - Runtime's `provider-led-cascade` catalog entry adds Gradium (`GRADIUM_API_KEY`) to
    `speechInput` and `speechOutput` and OpenAI Responses (`OPENAI_API_KEY`) to `languageModel`,
    publishing each provider's flat `settingsSchema`, `recommended`, `languages` (including Gradium
    TTS `voicesByLanguage: { en: ["Everly"], fr: ["Manon"] }`), composed top-level
    `executionSettings.schema`, and usage declarations.
  - `cascade` accepts explicit `executionSettings` for the second providers:
    - `speechInput`: `provider: "gradium"`, `model: "default"`, `delayInFrames`
      (`7 | 8 | 10 | 12 | 14 | 16 | 20 | 24 | 36 | 48`), `turnHorizon` (`0.5 | 1 | 2 | 3`),
      `turnThreshold` (`0` to `1`), and `turnSteps` (integer `1` to `10`).
    - `languageModel`: `provider: "openai"`, `model: "gpt-5.4-mini-2026-03-17"`, and
      `reasoningEffort` (`"none" | "minimal" | "low" | "medium" | "high" | "xhigh"`), with
      `max_output_tokens` omitted and literal instructions only.
    - `speechOutput`: `provider: "gradium"`, `model: "default"`, and `voice: "Everly" | "Manon"`,
      refusing voice-to-language mismatches with `unsupported_voice:<voice>:<lang>` (`Everly`
      requires `"en"`, `Manon` requires `"fr"`) before any provider work.
  - Gradium TTS decodes word/segment timestamps (`text`/`start_s`/`stop_s`) for pure-core cut
    trimming, and Gradium STT uses `flush` on Stop during Ending (`settle_last_answer`) to preserve
    uncommitted speech. (Document Gradium's 300-second single-turn session limit; per-turn STT
    rotation keeps normal conversations well under it.)
  - Lab's catalog-driven Cascade panel lets operators switch each part's provider independently,
    updates provider-specific controls and voice lists from each provider's catalog entry, filters
    voices via `voicesByLanguage`, switches to a valid voice when language changes, and displays
    per-part missing credentials accurately even when unstartable.
  - Keyless `pnpm check` (including platform wire-contract tests for Gradium STT, Gradium TTS with
    timestamps, and OpenAI Responses) and `pnpm test:lab-smoke` pass with zero new ratchets or Knip
    findings.
  - After maintainer approval, one manual paid spot-check with
    `CASCADE_STT=gradium CASCADE_LLM=openai CASCADE_TTS=gradium` verifies 20 ms Gradium framing,
    Gradium TTS timestamps on barge-in, and OpenAI Responses reasoning levels live.
- **Design decisions:**
  - Rewrite Gradium STT (`api.gradium.ai/api/speech/asr`) and Gradium TTS
    (`api.gradium.ai/api/speech/tts`) WebSocket adapters onto `geminiLive/connection.ts`'s
    `callUntilDeadline` + synchronous listener callback pattern (`effectFreezes: 0`), and pull
    OpenAI Responses (`api.openai.com/v1/responses`) from `alchemy-cutover-baseline` without stored
    prompt references (`provider_prompt`).
  - Keep `VOICE_EXECUTION=cascade`'s default providers on Soniox STT, Cerebras LLM, and Soniox
    TTS so paid runs do not multiply across provider combinations. Support optional
    local provider overrides (`CASCADE_STT`, `CASCADE_LLM`, `CASCADE_TTS`) in `tests/voice/run.ts`
    with dynamic required-key resolution and env forwarding to Playwright for manual paid
    spot-checks.
  - Wire `GRADIUM_API_KEY` into `stack/environment.ts`, `pnpm keys`, `docs/operations/local-dev.md`,
    and secret redaction (`gd_...`) in `tests/voice/report.ts`, not into
    `.github/workflows/voice.yml`, which stays Realtime-only.

---

## Out of scope

- Text channels (Realtime and Gemini Live text dropped; Cascade `text-v1` deferred to post-M2
  runtime-led in PR #118) and turn-timing diagnostics (tracked separately in `#117`).
- Proactive mid-turn "endless streaming" STT rotation for uninterrupted 5+ minute monologues on
  Gradium (deferred unless needed; normal multi-turn calls rotate STT each turn).
- Free `cascade-stand-in` execution target and scripted-utterance env plumbing
  (`LOCAL_CASCADE_STAND_IN_UTTERANCES`) inside `pnpm test:voice`.
- A Cascade-only `GET /_api/cascade-providers` Lab endpoint.
- Pre-M1 Cascade capabilities (`heldReply`, `moveProcedure`, `inFlight: "cut"`,
  `questions-interview`), OpenAI stored prompt references, and EventPulse storage-migration shims.
