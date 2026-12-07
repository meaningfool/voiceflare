# Testing-strategy audit baseline

Date: 2026-12-07. Status: read-only research snapshot filed for
[#32](https://github.com/meaningfool/voiceflare/issues/32) under
[#30](https://github.com/meaningfool/voiceflare/issues/30). This page records what was observed in
the repository on 2026-12-07 and the prioritized strategy shaped from those findings. It is not a
living specification and will not be maintained after this date; what holds now lives in the code,
[the invariants](../invariants.md), [the plans](../plans/), and
[the verification guide](../operations/verification.md).

## Scope and baseline

- **Baseline revision:** `main` at `03e6382` (`03e638284453e244fa51d3bb6cd8110c1c8cfcd6`).
- **Prior milestones and audits reflected in this baseline:**
  - [#18](https://github.com/meaningfool/voiceflare/issues/18) / PR
    [#25](https://github.com/meaningfool/voiceflare/pull/25) (initial manual test-suite cleanup)
  - [#26](https://github.com/meaningfool/voiceflare/issues/26) / PR
    [#28](https://github.com/meaningfool/voiceflare/pull/28) (post-M1 review fixes: Lab default
    finish description and `judgeInterruption` attribution / no-Runtime-cut verification)
  - [#27](https://github.com/meaningfool/voiceflare/issues/27) / PR
    [#29](https://github.com/meaningfool/voiceflare/pull/29) (manual dead-code removal and test
    consolidation)
- **Timing:** Conducted immediately after M1 stabilization and ahead of Milestone 2 (Cascade and
  text executions), so the failure classes below become mechanically unrepeatable before M2 code is
  written.

## Executive summary and core principle

Production code in voiceflare is strongly protected by automated checks: `oxlint` with
`@effect/tsgo`, `boundary-aware`, and `runtime-core` rules; `pnpm architecture:check`;
`pnpm effect:check`; and strict `tsc -b` project references. Tests and cross-file dead-code or
config hygiene have almost none of that automated enforcement. As a result, successive manual
audits (#18 / PR #25, #27 / PR #29) and post-M1 review defects (#26 / PR #28) repeatedly
rediscovered the same five systemic failure classes: dead code kept alive by tests, retired
architecture shims and UI test mirrors, untyped inline JS harnesses and cross-test state leaks,
false-confidence assertions, and property-testing oracle blind spots.

**Core principle:** Treat test anti-patterns (mocks and test doubles, fixed sleeps, global
mutation, hidden UI mirrors, test-only exports) first as **production design and testability
smells**, not merely tests to patch or lint rules to bypass. Install deterministic detectors and
exact ratchets first without coupling them to a big-bang rewrite, then triage every ratcheted item
by root cause before burning down the debt.

## Five systemic failure classes (verified on `main` at `03e6382`)

Each class below separates what PR #28 (`409d389`) and PR #29 (`03e6382`) already resolved from
what remains live in the repository at `03e6382`.

### 1. Zombie code loop (dead production code, test-only exports, and config hygiene)

**Already cleaned up in PR #29 (`1f5afb9`, `d20d130`):** Removed dead Realtime command, contract,
and fixture modules (`providerCommands.ts`, `runtimeAcceptance.ts`,
`openaiRealtimeRequests.test.ts`, `tests/lab-content/presets.ts`, `runtimeRealtime.test.ts`,
`labIngress.test.ts`, `diagnosticLogExpiry.test.ts`, `worker/shared/testing/d1.test.ts`,
`stack/textImports/*`), removed `tests/lab-content/presets.ts` from `tsconfig.node.json` and
`worker/tsconfig.tests.json`, and removed `runtimeRealtime.test.ts` from
`worker/tsconfig.tests.json`.

**Remaining live on `main`:**

- **Lab Realtime signaling and client dead paths:**
  - `src/apps/lab/realtimeClient/realtimeSignaling.ts`: `readRuntimeCompletion` (line 439, called
    at line 334 on `requestRuntimeClose`'s answer) decodes a completion payload that
    `src/apps/lab/realtimeClient/openAiLabRealtimeClient.ts` (line 631) awaits and discards; the
    function is exported solely for `realtimeSignaling.test.ts`.
  - `finalTurnFlush` (`realtimeSignaling.ts:285-290, 302, 321`) is never passed by
    `openAiLabRealtimeClient.ts` (only by `realtimeSignaling.test.ts`). Although
    `worker/shared/contracts/labApi.ts:237`, `worker/lab/routes/labRuntime.ts:404`, and
    `worker/shared/contracts/runtime.ts:47` still accept and type `finalTurnFlush`, nothing in
    Runtime reads it.
- **Unreachable graceful-ending and terminal-buffer branches:**
  - `src/browser/conversationSession.ts:349-358`: `beginEnding(_strategy: BrowserEndingStrategy)`
    ignores `_strategy` and unconditionally assigns `this.ending = "hard_stop"`. Consequently,
    `if (this.ending === "graceful_agent_completion") this.options.onPlaybackSettled?.()` (line 448) and the `onPlaybackSettled` callback (`conversationSession.ts:69`,
    `openAiLabRealtimeClient.ts:160`) are unreachable dead code.
  - `src/apps/lab/realtimeClient/openAiLabRealtimeClient.ts:605-608`: `beginEnding(strategy)` also
    unconditionally sets `this.ending = "hard_stop"`, making the
    `this.ending === "graceful_agent_completion"` override check at line 648 unreachable. In the
    same class, `pendingTerminal` (lines 119, 165, 458, 623) is initialized to `null`, reset to
    `null`, and checked for `!== null`, but never assigned a non-null value.
- **Browser, shared, and tooling exports kept alive only by tests or unused:**
  - `src/apps/lab/data/labRunStore.ts:44, 61-68`: browser `createLabRun` has zero browser
    production callers (runs are created server-side by `worker/lab/routes/labRuntime.ts:224`); it
    is only called in `src/apps/lab/data/labRunStore.test.ts` and asserted `.not.toHaveBeenCalled()`
    in `src/apps/lab/InterviewLab.test.ts`.
  - `src/browser/runtimeTerminalResult.ts` (re-exported via
    `worker/shared/contracts/runtimeTerminalResult.ts`): `parseStoredRuntimeTerminalResult` (line 233) and `storedRuntimeTerminalResultSchema` / `storedLiveTerminalResultFields` have zero
    callers anywhere; `StoredRuntimeTerminalResult` (line 226) is imported only by
    `worker/runtime-core/host/receivers.platform.test.ts:17`.
  - `src/shared/browser/transcript.ts:12`: `RealtimeSessionSummary` has zero references across the
    repository.
  - `src/apps/lab/InterviewLab.ts:520`: `getLiveStatusContent` is exported even though its only
    call site is internal to the same file (line 976).
  - `tooling/typecheck-sentinel.ts`: a 1-line `export {};` listed in `tsconfig.node.json:38` with
    no references anywhere else.
- **Worker and provider exports with zero production consumers:**
  - `worker/providers/openaiRealtime/providerEvents.ts`: `ProviderEventError`,
    `NormalizedProviderEvent`, `getProviderToolInvocations` (zero external references).
  - `worker/providers/openaiRealtime/preparedModelSession.ts`: `REASONING_EFFORTS`,
    `OutputModality`, `PreparedToolChoice`, `PreparedInputAudio`, `PreparedOutputAudio`,
    `PreparedModelSessionSummary`, `ProviderRealtimeSessionSummary`, `REALTIME_MODEL`,
    `TRANSCRIPTION_MODEL`, `selectInterviewModels` (zero external references).
  - `worker/providers/openaiRealtime/openaiRealtimeDriver.ts`: unreferenced (`OPENAI_BASE`,
    `DEFAULT_PROVIDER_HANGUP_TIMEOUT_MS`, `ProviderIdentityPersistenceError`,
    `ProviderCommandSocket`, `ProviderCallIdentity`, `getProviderCallId`) and test-only
    (`ProviderSocketEvent`, `ProviderCall`, `ProviderHangup`, `RealtimeCallRequest`,
    `ProviderSidebandAttemptObservation`, `RealtimeHangupRequest`, `RealtimeProviderDriver`).
  - `worker/providers/openaiRealtime/diagnostics.ts`: `observedSession`, `ProviderEventPayload`
    (zero external references).
  - `worker/runtime/nativeContracts.ts`: unreferenced (`PreparedExecutionSettings`,
    `missingCredentials`, `holdsCredential`, `ExecutionPartProvider`, `unservedPartCredentials`)
    and test-only (`ExecutionSettingsJson`).
  - `worker/runtime/runtimeDelivery.ts`: `unavailableRuntimeDelivery` (zero external references).
  - `worker/shared/runtimeControllerCallback.ts`: unreferenced (`SnapshotReceiptStatus`,
    `CompletionReceiptStatus`, `runtimeTranscriptTurnSchema`, `isRuntimeTranscriptTurn`,
    `isRuntimeTranscriptSnapshotRef`) and test-only (`isRuntimeTerminalOutcome`).
- **Exported compile-time type proofs in `worker/runtime-core/`:** Seven compile-time proofs use
  `export const ... = true satisfies Same<...>` so `no-unused-vars` does not flag them:
  `designHearsWhatTheTableSays` and `lifecycleHearsWhatTheTableSays` (`run/pass.ts:138, 151`),
  `routeKeysAreComplete` (`run/events.ts:69`), `catalogListsEveryPayload`
  (`host/diagnosticCatalog.ts:286`), `lifecycleCodecIsTheCore` and `recordCodecIsTheCore`
  (`host/storedState.ts:296, 299`), and `lifecycleTimerTagsAreComplete` (`lifecycle/timers.ts:67`).
  Because nothing imports these constants, Knip will report them as unused exports unless they are
  converted to non-exported proofs or moved into `*.typecheck.ts` files.
- **Stale `tsconfig` / allowlist entries and incomplete test exclusions:**
  - Non-existent paths still configured on `main`: `worker/runtime/toolCallRecord.ts`
    (`tsconfig.node.json:18`), `runtimeLocalInterviewScript.ts` (`worker/tsconfig.runtime.json:30`,
    `worker/tsconfig.tests.json:32`), `runtimeLocalInterviewScript.test.ts`
    (`worker/tsconfig.tests.json:33`), and `worker/runtime/openaiRealtimeDriver.test.ts` in
    `expectErrorContractPaths` (`tooling/check-typescript-foundation.ts:12`, moved to
    `worker/providers/openaiRealtime/openaiRealtimeDriver.test.ts`).
  - Production tsconfigs do not exclude all test support directories:
    `worker/tsconfig.runtime.json` includes `providers/**/*.ts` and excludes
    `providers/**/*.test.ts`, `runtime/testing/**/*.ts`, and `shared/testing/**/*.ts`, but does not
    exclude `providers/**/testing/**/*.ts` (pulling `worker/providers/openaiRealtime/testing/*`
    into the production runtime build). Likewise, `tsconfig.browser.json` excludes
    `src/**/*.test.ts(x)` but leaves `src/apps/lab/testing/` and `src/test/domTestSetup.ts` inside
    the production browser project.

### 2. Retired-architecture shims and production UI test mirrors

- **Bidirectional HTTP↔RPC shim (`worker/runtime/testing/runtimeRoutes.ts`):** A 407-line test
  adapter (`runtimeRoutes` and `routedLabMethods`) translates Runtime's retired HTTP routes
  (`/_runtime/controllers/...`, `/_runtime/conversation-inputs/validate`) to and from its typed RPC
  methods (`worker/shared/contracts/runtime.ts`). It remains wired through
  `worker/runtime/testing/localRuntime.ts`, `labRuntimeBinding.ts`, `runtimeWorkerBinding.ts`, and
  `worker/lab/testing/labWorker.ts` to serve `worker/runtime-core/host/host.platform.test.ts`,
  `worker/labRealtime.test.ts`, `worker/lab/persistence/labStartup.test.ts`,
  `worker/runtimeSelections.test.ts`, and `worker/localStageSecrets.test.ts`. Keeping this shim
  alive also keeps retired route decoders and route constants alive in production contract modules
  (`decodeRuntimeRequiredStopAcknowledgement` in `worker/shared/contracts/applicationStartup.ts:36`,
  `decodeConversationCatalog` and `conversationInputCheckPath` in
  `worker/shared/contracts/conversationSelection.ts:93, 121`, and `decodeRuntimeConnectionResult`
  in `worker/shared/contracts/runtimeConnection.ts`; by contrast, `parseRuntimeStartRequest` is
  still used in production by `worker/runtimeRunMethods.ts:83` and
  `worker/lab/routes/labRuntime.ts:839`).
- **Hidden production DOM mirrors (`src/apps/lab/LabSelectField.tsx`):** Lines 75–90 render a
  hidden `<select aria-hidden="true" className="live-select-native-mirror" tabIndex={-1}>`
  alongside every Radix `<Select>` in production markup (styled in `src/apps/lab/styles.css:377`)
  solely so `src/apps/lab/InterviewLab.test.ts` can read and mutate `select[name="..."]` in
  happy-dom. Both `tests/lab-smoke/lab-smoke.pw.ts` and `tests/voice/lab.ts` already drive the real
  Radix controls via `[data-lab-run-setting="..."]` and `[data-lab-setting-option="..."]`.
- **Remaining legacy test scaffolding:**
  - `worker/shared/testing/platformBuild.ts:16-17` still configures a `liquidjs` alias
    (`liquidjs/dist/liquid.browser.mjs`) and `.liquid` text loader even though neither `liquidjs`
    nor any `.liquid` file exists in the repository.
  - `worker/runtime-core/designs/api/fakeDesign.testing.ts` retains multi-step `next_question` fake
    design scaffolding (and `worker/runtime-core/run/histories.testing.ts:53` still lists
    `"next_question"` in `ToolName`), `worker/runtime-core/host/receivers.platform.test.ts` keeps a
    custom inline delivery wrapper, and `worker/runtime-core/host/operations.test.ts` uses a
    hand-written `standInRun` fake `HostRunService` that stubs unexercised methods with
    `Effect.die`.

### 3. Guardrail asymmetry, hidden untyped JS, state leaks, and existing guardrail bugs

- **Hidden untyped JS inside `esbuild` `stdin.contents` strings:** All four `*.platform.test.ts`
  files bundle inline JavaScript template strings via `esbuild` `stdin.contents`
  (`worker/runtime-core/host/host.platform.test.ts:86`,
  `worker/runtime-core/host/receivers.platform.test.ts:124`,
  `worker/providers/openaiRealtime/openaiRealtimeDriver.platform.test.ts:58, 196`, and
  `worker/runtime/applicationCallbacks.platform.test.ts:71`). Neither `tsc` nor `oxlint` checks
  these strings; inside its inline harness, `host.platform.test.ts:106-107` mutates global
  `Date.now = () => clockAt ?? realNow()`.
- **Second ad-hoc fake Durable Object:** `worker/runtime-core/host/realtimeHost.test.ts:40-82`
  constructs an in-memory partial `DurableObjectState` (Node SQLite + local `alarm` variable +
  no-op `waitUntil`) cast `as DurableObjectState`, duplicating workerd platform state outside the
  workerd harness.
- **Test-hygiene and lint asymmetry:**
  - Fixed real-time sleeps and timer waits:
    `worker/runtime-core/host/receivers.platform.test.ts:496, 503, 686` (`setTimeout` of 300 ms,
    250 ms, 250 ms); `src/apps/lab/data/labRunStore.test.ts:285-294` relies on a real-time 10 ms
    `AbortSignal.timeout` against a never-resolving promise.
  - Conditional assertions: `worker/providers/openaiRealtime/sidebandAcquisition.test.ts:74-86,
    169-171`.
  - Mixed assertion libraries: 19 files under `worker/runtime-core/` import `node:assert/strict`
    alongside Vitest `expect` used across the rest of the suite.
  - `.oxlintrc.json` omits the built-in `vitest` plugin (line 7), keeps `"no-unused-vars": "warn"`
    (line 9), and only forbids production-to-test imports inside `worker/runtime-core/**`
    overrides rather than repo-wide.
- **Cross-test state leaks and Vitest configuration gaps:**
  - `src/apps/lab/InterviewLab.ts:97-160` holds module-level singleton mutable state (`reactRoot`,
    `appRoot`, `labRunStore`, `liveRuntimeSession`, `state`); `mountInterviewLab` returns `void`
    and exposes no `unmount()` / teardown handle, so mounted roots persist across tests until
    replaced.
  - `src/apps/lab/realtimeClient/openAiLabRealtimeClient.test.ts:148` and
    `src/browser/conversationSession.test.ts:61` overwrite `navigator.mediaDevices` via
    `Object.defineProperty` without restoring the previous descriptor in `afterEach`.
  - `vite.config.ts:29-33` sets neither `restoreMocks` nor `unstubGlobals` and registers
    `./src/test/domTestSetup.ts` globally for every unit/platform test file (relying on
    `if (!hasDom) return;` guards inside `domTestSetup.ts`) rather than splitting DOM and Node
    Vitest projects.
- **Bugs in existing guardrail scripts:**
  - `scripts/check-effect-diagnostics.ts:184-187`: `runtimeOwner` matches only `worker/runtime/`,
    `worker/runtime-core/`, and `worker/providers/`, missing root `worker/runtime*.ts` files as
    well as `worker/lab*.ts` and `worker/lab/**` (unlike `.oxlintrc.json:770-775`). Because of
    this gap, `worker/lab/persistence/labD1.ts:134` (`now = Date.now`) passes
    `collectRuntimeClockViolations` silently.
  - `scripts/runtime-core-lint.test.ts:10-13`: `checkedRules` lists `eslint(no-restricted-imports)`,
    `eslint(no-restricted-globals)`, and `runtime-core(no-module-mutable-state)` but omits
    `eslint(no-restricted-properties)`—leaving `.oxlintrc.json:281-383`'s ban on `Math.random`,
    `Effect.sleep`, `Effect.run*`, and `Effect.promise` inside `worker/runtime-core/` untested by
    the fence suite.
  - `tooling/check-typescript-foundation.ts`: creates temporary lint-fixture directories inside the
    repository root (`mkdtemp(resolve(repositoryRoot, "type-policy-lint-fixtures-"))`, lines
    411–413) and runs `effect-tsgo oxlint --quiet --format=unix .` over the entire repository
    (line 431), causing a second full-repo lint pass during every `pnpm check`.
  - Non-portable `new URL(...).pathname` file paths (which break on spaces or Windows paths instead
    of using `fileURLToPath`): `stack/vitest.config.ts:14`, `tests/voice/lab.ts:64`,
    `stack/textModules.register.ts:9`, and `stack/lab.ts:28`.

### 4. False-confidence tests

- **Broken prototype / inherited-property tests:**
  - `worker/providers/openaiRealtime/providerEvents.test.ts:62-72`: builds an object with
    `__proto__: { item_id: "inherited" }` and passes `JSON.stringify(event)` to
    `normalizeProviderRealtimeEvent`. `JSON.stringify` strips prototype-chain properties before the
    decoder ever runs, so the assertion that `"itemId"` is absent passes vacuously (and the
    non-string call at line 83 hits the `"binary_message"` branch).
  - `src/apps/lab/labPrompts.test.ts:28-31`: passes
    `Object.assign(Object.create({ id: "new" }), { fileName: "new.md", content: "text" })` to
    `Response.json(invalid)`. Because `Response.json` serializes via `JSON.stringify`, the
    inherited `id` is dropped on serialization and the test only re-tests a missing `id` field.
- **Weak negative assertions:**
  - `stack/system.harness.test.ts:158`: asserts
    `expect((yield* runState(runtime, runId))?.phase).not.toBe("live")`. Because `runState`
    (`stack/harness.ts:75-80`) swallows HTTP errors and JSON decode failures via `Effect.option`
    and `Option.getOrUndefined`, `undefined !== "live"` passes even if Runtime returned an error or
    no Run exists.
  - `tests/voice/checks.test.ts` (8 occurrences, e.g. lines 224, 236, 318, 580): uses
    `expect(failures(...)).not.toEqual([])`, verifying only that _some_ check failed rather than
    asserting that the specific check corresponding to the injected fault failed.
- **Live voice judge gaps (`tests/voice/checks.ts`):**
  - _Already fixed in PR #28 (`feef8b6`):_ `judgeInterruption` now verifies `noRuntimeCut`
    (Runtime never issued `response.cancel` or `output_audio_buffer.clear` against the active reply
    under `not_allowed`) and attributes `.cleared`/`.truncated` provider events to the target reply
    via `targetCutEvents`.
  - _Remaining false-pass holes on `main`:_
    - `judgeTimeLimit` (lines 344–403): inspects only `interviewer(settled.turns)[0]` (`!first.cut`)
      and `playedDuring(activity, closingAt + 2_000)`. When a farewell plays during closing,
      farewell audio can satisfy `continued` even if the in-flight reply was cut; a later
      interviewer turn in flight at the time limit is unchecked; and `limit` enforces no upper
      bound on `closedAfterMs` or `ranMs`.
    - `judgeStop` (lines 294–341): `kept` checks only total character count within `±5%` without
      word-recall verification, and `playbackCheck` (`(playback.lastAudioAt ?? 0) <= click.doneAt`,
      line 316) passes when `lastAudioAt` is `null` or when audio continued during a slow click
      window.
    - `judgeMicrophoneOff` (lines 752–834): `microphoneOnDuring` (lines 722–745) returns `false`
      for an empty `transitions` array, allowing broken instrumentation to pass `off` vacuously;
      `played` checks `interviewer(settled.turns)[0]` and unattributed `cutEvents` without checking
      `runtimeCommands` (unlike `judgeInterruption`); and nothing verifies the participant clip was
      actually driven into the microphone during the window.
- **Playwright smoke test blind spots (`tests/lab-smoke/lab-smoke.pw.ts`):** Installs no
  `pageerror` or `console.error` listeners—so uncaught browser exceptions go unreported when the
  queried controls still render—clicks `[data-lab-run-setting="conversationSelection"]` immediately
  after `page.goto("/")` without waiting for `#live-prompt-editor` readiness, and only asserts
  `#live-prompt-editor` visibility (line 32) without verifying prompt content loaded.

### 5. Property-based oracle blind spots and the 30-second CI wait

- **`worker/runtime-core/run/histories.testing.ts` and `histories.test.ts` coverage gaps:**
  - Of the 24 `RealtimeRaw["type"]` union members defined in
    `worker/runtime-core/executions/realtime/messages.ts:129-208`, **4** can never be emitted by
    `histories.testing.ts` / `fakeOpenAi` (`worker/runtime-core/run/realtime.testing.ts`):
    `response.output_item.added`, `conversation.item.truncated`,
    `conversation.item.input_audio_transcription.failed`, and `side.error` (the first three have
    uncalled helpers in `fakeDrivers.testing.ts`; `side.error` has no helper at all).
  - `pairings` (`histories.testing.ts:356-359`) instantiates every world with the default
    `interruption: "not_allowed"` only (never `"allowed"`), and `fakeOpenAi.startSpeaking` only
    emits `output_audio_buffer.cleared` when `interrupt_response` is true—so spontaneous WebRTC
    provider cuts (`clearedOnSpeech`) under `not_allowed` are never fuzzed.
  - The 7 invariant predicates (`D12 · R8`, `D23`, `D14 · D21`, `X4`, `D26`, `R2`, `D27`) omit
    Invariant 8 checks (leaked participant speech under `not_allowed` never counts as a turn;
    provider-cut audio marks the reply `cut: true`) and closing-settlement checks (closing never
    cuts words in flight; farewell vs. no-farewell closing settlement).
- **30-second real-time wait in `stack/system.harness.test.ts`:** The final test
  (`"a Lab Run that never goes live fails at its startup deadline, whose required stop ends it in
  Runtime"`, lines 149–179) runs against real Alchemy `workerd` Durable Object alarms and waits the
  full `applicationStartupBudgetMs = 30_000` (`worker/shared/contracts/runtimeLifecyclePolicy.ts:1`,
  imported as `labStartupBudgetMs` in `worker/lab/routes/labRuntime.ts:16` and
  `worker/lab/persistence/labD1.ts:8`), adding ~30 seconds of idle wall-clock wait to every
  `pnpm check` run.

## Prioritization ("above vs. below the line")

### Above the line (Layer 1 — deterministic, keyless `pnpm check` and `checks.yml`)

Every Layer 1 detector stays 100% keyless, offline-safe, and deterministic:

- **Dead-code, unused-export, and config/import hygiene:**
  - `knip` and `knip --production` guarded by an exact symbol-level `tooling/knip-baseline.json`
    ratchet that fails on both **new** findings and **stale** baseline entries.
  - Escalate `no-unused-vars` from `"warn"` to `"error"`.
  - Repo-wide production-to-test import ban (extending the rule currently scoped only to
    `worker/runtime-core/**`).
  - Automated validation of `tsconfig` and allowlist file paths so stale entries fail immediately.
- **Deterministic test-quality lint rules (ratcheted):**
  - Oxlint's built-in `vitest` plugin.
  - `@interfere/landmines`: `no-fixed-sleep` globally; `no-unsignaled-poll` and `no-flake-masking`
    on unit tests with built-in per-file `allow` ceilings; test retries banned globally;
    `no-test-doubles` globally with per-file `.oxlintrc.json` `overrides` (because
    `@interfere/landmines@0.4.0` only accepts `appFactories` rather than per-file allowlists for
    that rule).
  - A small local plugin `tools/oxlint/test-policy/` (~40 lines) for voiceflare-specific test
    invariants that stock plugins do not express.
  - `.oxlintrc.json` quarantine of `worker/runtime/testing/runtimeRoutes.ts` and `node:assert`
    imports so existing callers are frozen while new ones fail immediately.
- **Guardrail script fixes and runtime test hygiene:**
  - Fix `scripts/check-effect-diagnostics.ts`, `scripts/runtime-core-lint.test.ts`,
    `tooling/check-typescript-foundation.ts`, and `new URL(...).pathname` usages.
  - Add Playwright `pageerror` and `console.error` failure hooks to `tests/lab-smoke/lab-smoke.pw.ts`.
  - Enable green Vitest hygiene defaults (`restoreMocks`, `unstubGlobals`), split DOM and Node
    projects so `src/test/domTestSetup.ts` runs only on DOM tests, and add a `pnpm test:shuffle`
    script.
- **Property-based oracle gate and policy:**
  - Add compile-time and runtime `RealtimeRaw["type"]` exhaustiveness checks plus Invariant 8 and
    closing-settlement predicates in `worker/runtime-core/run/histories.testing.ts`.
  - Document the durable testing contract in `docs/operations/testing-policy.md`.

### Time-boxed AFK detection spikes (outside keyless `pnpm check`, Draft PRs feeding Checkpoint #1)

- **`oxlint-plugin-jev`** (`pnpm lint:semantic`, changed-files only, requires `TYPESAFE_API_KEY`):
  benchmark semantic test-rubric checks (mirroring implementation, constant-restating tests,
  cross-layer duplication, Knip-dodging annotations) against a fixed corpus. Kept strictly outside
  keyless `pnpm check` and pre-commit.
- **Scoped `Stryker`** (`tests/voice/checks.ts` and `worker/runtime-core/lifecycle/`): benchmark
  mutation-score signal and runtime cost on the highest-leverage judge and lifecycle modules.

### Below the line (dropped unless Checkpoint #2 shows a gap)

- **`crosshatch/traits`:** ~90% overlap with `oxlint-plugin-jev`, MCP-oriented rather than
  lint-native, and conflicts with the repository's `.agents/` tracking ban (`AGENTS.md`).
- **Bespoke DOM-query AST lint rules** (`no-hidden-dom-mirror`, `no-positional-dom-queries`):
  disproportionate maintenance cost compared to retiring the single hidden mirror in
  `LabSelectField.tsx` directly and documenting DOM-testing rules in
  `docs/operations/testing-policy.md`.

## Three-phase execution roadmap under #30

The work under [#30](https://github.com/meaningfool/voiceflare/issues/30) proceeds in three phases
— **Detect & Ratchet → Detection Spikes → HITL Root-Cause Triage & Burn-Down** — before Milestone 2
begins:

| Step       | Issue                                                                                                                                                                                                                                          | Type                     | Summary                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Step 1** | [#32](https://github.com/meaningfool/voiceflare/issues/32)                                                                                                                                                                                     | AFK                      | This dated audit baseline snapshot (`docs/research/testing-strategy-audit-2026-12-07.md`).                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| **Step 2** | [#31](https://github.com/meaningfool/voiceflare/issues/31), [#33](https://github.com/meaningfool/voiceflare/issues/33), [#34](https://github.com/meaningfool/voiceflare/issues/34), [#35](https://github.com/meaningfool/voiceflare/issues/35) | AFK                      | **Pure Detect & Ratchet** (zero legacy refactoring): install Knip + symbol-level baseline ratchet, `no-unused-vars: "error"`, prod-to-test import ban, `tsconfig`/allowlist checks (#31); Oxlint `vitest` + `@interfere/landmines` + `tools/oxlint/test-policy/` + `runtimeRoutes.ts`/`node:assert` quarantine (#33); fix guardrail script bugs + Playwright error hooks + Vitest defaults/`pnpm test:shuffle` (#34); `RealtimeRaw["type"]` exhaustiveness + Invariant 8 / closing predicates + `docs/operations/testing-policy.md` (#35). |
| **Step 3** | [#36](https://github.com/meaningfool/voiceflare/issues/36), [#37](https://github.com/meaningfool/voiceflare/issues/37)                                                                                                                         | AFK (Spikes → Draft PRs) | Time-boxed benchmarks of `oxlint-plugin-jev` (#36) and scoped `Stryker` (#37) evaluated against explicit numeric adopt/drop thresholds.                                                                                                                                                                                                                                                                                                                                                                                                    |
| **Step 4** | [#38](https://github.com/meaningfool/voiceflare/issues/38)                                                                                                                                                                                     | **HITL (Checkpoint #1)** | Decide Adopt/Drop on #36 and #37, walk every ratcheted item to classify **Production Smell vs. Real Bug vs. Test Debt vs. Defer**, and file prioritized Step 5 burn-down tickets (including evaluating Alchemy/workerd alarm control vs. a configurable startup budget for the 30-second harness wait).                                                                                                                                                                                                                                    |
| **Step 5** | _(Filed by #38)_                                                                                                                                                                                                                               | AFK                      | Sequential burn-down PRs: refactor production seams first, simplify and fix tests second, shrink ratchets to `0`, and enable Vitest `shuffle` globally.                                                                                                                                                                                                                                                                                                                                                                                    |
| **Step 6** | _(M2 tickets)_                                                                                                                                                                                                                                 | —                        | Milestone 2 feature work (Cascade + text executions) under full automated guardrails.                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **Step 7** | [#39](https://github.com/meaningfool/voiceflare/issues/39)                                                                                                                                                                                     | **HITL (Checkpoint #2)** | Post-M2 review after 3–5 merged M2 PRs covering detector recall, developer friction, policy adherence, and whether any below-the-line tool is needed.                                                                                                                                                                                                                                                                                                                                                                                      |
