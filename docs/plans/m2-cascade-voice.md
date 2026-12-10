# Milestone 2: Cascade voice (shape, slices and refinement)

Parent roadmap: [m1-m2-provider-led-core.md](m1-m2-provider-led-core.md). Media design note:
[ws-media-v1.md](ws-media-v1.md). Preceding M2 plan:
[m2-ws-media-gemini-live.md](m2-ws-media-gemini-live.md). Tracked under parent
[#107](https://github.com/meaningfool/voiceflare/issues/107) (`#108` -> `#109` -> `#110`).

Status: boundary shape, Option A slicing, and slice refinement confirmed on 2026-12-10; GitHub
issues published under [#107](https://github.com/meaningfool/voiceflare/issues/107) on top of
`#91`. Every slice keeps all nine
[runtime invariants](../invariants.md) and keeps all `#30` testing guardrails at `0`.

## Shaping decisions (2026-12-10)

1. **Scope: Cascade voice only, on top of `#91`'s `ws-media-v1` baseline.**
   - Covers M2 item 1 only. Realtime in text, Cascade in text, and cross-execution turn timing
     diagnostics stay in later shaping passes.
   - Builds on the post-`#91` baseline, where neutral `ws-media-v1`, `src/apps/lab/wsMediaClient/`,
     and `worker/media/` `Media Session` from `#100` already exist. `Media Session` stays unchanged
     for Cascade.
2. **All four Cascade providers in scope, rebuilt clean without EventPulse baggage.**
   - Covers Soniox STT and TTS, Gradium STT and TTS, Cerebras LLM, and OpenAI Responses LLM.
   - Cuts inherited EventPulse assumptions from `alchemy-cutover-baseline`: `cascade-media-v1`,
     wire listening-opportunity IDs, `ScriptProcessorNode`, `src/apps/lab/cascadeClient/`, pre-M1
     capabilities (`heldReply`, `moveProcedure`, `inFlight: "cut"`, `questions-interview`), OpenAI
     stored prompt references in `openaiResponses.ts`, and storage-migration shims (`storedUnnamed`,
     `#1020`, `#1225`). `executions/cascade/` rebuilds clean for `provider-led-input/v1` only.
3. **Strict explicit `executionSettings` across every execution, with uniform catalog discovery.**
   - Runtime never silently picks providers, models, voices, or settings on a caller's behalf.
     Every `Start` and `checkConversationInput` across `realtime`, `gemini-live`, and `cascade`
     requires explicit `executionSettings` with every declared field present.
   - Every catalog entry on `/_runtime/conversation-selections` publishes its execution's
     `executionSettings` schema alongside optional `recommended` starter values that callers and
     Lab can use to prefill setup before sending explicit values on `Start`.
   - Removes the need for any Cascade-only `GET /_api/cascade-providers` route and replaces
     hand-duplicated Realtime option lists in `src/apps/lab/executionPanels.tsx`.
   - Builds on `#91` (`#97`, `#98`, `#99`, `#100`) as already delivered, upgrading Realtime and
     `#99`'s Gemini Live settings from optional defaults and static panels to this unified
     contract.
4. **Move `reasoningEffort` out of top-level `Start` into `executionSettings`.**
   - Each execution declares only the reasoning effort values its models actually accept inside its
     `executionSettings` catalog schema: `realtime` on its settings, and `cascade` per
     `languageModel` provider. `gemini-live` omits it.
5. **Decouple `Start.language` to per-execution BCP 47 validation.**
   - `Start` accepts any well-formed BCP 47 language tag instead of hardcoding `"en" | "fr"`, and
     each execution validates support against its own providers and chosen voice.
   - `checkConversationInput` accepts `language` so callers can pre-check language and voice
     compatibility before `Start`.
6. **Lean verification and stand-ins.**
   - Adds a `cascade` world to `worker/runtime-core/run/histories/`, a lean build-gated
     `LOCAL_CASCADE_STAND_IN` for `pnpm test:stack` and `pnpm test:lab-smoke`, and real `cascade`
     in `#97`'s shared `execution` switcher in `pnpm test:voice` and `.github/workflows/voice.yml`.
   - Drops the separate free `cascade-stand-in` target from `pnpm test:voice` and drops scripted
     utterance build plumbing (`LOCAL_CASCADE_STAND_IN_UTTERANCES`), since `#98`'s `lab-smoke`
     already exercises `ws-media-v1` end to end in Chromium without keys.

---

## Boundary shape

### Level 1 (external boundaries)

Resources of Runtime:

- MODIFIED **Conversation catalog**: available conversation and execution combinations, their
  connection profiles, required credentials, usage declarations, warnings, and uniform
  `executionSettings` schema plus optional `recommended` starter values.
- MODIFIED **Run**: one live conversation session with its lifecycle, setup, explicit
  `executionSettings`, decoupled BCP 47 language, media connection, transcript Record, and terminal
  result.
- MODIFIED **Run diagnostics**: structured diagnostic events and per-provider usage emitted by a
  Run.

**Caller (Lab / Application) <-> Runtime**: MODIFIED, adds `provider-led` on `cascade` over
`ws-media-v1`, enforces strict explicit `executionSettings` and catalog-advertised settings
contracts across every execution, moves `reasoningEffort` out of top-level `Start` into
`executionSettings`, and decouples `Start.language` to per-execution BCP 47 validation.

- Interfaces: Runtime HTTP and Worker RPC surface · `ws-media-v1` media WebSocket (`/attachment`)
- Run conversations (core)
  - MODIFIED Inspect catalog and validate input: observes **Conversation catalog** (adds
    `provider-led-cascade` with `ws-media-v1` and three parts across Soniox, Gradium, Cerebras, and
    OpenAI; publishes each execution's `executionSettings` schema and optional `recommended` values
    uniformly on every catalog entry; requires every declared `executionSettings` field on
    validation; accepts BCP 47 `language` for per-execution validation)
  - MODIFIED Start a Run: produces **Run** (accepts `provider-led-cascade` over `ws-media-v1`;
    requires explicit `executionSettings` with every declared field present on every execution;
    removes top-level `reasoningEffort` in favour of execution-owned settings; accepts any
    well-formed BCP 47 `language` tag validated per execution against its providers and chosen
    voice)
  - MODIFIED Stream live voice audio: mutates **Run** [`ws-media-v1` media WebSocket] (carries raw
    16 kHz / 24 kHz PCM for `cascade` on the same `ws-media-v1` wire as `gemini-live`; `cascade`
    enforces `interruption` directly in its STT, LLM, and TTS loop, trims cut replies to the
    playhead, and synthesizes optional `farewell` directly via TTS)
  - MODIFIED Stop a Run: mutates **Run** (cancels active `ws-media-v1` output and closes active
    Cascade STT, LLM, and TTS streams immediately)

**Diagnostics Consumer (Lab / Voice Suite / Operator) <-> Runtime**: MODIFIED, adds Cascade
diagnostic events and per-provider STT, LLM, and TTS usage.

- Interfaces: Runtime diagnostics log · `/diagnostics` route
- Inspect Run diagnostics (core)
  - MODIFIED Read Run diagnostics: observes **Run diagnostics** (Cascade provider and step
    diagnostics, plus declared usage across Soniox, Gradium, Cerebras, and OpenAI Responses)

Resources of Lab Web App:

- MODIFIED **Conversation setup**: the operator's selected catalog combination, provider-led fields,
  language, and catalog-driven execution settings.
- MODIFIED **Lab Run**: a live or archived conversation run in Lab, with its browser audio session,
  transcript, and diagnostics.

**User <-> Lab Web App**: MODIFIED, lets the operator select `Provider-led · Cascade`, drives every
execution's settings panel from Runtime's catalog contract and `recommended` values without a
Cascade-only provider route, and conducts Cascade calls over `ws-media-v1`.

- Interfaces: Lab browser UI · Lab HTTP and WebSocket API (`/_api/...`,
  `/_api/runtime/runs/:runId/media`)
- Run live conversations (core)
  - MODIFIED Configure conversation setup: mutates **Conversation setup** (reads each execution's
    settings contract and `recommended` values from Runtime's catalog across `realtime`,
    `gemini-live`, and `cascade`; lets the operator pick Cascade's STT, LLM, and TTS providers and
    settings; surfaces missing credentials per part)
  - MODIFIED Conduct a live voice conversation: produces **Lab Run** · mutates **Lab Run** (reuses
    `wsMediaClient/` over `ws-media-v1` for Cascade calls with no Cascade-specific browser audio
    client)

Resources of Local Runtime & Lab:

- MODIFIED **Local dev and test stage**: Alchemy local configuration, provider secrets
  (`OPENAI_API_KEY`, `GEMINI_API_KEY`, `SONIOX_API_KEY`, `CEREBRAS_API_KEY`, `GRADIUM_API_KEY`),
  and build-gated local stand-ins.
- MODIFIED **Verification run**: keyless checks (`pnpm check`, `pnpm test:lab-smoke`) and paid live
  voice runs (`pnpm test:voice`, `voice.yml`).

**Operator / Automated Verification Suites <-> Local Runtime & Lab**: MODIFIED, adds keyless
Cascade oracle, stack, and smoke verification and registers real `cascade` in the shared
multi-execution paid voice suite.

- Interfaces: Local CLI and Alchemy stage (`pnpm dev`, `pnpm keys`, `pnpm check`,
  `pnpm test:lab-smoke`, `pnpm test:voice`) · GitHub Actions `voice.yml`
- Verify Runtime and Lab (core)
  - MODIFIED Run keyless checks: produces **Verification run** · observes **Local dev and test
    stage** (adds a `cascade` world to `histories/` and a lean build-gated `LOCAL_CASCADE_STAND_IN`
    for `pnpm test:stack` and `pnpm test:lab-smoke`, with no scripted-utterance stand-in in
    `pnpm test:voice`)
  - MODIFIED Run paid live voice suite: produces **Verification run** · observes **Local dev and
    test stage** (registers `cascade` in `#97`'s shared `execution` switcher alongside `realtime`,
    `gemini-live`, and `all`, and wires `SONIOX_API_KEY`, `CEREBRAS_API_KEY`, and `GRADIUM_API_KEY`
    into `stack/environment.ts` and `voice.yml`)

### Level 2 (inside Runtime)

Components inside Runtime:

- MODIFIED **Run Controller**: owns durable Lifecycle, timers, Record, delivery, catalog, uniform
  settings-contract exposure, and decoupled language routing; adds `cascade` host plugin in
  `worker/runtime-core/host/executions/cascade.ts`; serves `Caller` and `Diagnostics Consumer`.
- MODIFIED **Execution** (`realtime`, `gemini-live`, and NEW `cascade` variants): `cascade`
  coordinates STT, LLM, and TTS over `Media Session`, enforces `interruption` directly in its turn
  loop, and speaks optional `farewell` directly through TTS; serves `Caller › Run conversations`.
- UNCHANGED **Media Session** (`worker/media/`, extracted in `#100`): `cascade` consumes the
  existing `Execution <-> Media Session` boundary without modifying it.

Resources of Soniox:

- NEW **Soniox recognition stream**: one real-time speech-to-text stream with endpoint detection.
- NEW **Soniox synthesis stream**: one real-time text-to-speech audio stream.

**Execution (cascade) <-> Soniox**: NEW, transcribes participant speech and synthesizes agent
speech on Soniox.

- Interfaces: Soniox STT WebSocket (NEW) · Soniox TTS WebSocket (NEW)
- Transcribe and synthesize speech (core)
  - NEW Transcribe participant speech: produces **Soniox recognition stream** · mutates **Soniox
    recognition stream** [Soniox STT WebSocket]
  - NEW Synthesize agent speech: produces **Soniox synthesis stream** · mutates **Soniox synthesis
    stream** [Soniox TTS WebSocket]

Resources of Gradium:

- NEW **Gradium recognition stream**: one real-time speech-to-text stream with turn detection.
- NEW **Gradium synthesis stream**: one real-time text-to-speech audio stream.

**Execution (cascade) <-> Gradium**: NEW, transcribes participant speech and synthesizes agent
speech on Gradium.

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

Tradeoff: Unifies explicit `executionSettings`, catalog discovery, `reasoningEffort`, and BCP 47
language across Realtime and Gemini Live before Cascade starts, so Cascade plugs straight into one
proven catalog-driven contract without duplicating panels or carrying temporary settings shims.
Accepts a larger Slice 1 that migrates existing `realtime` and `#99`'s `gemini-live` settings and
Lab panels before Cascade code lands.

Sequencing with `#91`: `#91` (`#97` -> `#98` -> `#99` -> `#100`) delivers first unchanged, then
Slice 1 -> Slice 2 -> Slice 3 runs cleanly on top of it.

### Slice 1: Unified explicit `executionSettings`, catalog discovery, `reasoningEffort` move, and BCP 47 language across Realtime and Gemini Live

- **Depends on:** `#91` (`#97`, `#98`, `#99`, `#100`).
- **Boundary changes:** `Caller (Lab / Application) <-> Runtime` (uniform catalog contract, strict
  explicit `executionSettings`, `reasoningEffort` move, and required BCP 47 `language` across
  `realtime` and `gemini-live`); `User <-> Lab Web App` (catalog-driven Realtime and Gemini Live
  panels).
- **Expected behavior:**
  - Every entry in `GET /_runtime/conversation-selections` publishes
    `executionSettings: { schema, recommended }` alongside `languages` (supported languages and any
    language-to-voice mapping), where `schema` is standard JSON Schema generated from the
    execution's Effect Schema and `recommended` is a valid starter `executionSettings` object.
  - `Start` and `checkConversationInput` require explicit `executionSettings` with every declared
    field present on `realtime` and `gemini-live`. Omitting `executionSettings`, omitting any
    declared field, or passing unknown or out-of-range fields fails strictly with
    `invalid_execution_settings` before any provider work.
  - `reasoningEffort` is removed from top-level `Start` and moves into `realtime`'s
    `executionSettings` (`none | minimal | low | medium | high | xhigh`). `gemini-live` omits
    `reasoningEffort` and keeps `thinkingLevel: "MINIMAL"` fixed in code.
  - `gemini-live` requires `model` (`"gemini-4-live"`), `voice` (`Aoede`, `Charon`, `Fenrir`,
    `Kore`, `Leda`, `Orus`, `Puck`, `Zephyr`), `endOfSpeechSensitivity`
    (`END_SENSITIVITY_LOW | END_SENSITIVITY_HIGH`), and `silenceDurationMs` (integer `300` to
    `5000`). Saved Gemini runs in Lab record `executionModel: "gemini-4-live"` with
    `maxOutputTokens` omitted.
  - `language` is required on both `Start` and `checkConversationInput` with no silent `"en"`
    default. `Start` validates BCP 47 syntax (`invalid_language` when missing or malformed) and
    delegates support validation to each execution (`unsupported_language:<tag>`). `realtime` and
    `gemini-live` each validate their own supported languages (`gemini-live` maps `"en"` to
    `"en-US"` and `"fr"` to `"fr-FR"` internally).
  - Lab's Realtime and Gemini Live settings panels in `src/apps/lab/executionPanels.tsx` read all
    dropdown choices, numeric bounds, supported languages, and initial `recommended` values from
    Runtime's catalog response rather than hardcoding option lists.
  - Keyless `pnpm check` and `pnpm test:lab-smoke` pass with zero new ratchets or Knip findings.
- **Design decisions:**
  - Use standard JSON Schema via `Schema.toJsonSchemaDocument` for `executionSettings.schema` and
    keep thin per-execution React panels in Lab rather than inventing a custom schema DSL or a
    generic form renderer.
  - Keep `storedVersion` at `10` in `worker/runtime-core/host/storedState.ts`: `StoredStart`
    stores `settings` as opaque JSON and has no top-level `reasoningEffort` column.
  - Update existing `realtime` tests, `stack/` harness requests, `tests/lab-smoke/`, and
    `tests/voice/` to send explicit `executionSettings` (with `reasoningEffort` inside it) and
    explicit `language`.
  - Migrate `#99`'s optional Gemini defaults and hardcoded Lab Gemini panel to this unified
    contract alongside Realtime.

### Slice 2: Vertical Cascade voice with Soniox and Cerebras over `worker/media/`

- **Depends on:** Slice 1.
- **Boundary changes:** `Caller (Lab / Application) <-> Runtime` (`provider-led-cascade` catalog
  entry, Start, `ws-media-v1` streaming, Stop); `Diagnostics Consumer (Lab / Voice Suite /
  Operator) <-> Runtime` (Cascade diagnostics and Soniox and Cerebras usage); `User <-> Lab Web
  App` (Cascade selection, catalog-driven settings panel, and live call via `wsMediaClient/`);
  `Operator / Automated Verification Suites <-> Local Runtime & Lab` (`histories/` world,
  `LOCAL_CASCADE_STAND_IN`, `SONIOX_API_KEY`, `CEREBRAS_API_KEY`, and `cascade` in `voice.yml`);
  Level 2 `Run Controller`, `Execution (cascade)`, `Execution (cascade) <-> Soniox`, and
  `Execution (cascade) <-> Cerebras`.
- **Expected behavior:**
  - Runtime's catalog lists `provider-led-cascade` (`ws-media-v1`, three parts: `speechInput` on
    Soniox with `SONIOX_API_KEY`, `languageModel` on Cerebras with `CEREBRAS_API_KEY`, and
    `speechOutput` on Soniox with `SONIOX_API_KEY`, plus `executionSettings` schema, `recommended`
    starter values, `languages`, `usage`, and `warnings`).
  - `cascade` requires explicit `executionSettings` covering every field for its chosen providers:
    - `speechInput`: `provider: "soniox"`, `model: "stt-rt-v5" | "stt-rt-v6"`,
      `endpointSensitivity` (`-1` to `1`), `maxEndpointDelayMs` (integer `500` to `3000`), and
      `endpointLatencyAdjustmentLevel` (integer `0` to `3`).
    - `languageModel`: `provider: "cerebras"`, `model: "qwen-3.8-27b"`, and `reasoningEffort`
      (`"none" | "low" | "medium" | "high"`).
    - `speechOutput`: `provider: "soniox"`, `model: "tts-rt-v2"`, and `voice` from Soniox's
      `tts-rt-v2` voice catalog.
  - A `cascade` Run plugs directly into `#100`'s `worker/media/` `Media Session` and Lab's
    `src/apps/lab/wsMediaClient/` with zero changes to `worker/media/` or `ws-media-v1`.
  - Under `interruption: "allowed"`, participant speech cancels active LLM and TTS generation and
    clears browser playback via `Media Session.cancelOutput`. Under `interruption: "not_allowed"`,
    Cascade closes its STT stream and ignores incoming PCM callbacks while an agent output is in
    flight or playing, reopens STT after `PlaybackEnd` plus a short browser-buffer cushion, and
    suppresses any leaked participant turn per Invariant 8.
  - `output_text_final` is withheld until an output finishes uncut; cut replies record `cut: true`
    with heard text trimmed to `Media Session`'s `playedMs`.
  - On `finish`, optional `farewell` synthesizes directly through TTS with no LLM round trip,
    files under step `closing`, and ends with `graceful_agent_completion`. Clicking Stop silences
    browser playback immediately, cancels active output, closes active STT, LLM, and TTS streams,
    and reports uncommitted speech truthfully in `finalInput`.
  - Lab shows `Provider-led · Cascade` with a thin catalog-driven Cascade panel in
    `src/apps/lab/executionPanels.tsx` (no `/_api/cascade-providers` route), surfaces missing
    credentials per part, runs live calls over `wsMediaClient/`, and records Cascade's
    provider/model summary on saved `LabRunDetail`.
  - All nine invariants pass deterministically in
    `worker/runtime-core/run/histories/cascade.testing.ts`. Platform wire-contract tests verify
    Soniox STT, Soniox TTS, and Cerebras Chat Completions adapters.
  - Keyless `pnpm check` (including `pnpm test:stack` exercising Cascade over real Workers,
    Durable Objects, and `ws-media-v1` on `LOCAL_CASCADE_STAND_IN`) passes. Keyless
    `pnpm test:lab-smoke` stays on one stage (`realtimeStandIn: false`, `geminiLiveStandIn: true`,
    `cascadeStandIn: false`) verifying Realtime missing-key state, a full keyless `ws-media-v1`
    call on Gemini Live, and Cascade's catalog-driven settings panel plus missing-credential state.
  - After maintainer approval, `.github/workflows/voice.yml` with `execution: cascade` passes all
    six shared scenarios on real Soniox STT, Cerebras LLM, and Soniox TTS.
- **Design decisions:**
  - Rebuild `worker/runtime-core/executions/cascade/` and
    `worker/runtime-core/host/executions/cascade.ts` clean for `provider-led-input/v1` only,
    pulling proven Soniox and Cerebras wire protocol handling from `alchemy-cutover-baseline`
    without carrying over `capabilities/`, `heldReply`, `moveProcedure`, `inFlight: "cut"`,
    `cascade-media-v1`, or EventPulse storage-migration shims.
  - Keep Cerebras's fixed `1024` output token cap and `queue_exceeded` retry waits (`500 ms`,
    `1 s`, `2 s`, `4 s`) inside the Cerebras adapter.
  - Implement `LOCAL_CASCADE_STAND_IN` as a tiny silent three-part `CascadeProviders` stand-in
    with zero scripted-utterance plumbing (`LOCAL_CASCADE_STAND_IN_UTTERANCES` is dropped) and
    zero artificial timing knobs.
  - Register `cascade` (and include it in `all`) in `#97`'s `tests/voice/scenarios.ts` switcher,
    wire `SONIOX_API_KEY` and `CEREBRAS_API_KEY` into `stack/environment.ts` and `voice.yml`, and
    add secret redaction for Cascade keys in `tests/voice/report.ts`.

### Slice 3: Second Cascade providers (Gradium STT and TTS plus OpenAI Responses LLM)

- **Depends on:** Slice 2.
- **Boundary changes:** `Caller (Lab / Application) <-> Runtime` (multi-provider
  `availability.parts`, `executionSettings` variants, and Gradium voice-to-language validation);
  `Diagnostics Consumer (Lab / Voice Suite / Operator) <-> Runtime` (Gradium and OpenAI Responses
  usage); `User <-> Lab Web App` (multi-provider selection and language-filtered voices rendered
  from Runtime's catalog); `Operator / Automated Verification Suites <-> Local Runtime & Lab`
  (`GRADIUM_API_KEY` in `stack/environment.ts`, `pnpm keys`, and `voice.yml`, plus optional local
  provider overrides in `tests/voice/`); Level 2 `Execution (cascade) <-> Gradium` and
  `Execution (cascade) <-> OpenAI Responses`.
- **Expected behavior:**
  - Runtime's `provider-led-cascade` catalog entry adds Gradium (`GRADIUM_API_KEY`) to
    `speechInput` and `speechOutput` and OpenAI Responses (`OPENAI_API_KEY`) to `languageModel`,
    advertising their `executionSettings` union variants, voice-to-language map, and usage
    declarations.
  - `cascade` accepts explicit `executionSettings` for the second providers:
    - `speechInput`: `provider: "gradium"`, `model: "default"`, `delayInFrames`
      (`7 | 8 | 10 | 12 | 14 | 16 | 20 | 24 | 36 | 48`), `turnHorizon` (`0.5 | 1 | 2 | 3`),
      `turnThreshold` (`0` to `1`), and `turnSteps` (integer `1` to `10`).
    - `languageModel`: `provider: "openai"`, `model: "gpt-5.4-mini-2026-03-17"`, and
      `reasoningEffort` (`"none" | "minimal" | "low" | "medium" | "high" | "xhigh"`).
    - `speechOutput`: `provider: "gradium"`, `model: "default"`, and `voice: "Everly" | "Manon"`,
      refusing voice-to-language mismatches (`Everly` for `"en"`, `Manon` for `"fr"`) before any
      provider work.
  - Lab's catalog-driven Cascade panel lets operators switch each part's provider independently,
    updates provider-specific controls and voice lists from Runtime's catalog, filters voices by
    the chosen language, switches to a valid voice when the operator changes language, and
    displays per-part missing credentials accurately.
  - Keyless `pnpm check` (including platform wire-contract tests for Gradium STT, Gradium TTS,
    and OpenAI Responses) and `pnpm test:lab-smoke` pass with zero new ratchets or Knip findings.
- **Design decisions:**
  - Pull Gradium STT, Gradium TTS, and OpenAI Responses wire handling from
    `alchemy-cutover-baseline`, dropping OpenAI stored prompt references (`provider_prompt`) so
    OpenAI Responses takes literal instructions only.
  - Keep `voice.yml`'s default `execution: cascade` target on Soniox STT, Cerebras LLM, and
    Soniox TTS so CI does not multiply paid runs across provider combinations, and support
    optional local provider overrides (`CASCADE_STT`, `CASCADE_LLM`, `CASCADE_TTS`) in
    `tests/voice/` for manual paid spot-checks on Gradium and OpenAI Responses.
  - Wire `GRADIUM_API_KEY` into `stack/environment.ts`, `pnpm keys`, `.github/workflows/voice.yml`,
    and `tests/voice/report.ts` secret redaction.

---

## Out of scope

- Realtime in text, Cascade in text, and cross-execution turn timing diagnostics (later M2 passes).
- Free `cascade-stand-in` execution target and scripted-utterance plumbing inside
  `pnpm test:voice`.
- A Cascade-only `GET /_api/cascade-providers` Lab endpoint.
- Pre-M1 Cascade capabilities (`heldReply`, `moveProcedure`, `inFlight: "cut"`,
  `questions-interview`), OpenAI stored prompt references, and EventPulse storage-migration shims.
