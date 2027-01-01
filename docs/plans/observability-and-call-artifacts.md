# Call observability and recording direction

> **Status: direction captured on 2027-01-01 and ticketed under
> [#243](https://github.com/meaningfool/voiceflare/issues/243).** This note sets the shared
> boundaries for logs export, OTLP call-waterfall traces, per-turn transcript timestamps, and
> opt-in stereo call audio recording. Individual code slices (`#244`, `#245`, and `#246`) remain
> unshaped until pulled into work, so their schemas can align with shipped runtime-led Cascade and
> mid-call tool work. Nothing here weakens the [runtime invariants](../invariants.md).

## Problem and starting point

VoiceFlare 1.0.0 (`#133`) ships text-free `operational` JSON lines on Cloudflare Workers Logs
keyed by `runId`, plus the replaceable `HostLayers.diagnosticLog` and `HostBackground` seam
([hostLayer.ts](../../worker/runtime-core/host/hostLayer.ts),
[diagnosticLog.ts](../../worker/runtime-core/host/diagnosticLog.ts)). On `ws-media-v1`,
[mediaSession.ts](../../worker/media/mediaSession.ts) already relays both participant audio
(16 kHz mono PCM16) and 1x-paced agent audio (24 kHz mono PCM16) through the Durable Object and
tracks exact playback spans and barge-in cut points.

What v1.0.0 does not yet give operators or consuming applications:

1. an operations recipe for exporting Workers Logs via native Cloudflare OTLP destinations while
   handling the Durable Object WebSocket behavior measured in `#220`;
2. per-stage call latency waterfalls (`STT -> Decision -> LLM -> TTS -> future Tool`) in OTLP
   trace tools such as Pydantic Logfire EU, Grafana, Honeycomb, or Coval;
3. per-turn timestamps (`startedAt`, `endedAt`) on delivered transcripts;
4. opt-in stereo call audio recordings for playback review or third-party voice QA.

## Two tracks, two privacy and durability contracts

Every child under `#243` belongs to one of two tracks. Keep the boundary between them strict.

| Track                     | Issues                                          | Durability and Run truth                                                                                                    | Privacy and residency                                                                                                           | Runtime seam                                                                                                                 |
| ------------------------- | ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| **Operational telemetry** | `#140` (logs export), `#244` (OTLP waterfalls)  | Best-effort, non-durable. Drops or timeouts never block `completeRun` or alter Run truth.                                   | Text-free by default: Runtime codes, timings, and identifiers only; never participant speech or prompt text.                    | Workers Logs (`#133`) and `HostLayers.diagnosticLog` + `HostBackground`.                                                     |
| **Call artifacts**        | `#245` (turn timestamps), `#246` (stereo audio) | Part of the interview record (timestamps in `Record`; audio streamed to optional R2 with explicit complete/partial status). | Carries interview data (and personal voice data for audio). Opt-in for audio, EU residency, explicit retention/lifecycle rules. | `Record` / `RuntimeTranscriptTurn` (`recordTranscript`), `MediaSession` (`ws-media-v1`), optional R2 binding, `completeRun`. |

Zero third-party observability or QA vendor SDKs enter VoiceFlare Runtime (`vendoredPaths` in
[vendoring-lock.ts](../../scripts/vendoring-lock.ts)).

## Cascade first, honest reach across executions

| Capability                          | Cascade (provider-led and runtime-led)                                                                                     | Gemini Live (`ws-media-v1`)                                                                                                          | OpenAI Realtime (WebRTC)                                                                                                |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| **Logs export (`#140`)**            | Full (`operational` Workers Logs already shipped).                                                                         | Full.                                                                                                                                | Full.                                                                                                                   |
| **OTLP call waterfall (`#244`)**    | Full stage waterfall (`Run -> Step/Turn -> STT / Decision / LLM / TTS / future Tool`).                                     | Lifecycle and turn-level waterfall (no internal STT/LLM/TTS sub-spans).                                                              | Lifecycle and turn-level waterfall (no internal STT/LLM/TTS sub-spans).                                                 |
| **Per-turn timestamps (`#245`)**    | Accurate for agent playback (`MediaSession` playhead + cut point) and participant turns (STT speech/commit boundaries).    | Accurate for agent playback (`MediaSession`); participant speech omitted/`null` or explicitly server-observed (per `#117` findings). | Server-observed or `null` (audio never crosses Runtime).                                                                |
| **Stereo audio recording (`#246`)** | Full time-aligned stereo (participant + agent with silence alignment and barge-in cuts) via `MediaSession` to optional R2. | Covered identically through the same `MediaSession` tap.                                                                             | Out of scope (peer-to-peer WebRTC audio bypasses Runtime; requires browser upload or a future `cf-realtime-sfu` relay). |

## Child issues under `#243`

### 1. Native Cloudflare OTLP log export recipe (`#140`)

- **Scope:** Docs-only operations guide in `docs/operations/` and sample Wrangler configuration
  for exporting `#133`'s `operational` Workers Logs to Pydantic Logfire EU or Grafana.
- **Why `#220` belongs here rather than in Runtime code:** The quirks measured in `#220`
  (7 to 26 s in-call log visibility lag, lines split across `$metadata.requestId`, missing
  invocation logs during an open WebSocket, 256 KB per-request cap, crash tail loss) are
  Cloudflare Durable Object platform behavior, not VoiceFlare defects. `#133` already stamps every
  `operational` line with `service = "voiceflare-runtime"`, `runId`, and `at`, and stays well
  under 45 KB on long test calls. The guide documents how to query and alert safely around those
  platform limits.

### 2. Cascade stage timings and host-side OTLP/HTTP call-waterfall exporter (`#244`)

- **Scope:** Emit correlated stage timing spans on Cascade (and lifecycle/turn spans on S2S
  executions) and add a thin composable `HostLayers.diagnosticLog` exporter that buffers one Run's
  spans in DO memory (~50 to 200 spans for a 10-minute call, tens of KB) and POSTs one standard
  OTLP/HTTP JSON `ExportTraceServiceRequest` on `flush()` via `HostBackground`.
- **Why Cloudflare native tracing does not replace this:** Cloudflare's built-in Worker tracing
  wraps outer HTTP and RPC invocations rather than sub-turn voice pipeline stages inside a single
  long-lived Durable Object WebSocket.
- **Open for shaping:** Exact span taxonomy and correlation keys across runtime-led steps and
  future tools, timeout/drop behavior, sampling, and whether opt-in text attributes are ever
  allowed.

### 3. Per-turn timestamps on `Record` and `RuntimeTranscriptTurn` (`#245`)

- **Scope:** Carry optional `startedAt` and `endedAt` on `RecordFact` / `TranscriptEntry` in
  [record.ts](../../worker/runtime-core/record/record.ts) and expose them on
  `RuntimeParticipantTurn` and `RuntimeAgentTurn` in
  [runtimeTranscriptSnapshot.ts](../../worker/shared/runtimeTranscriptSnapshot.ts).
- **Guardrails:** Timestamps come from the host clock (`now`) so pure core and the property-based
  oracle stay deterministic. `canonicalizeRuntimeTranscript` omits absent fields so historical
  transcript digests remain unchanged. Adding fields to `run_record` moves its table version in
  `storedState.ts` with a `[N - 1, N]` rolling decoder pinned by `storedState.test.ts`.
- **Open for shaping:** Epoch ms versus ms offset from `liveAt`, exact nullable contract for
  Gemini Live participant turns and OpenAI Realtime, and participant turn start semantics on
  Soniox and Gradium.

### 4. Opt-in stereo call audio recording on `ws-media-v1` streamed to R2 (`#246`)

- **Scope:** Tap [mediaSession.ts](../../worker/media/mediaSession.ts) when opted in, aligning
  participant 16 kHz PCM16 and paced agent 24 kHz PCM16 (including silence gaps and barge-in cuts)
  into a stereo stream written incrementally in multipart chunks (~5 MB parts) to an optional R2
  bucket, finalized in `HostBackground`.
- **Why R2 streaming is required:** A 10-minute stereo 16 kHz PCM16 call is ~38 MB, which would
  risk the 128 MB Durable Object isolate memory limit if buffered in RAM and must never be written
  into DO SQLite.
- **Privacy and ownership:** Strictly opt-in, EU R2 jurisdiction matching DO `.jurisdiction("eu")`,
  with automatic bucket lifecycle expiry. Runtime hands only the object key and recording status
  (such as complete or partial on crash) to the consuming application, which owns signing playback
  or QA URLs.
- **Open for shaping:** Opt-in configuration seam (entry-level versus per-Start), container format
  (stereo 16 kHz WAV versus raw PCM or Opus), crash/partial-upload handling, and exact contract
  surface on `RuntimeTerminalResult` or an application sink.

## Ordering and independence

All four child issues are independent of one another and can be pulled in as real operational or
product needs appear:

- **`#140`** is ready whenever an application wires a deployed Runtime to Logfire EU or Grafana.
- **`#245`** (turn timestamps) and **`#244`** (OTLP waterfalls) require no new Cloudflare storage
  infrastructure and immediately improve EventPulse transcript UX and Cascade latency debugging.
- **`#246`** (stereo audio recording) adds optional R2 infrastructure and privacy/retention policy
  and should wait until audio playback or audio-based QA justifies that operational surface.

## Downstream and deferred

- **Third-party post-call QA forwarding (Cekura, Coval, deferred in `#138`):** Closed as
  `not-planned` until `#244`, `#245`, or `#246` exists and an active vendor account is available
  to verify live payloads against. Once ready, app-side forwarding from `recordTranscript` plus
  `completeRun` (and R2 signed audio URLs or OTLP trace endpoints) stays strictly outside Runtime,
  as an operations guide or standalone example.
- **Optional R2 verbose trace and crash-dump plug-in:** Remains deferred on
  `HostLayers.diagnosticLog` until real production incidents justify persisting verbose `trace`
  records on failed or degraded calls.
- **OpenAI Realtime audio recording:** Not covered by `#246`; requires either browser-side upload
  or a future `cf-realtime-sfu` media relay.
- **Participant-side acoustic latency benchmarking:** Remains separate in `#117` and future
  `eval-kit/` work.
