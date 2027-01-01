# VoiceFlare v1 and post-v1 roadmap

> **Status: reconciled on 2026-12-16 across [runtime-led-direction.md](runtime-led-direction.md) and
> [operating-model-and-evals-direction.md](operating-model-and-evals-direction.md); refreshed on
> 2026-12-21 after `#30`, `#131`, `#136`, and `#143` landed on `main`, on 2026-12-29 after `#132`
> and `#133` landed, and on 2027-01-01 once release checks beyond local tests (`#235`) and call
> observability and recording (`#243`) were ticketed.** Provider-led M0, M1, and M2 are complete on
> `main` across OpenAI Realtime, Gemini 4 Live, and Cascade voice through PRs `#122`, `#123`,
> `#127`, `#128`, `#129`, and `#130`, with Runtime-side turn timing parked in `#124`. VoiceFlare v1
> is ticketed under [#134](https://github.com/meaningfool/voiceflare/issues/134): its required core
> is complete on `main`, and its release close-out is
> [#227](https://github.com/meaningfool/voiceflare/issues/227). Independent technical spikes are
> ticketed under [#135](https://github.com/meaningfool/voiceflare/issues/135), release checks beyond
> local tests under [#235](https://github.com/meaningfool/voiceflare/issues/235), and call
> observability and recording under [#243](https://github.com/meaningfool/voiceflare/issues/243).
> The post-v1 Next and Later sections below hold the reconciled direction for shaping after v1.
> Nothing here weakens the [runtime invariants](../invariants.md).

## Now: VoiceFlare v1

Tracked under [#134](https://github.com/meaningfool/voiceflare/issues/134). Goal: publish an
honest, standalone-deployable first release of VoiceFlare centered on structured 1-on-1 interviews,
running OpenAI Realtime, Gemini 4 Live, and Cascade voice in provider-led mode plus a minimal
runtime-led mode on Cascade, with EU Durable Object residency, production Workers Logs
observability, 7-day post-settlement cleanup, rolling schema upgrade safety, and verified
read-only vendoring for EventPulse.

### Required v1 core, in order

1. **[#131](https://github.com/meaningfool/voiceflare/issues/131) Neutral deployable Runtime host,
   EU Worker deployment, vendoring lock, and single-boot backend test harness. Complete on `main`
   in PR `#167`.**
   Decoupled Lab as an ordinary caller speaking neutral `ApplicationMethods` and
   `ApplicationRefused` contracts, extracted the public browser media client to `src/browser/`,
   added a standalone Runtime Worker Alchemy deployment entry with optional `.jurisdiction("eu")`,
   made `.oxlintrc.json` fences path-portable with `voiceflare.lock.json` and a CI hash check,
   and moved backend stack tests onto one shared Alchemy stage decoupled from `dist/lab/client`.
   Testing guardrails [#30](https://github.com/meaningfool/voiceflare/issues/30) including
   `#39`, `#141`, and `#142` closed in PR `#150` at zero ratchets, and security hardening
   [#143](https://github.com/meaningfool/voiceflare/issues/143) plus follow-ups landed through PRs
   `#199` to `#202`.
2. **[#132](https://github.com/meaningfool/voiceflare/issues/132) Minimal runtime-led conversation
   mode on Cascade. Complete on `main` in PR `#215`.**
   Built directly on the neutral host as Ordered steps · Cascade (`ordered-steps-input/v1`): one
   mode chosen once at Start, Runtime gating every reply so no word written for an earlier step
   reaches the participant, a silent decision model (Cerebras, OpenAI, or TypeSafe's Jev) judging
   within the Run's one 3 s observation wait whether a step is complete and whether the participant
   wants to stop, steps passed in the Start with their own turn limits, closing with an optional
   farewell, Lab's ordered-step editor and direct runner, keyless oracle and stack tests, and paid
   live Cascade proofs. Its units `#204` to `#208` landed in PRs `#210` to `#214`, with the
   follow-ups `#216` and `#217`; its decisions are in
   [v1-runtime-led-cascade.md](v1-runtime-led-cascade.md).
   Zero-cost compatibility guards while building `#132`: keep the new Start contract in
   `worker/shared/contracts/` with no `Lab*` names in host wiring, register the declarative
   interview inside `catalog.ts`, place the turn gate inside Cascade's shared model loop untangled
   from STT and TTS scheduling, and model any async decision call as command-out plus correlated
   inbox result with stale-ID discard.
3. **[#133](https://github.com/meaningfool/voiceflare/issues/133) Production diagnostics on Workers
   Logs, post-settlement Durable Object cleanup, and rolling schema upgrade safety. Complete on
   `main` in PRs `#224`, `#225`, and `#226`, hardened in `#231`, `#232`, and `#233`.**
   Landed right after `#132`, so `run_envelope` and per-table `[N-1, N]` rolling decoders split the
   settled v1 storage tables once before release and EventPulse sync. Moved production diagnostics
   to structured JSON lines on Cloudflare Workers Logs while keeping SQLite `diagnostic_log` local
   only, dropped `AUTOINCREMENT` on `run_record`, folded Gemini Live transcript fragments, made
   each table's creation wait for its first write, and added an unversioned `run_purge` schedule,
   7 days by default, that calls `ctx.storage.deleteAll()` before any restore, fixing permanent
   transcript retention and the 30-day zombie-expiry loop. Kept the existing 5 s presence heartbeat
   and 15 s `PresenceGrace` alarm unchanged. The live check `#220` measured Workers Logs delivery
   inside an open WebSocket on a deployed probe Durable Object. Each slice and its pull request are
   listed in [v1-production-readiness.md](v1-production-readiness.md#delivery).

**Release close-out, [#227](https://github.com/meaningfool/voiceflare/issues/227).** An honest
`README.md` and `AGENTS.md` pass reflecting exact shipped v1 capabilities and limits, with
`package.json` at `1.0.0`; a deployed rehearsal of one Runtime on Cloudflare; the `v1.0.0` tag and
GitHub Release; and the locked vendored tree mirrored into EventPulse. Before it began, the paid
live voice suite passed on all three executions on `main` at `6f17403`.

### Optional v1 polish and ecosystem follow-ups

Items that build directly on v1's core tracks and stay deferrable:

- **[#139](https://github.com/meaningfool/voiceflare/issues/139) Mid-call exact wording on
  Cascade.** Unblocked now that `#132` landed. Speaks required disclosures or standardized
  questions verbatim via Cascade's existing direct-TTS path, trimmed on cut via native TTS
  timestamps and injected back into LLM history.
- **[#140](https://github.com/meaningfool/voiceflare/issues/140) Native Cloudflare OTLP log export
  recipe for Pydantic Logfire EU and Grafana.** Moved under
  [#243](https://github.com/meaningfool/voiceflare/issues/243) (see
  [Call observability and recording](#call-observability-and-recording)).
- **[#138](https://github.com/meaningfool/voiceflare/issues/138) Cekura and Coval post-call QA
  forwarding example.** Closed as deferred (`not-planned`). App-side forwarding from
  `recordTranscript` and `completeRun` adds no Runtime capability and is worth revisiting as a
  guide once `#243`'s artifacts (audio, per-turn timestamps, or OTLP call-waterfall traces) exist
  and a QA vendor account is active.

---

## Independent technical spikes

Tracked under [#135](https://github.com/meaningfool/voiceflare/issues/135). Neither spike depends
on `#134`, and neither changes production runtime code:

- **[#136](https://github.com/meaningfool/voiceflare/issues/136) Cloudflare Realtime SFU Buffer
  Mode barge-in blocker check. Complete on `main` in PR `#159`.** Recorded in
  [cf-realtime-sfu-barge-in-probe-2026-12-16.md](../research/cf-realtime-sfu-barge-in-probe-2026-12-16.md).
  Verdict: **no blocker found**, provided the adapter clocks its own 20 ms feed to the SFU. Measured
  p95 tail was 147 ms and 159 ms under the 250 ms bar against a 54 ms to 80 ms `ws-media-v1`
  baseline, instant Stop held at 55 ms to 61 ms, and unclocked feeds or browser-mute-only Strategy C
  failed the bar.
- **[#137](https://github.com/meaningfool/voiceflare/issues/137) Smart Turn and Silero VAD turn-end
  probe for runtime-led Cascade, deferred.** Held until `#132` shaping or post-v1. Evaluates the
  `Silero VAD v5 -> Smart Turn` chain across Workers AI v2 and in-isolate quantized v3 ONNX against
  Soniox and Gradium baselines on naturally spoken English and French clips.

---

## Release checks beyond local tests

Tracked under [#235](https://github.com/meaningfool/voiceflare/issues/235). VoiceFlare's tests show
that a release works from empty storage, on the developer's machine, on a good network. These checks
cover the rest:

- an upgrade from the previous release;
- an application written for the previous release;
- a live call on a deployed Runtime;
- a degraded or lost connection.

They take no help from any application that vendors VoiceFlare, and keep no permanent deployed
instance. The Lab stays local-only.

- **[#236](https://github.com/meaningfool/voiceflare/issues/236) Upgrade test in Node.** The latest
  release's host writes objects in each state a deploy can catch, committed as JSON, and current
  code opens them in `pnpm check`.
- **[#237](https://github.com/meaningfool/voiceflare/issues/237) Test application.** A minimal
  Worker and page that import only vendored paths, frozen at the latest release's contract, and run
  in CI on the stand-in providers.
- **[#238](https://github.com/meaningfool/voiceflare/issues/238) Throwaway test stage.** A
  committed command deploys the standalone Runtime and the test application to a new stage and
  destroys it afterwards. It is the first VoiceFlare command that deploys, and nothing it deploys
  lasts.
- **[#239](https://github.com/meaningfool/voiceflare/issues/239) Paid deployed voice check.** One
  call per execution through the test application's page, before tagging a release that changes
  Runtime, a provider client or the browser client.
- **[#240](https://github.com/meaningfool/voiceflare/issues/240) Deployed upgrade rehearsal.** The
  latest release's Runtime on a throwaway stage, then the candidate deployed over it.
- **[#241](https://github.com/meaningfool/voiceflare/issues/241) Degraded and lost connections.**
  Local browser scenarios on `ws-media-v1`, with no provider key.

Long calls on a deployed stage, refusal handling for every provider client, and simultaneous calls
come later.

---

## Call observability and recording

Tracked under [#243](https://github.com/meaningfool/voiceflare/issues/243) and detailed in
[observability-and-call-artifacts.md](observability-and-call-artifacts.md). Builds on `#133`'s
Workers Logs output and `HostLayers.diagnosticLog` seam plus `ws-media-v1`'s `MediaSession`, keeping
a strict boundary between best-effort text-free **operational telemetry** and opt-in or
record-bearing **call artifacts**, with zero third-party vendor SDKs in Runtime:

- **[#140](https://github.com/meaningfool/voiceflare/issues/140) Native Cloudflare OTLP log export
  recipe for Pydantic Logfire EU and Grafana.** Operations guide and sample Wrangler config over
  `#133`'s `operational` Workers Logs output, documenting `#220`'s measured Durable Object WebSocket
  caveats.
- **[#244](https://github.com/meaningfool/voiceflare/issues/244) Cascade stage timings and host-side
  OTLP/HTTP call-waterfall trace exporter.** Correlated `STT -> Decision -> LLM -> TTS -> tool`
  spans on Cascade (and lifecycle/turn spans on S2S executions) buffered in memory and shipped once
  per settled Run via `HostBackground`. Unshaped until pulled in.
- **[#245](https://github.com/meaningfool/voiceflare/issues/245) Per-turn timestamps on `Record` and
  `RuntimeTranscriptTurn`.** Optional `startedAt` and `endedAt` driven by `MediaSession`'s playhead
  and Cascade STT boundaries, with `[N - 1, N]` rolling decoder safety and honest omission where
  audio does not cross Runtime. Unshaped until pulled in.
- **[#246](https://github.com/meaningfool/voiceflare/issues/246) Opt-in stereo call audio recording
  on `ws-media-v1` streamed to R2.** Time-aligned stereo capture inside `MediaSession` covering
  Cascade and Gemini Live together, streamed in multipart chunks to an optional EU R2 bucket with
  the application owning signed URLs and retention. Unshaped until pulled in.

---

## Next: runtime-led architecture, external work, and `cascade-text`

After v1 ships, the next wave focuses on **runtime-led Cascade first** so the conversation model,
external tools, and passive background enrichment share one clean architecture without fighting
speech-to-speech provider quirks prematurely. Everything stays strictly inside the single ordered
pass: `S1 Translate -> S2 Design -> S3 Lifecycle -> S4 Carry out -> S5 Record`.

### Six-increment breakdown

```text
VoiceFlare v1 (#134: #131 -> #132 -> #133)
  │
  ├── 1. Sibling cascade-text execution on text-v1      [S-M]
  │
  └── 2. Decision step and structured Run data          [M]
        │
        ├── 3. Declared conversation flows              [M]    -> 4. Overridable repair defaults [S-M]
        │
        └── 5. Caller-owned tools on shared task runner [M-L]  -> 6. Background enrichment       [S]
```

Two sequencing adjustments stay open for post-v1 shaping, now that `#132` has landed:

- **Merging increments 2 and 3.** If `#132` stays bare-bones, keeping increments 2 and 3 separate
  keeps each step medium-sized and unlocks caller-owned tools right after increment 2. If `#132`
  already lands observations and a minimal interpreter, increments 2 and 3 fold into one step.
- **Placing `cascade-text` at slot 1 or slot 2.** Slot 1 gives fast, audio-free LLM iteration while
  building the decision step if `#132` kept the turn gate cleanly inside Cascade's shared model
  loop. Slot 2 avoids extracting Cascade's shared model loop twice if increment 2 reshapes it.
- **Branch order after increment 2.** `3 -> 4` for richer interviews and `5 -> 6` for tools and
  enrichment are independent. EventPulse's next real need picks which goes first.

#### 1. Sibling `cascade-text` execution on `text-v1`, size S-M

- **Delivers.** A separate `cascade-text` execution sharing Cascade's LLM adapters, model loop,
  turn gate, Design, Lifecycle, and Record without STT or TTS, omitted from voice-only deploys via
  `declareRuntime`, plus a minimal headless text driver on `#131`'s single-boot Alchemy stack.
- **Why this seam.** It shares everything above speech I/O and proves no new decision, repair, or
  tool logic leaks into voice-only code.
- **Open tensions for shaping.** WebSocket `/attachment` versus HTTP turns, text barge-in parity
  during in-flight decisions or tools, and how silence is represented so repairs stay testable.

#### 2. Decision step and structured Run data, size M

- **Delivers.** After each committed turn, typed observations feed into ordered pure rules with
  fixed precedence, split decider and speaker context, mandatory fallback on invalid or timed-out
  decisions, and a `decision_source` audit entry. Design state becomes a schema-checked typed
  record, and Stage S5 Record appends typed facts folded into `RuntimeTerminalResult` via `#133`'s
  `[N-1, N]` rolling decoders.
- **Why this seam.** A decision's only durable effects are state writes and Record facts, and under
  Invariant 4 only Record survives restarts or disconnects. It runs on `#132`'s ordered interview
  before adding branching or external calls.
- **Open tensions for shaping.** Global versus per-step observation schemas, closed fact union
  versus generic fact shape, decision timeout placement on the durable clock, and the closed set
  of value types allowed in Start Config.

#### 3. Declared conversation flows, size M

- **Delivers.** Single-step declared nodes run by one plain TypeScript interpreter inside Stage S2,
  supporting branching on collected values, consent gates that close cleanly, skipping
  already-answered nodes, per-node follow-up caps, atomic speaker context rebuilds on transitions,
  and Start-time static checks rejecting unreachable nodes or dead ends before provider work
  starts.
- **Why this seam.** Increment 2 settles how a move is chosen; increment 3 settles which moves
  exist, instance-scoped node lifetimes, and Start-time flow validation.
- **Open tensions for shaping.** Read-only vendoring authoring boundary, pure declarative Start
  Config JSON with a closed upstream predicate vocabulary versus a declared skeleton plus a typed
  predicate registry passed outside the locked tree through `declareRuntime`; speaker history
  policy across transitions; and whether consent refusal keeps `agent_requested_end` with a
  structured fact.

#### 4. Overridable dialogue repair defaults, size S-M

- **Delivers.** Engine-owned, per-flow and per-node overridable defaults for stop, keep listening
  with consecutive cap, repeat, clarify, skip with recorded skip reasons, memory skip for
  already-satisfied items, global repair cooldowns, and graduated silence nudges on the durable
  clock that pause whenever the runtime is speaking or waiting on async work.
- **Why this seam.** Repairs sit in one fixed precedence slot ahead of authored rules and add extra
  choices for the decider. Shipping them after flows lets their decider accuracy cost be measured
  on its own.
- **Open tensions for shaping.** Precedence when a turn mixes partial answer content with a repair
  signal, whether repeat reuses `#139`'s direct TTS verbatim path, and exact arm and pause edges
  for silence timers.

#### 5. Caller-owned mid-call tools on a bounded task runner, size M-L

- **Delivers.** One pure `TaskBook` in Run memory paired with bounded detached host fibers, task
  deadlines on the single durable clock under a `"task"` owner, fiber cancellation on Stop,
  barge-in, or leaving live, stale-ID admission, a dedicated short-deadline mid-call RPC on
  `#131`'s neutral `ApplicationMethods` carrying validated arguments and caller idempotency keys
  with zero mock flags, and append-only three-state durable receipts of `succeeded`, `failed`, or
  `uncertain` on timeout or restart with measured latency in Record, separate from what the
  participant heard.
- **Why this seam.** It bundles everything needed to make one external call safe under Invariants
  1, 3, 4, and 7. Building `TaskBook` on the harder blocking case first lets enrichment drop onto
  the same runner with zero host changes.
- **Open tensions for shaping.** Who initiates tools in runtime-led mode, comparing decider-owned
  tool proposals admitted by pure rules so the speaking model never calls tools and zero leaked
  words holds by construction against LLM-triggered `tool_call` loops inside Cascade's shared model
  loop; what the participant hears while waiting; barge-in handling on side-effecting calls; and
  bounded receipt payloads in DO SQLite.

#### 6. Background enrichment on the same runner, size S

- **Delivers.** Non-blocking passive tasks triggered at Run start or after committed turns, running
  on increment 5's `TaskBook` runner and writing named notes into Run data through a restricted
  Stage S2 update path that structurally cannot move nodes or emit speech, plus turn-freshness
  filtering and oracle tests for late, overlapping, and timed-out arrivals.
- **Why this seam.** It adds zero new host concurrency code and focuses on passive data-only
  admission and preventing Talker-Reasoner stale-belief bugs.
- **Open tensions for shaping.** Caller RPC only versus a built-in async LLM extractor `TaskKind`,
  note lifetimes and latest-wins superseding rules, and decider-only versus speaker-visible note
  defaults.

### How the increments interlock inside the single pass

Every increment extends the same four closed sets without adding an outer loop or second state
machine:

| Architectural piece                         | Introduced by                                  | Extended by                                                                                                    |
| ------------------------------------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| **Typed Run data in Stage S2 memory**       | Increment 2, checked writes from decisions     | Increment 3 scopes per node instance; 5 writes tool results; 6 writes notes                                    |
| **Append-only Record facts in Stage S5**    | Increment 2, `decision`, `transition`, `value` | Increment 4 adds `repair`; 5 adds `tool_dispatched` and `tool_settled`; 6 adds `note`                          |
| **Pure interpreter inside Stage S2**        | `#132`, generalized in increment 2             | Increment 3 adds nodes and predicates; 4 adds repairs; 5 adds tool moves; 6 adds data-only note updates        |
| **Async task admission and `"task"` clock** | `#132`'s command-out decision shape            | Increment 5 adds `TaskBook`, durable `"task"` deadlines, and mid-call RPC; 6 adds passive write-only admission |

### Provider-led speech-to-speech tools later

Keeping task moves, `TaskBook`, the mid-call caller RPC, idempotency keys, and three-state Record
receipts outside `executions/cascade/` leaves native provider-led tools on OpenAI Realtime and
Gemini Live cleanly unlocked with zero core rework. If needed later, one execution-local follow-up
adds tool arguments on `DriverEvent.tool_call`, holds the fixed `X4` reply in the speech-to-speech
performers until `task_settled`, and isolates S2S barge-in quirks.

---

## Later

Explicitly deferred until real traffic, concrete product pain, or spike verdicts pull them in:

- **Behavioral eval harness, size M.** Generic `eval-kit/` with headless Node `ws-media-v1`
  voice-in and voice-out participant, fixture Eval Caller Worker helpers, scoring and judge
  helpers, and re-shaped [#117](https://github.com/meaningfool/voiceflare/issues/117)
  participant-side voice latency measurement.
- **1-on-1 WebRTC edge transport via `cf-realtime-sfu`, size M-L.** `#136` found no blocker for a
  clocked 20 ms adapter in
  [cf-realtime-sfu-barge-in-probe-2026-12-16.md](../research/cf-realtime-sfu-barge-in-probe-2026-12-16.md).
  Stays deferred until real mobile-network need justifies the roughly +$540 per 1M call-minutes
  egress cost benchmarked in
  [operating-model-benchmarks-2026-12-16.md](../research/operating-model-benchmarks-2026-12-16.md).
- **Long calls, size M.** Prompt-cache-friendly Cascade context compaction and state-rebuilt
  prompts, plus transparent Gemini Live session rollover past 10 minutes.
- **Optional R2 crash-dump telemetry plug-in, size S.** Buffers verbose `trace` records in memory
  and flushes gzipped to an optional R2 bucket only on failed, degraded, or debug-flagged calls via
  `#133`'s replaceable `HostLayers.diagnosticLog` seam. (The host-side OTLP/HTTP call-waterfall trace
  exporter is now tracked under [#243](https://github.com/meaningfool/voiceflare/issues/243) as
  [#244](https://github.com/meaningfool/voiceflare/issues/244).)
- **Telephony reach, size M.** Lightweight Twilio or Telnyx WebSocket media adapter bridging into
  `worker/media/` `MediaSession`.
- **Scale and packaging expansions, size M each.** Blue/green versioned Runtime Workers, published
  npm package distribution, and an isolated standalone toolchain for vendored consumers.

---

## Explicitly out of scope and declined

- Multi-party audio or video rooms with 3 or more participants.
- Runtime-led execution or text channels on speech-to-speech models, OpenAI Realtime and Gemini
  Live.
- Nested multi-step nodes with separate flow, node, and step layers, output chaining with `then`,
  and declarative node-timer DSLs.
- Third-party state-machine or reactive-atom libraries in `worker/runtime-core/`.
- Standalone visual Voice Studio databases or control planes, standalone CLI binaries, and
  `useMock` flags or mock tool payloads inside Runtime.
- Raw SIP and RTP call-center switching.
