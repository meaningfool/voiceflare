# Operating model, competitive benchmarks, audio limits, and DO SQLite audit (2026-12-16)

> **Dated research snapshot (2026-12-15 to 2026-12-16).** Read-only historical evidence backing
> [operating-model-and-evals-direction.md](../plans/operating-model-and-evals-direction.md). Vendor
> pricing, platform limits, and local code references reflect the state checked on these dates
> (local code inspected at commit `0aad2dc`, pre-PR `#123` and `#124`) and are not kept up to date.

---

## 1. Competitive comparison: VoiceFlare vs. LiveKit Agents vs. Pipecat vs. Cloudflare `agents/voice`

### Infrastructure and orchestration unit economics (excluding model APIs)

Baseline: 1-on-1 voice calls averaging 5 minutes each. Model API usage (BYOK) is identical across
platforms and excluded. Cloudflare totals at 1M call-minutes/month are shown at **marginal Paid
rates before subtracting Cloudflare's 50M included monthly SQLite rows** (which subtracts up to
`$50/mo`), and strictly under the settled **5 s heartbeat / 15 s grace** cadence.

| Platform                                                      | Idle (0 calls)                                   | 10,000 call-min/mo (2k calls)                          | 1,000,000 call-min/mo (200k calls)                                                                                                                                                  | Key curve surprise                                                                                                                                                                                                |
| ------------------------------------------------------------- | ------------------------------------------------ | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **VoiceFlare (Cloudflare DO, at `0aad2dc`)**                  | $5/mo (Paid base)                                | $5 to $6                                               | ~$315 to $365 (Realtime / Gemini Live), ~$425 to $475 (Cascade, folded)                                                                                                             | DO cannot hibernate mid-call (outbound provider WS), yet duration is ~$94/1M min; unread prod `diagnostic_log` writes make up ~56% to 75% of SQLite billing.                                                      |
| **VoiceFlare (after Workstream B split, 5 s heartbeat kept)** | $5/mo                                            | $5 to $6                                               | ~$170 to $175 (Realtime / Gemini Live), ~$215 (Cascade); ~$120 to $165 after 50M included rows; **+$540** if `cf-realtime-sfu` 48 kHz stereo PCM egress added (~$715 to $755 total) | ~45x to 60x below hosted competitors without SFU (~13x to 14x with SFU). Even so, saving ~$9k/mo at 1M min is less than one engineer, so below ~300k min/mo elasticity, durability, and stack fit carry the case. |
| **LiveKit Cloud (Hosted Agents)**                             | $0 (Build, dev only) / $50 (Ship) / $500 (Scale) | $100 (Ship, <=20 conc.) or **$500** (Scale, >20 conc.) | ~$10,000 ($0.01/agent-min)                                                                                                                                                          | Hard concurrency cliff past 20 calls jumps base plan 10x ($50 to $500/mo) for bursty apps. Against third-party model-price estimates (~$0.02/min Gemini-class), $0.01/min adds roughly 50% overhead.              |
| **Pipecat Cloud (`agent-1x`, 0.5 vCPU / 1 GB)**               | $0 (cold) / $108 (5 warm)                        | $100 (cold) / $208 (5 warm)                            | $10,000 to $11,485 (+Krisp VIVA); `agent-2x` doubles to $20,400+                                                                                                                    | Scale-to-zero incurs ~10 s+ cold starts ("a floor, not a promise"); warm slots cost $21.60/slot/mo ($10,800/mo for 500 warm slots).                                                                               |
| **Self-hosted LiveKit or Pipecat**                            | $80 to $250 (min 2 HA nodes)                     | $150 to $350                                           | $1,200 to $2,500 (estimated compute + SFU/egress)                                                                                                                                   | Unverified capacity estimate (~20 to 50 nodes for 500 concurrent calls depending on density; one LiveKit forum report cited ~25 calls on 4 cores), plus Redis, TURN, autoscaling, and separate Krisp licensing.   |

### Elasticity, residency, durability, and framework comparison

- **0 to 500 concurrent call burst.** VoiceFlare spawns one DO per call in milliseconds with no pool
  or plan cap (bounded by AI provider quotas). LiveKit Cloud caps concurrency by tier (5 / 20 /
  50 to 600 with quota request). Pipecat Cloud eats ~10 s+ cold starts beyond reserved `min-agents`
  and drops sessions waiting ~2 minutes.
- **EU data residency.** Cloudflare Durable Objects `.jurisdiction("eu")` guarantees DO compute and
  SQLite storage stay physically inside the EU at no extra tier fee on Workers Paid. Caveats:
  upstream AI provider calls still run where the chosen model provider processes them unless EU
  endpoints are used, and platform metadata/log residency requires EU Customer Metadata Boundary /
  EU OTLP destination config (such as Pydantic Logfire EU). LiveKit Cloud gates region pinning
  behind Scale ($500+/mo) or Enterprise. Pipecat Cloud offers regional deploys (`eu-central`,
  `uk-south`).
- **Durability vs. deploys.** VoiceFlare commits SQLite atomically before commands leave, hangs up
  orphaned provider calls on restart, and retries frozen terminal results until receipt-verified.
  LiveKit and Pipecat keep session state in ephemeral process RAM (community reports note shutdown
  callbacks can fail to run on unresponsive processes), though their workers drain active sessions
  gracefully on deploy whereas Cloudflare Worker updates disconnect standard-API WebSockets
  immediately.
- **Cloudflare `agents/voice` (`withVoice(Agent)`).** Part of the `agents` package (`v0.23+`), with
  React hooks (`useVoiceAgent`), `@cloudflare/voice-twilio`, SQLite chat history, streaming TTS
  sentence chunking, barge-in, and Deepgram Flux (`@cf/deepgram/flux`) on Workers AI. Built strictly
  for open-ended Cascade (`STT -> onTurn -> TTS`) chats; no OpenAI Realtime WebRTC or Gemini Live
  supervision, no timed call/farewell/interruption invariants, no deterministic state-machine oracle,
  and no multi-party rooms.
- **Third-party voice QA platforms.** Pipecat's docs cite third-party QA integrations including
  **Cekura** (mock tools and QA over WebRTC/text) and **Coval** (OTLP/trace-driven evaluation).

### Text vs. audio evaluation across providers and frameworks

- **OpenAI Realtime (`gpt-realtime`).** Supports text-in/text-out (`output_modalities: ["text"]`,
  `conversation.item.create` + `response.create`), and LiveKit Agents supports
  `RealtimeModel(modalities=["text"])` in `session.run()`. However, text skips WebRTC, VAD,
  barge-in, and prosody, and OpenAI's newer full-duplex models (`DuplexModel`) hard-fail under
  LiveKit text simulations.
- **Gemini Live (native-audio models).** Rejects `responseModalities: ["TEXT"]` with WebSocket
  `1007` invalid frame payload errors. Text input (`clientContent`) still forces `AUDIO` output
  (incurring audio latency and cost) and unconditionally interrupts generation differently from live
  `realtimeInput` VAD.
- **Cascade (STT -> LLM -> TTS).** Both LiveKit (`session.run`, `lk agent simulate text`) and
  Pipecat (`pipecat eval` with `skip_tts`) default to text mode for high-volume logic/tool evals
  because text executes the exact production LLM and tool loop, while running smaller audio suites
  (e.g., local Kokoro TTS caller + STT capture) for voice behavior and speech-to-speech agents.

---

## 2. Audio processing and WASM capabilities on Cloudflare Workers

Cloudflare Workers enforce a 128 MB memory limit per V8 isolate (covering JS heap, WASM linear
memory, and active WebSocket buffers), up to 5 minutes configurable CPU time on Paid plans, and
block dynamic `WebAssembly.compile()` at runtime (requiring build-time
`[[rules]] type = "CompiledWasm"`). Wasm SIMD is supported in `workerd`. (Third-party web reports
also cite a 64 MiB uncompressed script cap; verify Cloudflare's current compressed/uncompressed
Worker size limits directly before bundling large assets.)

Separating the three audio jobs clarifies what can run inside Cloudflare (from external docs and
web reports, not locally probed in this repo):

1. **Noise cleanup.** Browser `getUserMedia` AEC/NS handles baseline cleanup; RNNoise compiles to
   WASM small enough to fit inside Workers (10 ms frames at 48 kHz); proprietary Krisp C++ server
   libraries do not run in V8 isolates, though Krisp offers a browser JS/WASM SDK.
2. **Voice activity detection (VAD).** External developer reports confirm Silero VAD v5 (~2.3 MB
   ONNX model) runs inside `workerd` via pre-compiled `onnxruntime-web` WASM SIMD
   (`ort-wasm-simd.wasm`) at ~0.7 ms average per chunk, requiring bundling patches (`import.meta.url`
   stubbing and a custom `instantiateWasm` hook) and careful memory budgeting under the 128 MB cap.
3. **Turn-end detection.** Three paths exist without packing a large transformer into a DO isolate:
   Cloudflare Workers AI (`@cf/pipecat-ai/smart-turn-v2`, 14+ languages including English and
   French, supporting WebSocket streaming, plus Deepgram Flux `@cf/deepgram/flux`), provider
   semantic endpointing (OpenAI semantic VAD, Soniox), or fast remote multimodal audio-in models
   (such as Google's recent multimodal models).

---

## 3. Code-level Durable Object SQLite & observability audit

Code inspected at commit `0aad2dc` across `store.ts`, `storedState.ts`, `diagnosticLog.ts`,
`hostedRun.ts`, `alarm.ts`, `lifecycle.ts`, and `executions/`, paired with a scratch `workerd`
(1.20260730) probe verifying per-statement `cursor.rowsWritten` multipliers.

### Verified in `workerd` (`cursor.rowsWritten` multipliers) vs. Cloudflare pricing

- Cloudflare Paid rates: `$1.00 / 1M` rows written (50M included), `$0.001 / 1M` rows read (25B
  included), `$0.20 / GB-mo` stored data (5 GB included), `$12.50 / 1M GB-s` DO duration (400k GB-s
  included), `$0.15 / 1M` DO requests (1M included; incoming WS frames billed 20:1, outgoing free).
- Billing is per row written, not per transaction (`transactionSync` reduces flush latency, not
  billed rows). Each `setAlarm()` bills 1 row written. VoiceFlare has zero secondary indexes across
  all 8 tables.
- **Measured statement multipliers (`workerd` 1.20260730):** `INSERT OR REPLACE` on `run_lifecycle`
  = 1 row; `INSERT` into `diagnostic_log` = 1 row; `DROP TABLE` with 102 rows = 0 rows; `DELETE` of
  2 rows = 2 rows; creating the 6 `run_*` tables = 14 rows; **`INSERT` into `run_record` = 2 rows**
  because `store.ts:118` declares `seq INTEGER PRIMARY KEY AUTOINCREMENT` (which updates
  `sqlite_sequence` on every insert). Dropping `AUTOINCREMENT` halves `run_record` insert billing.
- **5-second presence heartbeat (`openAiLabRealtimeClient.ts:558`, `labWsMediaClient.ts:640`,
  `lifecycle.ts:458`, `alarm.ts:50`).** Even during silence, 12 heartbeats/min re-arm
  `PresenceGrace` (`now + 15 s`), costing 12 `run_lifecycle` writes + 12 `setAlarm()` calls + 12
  `run.pass` diagnostic rows = **36 rows/min** (24 durable + 12 diagnostic).

### Code-traced write estimates (5-minute call, 5 s / 15 s heartbeat kept)

All per-minute figures below are **code-traced estimates** (not live-call measurements), already
including amortized per-call startup/teardown writes (~5 rows/min in Neon's 4-exchange/min trace;
~22 rows/min in Fable's ~110-row fixed-per-call estimate at 3 turn pairs/min). Fable's Realtime
diagnostic trace carries a `+/-5 rows/turn` caveat for unread OpenAI server events recalled from
docs. Across slower or faster conversations (2 to 6 exchanges/min), totals range from ~140 to 350+
rows/min (Realtime/Gemini) and up to 439+ rows/min (Cascade, folded).

| Write category (3 to 4 exchanges/min, startup/teardown included)                                     | Realtime (rows/min) | Gemini Live (rows/min)                   | Cascade projected, folded (rows/min)    |
| ---------------------------------------------------------------------------------------------------- | ------------------- | ---------------------------------------- | --------------------------------------- |
| Invariant `RunStore` + `RunAlarm` (logical rows, 5 s heartbeat)                                      | ~73 to 79           | ~56                                      | ~95                                     |
| Extra `sqlite_sequence` from `run_record AUTOINCREMENT`                                              | +24 to +33          | +25                                      | +49                                     |
| `diagnostic_log` (write-only in prod today)                                                          | ~114 to 148         | ~116 to 164 (unfolded transcript deltas) | ~164 to 212 (`400 to 800+` if unfolded) |
| **Total billed rows/min today**                                                                      | **~217 to 254**     | **~197 to 245**                          | **~308 to 356**                         |
| **After Workstream B (prod `diagnostic_log` off SQLite + drop `AUTOINCREMENT`, 5 s heartbeat kept)** | **~73 to 79**       | **~56**                                  | **~95**                                 |

- At `$1.00 / 1M` rows written (before the 50M/mo included allowance), `N` rows/min equals `$N` per
  1M call-minutes. Workstream B drops SQLite write billing from ~$197 to ~$356 down to **~$56 to
  $95 per 1M call-minutes** (below DO duration's ~$94 on Realtime and Gemini Live, and roughly equal
  to DO duration on Cascade).
- `run.summary` (`store.ts:198`) currently counts transactions rather than `cursor.rowsWritten` and
  omits alarms and diagnostics.

### Concrete persistence bugs and Cloudflare observability limits found (at `0aad2dc`)

1. **Unread production diagnostics (`hostLayer.ts:61,83`, `operations.ts:268-270`).** Neither
   production nor Lab's UI reads `diagnostic_log` (`RunDiagnosticReader` exists only in
   `localHostLayers`), while Workers Logs gets only 9 failure-path log call sites.
2. **Permanent tombstoned DOs (`store.ts:186`, `diagnosticLog.ts:316`).** `ctx.storage.deleteAll()`
   is never called anywhere; the 30-day alarm drops only `diagnostic_log`, leaving `run_start` and
   `run_record` (full participant transcript) stored indefinitely. Eager `openTables()` creates 6
   tables on every DO wake, including 404 probes.
3. **30-day zombie-expiry loop (`hostedRun.ts:869,1127-1146`, `hostLayer.ts:139`, verified by code
   reading, not executed live).** On the 30-day expiry alarm, `openHost` runs `restore()` before
   `expire()`. If `storedVersion` bumped within those 30 days, `store.load()` fails to decode the
   finished Run, `endUndecodable()` re-seals it as failed, fires a spurious late hang-up to OpenAI,
   and pushes `expires_at` out another 30 days.
4. **Cloudflare Workers Logs & Traces constraints.**
   - Workers Logs caps output at **256 KB per invocation** (a 5-minute verbose wire log is ~225 to
     350 KB, risking tail truncation), includes 50 GB/mo on Paid ($0.25/GB overage), and supports
     native OTLP log export via `observability.logs.destinations` (compatible with Pydantic Logfire
     EU, Grafana, Honeycomb, Axiom).
   - Workers Traces is in open beta (7-day retention, head sampling, 64 KB attribute cap/span, no
     W3C propagation, no OTLP metrics) and scopes traces to a single invocation, so a 5-minute call
     across separate RPCs, WebSocket messages, and alarms does not stitch into one waterfall trace.
   - Needs one quick verification spike when implementing Workstream B: confirm whether `console.log`
     from a long-lived DO reaches Workers Logs incrementally during the call or only on invocation
     completion.

---

## Sources

- [Cloudflare Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)
- [Cloudflare Durable Objects limits](https://developers.cloudflare.com/durable-objects/platform/limits/)
- [Cloudflare Durable Objects SQLite API](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)
- [Cloudflare Workers Observability: Logs, Traces, OTLP export, pricing](https://developers.cloudflare.com/workers/observability/)
- [Cloudflare Agents voice reference](https://developers.cloudflare.com/agents/api-reference/voice/)
- [Cloudflare Workers AI `@cf/pipecat-ai/smart-turn-v2`](https://developers.cloudflare.com/workers-ai/models/)
- [LiveKit Cloud pricing & quotas](https://livekit.com/pricing.md)
- [LiveKit Agents testing & simulations](https://docs.livekit.io/agents/testing/)
- [Pipecat Cloud pricing & scaling](https://www.daily.co/pricing/pipecat-cloud)
- [Pipecat evals documentation](https://docs.pipecat.ai/evals)
- [OpenAI Realtime API guide](https://platform.openai.com/docs/guides/realtime)
- [Gemini Live API guide](https://ai.google.dev/gemini-api/docs/live)
- VoiceFlare issue [#117](https://github.com/meaningfool/voiceflare/issues/117) and PR `#121`
  (2026-12-15 parked note on Runtime-side vs. participant-side turn latency)
- External web reports (not locally probed) for `onnxruntime-web` / Silero VAD v5 in `workerd`,
  Workers uncompressed size limits, third-party realtime model pricing, and LiveKit self-hosted
  4-core call density
