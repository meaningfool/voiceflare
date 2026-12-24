# VoiceFlare v1: runtime-led conversation mode on Cascade

Parent issue is [#132](https://github.com/meaningfool/voiceflare/issues/132) under
[#134](https://github.com/meaningfool/voiceflare/issues/134). Preceding Cascade plan is
[m2-cascade-voice.md](m2-cascade-voice.md). Earlier direction note is
[runtime-led-direction.md](runtime-led-direction.md).

Status is boundary shape, 5-slice plan, refinement, and two three-model review passes finalized on
2026-12-22. Every slice keeps all nine [runtime invariants](../invariants.md) intact.

## Shaping decisions

1. **Serial decide-then-speak over a dedicated `decisionModel` Cascade part.**
   - Cascade turns off automatic replies in `gated` mode. After a participant turn commits, Stage S2
     runs pure deterministic rules first. Only when a turn needs model judgment does Stage S2 emit a
     silent `observe` move.
   - Spoken `speak` replies carry zero transition tools and stream live to TTS from token one over
     the unchanged `languageModel` boundary.
   - Cascade gains a fourth catalog part, `decisionModel`, backed by a dedicated `observe` provider
     interface in `worker/providers/cascade/connection.ts` with no chat streaming and no tool
     calling in its contract.
   - Initial providers under `decisionModel` are Cerebras `qwen-3.8-27b`, OpenAI
     `gpt-5.4-mini-2026-03-17`, and TypeSafe Jev using `provider: "typesafe"` and credential
     `TYPESAFE_API_KEY`. Existing deployments without `TYPESAFE_API_KEY` still start
     `ordered-steps · Cascade` on Cerebras or OpenAI because Cascade checks only the credentials of
     the selected providers.
   - Each `decisionModel` provider declares its own narrow schema separate from `languageModel`.
     Cerebras and OpenAI fix `reasoningEffort` to literal `"none"` in v1 with a `128` output token
     cap; widening to `"low"` later is additive and non-breaking. TypeSafe Jev declares required
     `threshold` finite in `[0, 1]` with `recommended: 0.5` and no `reasoningEffort`.
   - Usage reports under `componentRole: "decision_model"` using the existing `"token"` unit,
     leaving the `RuntimeTerminalResult` schema unchanged.
2. **One shared engine contract with two opt-in capability keys.**
   - `Design.declarations` in `worker/runtime-core/designs/api/design.ts` declares two static
     capabilities: mutually exclusive `replies` as `"automatic"` or `"gated"`, and opt-in `observe`.
   - `Execution` in `worker/runtime-core/executions/contract/performer.ts` declares what it
     supports. `realtime` and `gemini-live` support `"automatic"` only with `observe: false`.
     `cascade` supports `"automatic"` and `"gated"` with `observe: true`.
   - Callers never toggle `autoRespond` in Start JSON. Compatibility is enforced by static catalog
     checks, `worker/runtime-core/host/selections.ts`, and `worker/runtime-core/run/start.ts`, which
     forwards `replies` through `execution.create` and `withDeclaredUsage.create`.
   - `worker/runtime-core/host/selections.ts` scopes Cascade's parts, `executionSettings` schema,
     recommended settings, credential discovery, prepared settings, and usage declarations by
     contract capability read from `worker/runtime-core/catalog.ts`. Combinations with
     `observe: false`, including `provider-led · Cascade`, keep three parts untouched. Combinations
     with `observe: true`, including `ordered-steps · Cascade`, expose and require four parts
     including `decisionModel`, even when a specific Start input runs deterministically and never
     invokes it.
3. **Canonical typed observations plus optional calibrated probability metadata.**
   - The engine owns a small provider-neutral typed-question contract starting with `boolean` in
     #132 and extendable to `choice` and `score` later.
   - Every `decisionModel` provider returns canonical typed values for the question kinds it
     supports, plus optional calibrated `probability` metadata in `[0, 1]` representing the
     probability of `true` on boolean questions. TypeSafe Jev converts its `noul` probability into
     `value: probability >= settings.threshold`, matching how Gradium keeps `turnThreshold` in
     `worker/providers/cascade/settings.ts`, while keeping the raw probability of `true` in
     `probability` even when `value` is `false`.
   - `orderedStepsDesign` consumes only the canonical boolean values `stepComplete` and optional
     `wantsToStop`, keeping Cerebras, OpenAI, and TypeSafe Jev interchangeable at the design layer,
     while logging optional `probability` in diagnostics.
   - Pure TypeScript rules in Stage S2 decide every move with deterministic priority. `wantsToStop`
     triggers `requestClose` with the configured farewell first, then `stepComplete` or hitting
     `maxTurns` advances to the next step or closes on the final step, else the run stays on the
     active step and emits `speak`.
   - Whenever a turn needs neither `stepComplete` nor `wantsToStop`, including the final step at its
     turn limit or a deterministic `maxTurns: 1` step with early stop disabled, Stage S2 skips
     `observe` at zero latency.
4. **One neutral built-in design, keeping future custom TypeScript designs friction-free.**
   - `orderedStepsDesign` lives isolated in its own folder under `worker/runtime-core/designs/` with
     Start contract `ordered-steps-input/v1`, paired only with `["cascade"]` in `catalog.ts`. All
     engine additions stay opt-in so `providerLedDesign` and future custom designs never inherit
     step or observation baggage.
   - Each step carries a unique trimmed non-`"closing"` `id`, `instructions`, optional `maxTurns` as
     a positive integer defaulting to `1` or literal `"unbounded"`, and optional per-step overrides
     for `stepCompleteDescription` and `wantsToStopDescription` on top of flow-level defaults.
   - Runtime inserts zero hardcoded English into spoken prompts or conversation wording so English
     and French both work cleanly. LLM `observe` adapters in `worker/providers/cascade/` keep only a
     minimal internal JSON-evaluation framing around the caller's descriptions; TypeSafe Jev sends
     the caller's descriptions directly with zero system framing.
   - No separate `repair` outcome enters #132. Multi-turn steps with `maxTurns > 1` or `"unbounded"`
     handle simple clarifications or read-backs from trimmed conversation history.
5. **Barge-in during `observe` and on unheard or barely-started step prompts.**
   - Under both `"allowed"` and `"not_allowed"` interruption modes, Cascade keeps STT open while a
     silent `observe` call is in flight and closes STT once `speak` or `closing` starts under
     `"not_allowed"`, preserving Invariant 8. Resumed speech cancels the in-flight `observe`
     immediately, aborts the HTTP fetch, clears its `Wait` timer, and settles its single usage key
     `decision_model:<observationId>` as `invalid` so `runtimeUsage.completeness` truthfully reports
     `"incomplete"`, matching `language_model` cancellation. Because Cascade always follows speech
     with a commit, blank or not, `orderedStepsDesign` infers cancellation whenever a commit arrives
     while an observation is pending, avoiding a separate `observation_cancelled` event.
   - Across `Run <-> Conversation design`, Cascade computes authoritative cut delivery facts
     `started`, `heardText`, `heardMs`, and `hasWordTimings` in Stage S4 with `input.now`, leaves
     `RecordInput.cut` omitting unheard cuts untouched, and prepends a Design-only
     `output_delivery_cut` event ahead of `inbox.front`. `orderedStepsDesign` marks an opening
     prompt delivered on `output_ended` when `audioStarted` is true, or on `output_delivery_cut`
     when `started && heardMs >= 500` and either word timings are absent or `heardText.trim() !== ""`.
     When a step's opening prompt is unheard, `orderedStepsDesign` always re-asks deterministically
     without calling `observe`, without incrementing `turnsUsed`, and without advancing.
     `providerLedDesign` ignores `output_delivery_cut`.
6. **Unchanged `RuntimeTerminalResult`, ephemeral turn-decision diagnostics, shared test runner, and deferred tracks.**
   - `RuntimeTerminalResult`, `RecordInput`, and durable `storedVersion` stay unchanged.
     Turn-decision traces travel through an ephemeral `DesignStep` to `PassReport` channel through
     `faultHarness.ts` into one closed `"conversation.decision"` version 2 diagnostic carrying zero
     participant words and zero prompt text ahead of #133.
   - A minimal direct-JSON `ws-media-v1` runner built on Lab's existing `createLabWsMediaClient`
     and `WsMediaSession` decouples live voice verification from Lab's React editor without
     duplicating audio or signaling code.
   - Mid-call verbatim TTS stays deferred to #139 on an additive step shape. Acoustic
     false-interruption filtering stays alongside #137. Full conversational repair patterns stay
     deferred to a later repair layer fed by the same cut delivery facts.
   - Lab keeps D1 `Saved prompt` provider-led only, adds an ordered-step editor, built-in starter
     preset, and conditional fourth `Decision model` picker in Cascade's panel with per-combination
     state, shares the single pre-built `agentInput` start path for `ws-media-v1`, and adds visible
     turn step badges plus a compact `Runtime usage` breakdown in transcript review.

### Resolution of #132 open decisions

1. **Decision step and output.** Serial typed observations, `stepComplete` and optional
   `wantsToStop`, evaluated by pure TypeScript rules in Stage S2, skipping `observe` whenever
   deterministic rules settle the turn.
2. **Zero leaked words on Cascade.** Serial decide-then-speak with silent `observe` before live
   `speak` carrying zero transition tools.
3. **Progression shape inside Stage S2.** One isolated built-in TypeScript design,
   `orderedStepsDesign`, executing an ordered step list from `ordered-steps-input/v1`.
4. **Mode encoding in `worker/runtime-core/`.** One shared `Design` and `Execution` contract with
   static `replies` and `observe` capabilities checked in `catalog.ts`, `selections.ts`, and
   `start.ts`.
5. **Mid-call exact wording.** Deferred to #139 with an additive step shape.
6. **`RuntimeTerminalResult`.** Schema unchanged. `decision_model` tokens use existing usage
   declarations and turn-decision traces go into one closed diagnostic kind.

## Confirmed boundary shape

### Level 1, external boundaries

Resources of **VoiceFlare Runtime**:

- `MODIFIED` **Catalog**: adds `ordered-steps-input/v1` paired exclusively with Cascade, with
  combination-scoped parts, credentials, and usage declarations. `provider-led · Cascade` stays
  untouched at three parts, while `ordered-steps · Cascade` exposes and requires a fourth part,
  `decisionModel`, with providers Cerebras, OpenAI, and TypeSafe Jev, plus `decision_model` token
  usage.
- `MODIFIED` **Conversation run**: supports gated, ordered-step conversations on Cascade with zero
  leaked words across steps, per-step instructions, optional `maxTurns` including `"unbounded"`,
  optional per-step observation criteria, verbal early stop, separate `decision_model` token usage,
  and one closed turn-decision diagnostic record including optional calibrated probability, while
  keeping the `RuntimeTerminalResult` schema unchanged.

Resources of **VoiceFlare Lab**:

- `NEW` **Ordered-step preset**: built-in editable starter flow for `ordered-steps-input/v1` in Lab.
  Existing D1 `Saved prompt` stays provider-led only.
- `NEW` **Direct-JSON `ws-media-v1` runner**: minimal browser page entry sharing Lab's
  `ws-media-v1` client and signaling to drive any `ws-media-v1` conversation contract from raw JSON
  in automated voice tests without depending on a form editor.

**Application <-> VoiceFlare Runtime**: `MODIFIED`, adds discovery via Runtime RPC
`listConversationSelections` and Lab `GET /_api/conversation-selections`, validation, and execution
of `ordered-steps-input/v1` runs on Cascade with combination-scoped `decisionModel` settings and
`decision_model` usage, keeping `provider-led · Cascade` and the `RuntimeTerminalResult` schema
unchanged.

- Interfaces: Runtime typed RPC methods · WebSocket media and control channel
- Run conversations
  - `MODIFIED` Discover supported combinations: observes **Catalog**
  - `MODIFIED` Start conversation run: produces **Conversation run** · observes **Catalog**

**Participant <-> VoiceFlare Runtime**: `MODIFIED`, enforces turn-gated progression on ordered-step
Cascade runs with no leaked words, optional early stop, live speech recovery during silent
observations in both interruption modes, and protection against skipping unheard or barely-started
step prompts.

- Interfaces: Browser voice session, `ws-media-v1`
- Converse
  - `MODIFIED` Hold voice conversation: mutates **Conversation run** · observes **Conversation run**

**Tester <-> VoiceFlare Lab**: `MODIFIED`, adds the direct-JSON `ws-media-v1` runner entry, an
ordered-step editor and built-in preset keyed by `inputContract`, a conditional fourth
`Decision model` provider picker in Cascade's panel, and visible turn step badges plus a compact
`Runtime usage` breakdown in transcript review.

- Interfaces: Lab web app
- Test conversations
  - `MODIFIED` Configure and run test call: mutates **Ordered-step preset** · produces
    **Conversation run**

### Level 2, inside VoiceFlare Runtime

Components touched by this change:

- **Run**: runs the single ordered pass, route table, ephemeral pass decision report, and Start
  capability check; serves Application › Run conversations, Participant › Converse.
- **Conversation design**: owns pure conversation state and transition rules, with
  `providerLedDesign` unchanged and new `orderedStepsDesign`; serves Run.
- **Execution**: carries out audio, turn gating, and silent observation calls, with `realtime` and
  `gemini-live` declaring capabilities only and `cascade` modified; serves Run.
- **Decision model**: `NEW`, external provider adapters behind Cascade's `observe` interface with
  Cerebras, OpenAI, and TypeSafe Jev variants; serves Execution.

Resources of **Conversation design**:

- `NEW` **Ordered-step progression**: active step index, turns used on that step, whether the
  current step prompt has been delivered, whether the latest output was cut before ending, and
  pending observation ID, paired with static `replies` and `observe` capability declarations.

Resources of **Execution**:

- `MODIFIED` **Execution session**: declares supported `replies` and `observe` capabilities,
  supports gated replies, tracks cancellable silent observation calls with stale-ID discard, keeps
  STT open during silent observations under `not_allowed`, emits `audioStarted` on `output_ended`,
  and prepends authoritative cut-output delivery facts `started`, `heardText`, `heardMs`, and
  `hasWordTimings` from Stage S4.

Resources of **Decision model**:

- `NEW` **Turn observation**: one structured evaluation of conversation context against named typed
  questions, starting with `boolean`, returning canonical typed values, optional calibrated
  `probability` metadata, and `decision_model` token usage.

**Run <-> Conversation design**: `MODIFIED`, adds opt-in static capability declarations, silent
typed-observation requests with correlated inbox results, ephemeral decision reports on
`DesignStep`, `audioStarted` on `output_ended`, and Design-only cut-output delivery facts.

- Interfaces: Design API in `designs/api/` · Route table in `run/routeTable.ts`
- Drive conversation logic
  - `MODIFIED` Start design session: produces **Ordered-step progression**
  - `MODIFIED` Handle conversation event: mutates **Ordered-step progression**

**Run <-> Execution**: `MODIFIED`, enforces design-to-execution capability compatibility at Start,
forwards `replies` through `execution.create` and `withDeclaredUsage.create`, disables automatic
replies in `gated` mode, dispatches and cancels silent observation requests with per-observation
correlation, keeps STT open during `observe` under `not_allowed`, and prepends cut-output delivery
facts from Stage S4.

- Interfaces: Performer and Execution contract in `executions/contract/`
- Perform conversation
  - `MODIFIED` Start execution session: produces **Execution session**
  - `MODIFIED` Carry out conversation work: mutates **Execution session**

**Execution <-> Decision model**: `NEW`, evaluates named typed observation questions over
conversation context without chat streaming or tool calling, returning canonical typed values,
optional calibrated `probability`, and `decision_model` token usage across Cerebras, OpenAI, and
TypeSafe Jev.

- Interfaces: the `observe` interface in `providers/cascade/connection.ts`
- Observe turn
  - `NEW` Evaluate typed observations: produces **Turn observation**

**Shape complete: YES**

## Slicing

Chosen strategy is a **5-slice progression**: one enabling slice for the shared `ws-media-v1`
direct-JSON voice runner, one pure core enabling slice with deep oracle verification, one vertical
Runtime API slice with Cerebras and OpenAI observers that unblocks `#133`, then TypeSafe Jev and
Lab UI as independent parallel slices.

Dependency graph:

- `Slice 1`, [#204](https://github.com/meaningfool/voiceflare/issues/204), unblocked, blocks `#206`.
- `Slice 2`, [#205](https://github.com/meaningfool/voiceflare/issues/205), unblocked, blocks `#206`.
- `Slice 3`, [#206](https://github.com/meaningfool/voiceflare/issues/206), blocked by `#204` and `#205`, blocks `#207`, `#208`, and `#133`.
- `Slice 4`, [#207](https://github.com/meaningfool/voiceflare/issues/207), blocked by `#206`.
- `Slice 5`, [#208](https://github.com/meaningfool/voiceflare/issues/208), blocked by `#206`.

1. **Slice 1, #204. Shared `ws-media-v1` direct-JSON voice runner and early-stop audio fixture.**
   - Observable outcome is that automated tests can start and drive any `ws-media-v1` conversation
     contract from raw JSON through the exact same browser media and signaling code Lab uses,
     verified keylessly in Chromium with `pnpm test:lab-smoke`, alongside a committed synthetic
     early-stop WAV clip for verbal stop tests.
2. **Slice 2, #205. Pure `Run`, `Design`, and Cascade core contracts plus decision diagnostic channel.**
   - Observable outcome is that `provider-led` runs unchanged through static `replies` and `observe`
     declarations, and pure unit tests plus `pnpm test:oracle:deep` verify `orderedStepsDesign`,
     full `ordered-steps-input/v1` validation, Cascade `gated` mode through `withDeclaredUsage`,
     cancellable `observe` flow with stale-ID discard, STT open during `observe` under
     `not_allowed`, S4-sourced cut delivery facts, and the ephemeral `"conversation.decision"`
     diagnostic channel, with compile-safe stubs keeping `pnpm check` green.
3. **Slice 3, #206. Runtime API, combination-scoped Cascade catalog, and Cerebras plus OpenAI `decisionModel`.**
   - Observable outcome is that applications discover `ordered-steps · Cascade` with four parts
     while `provider-led · Cascade` stays three parts, start multi-turn and early-stop Cascade voice
     runs with Cerebras or OpenAI `decisionModel` settings, record `decision_model` token usage and
     `"conversation.decision"` diagnostics, pass `pnpm check` and `pnpm test:stack` on an extended
     multi-turn Cascade stand-in, and pass a pre-approved bounded live
     `VOICE_EXECUTION=cascade pnpm test:voice` run via Slice 1's direct-JSON runner, unblocking
     `#133`.
4. **Slice 4, #207. TypeSafe Jev non-LLM `Decision model` provider.**
   - Observable outcome is that callers select TypeSafe Jev under `decisionModel` with required
     `threshold` in `executionSettings` and `TYPESAFE_API_KEY`, proving the provider-neutral
     `observe` interface on TypeSafe's `/v1/systemone` API with calibrated `probability` logged in
     `"conversation.decision"` diagnostics and `decision_model` token usage under
     `provider: "typesafe"`, verified by wire tests, `pnpm test:stack`, and a bounded live Cascade
     voice check once `TYPESAFE_API_KEY` is provisioned.
5. **Slice 5, #208. Lab ordered-step editor, preset, conditional `Decision model` picker, and transcript review breakdown.**
   - Observable outcome is that testers select `Ordered steps · Cascade` in Lab, edit the built-in
     starter preset adapted from `src/apps/lab/content/prompts/everyday-tool.md`, pick any declared
     `decisionModel` provider including TypeSafe Jev from the fourth Cascade panel slot while
     `Provider-led · Cascade` stays three pickers with zero settings or farewell bleed, omit D1
     saved prompts and `promptProvenance` on ordered-step runs, share the single pre-built
     `agentInput` start path for `ws-media-v1`, and inspect visible turn step badges plus a compact
     `Runtime usage` breakdown in transcript review, with `pnpm check` and `pnpm test:lab-smoke`
     passing.

### Out-of-scope slicing notes

- Mid-call exact wording via Cascade direct TTS remains separate in
  [#139](https://github.com/meaningfool/voiceflare/issues/139), blocked by `#132`. Both the `say`
  capability on `Design` and `Execution` and an optional verbatim step field in
  `ordered-steps-input/v1` stay backwards-compatible additions.

## Refinement

### Shared contract summary

#### `ordered-steps-input/v1` Start JSON

Strict Effect Schema with `onExcessProperty: "error"`, checked in
`worker/runtime-core/designs/orderedSteps/`. The shared client mirror
`worker/shared/contracts/orderedStepsInput.ts` and its compile-time equality check
`applicationInput.typecheck.ts` land in Slice 5 when Lab's `conversationPresets.ts` becomes its
first shipped consumer, registered in `tsconfig.browser.json`, `tsconfig.browser-tests.json`, and
`tsconfig.node.json` so `pnpm knip:check` and `tsc -b` stay clean across every slice:

- `contract`: literal `"ordered-steps-input/v1"`.
- `instructions`: optional non-blank string, shared across all steps and joined ahead of
  `step.instructions` with `\n\n` when present.
- `durationMs`: positive safe integer.
- `farewell`: optional non-blank string. Absent means no spoken farewell.
- `maximumClosingDurationMs`: optional positive safe integer. Absent defaults to 45 s.
- `stepCompleteDescription`: optional non-blank string, flow-level default description for the
  `stepComplete` boolean observation.
- `wantsToStopDescription`: optional non-blank string, flow-level default description for the
  `wantsToStop` boolean observation. Absent at both flow and step level disables early stop.
- `steps`: non-empty array of step objects, each with:
  - `id`: trimmed non-empty string, unique across `steps`, never `"closing"`.
  - `instructions`: non-blank string.
  - `maxTurns`: optional positive safe integer `>= 1` or literal `"unbounded"`. Omitted defaults to
    `1`.
  - `stepCompleteDescription`: optional non-blank string overriding the flow-level default on this
    step.
  - `wantsToStopDescription`: optional non-blank string overriding the flow-level default on this
    step.
- Cross-field validation inside `ordered-steps-input/v1`: every step with `maxTurns > 1` or
  `"unbounded"` must have a resolved `stepCompleteDescription` either on the step or at the top
  level, otherwise Start refuses the input as `invalid_conversation_input`.
- Forward-compatibility with `#139`: no top-level `decision.instructions` field exists. Later `#139`
  adds an optional verbatim text field on a step and relaxes `instructions` when `maxTurns === 1`
  without breaking existing `v1` payloads.

#### Closed diagnostic `"conversation.decision"`

Declared in `worker/runtime-core/host/diagnosticCatalog.ts` at version `2` alongside its payload
schema in `worker/runtime-core/host/hostDiagnostics.ts`, carrying zero participant words and zero
prompt text:

- `step`: non-empty string, active step ID when the turn was evaluated.
- `turn`: non-negative integer. `0` on `reask_unheard`, `turnsUsed` on a blank-commit re-speak after
  a cut follow-up, and `turnsUsed + 1` computed before incrementing `turnsUsed` on counted turns so
  Turn 1 logs `1`.
- `source`: `"deterministic"` or `"observation"`.
- `observations`: optional object holding `stepComplete` and or `wantsToStop`, each
  `{ value: boolean; probability?: number }` where `probability` is the finite probability of `true`
  in `[0, 1]`.
- `outcome`: `"stay" | "advance" | "finish" | "reask_unheard"`.

The trace travels on an optional ephemeral `decision` field on `DesignStep` through `faultHarness.ts`
and `PassReport` to `hostedRun.ts`, which emits the diagnostic unconditionally after every
successful pass, including passes where `result.write === null`. It survives `requestClose` dropping
`Design` on the final turn and leaves `RecordInput` and `storedVersion` unchanged.

#### `decisionModel` settings schemas, retry policy, and usage accounting

`decisionModel` uses provider-specific schemas in `worker/providers/cascade/settings.ts`, separate
from `languageModel`:

- Cerebras `qwen-3.8-27b`: `provider: "cerebras"`, `model: "qwen-3.8-27b"`, literal
  `reasoningEffort: "none"`, `max_completion_tokens: 128`. Always sends `reasoning_effort: "none"`
  explicitly and never sends `reasoning_format: "raw"` alongside `json_schema`. Checks
  `finish_reason === "length"` before parsing JSON.
- OpenAI `gpt-5.4-mini-2026-03-17`: `provider: "openai"`, `model: "gpt-5.4-mini-2026-03-17"`,
  literal `reasoningEffort: "none"`, `max_output_tokens: 128`. Uses Responses `text.format` with
  `type: "json_schema"`, `strict: true`, and `store: false`. Checks `response.status === "incomplete"`
  and `refusal` items before parsing JSON.
- TypeSafe Jev: `provider: "typesafe"`, `model: "jev-latest"`, required `threshold` finite in
  `[0, 1]` with `recommended: 0.5`. Calls `POST https://api.typesafe.ai/v1/systemone` per TypeSafe
  OpenAPI `0.2.0` with `Authorization: Bearer <TYPESAFE_API_KEY>`, structured
  `state: { stepInstructions, conversation }`, and
  `questions[name] = { type: "noul", instructions }`, reading `SystemOneResponse` with resolved
  `model`, `answers[name] = { type: "noul", noul }` validated finite in `[0, 1]`, and
  `usage: { input_tokens, output_tokens }`.
- Static strict JSON Schemas for Cerebras and OpenAI: define at most three fixed strict schemas
  covering `stepComplete`, `wantsToStop`, or both, each with `additionalProperties: false` and all
  keys in `required`. Place caller-provided descriptions in the prompt messages rather than mutating
  the JSON Schema per step so OpenAI does not recompile schemas on every step.
- Single shared retry policy: each provider adapter executes one HTTP attempt and classifies errors
  as unbilled transient `429`, `5xx`, or connect errors versus terminal `400`, `422`, malformed
  JSON, truncation, refusal, or timeout. One driver-level wrapper applies a `1,200 ms` per-attempt
  timeout and retries only unbilled transient errors once after `150 ms` while remaining deadline
  within Cascade's outer `3,000 ms` in-memory Performer `Wait` timer permits, leaving `450 ms` of
  slack. Malformed JSON and timeouts fail immediately without retrying.
  - **Update 2026-12-22, after the live run with OpenAI deciding
    ([#206](https://github.com/meaningfool/voiceflare/issues/206)):** the per-attempt `1,200 ms`
    cap became a bound on the whole observation. OpenAI `gpt-5.4-mini-2026-03-17` had not answered
    the first observation within `1,200 ms` in two live Runs, each of which then failed. The
    observation keeps `2,550 ms` inside the unchanged `3,000 ms` `Wait`, and each attempt may take
    whatever is left of them, a timeout still final. The one retry after `150 ms` still needs
    `1,200 ms` left once it waited: `1,200 ms` is now the least a retry must have, not every
    attempt's cap. This amends the same rule in Slice 3 below.
  - **Update 2026-12-24, the maintainer's decisions after reviewing
    [#215](https://github.com/meaningfool/voiceflare/pull/215), superseding the 2026-12-22
    note:**
    - **One clock.** The Run's `3,000 ms` `Wait` is the only clock on an observation. The
      driver-level wrapper keeps no observation budget, no per-attempt timeout and no retry
      minimum, and `decision_model_timeout` is gone. An attempt takes as long as it takes. The
      `Wait`'s expiry fails the Run as `observation_timeout`, and the release aborts the request in
      flight or the wait before a retry, settling `decision_model:<observationId>` as `invalid`
      before freeze. The one retry, `150 ms` after an unbilled transient `429`, `5xx` or connect
      failure, is asked whenever that failure comes; a retry that cannot finish is cut off by the
      `Wait`. Terminal failures stay final and unretried. This amends the same rule in Slice 3
      below.
    - **The active step's conversation alone.** The decision model's `history` holds only the
      active step's turns: from its opening prompt on, a re-asked prompt and the participant's
      turns on it included, the first step's from the call's start. Cascade marks where the active
      step starts in its history whenever the view's step label changes. The instructions, the
      questions and descriptions, the providers' wire formats, the speaking model's history,
      `CascadeState.history`, `RecordInput`, `storedVersion`, `RuntimeTerminalResult` and
      `provider-led` are unchanged. This amends the observation's history in Slice 2 below, whose
      oracle check now holds `respond` to the whole Record and `observe` to the active step's part
      of it.
    - **Known limit: an unbounded step stays uncapped.** A step with `maxTurns: "unbounded"` keeps
      sending the decision model every turn of the step, however long the step runs. Within such a
      step, the decision model's input grows with each exchange: its tokens, its latency and, on
      TypeSafe's Jev, its distance to the long-context limit. A long enough step could miss the
      Run's `3,000 ms` `Wait` and end the Run as `runtime_failed`. The maintainer chose to leave it
      uncapped for now, because unbounded steps are meant for short clarifications. A cap, such as
      the last N turns of the step, can be added later if real calls show long unbounded steps.
- Usage accounting: Translate emits `expected` for `decision_model:<observationId>` when `observe`
  starts, and the driver settles that exact key once with `{ status: "valid", ... }` on success or
  `{ status: "invalid" }` on barge-in abort, timeout, Stop, failure, or shutdown, matching
  `language_model:<outputId>` 1:1 with zero per-attempt keys and zero `pending` leaks.

### Slice 1. Shared `ws-media-v1` direct-JSON voice runner and early-stop audio fixture

- `src/apps/lab/interviewClient.ts`, `src/apps/lab/labParticipation.ts`, and
  `src/apps/lab/wsMediaClient/labWsMediaClient.ts` make `instructions` optional on
  `LabInterviewConfig` and accept an optional pre-built opaque `agentInput` JSON payload alongside
  explicit `maxDurationMs` and optional `maximumClosingDurationMs` for `outcomeDeadline`, keeping
  Realtime signaling strictly typed and omitting `promptProvenance` on direct starts.
- `src/main.ts` mounts a minimal direct-JSON `ws-media-v1` runner at `/?mode=direct` on Lab's
  loopback origin, reusing `createLabWsMediaClient`, `WsMediaSession`, and `wsMediaSignaling` with
  zero new Lab Worker routes and exposing the exact DOM contract `tests/voice/lab.ts` reads,
  including `role="status"` for fast failure reporting.
- A shared direct-JSON helper taking an explicit `labOrigin` parameter drives `/?mode=direct` from
  both `tests/lab-smoke/lab-smoke.pw.ts` and later `tests/voice/` scenarios so whole-repo
  `pnpm knip:check` has zero unused exports.
- `tests/voice/audio/early-stop.wav` is generated on macOS with `say -v Samantha -r 180` speaking a
  clear verbal stop request, registered in `tests/voice/audio/manifest.json` with verified WAV
  readability, duration, and segment bounds, and wired into `loadClip`.
- `pnpm check` and `pnpm test:lab-smoke` pass in Chromium exercising a full `ws-media-v1` run
  through `/?mode=direct` against Gemini Live's stand-in with zero page errors.

### Slice 2. Pure `Run`, `Design`, and Cascade core contracts plus decision diagnostic channel

- Add static `replies: "automatic" | "gated"` and opt-in `observe` on `Design.declarations` and
  supported capabilities on `Execution`, enforce compatibility in `startRun` and static catalog
  tests, and forward `replies` through `execution.create` and `withDeclaredUsage.create` plus
  `realtime`, `geminiLive`, and test fakes. Derive `inputSchemas` from `catalog` entries in
  `worker/runtime-core/catalog.ts` and export a contract capability lookup for `host/`.
- Implement isolated `orderedStepsDesign` under `worker/runtime-core/designs/orderedSteps/` for
  `ordered-steps-input/v1`, registered in `catalog.ts` paired only with `["cascade"]` while staying
  unpublished in `worker/runtime.ts` and `worker/runtime.local.ts` until Slice 3.
- Extend `CarryOut`, `pass.ts`, `routeTable.ts`, `inbox.ts`, and Cascade `carryOut.ts` so `observe`
  moves dispatch cleanly through S4, `output_ended` carries `audioStarted: boolean`, and S4
  prepends Design-only `output_delivery_cut` ahead of `inbox.front` bypassing S1 `track` while
  keeping `RecordInput.cut` omitting unheard cuts untouched. No `lifecycle.ts` edit is required
  because Design-only events already apply `proposal` and `design_fault` in `pass.ts:445-451`.
- Opening prompt delivery holds on `output_ended` with `audioStarted === true` or
  `output_delivery_cut` with `started && heardMs >= 500` and non-blank text when word timings exist.
  Unheard opening prompts always re-ask deterministically with `outcome: "reask_unheard"`, `turn: 0`,
  and zero `observe` calls. Cutting a follow-up after Turn 1 never resets `stepDelivered`, and a
  blank commit immediately after a cut follow-up re-speaks the active step with `outcome: "stay"`
  without incrementing `turnsUsed` so the call never stalls.
- Under both `"allowed"` and `"not_allowed"`, keep `observe` outside `setGate`'s deafen predicate so
  STT stays open during silent `observe` and closes on `speak` or `closing` under `"not_allowed"`,
  with no unconditional STT rotation on `participant_turn_ended`. Resumed speech cancels the active
  `observe` and clears its `3,000 ms` in-memory Performer `Wait` timer; `orderedStepsDesign` infers
  cancellation when the subsequent commit arrives while an observation is pending and re-evaluates
  even if that second commit is blank, counting one combined answer once.
- On `time_limit`, `orderedStepsDesign` proposes `requestClose` with the configured `farewell`.
  Clear the `observe` `Wait` timer on every exit from live and correlate results, failures, and
  timeouts by `observationId`.
- Propagate ephemeral `DesignStep.decision` through `faultHarness.ts` and `PassReport` to
  `hostedRun.ts`, emitting `"conversation.decision"` version 2 declared in both
  `diagnosticCatalog.ts` and `hostDiagnostics.ts` after every successful pass including
  `result.write === null`.
- Add compile-safe stubs for exhaustive switches across `driver.ts`, `host/executions/cascade.ts`,
  `diagnostics.ts`, `realtime/`, `geminiLive/`, and test helpers. Put `orderedStepsDesign` oracle
  pairings in their own `holdsOver` tests in `histories.test.ts` to stay under Vitest's 5 s limit,
  cover all new `CascadeRaw` types in `cascadeCoverage` and `carryOn()`, and check ordered
  agent-and-participant history agreement across both `respond` and `observe`.

### Slice 3. Runtime API, combination-scoped Cascade catalog, and Cerebras plus OpenAI `decisionModel`

- Declare `"ordered-steps"` in `worker/runtime-core/host/declaration.ts` and pass
  `"ordered-steps": [cascade]` in both `worker/runtime.ts` and `worker/runtime.local.ts` obeying
  import fences. Discover via Runtime RPC `listConversationSelections` and Lab
  `GET /_api/conversation-selections`.
- Make one unified combination-aware host resolution path across `declaration.ts`, `selections.ts`
  including `hostCredentialNames` walking `combinations`, `runtimeWorker.ts`, `declaredUsage.ts`,
  `host/executions/cascade.ts` surviving prepare, restore, and connect, `settings.ts`, and
  `usage.ts`. Add `"decision_model"` to `CascadeRaw` usage roles, bump `cascade.session_opened`
  explicitly to version `3` omitting `decisionModel` on `provider-led · Cascade`, bump
  `cascade.provider_lost` and `cascade.model_retry` versions for `"decision_model"` and observation
  retries, and update `runtimeSelections.test.ts` and `stack/system.harness.test.ts`.
- Implement `CascadeConnection.observe` for Cerebras `qwen-3.8-27b` and OpenAI
  `gpt-5.4-mini-2026-03-17` at literal `reasoningEffort: "none"` with `128` token cap, three static
  strict JSON schemas, wire-layer coalescing of consecutive participant turns joined with `"\n"`,
  single shared retry wrapper for unbilled `429`, `5xx`, and connect errors at `1,200 ms` timeout
  plus `150 ms` backoff, single `activeObserve` slot in `driver.ts`, and immediate synchronous abort
  settling `{ status: "invalid" }` under `decision_model:<observationId>` on barge-in, timeout,
  Stop, or shutdown.
- Extend `worker/providers/cascade/testing/standIn.ts` with opt-in scripted multi-turn recognition and
  deterministic `observe` responses, preserving single-turn default behavior for existing
  `provider-led` harness tests, to verify multi-step progression and verbal early stop in
  `pnpm test:stack`.
- Add Cascade-scoped `ordered-steps-cascade` scenarios to `tests/voice/` driven through Slice 1's
  direct-JSON runner and `early-stop.wav`, scoped out of Realtime and Gemini Live runs and report
  denominators, adding `CASCADE_DECISION_MODEL`, `cascadeKeys` decision-key resolution, and
  `runtimeUsage` plus `"conversation.decision"` checks in `tests/voice/checks.ts`. Verify live with
  a pre-approved bounded in-session run including mixed speaking and decision providers, unblocking
  `#133`.

### Slice 4. TypeSafe Jev non-LLM `Decision model` provider

- Add TypeSafe Jev as the third `decisionModel` provider with `provider: "typesafe"`, credential
  `TYPESAFE_API_KEY`, `model: "jev-latest"`, required `threshold` finite in `[0, 1]` with
  `recommended: 0.5`, and `decision_model` token usage declarations. Keep Cerebras first so
  deployments without `TYPESAFE_API_KEY` stay runnable.
- Implement the TypeSafe `/v1/systemone` adapter locked to OpenAPI `0.2.0` behind
  `CascadeConnection.observe`, sharing the exact unbilled-transient retry wrapper, mapping
  `noul >= threshold` to boolean and raw `noul` to `probability`, reporting `response.model` and
  `input_tokens` and `output_tokens` under `componentRole: "decision_model"` and
  `provider: "typesafe"`.
- Wire `TYPESAFE_API_KEY` into `stack/environment.ts` including `standInKeys.cascadeStandIn`,
  `stack/environment.test.ts`, `worker/localStageSecrets.test.ts`, `scripts/dev/providerKeys.test.ts`,
  `stack/system.harness.test.ts`, `docs/operations/local-dev.md`, `tests/voice/report.ts` redaction,
  and dynamic `CASCADE_DECISION_MODEL=typesafe` plus optional `CASCADE_DECISION_THRESHOLD` support
  in `tests/voice/`, never into `.github/workflows/voice.yml`.

### Slice 5. Lab ordered-step editor, preset, conditional `Decision model` picker, and transcript review breakdown

- Create `worker/shared/contracts/orderedStepsInput.ts` with `applicationInput.typecheck.ts`,
  registered in `tsconfig.browser.json`, `tsconfig.browser-tests.json`, and `tsconfig.node.json` and
  imported by `src/apps/lab/data/conversationPresets.ts` so `knip --production` stays clean.
- Add the ordered-step editor in `src/apps/lab/conversationEditors.tsx` and starter preset adapted
  from `src/apps/lab/content/prompts/everyday-tool.md`. Have `InterviewLab.ts` build `agentInput`
  from the selected editor and pass it directly on `LabInterviewStartRequest` for `ws-media-v1`,
  removing `findLabInterviewInputBuilder` from `labWsMediaClient.ts` so `/` and `/?mode=direct`
  share one start path.
- Scope Cascade settings, chosen providers, readiness, and `farewell` per combination in
  `InterviewLab.ts` so switching both directions between `Provider-led · Cascade` and
  `Ordered steps · Cascade` never bleeds `decisionModel` or preset farewells. Hide D1 saved prompts
  and omit `promptProvenance` on `ordered-steps-input/v1`.
- Extend `src/apps/lab/executionPanels.tsx` to render a fourth `Decision model` picker only when
  `selection.parts` declares `decisionModel`, rendering provider selection for Cerebras and OpenAI
  and `threshold` for TypeSafe Jev using a synthetic Jev catalog fixture in unit tests so Slice 5
  stays independent of Slice 4.
- Update `src/apps/lab/TranscriptReviewSurface.tsx` to render a visible `.turn-step` `Badge` for
  `turn.step` while keeping `.turn-flag` and `.turn-label`'s `title` intact, plus a compact
  `Runtime usage` list reading `selectedInterview.terminalResult.runtimeUsage`.
- Verify invalid-input Start disabling with held-key unit fixtures, update `lab-smoke.pw.ts`
  selection counts without pinning pre-Slice-4 exact missing-key strings, and pass `pnpm check` and
  `pnpm test:lab-smoke`.
