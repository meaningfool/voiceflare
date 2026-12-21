# Operating model, ownership, evals, and observability direction (after M2)

> **Status: directional alignment reached 2026-12-16; reconciled into
> [v1-and-next-roadmap.md](v1-and-next-roadmap.md) with v1 ticketed under
> [#134](https://github.com/meaningfool/voiceflare/issues/134) and independent spikes under
> [#135](https://github.com/meaningfool/voiceflare/issues/135).** This note preserves the
> detailed four-level review covering explicit decisions, working framing, discussed context,
> declined and deferred alternatives, and code-level gap references verified at `30af1c0`. Nothing
> here weakens the [runtime invariants](../invariants.md).
>
> **Repo revision note:** The code gaps and line references in Section 5 reflect `main` at
> `30af1c0` (after M2 PRs `#122`, `#123`, `#124`, `#127`, and `#128` merged; `storedVersion = 11`).
> The dated research audit in `docs/research/` was originally gathered at `0aad2dc` before `#122`
> through `#128` landed.

The dated vendor benchmarks, audio capability checks, and `workerd` SQLite probe backing this note
live in
[operating-model-benchmarks-2026-12-16.md](../research/operating-model-benchmarks-2026-12-16.md).

---

## 1. Explicitly decided (Levels 1 to 4)

These choices were explicitly weighed and confirmed by the maintainer.

### Level 1: Positioning and identity

- **Category and peer group.** Position VoiceFlare as a full 1-on-1 voice runtime competing in the
  LiveKit Agents and Pipecat tier for Cloudflare, TypeScript, and Alchemy teams. Treat Cloudflare's
  `agents/voice` as a lower-level Cascade starter mixin, not a peer runtime.
- **One unified container (not two separate repos).** Keep VoiceFlare as one repository covering
  both Speech-to-Speech (OpenAI Realtime, Gemini Live) and Cascade behind one call-supervisor
  contract, one Record format, and one Start Config. Production entrypoints declare only the
  engine(s) and provider keys they ship via `declareRuntime`, while eval entrypoints can enable all
  engines side by side.
- **EU data residency in the value proposition.** Highlight Cloudflare Durable Object
  `.jurisdiction("eu")` (included on Workers Paid, vs. gated behind LiveKit Cloud's $500+/month
  Scale tier) as a concrete differentiator, keeping transparent that upstream AI provider calls
  still run where the chosen provider processes them unless EU endpoints are used.
- **Multi-party rooms out of scope.** VoiceFlare stays 1-on-1 (one participant and one agent);
  multi-party audio/video rooms (3+ participants) belong to LiveKit or Daily. Putting Cloudflare
  WebRTC (`cf-realtime-sfu`) in front of a 1-on-1 call is purely a transport hop and does not make
  VoiceFlare a multi-party room system.

### Level 2: Ownership, vendoring, and deploy isolation

- **VoiceFlare as a copyable container.** Keep Runtime alongside thin reference consumers inside
  VoiceFlare: Lab (interactive browser boundary) and a future generic `eval-kit/` (eval boundary),
  so Runtime hooks are exercised next to the code that uses them rather than turning into orphan
  code.
- **Product repo + Git as the control plane.** The consuming app (starting with EventPulse) stays
  the single source of truth for prompts, workflows, tool schemas, real tool handlers, and domain
  eval scenarios. Production, Lab, and evals all pass the same compiled Start Config into the same
  Runtime code.
- **Read-only vendored tree + lock manifest + CI hash check (no CLI).** For the foreseeable future,
  consuming apps mirror VoiceFlare's upstream folders read-only into a dedicated vendored tree,
  pinned by `voiceflare.lock.json` (upstream commit SHA + tree hash) with a CI check failing on
  local edits inside the vendored folder. Product wiring stays outside the locked tree in a thin
  entry file. Fixes land in VoiceFlare first, then mirror cleanly into consuming apps via
  coding-agent trunk sync. No standalone CLI is needed.
- **Shared workspace toolchain for now.** The vendored tree shares EventPulse's workspace toolchain
  (Effect, Alchemy, TypeScript) while both repos stay co-owned on the same stack, rather than
  maintaining a separate standalone toolchain today.
- **Separate Cloudflare Worker for Runtime.** Deploy Runtime as its own dedicated Worker separate
  from the product's main Worker so daily UI, prompt, and backend deploys never disconnect active
  call WebSockets.
- **Decouple Lab first.** Make Runtime speak an application-neutral contract (rebuilding Lab as an
  ordinary caller) and move the `ws-media-v1` browser client out of `src/apps/lab/`. This unlocks
  both clean EventPulse vendoring and plugging in an Eval Runner.

### Level 3: Caller-owned tools and Alchemy eval loop

- **Caller-owned mid-call tools (no mock flags in Runtime).** Runtime orchestrates tool calls and
  records append-only tool receipts in the Record; the active caller executes the tool. Production
  binds real product APIs, and evals bind a fixture/fault Eval Caller Worker.
- **Sibling `cascade-text` execution (`text-v1`).** Keep text simulation off OpenAI Realtime and
  Gemini Live inside Runtime (reaffirming PR `#118`; direct provider API scripts remain an external
  option if bare `gpt-realtime` prompt checks are ever wanted). On Cascade, implement text
  simulation as a **separate sibling execution (`cascade-text`)** rather than a mode inside Cascade
  voice, so voice-only production builds omit text code cleanly via `declareRuntime`.
- **Eval ownership split.** VoiceFlare owns the generic `eval-kit/` (headless `ws-media-v1`
  voice-in/voice-out client, future `cascade-text` client, fixture Eval Caller helper, scoring
  helpers). EventPulse owns its domain scenarios, personas, tool fixtures, and grading rubrics,
  running them against EventPulse's own local Alchemy stack.
- **Latency measurement (per `#117` / PR `#121`).** Keep `completeRun` (`RuntimeTerminalResult`)
  domain-focused (outcome, transcript, usage, and future append-only tool receipts with each tool's
  actual latency). Measure apples-to-apples caller-perceived voice latency (end of participant
  speech to first audible agent audio) on the participant/eval side rather than inside Runtime for
  speech-to-speech models.
- **Build order intentionally deferred.** Sequencing between headless voice evals, caller-owned
  tools, `cascade-text`, and runtime-led flows stays open for the roadmap merge with
  [runtime-led-direction.md](runtime-led-direction.md).

### Level 4: Production observability, retention, heartbeat, and schema safety

- **Production observability and OTLP plug-in seam (Decision 1).**
  - Keep full SQLite `diagnostic_log` and `RunDiagnosticReader` strictly in `localHostLayers` (dev,
    stack tests, local Alchemy evals).
  - In production, stop writing `diagnostic_log` to DO SQLite. Emit high-signal structured JSON
    events (`run.started`, failures, degradations, tool outcomes, transitions, `run.summary`, plus
    any future Cascade stage timings once shaped) to Cloudflare Workers Logs stamped with `runId`.
    Apps forward logs natively via Cloudflare OTLP log destinations to external tools (such as
    Pydantic Logfire EU, Grafana, Honeycomb, or Axiom) with zero vendor SDKs in Runtime.
  - Leave the replaceable host telemetry layer ready for two optional plug-ins when needed later:
    (a) an in-memory ring buffer of verbose wire events flushed gzipped to an optional R2 bucket
    only on failed, degraded, or debug-flagged calls; and (b) a thin host-side OTLP/HTTP trace
    exporter emitting one call-waterfall batch per Run.
- **Post-settlement DO cleanup (Decision 2).** Wire `.jurisdiction("eu")`, lazy SQLite table
  creation, and an unversioned `run_purge` pre-restore alarm calling `ctx.storage.deleteAll()` at
  **7 days flat** in production (configurable per app; longer or disabled in local dev/test).
- **Presence heartbeat (Decision 3).** Keep the existing 5 s browser heartbeat and 15 s durable
  `PresenceGrace` alarm untouched.
- **Rolling `storedVersion` upgrades (Decision 4A).** Add a pinned `run_envelope` row holding the
  stable delivery fields (`runId`, `executionId`, `deliveryTarget`, `workerVersion`, `createdAt`),
  split `storedVersion` into independent per-table versions, and carry a 1-release `[N-1, N]`
  decoder window when a table changes. Keep blue/green versioned Runtime Workers as a future option
  at steady traffic.

---

## 2. Accepted working framing and existing boundaries

These points were proposed in the synthesis and accepted at a high level (or carried over from
existing repo invariants) rather than debated individually:

- **Core pitch beyond EU residency.** Single Cloudflare/TypeScript/Alchemy stack with zero Python
  fleet or second cloud; instant burst elasticity without LiveKit's 20-call cliff or Pipecat's
  ~10 s cold starts; strict single-outcome call truthfulness and race-free endings; full code
  ownership.
- **Additional positioning boundaries.** Leaving raw SIP/RTP call-center switching and 60+ provider
  plugin catalogs to LiveKit and Pipecat (without permanently ruling out a lightweight Twilio/Telnyx
  WebSocket media adapter later if PSTN is ever needed).
- **Existing invariant carried over (not a new decision).** VoiceFlare's claim is truthful
  single-outcome completion on restart, not mid-call crash resume
  ([Invariant 4](../invariants.md)).
- **Three verification tiers.** (1) Pure core and property oracle in milliseconds for $0, (2) one
  shared local Alchemy stage running concurrent behavioral evals (headless `ws-media-v1` voice +
  future `cascade-text`), and (3) a small Playwright browser voice gate for Realtime WebRTC and real
  browser mic/playback checks.
- **Mid-call tool separation.** Separating mid-call data-returning tools from retryable post-call
  lifecycle deliveries (`confirmRun`, `reportReadiness`, `recordTranscript`, `completeRun`) because
  mid-call tools require short deadlines and cancellation on Stop or barge-in.

---

## 3. Discussed context and future interests (not decisions)

These topics were researched or raised for future reference; no architecture or tooling choice has
been committed yet:

- **Three distinct audio jobs on Cloudflare (researched options, no model chosen).** Noise cleanup
  (browser `getUserMedia` AEC/NS, RNNoise in Workers WASM, or browser WASM/Krisp SDK), Voice
  Activity Detection (Silero VAD v5 ~2.3 MB runs in `workerd` via pre-compiled WASM SIMD at
  ~0.7 ms/chunk), and turn-end detection (Cloudflare Workers AI `@cf/pipecat-ai/smart-turn-v2` or
  Deepgram Flux, provider semantic endpointing, or fast remote multimodal audio-in models such as
  Google's recent multimodal models).
- **1-on-1 WebRTC transport (`cf-realtime-sfu`).** Treated by the maintainer as accepted good
  practice for browser-to-DO transport later (not something to re-litigate on usefulness); its
  schedule stays unsequenced, and [ws-media-v1.md](ws-media-v1.md) already notes verifying Buffer
  Mode barge-in latency as a technical prerequisite before building the adapter.
- **Third-party voice QA integrations (deferred future interest).** The maintainer noted curiosity
  about third-party QA platforms such as **Cekura** and **Coval** (seen in Pipecat's ecosystem) for
  later. Keeping Runtime vendor-neutral while exposing clean `completeRun` records (app-side
  forwarding to Cekura) and a standard OTLP trace sink (exporting to Coval or Logfire) leaves both
  open without coupling Runtime.
- **External observability tools.** Pydantic Logfire (EU), Grafana, Honeycomb, and Axiom stay
  pluggable after the fact via standard OTLP without adding SDKs to Runtime.

---

## 4. Declined and deferred alternatives

### Declined / out of scope

| Alternative                                                                                     | Status & reason                                                                                                                                                             |
| ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Standalone AWS-style Voice Studio database/control plane                                        | Declined. Duplicates prompts, tools, and flows outside EventPulse and causes config drift.                                                                                  |
| `useMock` flags or mock payloads inside Runtime                                                 | Declined. Leaks test concerns into production code; replaced by caller-owned tool dispatch.                                                                                 |
| Text channels on OpenAI Realtime or Gemini Live inside Runtime                                  | Reaffirmed declined (PR `#118`). Gemini native-audio rejects `TEXT` (`1007`); Realtime text skips WebRTC/VAD and newer full-duplex models block it.                         |
| Text profile inside Cascade voice execution                                                     | Declined in favor of sibling `cascade-text` execution so voice-only prod builds omit text code.                                                                             |
| Splitting VoiceFlare into two repos (S2S vs. Cascade, or Provider-led vs. Runtime-led)          | Set aside in favor of one unified container with selective `declareRuntime` builds, avoiding duplicating Lifecycle, SQLite store, `ws-media-v1`, oracle, Lab, and Eval Kit. |
| Standalone CLI binary                                                                           | Declined. Unnecessary ceremony for Cloudflare Worker + Alchemy evals run via Node/Vitest.                                                                                   |
| Informal unverified folder copies                                                               | Declined in favor of a read-only vendored tree + `voiceflare.lock.json` + CI hash check.                                                                                    |
| Bundling Runtime inside the product app's main Worker                                           | Declined. Worker deploys drop standard WebSockets, so daily app deploys would kill live calls.                                                                              |
| Writing full `diagnostic_log` to DO SQLite in production                                        | Declined. Wastes ~56% to 75% of SQLite writes on rows no production API reads.                                                                                              |
| Compact ~40-row SQLite flight recorder in production (Decision 1 Option B)                      | Declined in favor of Tier-1 Workers Logs now, with optional R2 crash dumps later if needed.                                                                                 |
| Widening presence heartbeat to 10 s / 25 to 30 s, or moving `PresenceGrace` to RAM (Decision 3) | Declined. Keeps Invariant 7 untouched and dead-tab hang-up fast; savings (~$12 to $24/1M min) do not justify the trade-off.                                                 |
| Runtime-side turn-end-to-first-audio latency on speech-to-speech (`#117` / PR `#121`)           | Parked/declined for S2S after paid runs showed ~5 ms reported on Gemini Live vs. ~2.2 s actual caller wait; shifted to participant-side latency.                            |
| Multi-party rooms (3+ participants)                                                             | Out of scope (1-on-1 only).                                                                                                                                                 |

### Deferred (not for now, not permanently closed)

| Alternative                                                               | Why deferred                                                                                                                                   |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Published npm package / library distribution                              | Too much packaging and versioning ceremony right now while contracts move fast; explicitly not completely excluded long-term.                  |
| Isolated standalone toolchain (`package.json`) for vendored Runtime       | Unnecessary while EventPulse and VoiceFlare share the same Effect/Alchemy/TS stack; revisit if a second consuming app runs different versions. |
| Blue/green versioned Runtime Workers                                      | Extra routing complexity not justified before steady 24/7 traffic makes brief Runtime deploy windows hard to schedule.                         |
| Optional R2 verbose crash-dump bucket & host OTLP call-waterfall exporter | Keep the host sink ready now; build the plug-ins once real production incidents or Logfire/Coval waterfalls justify them.                      |

---

## 5. Candidate workstreams and implied code changes (not yet ticketed)

These workstreams translate the settled direction and repo audits (verified against `main` at
`30af1c0`) into concrete scopes for roadmap reconciliation. **Exact helper/contract names, timeout
numbers, and audit-suggested follow-ups remain candidate proposals to refine when ticketing, not
locked specs.**

### Workstream A: Application-neutral, deployable Runtime host and vendoring seam

- **Current gaps (at `30af1c0`).**
  - `Lab` is hardcoded across [worker/runtimeHost.ts](../../worker/runtimeHost.ts) (`Lab`,
    `Applications = { lab }`, `LAB_CALLBACK_WORKER`, `localRuntimeEntry`),
    [worker/runtimeController.ts](../../worker/runtimeController.ts) (`LabRuntimeMethods`),
    [worker/runtimeRunMethods.ts](../../worker/runtimeRunMethods.ts) (`application: "lab"`),
    [worker/runtimeApplicationDelivery.ts](../../worker/runtimeApplicationDelivery.ts)
    (`LabRefused`), and
    [worker/runtime/applicationCallbacks.ts](../../worker/runtime/applicationCallbacks.ts) (types
    imported from `shared/contracts/lab.ts`).
  - `worker/runtimeHost.ts` imports `runtimeProps` from `../stack/runtime.ts`.
  - [alchemy.run.ts](../../alchemy.run.ts) exits outside dev mode; DO `.jurisdiction("eu")` is not
    wired.
  - The `ws-media-v1` browser client sits inside `src/apps/lab/wsMediaClient/`.
  - [.oxlintrc.json](../../.oxlintrc.json) hardcodes repo-root path fences
    (`worker/runtime-core/...`), which stop checking invariants if mirrored into a subfolder.
- **Candidate changes.**
  - Parameterize Runtime's host factory (candidate sketch: accepting `declaration`, neutral
    application/tool bindings, optional `jurisdiction`, `purgeTtlMs`, and `layers`) speaking neutral
    `ApplicationMethods` and `ApplicationRefused` contracts; rebuild Lab as an ordinary caller.
  - Move the `ws-media-v1` browser client out of `src/apps/lab/` into the upstream client boundary.
  - Add a non-dev Alchemy deploy entry for a standalone Runtime Worker with optional EU
    jurisdiction.
  - Make upstream lint/invariant fences path-portable, define `voiceflare.lock.json` (upstream SHA +
    tree hash), and add the CI hash verification script.
  - _Design note for refinement:_ Keep the RPC boundary clean enough that Runtime could later split
    into its own standalone toolchain if a second app needs it.
- **Dependencies.** Prerequisite for EventPulse vendoring sync and for plugging an Eval Caller
  Worker into Runtime in Workstreams C and D.

### Workstream B: Production persistence, observability, cleanup, and rolling schema safety

- **Current gaps (at `30af1c0`).**
  - `HostLayers.diagnosticLog` defaults to SQLite `RunDiagnosticLog.layer`
    ([hostLayer.ts:83](../../worker/runtime-core/host/hostLayer.ts)), charging production for unread
    diagnostic rows while Workers Logs receives only 9 failure call sites.
  - `run_record` declares `AUTOINCREMENT` ([store.ts:118](../../worker/runtime-core/host/store.ts)),
    doubling insert writes via `sqlite_sequence`.
  - Gemini Live leaves `output_transcript` and `input_transcript` unfolded in
    [driver.ts:199](../../worker/runtime-core/executions/geminiLive/driver.ts) and omits
    `input.transcript` from fragment folding in
    [geminiLive.ts:446](../../worker/runtime-core/host/executions/geminiLive.ts). (Cascade on
    `30af1c0` already folds fragments in
    [cascade.ts:407](../../worker/runtime-core/host/executions/cascade.ts) and logs only summary
    milestones.)
  - `ctx.storage.deleteAll()` is never called; `run_start` and `run_record` (full transcripts) stay
    forever; `openTables()` eagerly creates 6 tables on every DO wake
    ([store.ts:186](../../worker/runtime-core/host/store.ts)); fenced objects set no cleanup alarm.
  - In [hostedRun.ts:1113-1165](../../worker/runtime-core/host/hostedRun.ts) (verified by code
    reading), a delivered Run waking on its 30-day alarm after a `storedVersion` bump runs
    `restore()` first, fails to decode, re-seals as failed, fires a spurious OpenAI hang-up, and
    pushes expiry out another 30 days indefinitely.
  - One global `storedVersion = 11`
    ([storedState.ts:52](../../worker/runtime-core/host/storedState.ts)) drops `deliveryTarget` on
    any version bump during a live call or delivery retry.
- **Candidate changes.**
  - Switch the default production `RunDiagnosticLog` layer to emit Tier-1 structured JSON lines to
    Cloudflare Workers Logs keyed by `runId`, keeping SQLite `RunDiagnosticLog.readable` strictly in
    `localHostLayers`. Preserve the host sink seam for future optional R2 crash dumps and OTLP trace
    batches.
  - Drop `AUTOINCREMENT` from `run_record` and fold Gemini Live transcript fragments.
  - Make `openTables()` lazy on first write. Add an unversioned `run_purge` table armed on terminal
    settlement with a configurable production TTL defaulting to **7 days flat** (longer/disabled
    locally), checking `run_purge` in `alarm()` _before_ `restore()` to call
    `await ctx.storage.deleteAll()`. _(Audit detail to refine: confirm applying `run_purge` to
    fenced and refused-Start objects too.)_
  - Add a pinned `run_envelope` table (`runId`, `executionId`, `deliveryTarget`, `workerVersion`,
    `createdAt`), split `storedVersion` into independent per-table versions, and carry a 1-release
    `[N-1, N]` decoder window (exact decode mechanism, e.g., union schema vs. pure upcaster, to be
    settled at refinement).
  - _Audit-suggested follow-ups (not yet approved):_ (1) report actual `cursor.rowsWritten` and
    alarm counts on `run.summary`; (2) run a quick spike verifying whether `console.log` from a
    long-lived DO reaches Workers Logs incrementally during a call or only on invocation end.
- **Dependencies.** Coordinate `storedState.ts` and `store.ts` changes with any future runtime-led
  Record/Start additions.

### Workstream C: Caller-owned mid-call tool dispatch

- **Current gaps (at `30af1c0`).**
  - [applicationCallbacks.ts](../../worker/runtime/applicationCallbacks.ts) exposes only four
    post-call/lifecycle deliveries.
  - [providerLed/design.ts](../../worker/runtime-core/designs/providerLed/design.ts) hardcodes only
    the built-in `finish` tool.
- **Candidate changes.**
  - Add a caller-owned mid-call tool dispatch RPC contract distinct from retryable post-call
    delivery (exact interface name, deadline default such as 1 to 5 s, cancellation semantics on
    Stop/barge-in, and durable vs. bounded host task tracking to be shaped at refinement, preserving
    Invariants 1, 2, 3, and 7).
  - Append typed tool receipts (tool name, arguments, outcome/error, measured execution latency) to
    `Record` and include them on `RuntimeTerminalResult`.
- **Dependencies.** Depends on Workstream A's neutral application binding; designed to work
  identically across provider-led and runtime-led modes.

### Workstream D: Single-boot Alchemy eval stack and generic Eval Kit

- **Current gaps (at `30af1c0`).**
  - [stack/vitest.config.ts](../../stack/vitest.config.ts) forces `fileParallelism: false` and
    `VITEST_MAX_WORKERS=1` due to Alchemy port-1337 sidecar collisions.
  - [worker/runtimeLocalConfiguration.ts](../../worker/runtimeLocalConfiguration.ts) and
    [stack/runtime.ts](../../stack/runtime.ts) wire test flags via esbuild `define` build constants,
    forcing full rebuilds and stage redeploys when toggling flags.
  - [stack/harness.setup.ts:20-21](../../stack/harness.setup.ts) aborts unless `dist/lab/client` was
    pre-built with Vite.
  - No generic headless Node `ws-media-v1` participant client or fixture Eval Caller Worker exists.
- **Candidate changes.**
  - Decouple backend stack/eval boot from `dist/lab/client`.
  - Boot one shared local Alchemy stage per eval suite supporting tens of concurrent Runs routed by
    Run ID to scenario fixtures and faults on the Eval Caller Worker. _(Refinement note: keep
    production-isolated build constants in `runtimeLocalConfiguration.ts` separate from Eval Caller
    fixture routing so no deployed setting can flip a provider stand-in.)_
  - Add generic `eval-kit/` inside VoiceFlare: headless Node `ws-media-v1` voice-in/voice-out
    participant (measuring participant-perceived end-of-speech to first-agent-audio latency per
    `#117`), fixture/fault Eval Caller Worker helper, and deterministic Record assertion plus
    LLM-judge helpers.
- **Dependencies.** Depends on Workstream A (neutral host binding) and connects with Workstream C
  once tools exist.

### Workstream E: Sibling `cascade-text` execution (`text-v1`)

- **Current gaps.** Text channels were dropped from M2 (`#118`); Cascade voice runs only on
  `ws-media-v1`.
- **Candidate changes.**
  - Add sibling `cascade-text` execution on `text-v1` sharing Cascade's LLM adapters, tool loop,
    Design, Lifecycle, and Record, omitting STT/TTS so voice-only prod deploys omit text code.
  - Add the matching `text-v1` participant driver to `eval-kit/`.
- **Dependencies.** Builds on Cascade voice (PR `#123`); pays off once Workstream C
  (data-returning tools) or runtime-led flows exist.

### Future / unsequenced options (for roadmap prioritization)

- **`cf-realtime-sfu` 1-on-1 WebRTC transport.** Accepted good practice for browser-to-DO transport
  (per [ws-media-v1.md](ws-media-v1.md)); unsequenced, with Buffer Mode barge-in latency
  verification as a technical prerequisite before building the adapter.
- **Audio cleanup, VAD, and turn-end detection on Cascade.** Options researched in Section 3
  (browser AEC/WASM, RNNoise WASM, Silero VAD v5 WASM SIMD, Workers AI
  `@cf/pipecat-ai/smart-turn-v2`, Deepgram Flux, or fast remote multimodal audio-in models); pick
  and sequence when Cascade audio quality is prioritized.
- **Optional R2 crash-dump plug-in, ~150-line OTLP call-waterfall exporter, and third-party QA
  (Cekura / Coval) forwarding.** Plug into Workstream B's host telemetry sink or EventPulse's
  `completeRun` handler when production scale or QA workflows call for them.
- **Blue/green versioned Runtime Workers.** Revisit if steady 24/7 traffic makes brief Runtime
  deploy windows hard to schedule.

---

## 6. Reconciliation checklist for the roadmap agent

Before turning Workstreams A to E into GitHub issues or committing a build order, reconcile these
four points against [runtime-led-direction.md](runtime-led-direction.md):

1. **Overall post-M2 build sequence.** Order Workstreams A (neutral host), B (prod persistence and
   observability), C (caller-owned tools), D (single-boot Alchemy + headless voice evals), E
   (`cascade-text`), `cf-realtime-sfu`, and runtime-led slices against EventPulse's next product
   milestone.
2. **Caller-owned tools vs. runtime-led task loop.** Align Workstream C's caller-owned mid-call tool
   dispatch with the side-loop / `TaskBook` concepts in
   [runtime-led-direction.md](runtime-led-direction.md) so provider-led tools need zero rework when
   runtime-led arrives.
3. **Schema version coordination.** Coordinate Workstream B's `run_envelope` + per-table versions
   (starting from `storedVersion = 11` on `30af1c0`) with any runtime-led `Start` / `Lifecycle` /
   `Record` schema additions so version splits happen cleanly before production EventPulse syncs.
4. **Extensible design registration for runtime-led.** `declareRuntime` and `catalog.ts` currently
   hold closed upstream design lists. Confirm whether consumer-authored runtime-led flows arrive
   purely as declarative Start Config data or need an open registration seam on the neutral host.
