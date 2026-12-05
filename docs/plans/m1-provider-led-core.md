# Milestone 1: Pure provider-led core on Realtime (shape, slices & refinement)

Parent roadmap: [m1-m2-provider-led-core.md](m1-m2-provider-led-core.md). Tracked under
[#13](https://github.com/meaningfool/voiceflare/issues/13) (`#14` -> `#15` -> `#16` -> `#10` ->
`#17` -> `#18`, delivered in PRs #20–#25; post-review follow-ups tracked in
[#26](https://github.com/meaningfool/voiceflare/issues/26) and
[#27](https://github.com/meaningfool/voiceflare/issues/27)). Every slice keeps the
[runtime invariants](../invariants.md) (with the maintainer-approved clarification to Invariant 8
for OpenAI Realtime WebRTC in `#10`).

Scope: VoiceFlare only (Items 1–8 of M1, ending at VoiceFlare's M1 exit gate). Item 9 (the one-time
port back to EventPulse) is tracked separately on the EventPulse side once M1 lands here.

## Shaping decisions

1. **Neutral naming & external boundaries:**
   - Rename the runtime core (`worker/interview/` -> `worker/runtime-core/`, plus internal symbols,
     `.oxlintrc.json` fences, `scripts/check-effect-diagnostics.ts`, and EventPulse comment
     leftovers).
   - Make the new unified provider-led setup & selection contract neutral (replacing Original and
     Goodbye with no backward compatibility).
   - Rename `interview.*` runtime diagnostic event names to `run.*` (and update Lab's diagnostics
     reader and `tests/voice/`).
   - Keep delivered transcript roles (`participant`, `conversationAgent`) and end reasons as-is
     (already neutral on the wire).
   - Leave general Lab UI copy and unrelated test IDs unchanged except where directly affected by
     merging Original + Goodbye or removing Cascade and Questions.
2. **Keyless verification after deleting Cascade:**
   - Add a small local/test-only fake `RealtimeDriver` (at the OpenAI edge only) so the Alchemy
     stack harness (`stack/system.harness.test.ts`, `stack/restart.harness.test.ts`) keeps testing
     Start -> Live -> Stop -> Delivery, refused starts, startup-deadline expiry, and Durable Object
     restart recovery keyless on real Workers and Durable Objects.
   - Slim `tests/lab-smoke/lab-smoke.pw.ts` during M1 to verify Lab builds, boots in Chromium, reads
     Runtime's catalog, and displays Realtime as disabled `(missing OPENAI_API_KEY)`, without
     faking a WebRTC peer in Chromium. Real WebRTC + OpenAI behavior stays verified by
     `pnpm test:voice`.
3. **Core internal seam:**
   - Keep the slimmed `Design` / `Catalog` / `Execution` seam (preserving Invariant 1's
     `Translate -> Design -> Lifecycle -> Carry out -> Record` pipeline) with one provider-led
     design and one execution (Realtime), so M2 can plug Cascade and text channels back in cleanly.
4. **`#10` and Invariant 8 (maintainer decision):**
   - Separate OpenAI's WebRTC behavior from our Record bug: do not add a `turn_detection` toggling
     workaround to fight OpenAI's server-side audio clear on WebRTC. Keep browser microphone
     switch-off as Realtime WebRTC's protection against audio cuts (already tested and passing),
     keep Runtime's phantom-turn suppression, fix Runtime's Record so unexpected
     `output_audio_buffer.cleared` / `conversation.item.truncated` events mark the reply `cut: true`
     using the existing flag, and update Invariant 8 in `docs/invariants.md` accordingly.
5. **Autonomous (`AFK`) execution & `voice.yml` verification:**
   - All 6 child issues are `AFK`. Paid `voice.yml` runs on reviewed commits are pre-approved by the
     maintainer for verifying `#10` (Slice 4) and the final M1 exit gate (Slice 6). Slice 5 stays
     purely keyless-verified (`pnpm check` + `pnpm test:lab-smoke`).
6. **EventPulse port-back (Item 9):**
   - Out of scope for this issue set; tracked in EventPulse once VoiceFlare's M1 exit gate passes.

---

## Boundary shape

### **[Caller (Lab / Application) <-> Runtime]** (`External`)

Change: MODIFIED Replace the three conversation setups (Original, Goodbye, Questions) and Cascade
execution with a single neutral provider-led setup on Realtime only, and record truncated/cleared
agent replies truthfully as `cut: true`.

Interface: Runtime HTTP & Worker RPC surface (`/_runtime/conversation-selections`,
`/_runtime/conversation-inputs/validate`, Start / Stop / media-ready, delivered terminal result).

Resources and capabilities:

- MODIFIED **Catalog & Selection**: exposes only `{ conversation: { id: "provider-led", version: 1 }, execution: { id: "realtime", version: 1 } }`
  (removing `cascade`, `original-interview`, `goodbye-interview`, and `questions-interview`).
- MODIFIED **Provider-led Run Setup**: one neutral strict input contract (`provider-led-input/v1`)
  with `instructions`, `finishToolDescription`, `durationMs`, optional `farewell`, and optional
  `maximumClosingDurationMs` (default 45 s); no backward compatibility with the old contracts.
- REMOVED **Cascade Execution & Media Connection**: `cascade` execution, `cascade-media-v1`
  connection profile, Cascade provider settings, and Cascade stand-ins.
- MODIFIED **Transcript Cut Truthfulness (#10)**: whenever OpenAI unexpectedly emits
  `output_audio_buffer.cleared` or `conversation.item.truncated` for an active agent reply, the
  Record marks that reply `cut: true` and keeps the streamed text received up to the cut without
  overwriting it as uncut.

### **[Diagnostics Consumer (Lab / Voice Suite / Operator) <-> Runtime]** (`External`)

Change: MODIFIED Rename `interview.*` runtime diagnostic events to `run.*` and remove retired
Cascade, Questions, and task diagnostics.

Interface: Runtime diagnostics log, `/diagnostics` route, and diagnostic event catalog.

Resources and capabilities:

- MODIFIED **Runtime Diagnostic Events**: rename `interview.started` -> `run.started`,
  `interview.restarted` -> `run.restarted`, `interview.stored_state_undecodable` ->
  `run.stored_state_undecodable`, `interview.write_failed` -> `run.write_failed`,
  `interview.participant_speech_ignored` -> `run.participant_speech_ignored`, `interview.pass` ->
  `run.pass`, `interview.run_summary` -> `run.summary` (and fact kinds `interviewer_words` /
  `interviewer_text` -> `agent_words` / `agent_text`); remove `interview.task_failed`, Cascade
  diagnostics, and Questions-only transition fields.

### **[User <-> Lab Web App]** (`External`)

Change: MODIFIED Remove Cascade and Questions controls/presets and merge Original + Goodbye into a
single provider-led setup form with an optional farewell.

Interface: Lab browser UI (`src/apps/lab/`) and Lab Worker API (`/_api/...`).

Resources and capabilities:

- MODIFIED **Run Setup Form**: reads Runtime's catalog (showing Realtime and missing
  `OPENAI_API_KEY` state) and configures the single provider-led setup with optional farewell;
  unrelated Lab UI copy and test IDs remain unchanged.
- REMOVED **Cascade Panel & Questions Editor/Preset**: Cascade provider settings, Cascade browser
  client, and Questions preset/editor are deleted.

### **[Automated Verification Suites <-> Local Runtime & Lab]** (`External`)

Change: MODIFIED Replace Cascade stand-in test wiring with a local-only fake Realtime driver for the
Alchemy stack harness, slim the keyless Chromium smoke test, and move `#10` back into the default
live voice run.

Interface: Local build configuration (`worker/runtimeLocalConfiguration.ts`), Alchemy stack tests
(`pnpm test:stack`), Chromium smoke test (`pnpm test:lab-smoke`), and live voice suite
(`pnpm test:voice`).

Resources and capabilities:

- NEW **Local Fake Realtime Driver**: local/test-only `RealtimeDriver` stand-in (enabled only via
  compile-time `LOCAL_REALTIME_STAND_IN`, requiring no `OPENAI_API_KEY`) so Alchemy stack tests keep
  exercising Start -> Live -> Stop -> Delivery, refused starts, startup-deadline expiry, and Durable
  Object restart recovery on real Workers/DOs.
- MODIFIED **Keyless Chromium Lab Smoke Test**: runs with no stand-in flag and no `OPENAI_API_KEY`;
  verifies Lab build/boot in Chromium, Runtime catalog fetch, Realtime disabled
  `(missing OPENAI_API_KEY)`, zero Cascade options, and Start disabled.
- MODIFIED **Voice Gate & Live Voice Suite**: remove `suppliedNextQuestion` and Cascade gate hooks
  (keeping `noTools` on Realtime); adapt the four voice scenarios to `provider-led-realtime`
  (with/without `farewell`, using the `finish` tool); update `#10`'s leaked-speech test to verify
  no phantom turn counted and `cut: true` when OpenAI truncates audio, then remove `@known-gap`.

### **[Runtime Core (`worker/runtime-core/`) <-> Host & Realtime Execution]** (`Internal`)

Change: MODIFIED Strip unused abstractions, simplify Realtime execution, rename `worker/interview/`
to `worker/runtime-core/`, and retire `docs/plans/runtime-target-design.md`.

Interface: Pure core modules (`designs/`, `executions/realtime/`, `lifecycle/`, `record/`, `run/`,
`catalog.ts`), `host/`, `.oxlintrc.json`, and `scripts/check-effect-diagnostics.ts`.

Resources and capabilities:

- REMOVED **Capability Layer & Preemptive Machinery**: delete `capabilities/`, per-capability
  conformance tests, `requires`, `View<Caps>`, `held_reply`, live `verbatim_sentence`,
  `tasks/runner.ts`, `host/tasks.ts`.
- MODIFIED **Realtime Execution**: remove `moveProcedure`, `suppressed` turns, and cutting `speak`
  (`inFlight: "cut"`); keep `reply`, `closing`, and `X2` cancellation for the finish hand-off only.
- MODIFIED **Core Naming & Docs**: rename `worker/interview/` -> `worker/runtime-core/` (updating
  `.oxlintrc.json`, `scripts/runtime-core-lint.test.ts`, and `scripts/check-effect-diagnostics.ts`),
  rename `worker/shared/contracts/interviewLifecyclePolicy.ts` -> `runtimeLifecyclePolicy.ts`, clean
  EventPulse/Package-7 leftover comments, and delete `docs/plans/runtime-target-design.md` plus all
  `Plan:` header comments pointing to it.

---

## Slicing strategy & refined slice specifications

**Chosen strategy: Option A — Vertical subtraction in place, then `#10`, then neutral rename.**

Tradeoff: Keeps every slice small, reviewable, and free of wasted work — dead code (Cascade,
Questions, `capabilities/`, `tasks/`, `moveProcedure`, Original/Goodbye) is deleted before `#10` and
before renaming `worker/interview/` -> `worker/runtime-core/`, minimizing both rename churn and paid
`voice.yml` runs.

### Slice 1: Retire Cascade & switch keyless tests to Realtime

- **Boundary changes:** Removes `cascade` execution from `[Caller <-> Runtime]` and Cascade
  UI/client from `[User <-> Lab]`; adds local-only fake `RealtimeDriver` and slims Chromium smoke on
  `[Automated Verification Suites <-> Local Runtime & Lab]`.
- **Refined decisions:**
  - Replace `LOCAL_CASCADE_STAND_INS` and `LOCAL_CASCADE_STAND_IN_UTTERANCES` with compile-time
    `LOCAL_REALTIME_STAND_IN` in `stack/environment.ts` and `worker/runtimeLocalConfiguration.ts`
    (set only in `stack/harness.setup.ts`; never selectable in `pnpm dev` or deployed Workers).
  - Fake `RealtimeDriver` accepts a valid SDP offer without `OPENAI_API_KEY`, returns a stub SDP
    answer, opens an in-memory fake `SideConnection` (so `/media-ready` brings the Run `live`),
    acknowledges `session.update`, `response.create`, `input_audio_buffer.commit`, and
    `output_audio_buffer.clear`, and answers `hangUp`.
  - Keep all 5 existing Alchemy stack scenarios in `stack/system.harness.test.ts` and
    `stack/restart.harness.test.ts` (Lab -> Runtime health, prompt library, Start -> Live -> Stop ->
    Delivery, refused Start via malformed SDP offer -> `failed_to_start`, startup-deadline expiry
    when `/media-ready` is never posted, and Worker kill + restart mid-call -> `runtime_failed` +
    delivery).
  - Slim `tests/lab-smoke/lab-smoke.pw.ts` (run with no stand-in flag and no `OPENAI_API_KEY`) to
    verify Lab boots in Chromium, fetches Runtime's catalog, lists only Realtime combinations (no
    Cascade), marks them disabled `(missing OPENAI_API_KEY)`, and keeps Start disabled.
  - Shrink `runtimeSecretNames` in `stack/environment.ts` (and `pnpm keys` / `pnpm dev` prompts) to
    `["OPENAI_API_KEY"]`; leave existing keys in local `.dev.vars` untouched on disk.
  - Delete `worker/interview/executions/cascade/`, `worker/providers/cascade/`,
    `worker/interview/host/cascadeHost.ts` (+ test), `cascadeGate` in `gate.ts`, Cascade entries in
    `scripts/check-effect-diagnostics.ts`, `worker/shared/contracts/cascadeMedia.ts` (+ test),
    `worker/runtimeLocalInterviewScript.ts` (+ test), `src/apps/lab/cascadeClient/`, Lab Cascade
    panel/options, and Cascade tests in `worker/interview/run/`.
- **Demoable after this:** `pnpm check` passes with all Alchemy stack tests running keyless on the
  fake Realtime driver; `pnpm test:lab-smoke` passes in Chromium verifying boot, catalog, and
  missing-key state.

### Slice 2: Retire Questions, capability layer & preemptive Realtime machinery

- **Boundary changes:** Removes `questions-interview` from `[Caller <-> Runtime]`, Questions
  preset/editor from `[User <-> Lab]`, and `suppliedNextQuestion` from
  `[Automated Verification Suites <-> Local Runtime & Lab]`; removes `capabilities/`, `tasks/`,
  `moveProcedure`, `suppressed` turns, and `inFlight: "cut"` on
  `[Runtime Core <-> Host & Realtime Execution]`.
- **Refined decisions:**
  - Delete `worker/interview/designs/questions/`, `worker/interview/capabilities/`,
    `worker/interview/tasks/`, `worker/interview/host/tasks.ts`, `interview.task_failed` from
    `diagnosticCatalog.ts`, and `suppliedNextQuestion` from `worker/interview/host/gate.ts`,
    `worker/shared/contracts/gateTestOptions.ts`, `stack/environment.ts`, and `tests/voice/`.
  - Remove `requires`, `View<Caps>`, `held_reply`, and live `verbatim_sentence` from `designs/api/`
    and `executions/contract/`; keep the slimmed `Design` / `Catalog` / `Execution` seam.
  - Simplify `worker/interview/executions/realtime/` by removing `moveProcedure`, `suppressed`
    turns, and cutting `speak` (`inFlight: "cut"`), keeping `reply`, `closing`, and `X2`
    cancellation for the finish hand-off only.
  - Remove the Questions preset, editor, and catalog entry from Lab and Runtime.
- **Demoable after this:** `pnpm check` and `pnpm test:lab-smoke` pass with Original and Goodbye
  running on Realtime through the stripped-down core; Lab shows only Original and Goodbye on
  Realtime.

### Slice 3: Unify Original & Goodbye into one neutral provider-led setup

- **Boundary changes:** Replaces `original-interview` and `goodbye-interview` with one neutral
  provider-led setup across `[Caller <-> Runtime]`, `[User <-> Lab]`, and
  `[Automated Verification Suites <-> Local Runtime & Lab]`.
- **Refined decisions:**
  - Selection: `{ conversation: { id: "provider-led", version: 1 }, execution: { id: "realtime", version: 1 } }`
    (catalog entry id `provider-led-realtime`, display name `"Provider-led · Realtime"`).
  - Strict input contract (`provider-led-input/v1`, no backward compatibility, no excess
    properties):
    - `contract: "provider-led-input/v1"`
    - `durationMs: number` (positive int)
    - `maximumClosingDurationMs?: number` (optional positive int; default `45_000`)
    - `instructions: string` (non-blank plain string; drops `{ kind: "literal", text }`)
    - `finishToolDescription: string` (non-blank)
    - `farewell?: string` (optional non-blank; absent = close with no farewell, present = speak
      exact closing sentence)
  - Model-facing tool name: `"finish"` (replacing `"finish_interview"`).
  - Live step label: `"conversation"` (replacing `"interviewing"`, pairing with `"closing"`).
  - Lab merges Original and Goodbye into one provider-led form with instructions, `finish` tool
    description, optional farewell input (blank = no farewell), duration, and max closing duration.
  - `tests/voice/` targets `provider-led-realtime` for all 4 scenarios (omitting or filling
    `farewell`) and updates its prompts to refer to `finish`.
  - Replace `worker/shared/contracts/originalInterviewInput.ts` with
    `worker/shared/contracts/providerLedInput.ts`, update
    `worker/shared/contracts/conversationRecords.ts` to declare `provider-led` alone, and remove
    unused `interviewDefinitionSchema` / `parseInterviewDefinition` leftovers from
    `worker/shared/contracts/runtimeStart.ts`.
- **Demoable after this:** `pnpm check` and `pnpm test:lab-smoke` pass; Lab shows a single
  `Provider-led · Realtime` setup with an optional farewell input; all `tests/voice/` scenarios
  target the single setup.

### Slice 4: Fix `#10` (Record cut tracking on OpenAI truncation & Invariant 8 clarification)

- **Boundary changes:** Marks unexpectedly cleared/truncated agent outputs `cut: true` in Record on
  `[Caller <-> Runtime]`, clarifies Invariant 8 for OpenAI Realtime WebRTC, and moves `#10`'s
  leaked-speech test back into the default live voice run on
  `[Automated Verification Suites <-> Local Runtime & Lab]`.
- **Refined decisions:**
  - Do not add a `turn_detection` toggling workaround to fight OpenAI Realtime WebRTC's server-side
    audio clear; rely on browser microphone switch-off for Realtime WebRTC audio continuity (already
    tested and passing) and keep Runtime's existing phantom-turn suppression (`ignored` +
    `conversation.item.delete`).
  - Decode `conversation.item.truncated` (`item_id`, `audio_end_ms`) alongside
    `output_audio_buffer.cleared` in `executions/realtime/driverMessages.ts`.
  - Whenever OpenAI emits an unexpected `output_audio_buffer.cleared` or
    `conversation.item.truncated` for an active agent output (outside Ending's `stop_output`), mark
    that output `cut: true` in Record using the existing `cut` boolean and stop accepting later
    transcript text (`response.output_audio_transcript.done` / further deltas) for it. Keep the
    streamed text received up to the cut; add no new schema field or option.
  - Update Invariant 8 in `docs/invariants.md` (and remove `#10` from its Known gaps section) to
    reflect Realtime WebRTC's browser mic protection + Runtime phantom-turn suppression + truthful
    `cut: true` recording on provider truncation.
  - Update `leaked-speech-ignored` in `tests/voice/` to assert: leaked speech reached the call, zero
    counted participant turns (ignored cleanly), and when OpenAI clears/truncates the agent's audio,
    the Record marks the reply `cut: true`; remove its `@known-gap` tag so it runs in the default
    voice suite.
- **Demoable after this:** Pure unit/scenario tests prove unexpected `output_audio_buffer.cleared`
  and `conversation.item.truncated` mark the reply `cut: true` and prevent post-cut transcript
  overwrites; an approved paid `voice.yml` run passes all 8 scenarios in the default run.

### Slice 5: Neutral core naming, diagnostic rename & retire `runtime-target-design.md`

- **Boundary changes:** Renames `interview.*` diagnostic events to `run.*` on
  `[Diagnostics Consumer <-> Runtime]`; renames `worker/interview/` -> `worker/runtime-core/`,
  updates lint/Effect fences, cleans EventPulse leftovers, and deletes
  `docs/plans/runtime-target-design.md` on `[Runtime Core <-> Host & Realtime Execution]`.
- **Refined decisions:**
  - Move `worker/interview/` -> `worker/runtime-core/`, updating Effect service IDs
    (`"interview/host/..."` -> `"runtime-core/host/..."`), `.oxlintrc.json` overrides,
    `scripts/runtime-core-lint.test.ts`, and `scripts/check-effect-diagnostics.ts`.
  - Rename internal Record speaker role `"interviewer"` -> `"agent"` and fact kinds
    `"interviewer_words"` / `"interviewer_text"` -> `"agent_words"` / `"agent_text"` (delivered wire
    transcript role remains `"conversationAgent"`).
  - Rename `worker/shared/contracts/interviewLifecyclePolicy.ts` -> `runtimeLifecyclePolicy.ts` and
    update its `.oxlintrc.json` allowlist entry.
  - Rename diagnostic events in `diagnosticCatalog.ts` and update Lab + `tests/voice/` readers:
    `interview.started` -> `run.started`, `interview.restarted` -> `run.restarted`,
    `interview.stored_state_undecodable` -> `run.stored_state_undecodable`,
    `interview.write_failed` -> `run.write_failed`, `interview.participant_speech_ignored` ->
    `run.participant_speech_ignored`, `interview.pass` -> `run.pass`, `interview.run_summary` ->
    `run.summary`.
  - Clean EventPulse / Package-7 leftover comments across `worker/` and
    `scripts/check-effect-diagnostics.ts`.
  - Delete `docs/plans/runtime-target-design.md`, remove all `Plan:` header comments pointing to it,
    and update references in `AGENTS.md`, `docs/invariants.md`, and
    `docs/operations/verification.md`.
- **Demoable after this:** `pnpm check` and `pnpm test:lab-smoke` pass with all oxlint fences and
  Effect checks enforcing `worker/runtime-core/`, zero `Plan:` links or `runtime-target-design.md`,
  and `run.*` diagnostics verified end-to-end.

### Slice 6: Test suite audit & consolidation

- **Boundary changes:** Consolidates and cleans verification coverage across
  `[Automated Verification Suites <-> Local Runtime & Lab]` and
  `[Runtime Core <-> Host & Realtime Execution]` without removing consequential failure signals.
- **Refined decisions:**
  - Audit all remaining test, helper, and typecheck files across `worker/runtime-core/`,
    `worker/providers/openaiRealtime/`, `worker/`, `src/apps/lab/`, `stack/`, and `tests/` against
    the `test-policy` rubric:
    - Name the consumer behavior, real seam, contract-derived expected result, and distinct failure
      signal for each suite.
    - Remove low-signal tests (constant restatements, leftover EventPulse / Package-7 parity checks,
      and temporary "removed-name stays absent" migration guards that no longer test current
      behavior).
    - Consolidate overlapping layers (for example `worker/labRealtime.test.ts` vs
      `worker/runtime-core/host/*`, `worker/runtime-core/run/*`, and
      `worker/providers/openaiRealtime/*`) so each test layer catches a distinct failure rather than
      repeating the same matrix.
    - Keep test doubles strictly at external system boundaries (such as OpenAI's API); delete any
      production helper or fixture whose only consumer was a retired test.
    - Name any retired failure signal explicitly; do not discard consequential protection to hit a
      file-count target.
  - Run the final M1 exit gate (`pnpm check`, `pnpm test:lab-smoke`, and one pre-approved paid
    `voice.yml` run on the reviewed head confirming all 8 scenarios pass with `run.*` diagnostics).
- **Demoable after this:** `pnpm check`, `pnpm test:lab-smoke`, and the default `voice.yml` live
  suite all pass on the consolidated test base, with a concise audit summary of what was removed,
  consolidated, and kept.

---

## Out of scope

- One-time port back to EventPulse (tracked separately in EventPulse after VoiceFlare's M1 exit gate
  passes).
- Rebuilding Cascade, text channels, or any M2 / post-M2 runtime-led features.
- Broad Lab UI copy or unrelated test ID renames.
