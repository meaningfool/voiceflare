# VoiceFlare v1: production diagnostics, DO cleanup, and rolling schema safety

Parent issue is [#133](https://github.com/meaningfool/voiceflare/issues/133) under
[#134](https://github.com/meaningfool/voiceflare/issues/134). Preceding direction note is
[operating-model-and-evals-direction.md](operating-model-and-evals-direction.md), backed by
[operating-model-benchmarks-2026-12-16.md](../research/operating-model-benchmarks-2026-12-16.md).

Status: landed on `main`. Boundary shape, slicing, refinement, and independent review on Claude
Fable 5.2 were finalized on 2026-12-24. The three code slices and the live check landed that day,
and the three hardening issues the post-merge audit opened landed on 2026-12-25, each with its pull
request in [Delivery](#delivery). Every slice keeps all nine [runtime invariants](../invariants.md),
the 5 s presence heartbeat, and the 15 s `PresenceGrace` alarm intact. The release close-out is
[#227](https://github.com/meaningfool/voiceflare/issues/227).

## Shaping decisions

1. **Whole-DO purge on `run_purge`, with `diagnostic_log_retention` removed.**
   - Settled Runs, failed or undecodable Runs, fenced Durable Objects, and storage-backed idle
     Durable Objects purge via `ctx.storage.deleteAlarm()` followed by `ctx.storage.deleteAll()`
     after a configurable `purgeTtlMs`, defaulting to 7 days in production and disabled by default
     locally.
   - Durable Objects that wrote nothing to SQLite, such as empty DOs and production refused Starts
     with no fence once SQLite diagnostics leave production and `openTables()` is lazy, stay empty
     and arm no purge alarm.
   - Removing `diagnostic_log_retention` deletes retention and alarm coupling between `RunAlarm`
     and `RunDiagnosticLog`, leaving `HostLayers.diagnosticLog` as a pure replaceable telemetry
     sink.
2. **Native Cloudflare Workers Logs flush behavior for v1.**
   - Production `RunDiagnosticLog` emits `operational` structured JSON lines keyed by `runId`
     directly to Cloudflare Workers Logs with zero DO SQLite diagnostic writes, zero vendor SDKs,
     and zero outbound telemetry network calls.
   - Each host or execution diagnostic declares its own `visibility` and `severity` at its
     declaration site, so adding a future execution requires no central host allowlist.
   - A separate short live check on a deployed Durable Object documents exact WebSocket flush
     behavior for [#140](https://github.com/meaningfool/voiceflare/issues/140), keeping all three
     code slices 100% keyless and `AFK`. Outbound shipping for verbose R2 crash dumps or OTLP
     call-waterfall traces stays for future plug-ins on the host telemetry boundary.
3. **Clean v1 storage cutover.**
   - `#133` establishes pinned `run_envelope` and independent per-table `[N-1, N]` rolling decoders
     ahead of v1 launch and EventPulse sync, with no migration path for pre-v1 `storedVersion = 12`
     Durable Objects. Pre-v1 `#76` `interview_*` table rename code leaves alongside lazy table
     initialization in Slice 1.

## Confirmed boundary shape

### Level 1, external boundaries

Resources of **VoiceFlare Runtime**:

- `MODIFIED` **Conversation run**: gains bounded post-settlement storage retention, wiped via
  `ctx.storage.deleteAll()` after the deploy's configured purge TTL, and survives 1-release
  `[N-1, N]` forward rolling schema deploys without losing `deliveryTarget` or in-flight
  transcripts during restarts and delivery retries.
- `NEW` **Run telemetry**: structured, text-free diagnostic records keyed by `runId`, emitted as
  `operational` JSON lines to Cloudflare Workers Logs in production and kept in full in local SQLite
  for local dev and tests.

**Operator <-> VoiceFlare Runtime**: `NEW`, exposes production Run diagnostics as `operational`
structured JSON lines keyed by `runId` on Cloudflare Workers Logs and keeps a replaceable host
telemetry layer for future R2 crash-dump and OTLP call-waterfall plug-ins.

- Interfaces: Cloudflare Workers Logs `NEW` · Runtime host factory `MODIFIED`
- Observe runs
  - `NEW` Observe production run telemetry: observes **Run telemetry** [Cloudflare Workers Logs]
- Configure runtime telemetry
  - `MODIFIED` Plug custom telemetry sink: mutates **Run telemetry** [Runtime host factory]

**Application <-> VoiceFlare Runtime**: `MODIFIED`, adds configurable post-settlement retention on
`runtimeEntry`, bounds retained Run state and acceptance fences to that TTL, and preserves
`completeRun` delivery across 1-release rolling schema deploys via a pinned `run_envelope`.

- Interfaces: Runtime host factory `MODIFIED` · Runtime typed RPC methods
- Run conversations
  - `MODIFIED` Read run state: observes **Conversation run**
  - `MODIFIED` Resolve start acceptance and stop failed start: mutates **Conversation run**
  - `MODIFIED` Deliver terminal run result: observes **Conversation run**
- Configure runtime retention
  - `NEW` Configure post-settlement purge TTL: mutates **Conversation run** [Runtime host factory]

**Tester <-> VoiceFlare Runtime** and **Participant <-> VoiceFlare Runtime**: unchanged externally.
Local builds keep full SQLite `diagnostic_log` and HTTP `/_runtime/controllers/:runId/diagnostics`
with purge disabled by default.

### Level 2, inside VoiceFlare Runtime

Components touched:

- **Run**: owns the single ordered pass, lazy SQLite table initialization, pinned `run_envelope`,
  unversioned `run_settled`, per-table `[N-1, N]` versioned persistence without `AUTOINCREMENT` on
  `run_record`, and the unversioned pre-restore `run_purge` alarm calling `deleteAlarm()` and
  `deleteAll()`; serves Application › Run conversations, Configure runtime retention and
  Operator › Observe runs.
- **Telemetry sink**: `MODIFIED`, pure replaceable host diagnostic layer on
  `HostLayers.diagnosticLog` with two built-in variants, production Workers Logs emitting
  `operational` JSON lines with zero DO SQLite writes, and local SQLite with `RunDiagnosticReader`,
  and zero retention or alarm responsibilities; serves Run and Operator › Observe runs, Configure
  runtime telemetry.
- **Execution**: `MODIFIED`, declares static `visibility` and `severity` on each execution-owned
  diagnostic kind, and Gemini Live's host part folds `input_transcript` and `output_transcript`
  fragments; serves Run.

**Run <-> Telemetry sink**: `MODIFIED`, passes `runId`, context, `visibility`, and `severity` on
every diagnostic record, flushes telemetry on settlement, resets in-memory state after whole-DO
purge, and removes 30-day diagnostic retention and alarm expiry from the sink.

- Interfaces: `RunDiagnosticLog` service and `HostLayers.diagnosticLog` `MODIFIED`
- Record telemetry
  - `MODIFIED` Record diagnostic event: produces **Run telemetry**
  - `NEW` Flush run telemetry on settlement: mutates **Run telemetry**
  - `REMOVED` Expire local diagnostic log: mutates **Run telemetry**

**Run <-> Execution**: `MODIFIED`, requires each execution-owned diagnostic declaration to specify
its `visibility` and `severity`, and Gemini Live's host part folds transcript fragments before
recording.

- Interfaces: `ExecutionDiagnostics` in `worker/runtime-core/host/diagnosticCatalog.ts` `MODIFIED`
- Report execution diagnostics
  - `MODIFIED` Declare and emit execution diagnostics: produces **Run telemetry**

**Shape complete: YES**

## Chosen slicing strategy: Option A plus separate live check

Purge-first decoupling slice, followed by two independent keyless code slices plus one small
standalone live Cloudflare verification issue feeding `#140`. Removing `diagnostic_log_retention`
and pre-v1 `#76` `interview_*` renames atomically with lazy tables and `run_purge` eliminates
duplicate retention authority and keeps all three code issues `AFK`.

1. **Slice 1. Lazy SQLite tables, pre-restore `run_purge`, `run_record` write fix, and `#76` rename
   removal.** [#219](https://github.com/meaningfool/voiceflare/issues/219), `AFK`, unblocked,
   blocks `#221` and `#222`. Landed in PR
   [#224](https://github.com/meaningfool/voiceflare/pull/224).
2. **Slice 2. Production Workers Logs telemetry sink, `run.summary` v3, and Gemini Live fragment
   folding.** [#221](https://github.com/meaningfool/voiceflare/issues/221), `AFK`, blocked by
   `#219`, parallel with `#222`. Landed in PR
   [#226](https://github.com/meaningfool/voiceflare/pull/226), after `#222`.
3. **Slice 3. Pinned `run_envelope`, `run_settled`, and per-table `[N-1, N]` rolling decoders.**
   [#222](https://github.com/meaningfool/voiceflare/issues/222), `AFK`, blocked by `#219`, parallel
   with `#221`. Note: landing `#222` before `#221` lets `#221` read `envelope.runId` directly on
   undecodable-Start Runs with zero follow-up rebase, but either order works cleanly with minor
   shared-file merges in `store.ts`, `hostedRun.ts`, and `host.platform.test.ts`. Landed in PR
   [#225](https://github.com/meaningfool/voiceflare/pull/225), first of the two.
4. **Live check. Verify Cloudflare Workers Logs WebSocket flush timing on a deployed Durable Object
   for `#140`.** [#220](https://github.com/meaningfool/voiceflare/issues/220), `AFK` inside the
   deployment envelope its body pre-approved, unblocked, feeds `#140`. Ran on 2026-12-24, with its
   measurement on `#140` ([Live check](#live-check-verify-cloudflare-workers-logs-websocket-flush-timing-on-a-deployed-durable-object)).

Out of scope across all slices: optional R2 verbose crash-dump plug-in, host-side OTLP/HTTP
call-waterfall trace exporter, blue/green versioned Runtime Workers, changing the 5 s heartbeat or
15 s `PresenceGrace` cadence, migrating pre-v1 `storedVersion = 12` Durable Objects, and backward
schema rollbacks from version `N` to `N - 1` while `N`-written rows are still live.

## Delivery

| Issue                                                        | What landed                                                                                                            | Pull request                                                                                                                                                                                                | Merged            |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| [#219](https://github.com/meaningfool/voiceflare/issues/219) | Slice 1: lazy tables, `run_purge`, no `AUTOINCREMENT`, `#76` renames removed                                           | [#224](https://github.com/meaningfool/voiceflare/pull/224)                                                                                                                                                  | 2026-12-24        |
| [#222](https://github.com/meaningfool/voiceflare/issues/222) | Slice 3: `run_envelope`, `run_settled`, per-table `[N-1, N]` codecs                                                    | [#225](https://github.com/meaningfool/voiceflare/pull/225)                                                                                                                                                  | 2026-12-24        |
| [#221](https://github.com/meaningfool/voiceflare/issues/221) | Slice 2: Workers Logs sink, `run.summary` v3, Gemini Live fragment folding                                             | [#226](https://github.com/meaningfool/voiceflare/pull/226)                                                                                                                                                  | 2026-12-24        |
| [#220](https://github.com/meaningfool/voiceflare/issues/220) | Live check, `AFK`: one probe Worker deployed, measured and deleted inside its pre-approved envelope                    | none: [measurement on #140](https://github.com/meaningfool/voiceflare/issues/140#issuecomment-8046902639), [evidence on #220](https://github.com/meaningfool/voiceflare/issues/220#issuecomment-8046906754) | closed 2026-12-24 |
| [#228](https://github.com/meaningfool/voiceflare/issues/228) | Hardening: purge concurrency, retry alarm recovery, counter resets, a fence held for its whole TTL                     | [#231](https://github.com/meaningfool/voiceflare/pull/231)                                                                                                                                                  | 2026-12-25        |
| [#229](https://github.com/meaningfool/voiceflare/issues/229) | Hardening: settings that no longer decode, delivery targets, delivery defects, the settled marker in the settling pass | [#232](https://github.com/meaningfool/voiceflare/pull/232)                                                                                                                                                  | 2026-12-25        |
| [#230](https://github.com/meaningfool/voiceflare/issues/230) | Hardening: text-free production lines, 5xx severity, flushes, the 256 KB log budget                                    | [#233](https://github.com/meaningfool/voiceflare/pull/233)                                                                                                                                                  | 2026-12-25        |

`#228`, `#229`, and `#230` came from the post-merge audit of `#224`, `#225`, and `#226`. Each code
pull request passed `pnpm check`, the Lab smoke test, and the deep oracle on a fresh seed. The paid
live voice suite then ran on `main` at `6f17403`, with all six merged: `realtime` 6 of 6 through the
Voice workflow ([run 51769436774](https://github.com/meaningfool/voiceflare/actions/runs/51769436774)),
and `gemini-live` 6 of 6 and `cascade` 8 of 8 in a session
([reports on #133](https://github.com/meaningfool/voiceflare/issues/133#issuecomment-8186293897)).

What stays a known limit after that review is listed in the README's
[What v1 ships](../../README.md#what-v1-ships).

## Refinement

### Expected behavior

1. **Empty Durable Objects stay empty.** Waking an empty Run controller or reading its state
   creates zero persistent storage tables, writes zero rows, and arms zero alarms.
2. **Post-settlement cleanup wipes whole Durable Objects on TTL.** With a configured purge TTL,
   defaulting to 7 days in production, settled Runs, failed Runs, acceptance-fenced objects, and
   idle objects holding leftover storage wipe all stored data and clear alarms once the TTL
   elapses. Acceptance fences hold for the configured TTL; after purge, the application's
   `confirmRun` authorization callback guards late Starts. Local builds disable purge by default.
3. **Invalid purge TTLs fail at startup.** Configuring a numeric purge TTL outside the integer
   range `60_000` to `31_536_000_000` milliseconds fails immediately when constructing the Runtime
   entry or host retention layer.
4. **Purge never races delivery, never races an in-flight Start, and never resurrects expired
   Runs.** Retention timers start only after a Run settles or a fence is stored, never during
   active calls or pending 30-second delivery retries, and creating a Run clears any earlier
   refusal's timer. While a Start is in flight, a due purge defers and re-arms instead of wiping
   storage underneath the Start. When storage is expired on wake or alarm, storage purges before
   any Run restore runs.
5. **Failed storage purges fail closed and retry hourly.** If purging an expired object fails, the
   host logs an error, enters a purging state that never resurrects the expired Run, answers `null`
   to state reads, refuses every other operation with HTTP `503` `runtime_controller_purging`, and
   retries once per hour until storage clears.
6. **Record appends do not maintain a secondary sequence table.** Appending transcript and usage
   record changes keeps monotonic sequence order without writing to `sqlite_sequence`.
7. **Production diagnostics emit `operational` JSON lines with zero SQLite diagnostic writes.** In
   production builds, Runtime writes zero diagnostic rows to DO SQLite, answers `404` on
   `/diagnostics`, emits only `operational` diagnostics as structured JSON lines keyed by `runId`
   with zero participant or prompt text, routes informational events to `console.log` and errors to
   `console.error`, and swallows sink failures without altering Run outcomes. Filtering `trace`
   events never increments `droppedRecords`.
8. **Production refused Starts leave zero storage.** A production refused Start with no fence emits
   `runtime.start_failed` to Workers Logs, creates zero SQLite tables, writes zero rows, and arms
   zero alarms.
9. **Local diagnostics preserve full inspection.** Local builds record all 31 `operational` and
   `trace` diagnostics in SQLite with `/diagnostics` pagination intact, and custom telemetry sinks
   can replace the host telemetry layer without modifying runtime core.
10. **Run summaries report real SQLite row writes and sink-neutral counts.** `run.summary` version
    `3` includes `sqlRowsWritten`, keeps `alarmRequests`, and reports sink-neutral
    `emittedRecords`, `failedEmissions`, and `droppedRecords`.
11. **Gemini Live folds incremental transcript fragments.** Incremental `input_transcript` and
    `output_transcript` frames no longer emit standalone provider-message records or empty pass
    records. Closing provider messages carry folded fragment timing and counts on
    `gemini_live.provider_message` version `3`, and unclosed fragment runs appear in `run.summary`.
12. **Terminal delivery survives undecodable Run state without duplicate contradictory callbacks.**
    If a Run's stored Start, Lifecycle, or Record fails to decode on restart, Runtime hangs up any
    decoded late call on the execution recorded at Run creation and delivers terminal `completeRun`
    with its saved `deliveryTarget` and `runtimeVersion`. If the stored call row itself fails to
    decode, Runtime delivers `outcome: "lost"` without a call ID to hang up. If the Run's terminal
    delivery already settled before storage became undecodable, Runtime sends no duplicate
    `completeRun`. If the envelope row itself fails to decode, Runtime records
    `run.stored_state_undecodable` with `kind: "envelope"`, falls back to `run_start` and
    `run_call` when decodable, and ends the Run under Invariant 5.
13. **Forward 1-release rolling deploys preserve in-flight Runs.** Every evolving persisted table
    carries an independent version starting at `1`. A version-`N` deploy encodes version `N`,
    decodes version `N` strictly, decodes version `N - 1` strictly and upcasts purely in memory
    without rewriting storage on read, refuses excess properties on both `N` and `N - 1`, and
    rejects `N - 2` or `N + 1` under Invariant 5. An in-flight Run whose stored rows were written
    by version `N - 1` ends through the restart path under Invariant 4 on a version-`N` deploy and
    delivers its preserved transcript without losing words.

### Design decisions

#### 1. `run_purge` lifecycle, `HostRetention`, wake-before-build, and `purging` gate

- **Single retention configuration path:** `HostLayers` in `worker/runtime-core/host/hostLayer.ts`
  remains a map of Effect Layers by adding `retention: Layer.Layer<HostRetention>` alongside
  `HostRetention` in `worker/runtime-core/host/services.ts`, with `HostRetention.withTtl(ttlMs)`
  validating numeric TTLs as finite integers in `[60_000, 31_536_000_000]` and throwing on invalid
  input, `HostRetention.default` at `604_800_000` ms, and `HostRetention.disabled` at `null`.
  `localHostLayers` includes `retention: HostRetention.disabled`, so `worker/runtime.dev.ts`
  disables purge automatically via `localLayers`. `RuntimeEntryOptions` in `worker/runtimeHost.ts`
  accepts `purgeTtlMs?: number | null`, which overrides `layers?.retention` via
  `HostRetention.withTtl(purgeTtlMs)` when specified.
- **Unversioned `run_purge` table and defensive deletion:** `run_purge` uses
  `CREATE TABLE IF NOT EXISTS run_purge (id INTEGER PRIMARY KEY CHECK (id = 1), purge_at INTEGER NOT NULL)`.
  Reads decode `purge_at` strictly through Effect Schema `Schema.Finite`; an undecodable row is
  treated as immediately due so corrupt purge metadata never leaks storage permanently.
  `hasUserTables()` queries
  `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' LIMIT 1`.
  `HostState["storage"]` adds `deleteAll(): Promise<void>`, implemented in `memoryHostState()` by
  dropping all non-internal tables and setting `alarmAt = null`. Purge always calls
  `await ctx.storage.deleteAlarm()` followed by `await ctx.storage.deleteAll()` inside `alarm.ts`'s
  existing `promise` Effect edge in `scripts/check-effect-diagnostics.ts`, adding zero new
  `effectEdges`.
- **Pre-build wake purge and in-memory reset:**
  - `alarm.ts` exports a standalone `purgeDueStorage(ctx, now)` helper invoked by `openHost` in
    `hostLayer.ts` BEFORE `Layer.buildWithScope(layer, scope)`. When `run_purge` is absent or
    `now < purge_at`, it performs zero async I/O and returns `{ status: "keep" }`. When
    `now >= purge_at` and deletion succeeds, storage is wiped BEFORE `RunStore` and
    `RunDiagnosticLog` ever initialize, so both layers open on a clean empty DO and `run.restore`
    sees `"empty"`. When deletion fails, `purgeDueStorage` logs via `Effect.logError`, best-effort
    sets the alarm to `now + 3_600_000`, and returns `{ status: "retry_scheduled", retryAt: now + 3_600_000 }`.
  - For in-memory alarms, `DiagnosticLogService` adds `reset(): void`. On SQLite `diagnosticLog`,
    `reset()` increments a generation counter so any pending 2-second flush sleep fiber exits as a
    no-op, clears `pending`, and resets `created`, `rows`, `admitted`, `failedWrites`,
    `droppedRecords`, and `waiting`. On `HostRun.wake`, if `opening !== null`, purge defers and
    re-arms instead of wiping an in-flight Start or its fence. Otherwise, on `"purged"`,
    `HostRun.wake` clears `hosted`, `opening`, and `refused`, and calls `store.reset()` and
    `diagnosticLog.reset()`.
- **`purging` failure gate and monotonic alarm calculation:**
  - When `purgeDueStorage` or `RunAlarm.purgeIfDue` returns `"retry_scheduled"`, `HostRun` enters
    `purging` mode, skipping `run.restore` on wake or clearing `hosted`, `opening`, `refused`, and
    calling `diagnosticLog.reset()` on in-memory alarm, and records `nextPurgeAttemptAt = retryAt`.
  - While `purging` is active, `HostRun.state` returns `Effect.succeed(null)`, and `start`,
    `exchange`, `stop`, `presence`, `mediaReady`, `attach`, `events`, `requiredStop`, and
    `acceptance` fail with `new Unavailable({ code: "runtime_controller_purging" })`, HTTP `503`
    via `errors.ts:40`, with `start` returning `{ failure, acceptance: "unresolved" }`. Widen
    `HostRunService.requiredStop` and `HostRunService.acceptance` error channels from
    `RequestConflict` to `RequestConflict | Unavailable`, which `operations.ts:115` `answered()`
    already maps to HTTP `503`.
  - `RunAlarm.arm(timer)` computes the purge target as
    `nextPurgeAttemptAt === null ? purgeAt : Math.max(purgeAt, nextPurgeAttemptAt)` so a past-due
    `purge_at` never schedules an alarm in the past and never loops.
- **Single reconcile rule for scheduling `run_purge`:**
  - Replace five ad-hoc arming sites with one idempotent reconcile helper called after restore,
    after settlement transitions, after fencing, after refused Starts, and on wake whenever the DO
    is idle: no active or pending Run, no pending delivery retry, and `opening === null`.
  - When `purgeTtlMs !== null`, if `store.hasUserTables()` is true and `store.purgeAt() === null`,
    `trySchedulePurge(now + purgeTtlMs)` writes `run_purge` inside a `try/catch` that logs on
    failure and never throws into a pass, and `alarm.arm(null)` sets the alarm. Existing `run_purge`
    rows are never overwritten or extended, but by a fence: the maintainer decided on
    [#228](https://github.com/meaningfool/voiceflare/issues/228) that a fence holds for the full
    `purgeTtlMs`, so storing one puts an earlier `run_purge` forward to its own TTL.
    `store.create(...)` deletes any prior `run_purge` row inside its creation transaction.
- **Remove `#76` `interview_*` renames in Slice 1:**
  - Lazy table creation breaks `store.test.ts:263` and `/probe/former-tables` in
    `host.worker.testing.ts:523-529`. Removing `formerNames`, `ALTER TABLE interview_* RENAME TO`,
    `/probe/former-tables`, and `#76` tests in Slice 1 keeps Slice 1 self-consistent and eliminates
    a `store.ts` conflict with Slice 3.
  - Default-layer Node tests (`background.test.ts:144`, `overlappingStarts.test.ts:158`,
    `hostRun.test.ts:85`) and `host.platform.test.ts` update post-settlement alarm assertions from
    30 days to 7 days or pass `HostRetention.disabled` where appropriate. Test `deleteAll()` failure
    on `workerd` by wrapping `HostState` in `host.worker.testing.ts`, matching `storeFor`.

#### 2. Execution-owned `visibility` and `severity` across all 31 diagnostic kinds

Each diagnostic declaration in `worker/runtime-core/host/diagnosticCatalog.ts` and
`worker/runtime-core/host/executions/{realtime,geminiLive,cascade}.ts` declares two required fields
alongside its version and description:

- `visibility`: `"operational"` emitted to production Workers Logs and local SQLite, or `"trace"`
  recorded only in local SQLite and future verbose sinks.
- `severity`: `"info"` or `"error"`, or a pure payload classifier `(payload: Payload) => "info" | "error"`
  so `runtime.start_failed` routes `failure === "defect"` to `console.error` and normal `400`/`403`/`409`
  refusals to `console.log`. All other 30 kinds use a static `"info"` or `"error"` literal.
  Since [#230](https://github.com/meaningfool/voiceflare/issues/230), `runtime.start_failed` also
  routes every `status >= 500` refusal to `console.error`, and `run.stored_state_undecodable` tells
  its severity from its payload too: `info` for a Run whose delivery had settled, else `error`. A
  classifier reads the payload through its kind's own schema, and six kinds moved to version 3,
  each marked below.

Rule for future executions: mark an event `operational` when it tracks Run lifecycle boundaries,
provider session open or loss, retries, tool calls, conversation transitions or decisions, delivery
outcomes, or Run summary. Mark an event `trace` when it tracks internal pass mechanics, raw provider
frames, or routine per-turn media and playback summaries.

Exact classification across all 31 kinds, 21 `operational` and 10 `trace`:

| Owner       | Kind                               | Version | Visibility    | Severity                           |
| ----------- | ---------------------------------- | ------- | ------------- | ---------------------------------- |
| Host        | `run.started`                      | 4       | `operational` | `info`                             |
| Host        | `run.restarted`                    | 2       | `operational` | `info`                             |
| Host        | `run.stored_state_undecodable`     | 3 \*    | `operational` | `settled -> info`, else `error` \* |
| Host        | `run.write_failed`                 | 3 \*    | `operational` | `error`                            |
| Host        | `run.participant_speech_ignored`   | 2       | `operational` | `info`                             |
| Host        | `run.summary`                      | 3       | `operational` | `info`                             |
| Host        | `runtime.startup`                  | 2       | `operational` | `info`                             |
| Host        | `runtime.start_failed`             | 3 \*    | `operational` | `defect` or `5xx -> error` \*      |
| Host        | `runtime.live_degraded`            | 2       | `operational` | `error`                            |
| Host        | `runtime.publication_blocked`      | 3 \*    | `operational` | `error`                            |
| Host        | `runtime.publication_expired`      | 3 \*    | `operational` | `error`                            |
| Host        | `runtime.tool_call_handled`        | 3 \*    | `operational` | `info`                             |
| Host        | `conversation.transition`          | 2       | `operational` | `info`                             |
| Host        | `conversation.decision`            | 2       | `operational` | `info`                             |
| Host        | `conversation.closing_assessment`  | 2       | `operational` | `info`                             |
| Host        | `run.pass`                         | 2       | `trace`       | `info`                             |
| Host        | `gate.test_options`                | 2       | `trace`       | `info`                             |
| Realtime    | `realtime.close_finished`          | 2       | `operational` | `info`                             |
| Realtime    | `realtime.provider_event_observed` | 3       | `trace`       | `info`                             |
| Gemini Live | `gemini_live.session_opened`       | 2       | `operational` | `info`                             |
| Gemini Live | `gemini_live.session_lost`         | 2       | `operational` | `error`                            |
| Gemini Live | `gemini_live.provider_message`     | 3       | `trace`       | `info`                             |
| Gemini Live | `gemini_live.turn_audio`           | 2       | `trace`       | `info`                             |
| Gemini Live | `gemini_live.output_played`        | 2       | `trace`       | `info`                             |
| Cascade     | `cascade.session_opened`           | 3       | `operational` | `info`                             |
| Cascade     | `cascade.provider_lost`            | 3       | `operational` | `error`                            |
| Cascade     | `cascade.model_retry`              | 3       | `operational` | `info`                             |
| Cascade     | `cascade.recognition_opened`       | 2       | `trace`       | `info`                             |
| Cascade     | `cascade.recognition_closed`       | 2       | `trace`       | `info`                             |
| Cascade     | `cascade.output_audio`             | 2       | `trace`       | `info`                             |
| Cascade     | `cascade.output_played`            | 2       | `trace`       | `info`                             |

\* Since [#230](https://github.com/meaningfool/voiceflare/issues/230): no payload of these kinds
carries text Runtime did not write. A failure is named by Runtime's own codes, a tool the Run's
design never declared is `undeclared`, a stored version that is no whole number is `invalid`, and
`run.stored_state_undecodable` says whether the Run had settled.

#### 3. Workers Logs sink, `TelemetryLogSink`, `run.summary` v3, and host-side Gemini Live folding

- **Dedicated `TelemetryLogSink`:** Leave `StructuredLogSink` and `consoleLog` in
  `worker/shared/structuredLog.ts` untouched so `labRealtime.test.ts`, `secretsStore.test.ts`, and
  `labStorage.test.ts` stay untouched. Define `TelemetryLogSink`
  `Readonly<{ log(entry: StructuredLogEntry): void; error(entry: StructuredLogEntry): void }>` and
  `consoleTelemetrySink` emitting `console.log(JSON.stringify(entry))` and
  `console.error(JSON.stringify(entry))`.
- **`RunDiagnosticLog` contract:**
  - `DiagnosticLogContext`:
    `Readonly<{ executionId: string | null; conversationId: string | null; workerVersion: string | null }>`.
  - `record(entry)` takes `runId: string | null` from `owner()?.runId ?? null`, `at`, `kind`,
    `version`, `visibility`, `severity`, sanitized `payload` bounded to 4,000 JSON bytes, and
    `context: DiagnosticLogContext`.
  - `write(): void`: synchronous batch flush for buffered sinks like SQLite; no-op on Workers Logs.
  - `flush(): void`: synchronous, idempotent settlement hook called after `run.summary` and
    `conversation.closing_assessment`, again once terminal delivery settles, on failed-Run
    settlement, and on refused Start with no Run. Synchronous no-op on Workers Logs; calls `write()`
    on SQLite; custom external plug-ins can launch shipping through `HostBackground`.
  - `reset(): void`: clears in-memory state after whole-DO purge.
  - `tally()`: returns `{ emittedRecords, failedEmissions, droppedRecords }`.
- **Production default and leftover cleanup:** Remove `RunDiagnosticLog.layer` and its SQLite-only
  `make`. `hostLayer.ts` defaults to `RunDiagnosticLog.workersLogs()` using `consoleTelemetrySink`,
  emitting `{ service: "voiceflare-runtime", runId, at, kind, version, payload }` for
  `operational` records only, skipping `trace` without incrementing `droppedRecords`, catching sink
  errors into `failedEmissions`, and writing zero SQLite tables. `localHostLayers` keeps
  `RunDiagnosticLog.readable`. Default-layer Node tests inject a quiet capturing `TelemetryLogSink`
  or `RunDiagnosticLog.readable` so test runs do not spam console output.
- **`run.summary` v3 and `sqlRowsWritten`:** Add `readonly rowsWritten: number` to
  `HostState["storage"]["sql"]["exec"]` matching `SqlStorageCursor.rowsWritten`. In Node
  `memoryHostState()`, approximate `rowsWritten` via SQLite `total_changes()` delta, and assert
  exact `sqlRowsWritten` counts on `workerd` only in `host.platform.test.ts`. `RunStore` sums
  `cursor.rowsWritten` into `SaveTally.rowsWritten`. Bump `run.summary` to version `3` in
  `hostDiagnostics.ts`, `diagnosticCatalog.ts`, and `runSummary.ts`, adding `sqlRowsWritten` and
  updating `diagnosticLog` to `{ emittedRecords, failedEmissions, droppedRecords }`. Update the
  "OpenAI message" wording in `diagnosticCatalog.ts:70-75` to refer to provider messages neutrally.
- **Host-side Gemini Live fragment folding:** Keep `worker/runtime-core/executions/geminiLive/driver.ts`
  unchanged so the core driver and oracle remain untouched. Fold in
  `worker/runtime-core/host/executions/geminiLive.ts`'s `observeFrame(kinds, events, turn)` callback,
  matching how Realtime folds in `host/executions/realtime.ts`:
  - Track two separate open fragment accumulators: `inputFragments` for incremental
    `input_transcript` frames while participant speech is open, and `outputFragments` for
    incremental `output_transcript` frames. A standalone `input_transcript` arriving after
    `activity_end` is a complete turn transcript, not a fragment, so it records normally.
  - When a frame contains only incremental `input_transcript` and or `output_transcript` events,
    update the corresponding accumulator(s) and return without emitting `gemini_live.provider_message`.
  - When a frame contains `activity_end`, `turn_complete`, or `interrupted`, close the matching
    accumulator(s) and attach optional `inputFragments?: { firstFragmentAt, fragmentCount }` and
    `outputFragments?: { firstFragmentAt, fragmentCount }` on `gemini_live.provider_message` version
    `3` in `worker/providers/geminiLive/diagnostics.ts`, so a single `turn_complete` that closes
    both streams reports both cleanly.
  - Report any remaining open accumulators in `execution.unclosedFragments()` using
    `providerEventType: "input_transcript"` and `"output_transcript"` matching `hostDiagnostics.ts`.
  - Add `raw.type === "input.transcript"` to `providerMessage`'s `fragment` predicate in
    `host/executions/geminiLive.ts:467`; the `acted` guard in `hostedRun.ts:952-959` guarantees
    passes that file text or mutate state still emit `run.pass`.

#### 4. Pinned `run_envelope`, `run_settled`, and Knip-safe `[N-1, N]` `rollingCodec`

- **Pinned `run_envelope` and unversioned `run_settled`:**
  - `run_envelope`: `CREATE TABLE IF NOT EXISTS run_envelope (id INTEGER PRIMARY KEY CHECK (id = 1), row TEXT NOT NULL)`
    storing `{ runId, executionId, deliveryTarget, workerVersion, createdAt }` at pinned version `1`
    once inside `store.create(...)` and never mutated afterward. `run_envelope` is pinned and does
    not roll across schema versions; its `deliveryTarget` relies on `decodeRetainedDeliveryTarget`
    in `worker/runtime-core/host/hostedRun.ts:644-647`, which is covered by a shape-pin test.
  - `run_settled`: `CREATE TABLE IF NOT EXISTS run_settled (id INTEGER PRIMARY KEY CHECK (id = 1), settled_at INTEGER NOT NULL)`,
    unversioned and written via `store.markSettled(at)` whenever terminal delivery finishes
    `"delivered"`, `"blocked"`, `"expired"`, or `failedDelivery === "settled"`, even when
    `purgeTtlMs === null`. `store.load()` returns `settled: boolean`, and `HostedRun.endUndecodable`
    skips `failedDelivery` whenever `settled === true`, preventing duplicate contradictory
    `completeRun(outcome: "lost")` callbacks on already-settled Runs whose rows later fall out of
    the rolling window. Since [#229](https://github.com/meaningfool/voiceflare/issues/229), the pass
    that settles a Run's delivery stores the marker in its own write (`PassWrite.settledAt` in
    `store.writePass`), in the transaction that stores its Lifecycle, and `store.markSettled(at)`
    stays for a failed Run's delivery and for restore.
  - `store.load()` includes `run_envelope` in its empty check:
    `if (envelopeRow === null && failureRow === null && startRow === null) return { kind: "empty" }`.
  - `store.load()` decodes `run_envelope`, `run_start`, and `run_call` independently. If
    `run_envelope` fails to decode, `load()` returns `kind: "undecodable"` with
    `undecodable.kind = "envelope"`, still supplying any decoded `start` and `call` so
    `HostRun.restore` and `HostedRun.endUndecodable` fall back cleanly to `start` and `call`, or to
    `storesCalls` with no delivery target if `start` is absent or undecodable.
  - When `run_start`, `run_lifecycle`, or `run_record` fails to decode while `run_envelope` and
    `run_call` decode, Runtime hangs up the late call on `envelope.executionId` and delivers
    terminal `completeRun` from `envelope`. When `run_call` fails to decode, `call` is `null` and
    `callStored` is `true`, so no hang-up runs and Runtime still delivers `outcome: "lost"` via
    `envelope`.
- **Six decoded kinds plus presence-only `fence`:**
  - `StoredKind` and `codecs` cover six decoded kinds, all starting at independent version `1` on
    clean v1 cutover: `envelope`, `start`, `lifecycle`, `record_change`, `call`, and `failure`.
  - `run_fence` remains presence-only in `fenced()` with an encode-only v1 codec `encodeFence`
    writing `{ kind: "fence", version: 1, value: { runId } }`, with no dead fence decoder.
- **Knip-safe `rollingCodec` module and workerd `N - 1` test seam:**
  - Put `rollingCodec` in its own production module `worker/runtime-core/host/rollingCodec.ts`,
    imported by `worker/runtime-core/host/storedState.ts`, so every export is used by production
    code and `pnpm knip:check` has zero `usedOnlyByTests` or `usedOnlyInOwnFile` findings.
  - `rollingCodec` builds codecs for the five rolling tables (`start`, `lifecycle`,
    `record_change`, `call`, `failure`) from `name`, `current: { version: N, schema: Schema_N }`,
    and optional `previous: { version: N - 1, schema: Schema_Prev, upcast: (prev) => Current }`,
    enforcing `previous.version === current.version - 1` and `current.version >= 1`, decoding both
    versions with `{ onExcessProperty: "error" }`, never mutating SQLite on read, and keeping the
    compile-time `Same<typeof Lifecycle.Type, LifecycleState>` and
    `Same<typeof RecordChange.Type, RecordInput>` proofs intact.
  - Any future `N - 1` schema MUST be a frozen standalone Effect Schema snapshot rather than
    referencing live evolving core schemas. `refusalOf(kind, row)` inspects the row's claimed
    version and validates against that version's schema when in `[N - 1, N]` so refusal diagnostics
    report accurate field errors.
  - Add a JSON shape-pin test in `storedState.test.ts` locking exact v1 serialized fixtures for all
    seven tables and `decodeRetainedDeliveryTarget` so any unbumped schema mutation fails tests.
  - Export `defaultStoredCodecs` from `storedState.ts` and parameterize `RunStore.make(codecs = defaultStoredCodecs)`
    in `store.ts` with `RunStore.layer = Layer.effect(RunStore, RunStore.make())`. Both production
    `RunStore.layer` and `storeFor` in `host.worker.testing.ts` call `RunStore.make(...)`, giving
    the workerd `N - 1` restart test a real codec injection seam with zero test-only exports.
  - Forward rolling scope: `[N - 1, N]` covers forward rolling deploys. Rolling backward from `N` to
    `N - 1` while `N`-written rows are still live ends those Runs cleanly through Invariant 5 and
    delivers terminal results via pinned `run_envelope`.

## Slice breakdown and proof of done

### Slice 1. Lazy SQLite tables, pre-restore `run_purge`, `run_record` write fix, and `#76` rename removal

- **Touchpoints:** `worker/runtimeHost.ts`, `worker/runtime-core/host/services.ts`,
  `worker/runtime-core/host/hostLayer.ts`, `worker/runtime-core/host/store.ts`,
  `worker/runtime-core/host/alarm.ts`, `worker/runtime-core/host/hostRun.ts`,
  `worker/runtime-core/host/hostedRun.ts`, `worker/runtime-core/host/diagnosticLog.ts`,
  `worker/runtime-core/host/memoryState.testing.ts`,
  `worker/runtime-core/host/host.worker.testing.ts`, `worker/runtime-core/host/store.test.ts`,
  `worker/runtime-core/host/background.test.ts`, `worker/runtime-core/host/overlappingStarts.test.ts`,
  `worker/runtime-core/host/hostRun.test.ts`, `worker/runtime-core/host/host.platform.test.ts`.
- **Proof of done:**
  - `pnpm check`, `pnpm test:lab-smoke`, and `pnpm test:oracle:deep` pass on the PR head with zero
    new lint, Knip, or Effect freezes, proving on `workerd` that empty DOs create zero tables,
    `run_record` creates no `sqlite_sequence`, expired settled, failed, fenced, and storage-backed
    DOs purge cleanly before restore or on alarm without racing in-flight Starts, failed `deleteAll()`
    enters the `503` `purging` gate and recovers on hourly retry without resurrecting expired Runs,
    and `diagnostic_log_retention` and `#76` renames are gone.

### Slice 2. Production Workers Logs telemetry sink, `run.summary` v3, and Gemini Live fragment folding

- **Touchpoints:** `worker/runtime-core/host/services.ts`,
  `worker/runtime-core/host/diagnosticCatalog.ts`,
  `worker/runtime-core/host/diagnosticCatalog.typecheck.ts`,
  `worker/runtime-core/host/hostDiagnostics.ts`, `worker/runtime-core/host/runSummary.ts`,
  `worker/runtime-core/host/diagnosticLog.ts`, `worker/runtime-core/host/hostLayer.ts`,
  `worker/runtime-core/host/store.ts`, `worker/runtime-core/host/hostedRun.ts`,
  `worker/runtime-core/host/executions/realtime.ts`,
  `worker/runtime-core/host/executions/geminiLive.ts`,
  `worker/runtime-core/host/executions/cascade.ts`,
  `worker/providers/geminiLive/diagnostics.ts`,
  `worker/runtime-core/host/memoryState.testing.ts`,
  `worker/runtime-core/host/host.worker.testing.ts`,
  `worker/runtime-core/host/host.platform.test.ts`,
  `worker/runtime-core/host/background.test.ts`,
  `worker/runtime-core/host/overlappingStarts.test.ts`,
  `worker/runtime-core/host/hostRun.test.ts`.
- **Proof of done:**
  - `pnpm check`, `pnpm test:lab-smoke`, and `pnpm test:oracle:deep` pass on the PR head with zero
    new lint, Knip, or Effect freezes, proving on `workerd` that production `hostLayer` writes zero
    `diagnostic_log` tables, returns `404` on `/diagnostics`, emits only the 21 `operational` kinds
    routed by `severity` with zero participant or prompt text, leaves production refused Starts with
    zero SQLite tables and zero alarms, preserves local `RunDiagnosticLog.readable` across all 31
    kinds, reports real `sqlRowsWritten` on `run.summary` v3, and folds Gemini Live transcript
    fragments in the host part with `unclosedFragments` support.

### Slice 3. Pinned `run_envelope`, `run_settled`, and per-table `[N-1, N]` rolling decoders

- **Touchpoints:** `worker/runtime-core/host/rollingCodec.ts`,
  `worker/runtime-core/host/storedState.ts`, `worker/runtime-core/host/storedState.test.ts`,
  `worker/runtime-core/host/store.ts`, `worker/runtime-core/host/store.test.ts`,
  `worker/runtime-core/host/hostRun.ts`, `worker/runtime-core/host/hostedRun.ts`,
  `worker/runtime-core/host/host.worker.testing.ts`,
  `worker/runtime-core/host/host.platform.test.ts`.
- **Proof of done:**
  - `pnpm check`, `pnpm test:lab-smoke`, and `pnpm test:oracle:deep` pass on the PR head with zero
    new lint, Knip, or Effect freezes, proving on `workerd` that write-once `run_envelope` preserves
    late-call hang-up and terminal delivery across undecodable `run_start`, `run_settled` prevents
    duplicate `completeRun` on already-settled Runs, `rollingCodec` enforces strict `[N - 1, N]`
    read-time upcasting and rejects `N - 2` and `N + 1`, and an in-flight `N - 1` Run ends through
    the Invariant 4 restart path on a version-`N` codec and delivers its transcript without loss.

### Live check. Verify Cloudflare Workers Logs WebSocket flush timing on a deployed Durable Object

- **Scope:** Standalone `AFK` verification issue under `#133`, unblocked, feeding `#140`. Its body
  pre-approved one deployment envelope, so it needed no approval beyond it: exactly one probe
  Worker named `voiceflare-logs-probe-220-<UTC yyyymmddhhmm>`, on `workers.dev` only, with
  Runtime's compatibility date, flags, and Workers Logs settings and one SQLite-backed Durable
  Object class as its only binding; the account's Worker script list recorded before deploying;
  the probe deleted within 60 minutes, and the list checked equal afterwards. Anything outside the
  envelope was out of scope. Measures whether `console.log` and `console.error` calls emitted
  inside an open Durable Object WebSocket handler appear in Cloudflare Workers Logs before socket
  close or only when the socket closes, and records the measured behavior on `#140`.
- **Outcome, 2026-12-24:** the probe was deployed and deleted 9.5 minutes apart, and the script
  list after deleting equaled the one before. Lines logged inside an open Durable Object WebSocket
  became queryable while the socket was still open, 7 to 26 s after they were written, on Runtime's
  non-hibernating pattern as on the hibernating API
  ([measurement on #140](https://github.com/meaningfool/voiceflare/issues/140#issuecomment-8046902639)).
