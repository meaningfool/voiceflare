# Shared WebSocket media for speech-to-speech and Cascade (`ws-media-v1`)

> **Status: approved design note (decisions locked 2026-12-09; input-gate and transport-split
> decisions updated 2026-12-10 in [m2-ws-media-gemini-live.md](m2-ws-media-gemini-live.md)).** This
> is the design note from
> [#88](https://github.com/meaningfool/voiceflare/issues/88), under
> [#89](https://github.com/meaningfool/voiceflare/issues/89). The wire contract
> (`worker/shared/contracts/wsMedia.ts`), the page's client (then `src/apps/lab/wsMediaClient/`,
> since [#152](https://github.com/meaningfool/voiceflare/issues/152) the public browser client's
> `src/browser/wsMediaSession.ts`, with Lab's client left in `src/apps/lab/wsMediaClient/`) and
> Gemini Live over it, with its media handling concrete inside `gemini-live`, landed with
> [#98](https://github.com/meaningfool/voiceflare/issues/98); the lean `worker/media/` follows. It folds in
> the findings of the Gemini 4 Live probe
> ([#86](https://github.com/meaningfool/voiceflare/issues/86),
> [research note](../research/gemini-4-live-ws-probe-2026-12-08.md)) and the Phonic 1.1 probe
> ([#87](https://github.com/meaningfool/voiceflare/issues/87),
> [research note](../research/phonic-1-1-websocket-probe-2026-12-08.md)), summed up under
> [provider findings](#provider-findings), an architecture review of 2026-12-09 with its
> follow-up Gemini checks, and the [locked decisions](#decisions-locked-2026-12-09) below.
>
> **Update 2026-12-10 (from `#91` shaping and refinement in
> [m2-ws-media-gemini-live.md](m2-ws-media-gemini-live.md)):** The per-turn DO input gate (`drop` /
> `silence`, 150 to 200 ms reopen cushion, keepalive timer) and the speculative multi-transport SFU
> wrapper are dropped from `#91`. `worker/media/` only drops incoming PCM before `live`;
> `gemini-live` relies on Gemini's native `activityHandling: "NO_INTERRUPTION"`, browser mic mute
> as best-effort protection, and Runtime Invariant 8 phantom-turn suppression; Cascade will enforce
> `not_allowed` directly in its own execution.

## What this settles

M2 brings voice that travels through the Run's Durable Object: Cascade voice, and possibly the
WebSocket speech-to-speech models Gemini 4 Live (`gemini-4-live`) and Phonic 1.1 (`phonic-1.1`).
OpenAI Realtime is different: its audio goes from the browser to OpenAI over WebRTC and never
passes through the object. This note shapes the one media layer the object-carried executions
share, so that each of them adds only its provider's wire protocol:

1. a neutral media profile, `ws-media-v1`, in place of Cascade's own `cascade-media-v1`;
2. how the object keeps the participant's audio out of the provider under `not_allowed`;
3. one execution per provider protocol, rather than a generic speech-to-speech execution;
4. where [invariant 4](../invariants.md) draws the line when a provider's socket is replaced.

[#67](https://github.com/meaningfool/voiceflare/issues/67) already covers decoupling the shared
host files and Lab's start response, and
[#81](https://github.com/meaningfool/voiceflare/issues/81) the split of the property-based oracle.
This note does not repeat them.

## Starting point: `cascade-media-v1`

M1 deleted Cascade, and its media code stays readable at the `alchemy-cutover-baseline` tag:
`worker/shared/contracts/cascadeMedia.ts` (the wire contract),
`worker/providers/cascade/mediaSession.ts` (the object's end) and
`src/apps/lab/cascadeClient/labCascadeClient.ts` (Lab's browser end). It reaches the object the way
`ws-media-v1` would: `GET /_api/runtime/runs/:runId/media` in Lab (`attachLabRunMedia` in
`worker/lab/routes/labRuntime.ts`) forwards the upgrade over the binding to
`/_runtime/controllers/:runId/attachment` (`attachment` in `worker/runtime-core/host/operations.ts`),
which hands it to the Run's execution. That path is still wired today.

It already did more than a turn-taking protocol. Under `allowed` a listening opportunity was always
open while live: each recognized end of turn closed one and Carry out opened the next at once
(`keepListening` in `worker/interview/executions/cascade/carryOut.ts` at the tag). So the
microphone streamed continuously and barge-in worked. What it lacks for speech-to-speech:

| Aspect       | `cascade-media-v1`                                                                                                                         | Needed                                                                                    |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| Formats      | 16 kHz PCM16 mono in, 24 kHz PCM16 mono out                                                                                                | Same: the formats #86 and #87 test for Gemini and Phonic                                  |
| Framing      | JSON text with base64 audio, both ways                                                                                                     | Binary audio frames, JSON control messages ([benchmark](#framing-benchmark))              |
| Input gating | Listening opportunities: the object names one, the browser streams audio tagged with its id, audio naming no open opportunity is discarded | A gate inside the object, with a `drop` and a `silence` mode; no ids on the wire          |
| Microphone   | The browser enables its track only while an opportunity is open                                                                            | Streams continuously while live; Phonic needs a steady stream even while the agent speaks |
| Capture      | `ScriptProcessorNode` (deprecated) with 1,024-sample buffers: 64 ms chunks                                                                 | An `AudioWorklet` sending 20 ms chunks                                                    |
| Playback end | Estimated in the object from the audio delivered, as a `PlaybackEnd` timer; browser playback is never an acknowledgement                   | Same                                                                                      |
| Clearing     | `output.cancelled` clears an output in the browser at once                                                                                 | Same, used for barge-in, Stop and the finish hand-off                                     |
| Names        | Cascade's                                                                                                                                  | Neutral                                                                                   |

## Proposal

### Two layers: the media session and its transport

The [comment on #88](https://github.com/meaningfool/voiceflare/issues/88) about a later WebRTC edge
(Cloudflare Realtime SFU with its WebSocket adapter) asks for one split, and this note takes it:

- **The media session** is the object's internal contract, the same whatever carries the audio:
  participant PCM in (16 kHz mono), agent PCM out (24 kHz mono) in identified outputs, the input
  gate, cancelling an output, the playback-end estimate, and how much of a cancelled output had
  played. Executions talk only to it.
- **The transport** carries the audio between the browser and the object. `ws-media-v1` is the
  first: the browser's `AudioWorklet` talks to the object over one WebSocket, keyless and with no
  Cloudflare account, so it works under `pnpm dev`, the stack harness and Playwright. A later
  `cf-realtime-sfu` would bring the browser's WebRTC to the SFU, whose adapter talks to the object
  (48 kHz stereo PCM in Protobuf frames, so the adapter resamples the participant down by 3 and
  the agent up by 2). How fast the SFU's Buffer Mode clears queued audio on barge-in
  ([invariant 8](../invariants.md)) is unverified; a WebRTC edge spike settles it before that
  transport is built.

Each transport is its own connection profile, as `realtime-v1` is today. Provider differences
(Gemini's farewell and session limit, Phonic's `say` and keepalive, Cascade's three providers)
stay in each execution. Neither transport changes them.

### The `ws-media-v1` wire

One WebSocket per Run, attached once, with no reconnection, as in `cascade-media-v1`.

- **Binary frames are audio and nothing else.** From the browser: raw 16 kHz PCM16 LE, 20 ms per
  frame (640 bytes). From the object: raw 24 kHz PCM16 LE, in whatever chunk sizes the provider
  sent, forwarded as they arrive. A frame carries no header. An output's audio is every binary
  frame between its `output.started` and its `output.ended` or `output.cancelled`: one socket
  keeps the order.
- **Outputs never overlap.** The media session's `open()` takes a single output slot and refuses a
  second output while one is unsettled. Carry out always settles an output before opening the next
  (a cut, then the farewell), so a refusal is a defect, and untagged frames can never interleave.
- **The object asks for `ArrayBuffer` frames.** At the repository's compatibility date, workerd
  hands a WebSocket's binary frames over as `Blob` unless `binaryType` is set to `"arraybuffer"`
  before `accept()`; #86 saw it on Gemini's socket. The media session sets it on the browser's
  socket rather than rely on the default, and each execution on its provider's.
- **Text frames are JSON control messages**, strictly decoded as today:
  - object to browser: `output.started { outputId }`, `output.ended { outputId, chunkCount }`,
    `output.cancelled { outputId }`, `output.failed { outputId, code }`, and
    `media.ending { strategy }` before the object closes the attachment
    ([below](#starting-and-ending-a-runs-media));
  - browser to object: `output.played { outputId }`, as a diagnostic only (below).
- **The microphone streams for the whole live phase**, in both interruption modes.
- **Under `not_allowed` the browser also mutes, as defence in depth.** It disables its microphone
  track from each `output.started` until that output has drained from its local playback. A
  disabled track keeps producing silent frames, so the stream stays steady. The muting is required
  but never relied on: the object's gate is what keeps speech out
  ([invariant 8](../invariants.md): browser muting is never trusted).
- **Stop silences playback in the browser first**, before any request, as invariant 8 requires;
  the object then cancels the output and ends the Run.
- **Clearing:** on `output.cancelled` the browser stops every scheduled chunk of that output at once
  and drops any of its frames still arriving, as `CascadePlayback.clear` did.
- **Playback end stays the object's estimate.** Providers send audio faster than real time, so the
  output's last frame leaves long before it has played. The object keeps a playhead per Run
  (`max(playhead, written at) + duration of the frame`) and sets a `PlaybackEnd` timer for the
  output's last frame (`worker/runtime-core/executions/contract/timers.ts`), as Cascade's driver
  did. Gemini sends a reply's audio about 1.1 s ahead of real time (#86), which is the lead the
  estimate absorbs; Phonic paces it in real time by default (#87). The estimate is the Lifecycle's
  only signal that an output played, the closing's included. The browser's `output.played` goes to
  diagnostics, to measure how far the estimate drifts. It never ends a wait: the Lifecycle has to
  end the Run even when the browser has gone ([invariant 6](../invariants.md)).
- **The gate waits a little longer than the estimate.** The browser plays behind a small jitter
  buffer, so the media session opens the input gate a cushion after `PlaybackEnd`, matching the
  browser's target buffer (about 150 to 200 ms). The cushion applies to the gate only, not to the
  Lifecycle.
- **Capture:** an `AudioWorklet` resamples the microphone to 16 kHz itself rather than relying on
  an `AudioContext` at 16 kHz, which some browsers refuse to connect to a microphone running at
  another rate. `getUserMedia` keeps `echoCancellation` on.

### Starting and ending a Run's media

The Lifecycle goes live, as it does for Realtime, once it has both `execution_connected` and
`browser_audio_ready`. With `ws-media-v1` they come from:

1. **The Start.** Once accepted, the execution opens its provider socket and sends its setup. The
   Start's reply gives the browser the formats it plays and sends.
2. **The attachment.** The browser opens `/attachment`, offering the Run's attachment token
   ([below](#the-attachment-token-and-its-checks)); the media session accepts it, one per Run, with
   its input gate closed.
3. **`execution_connected`.** The execution reports it once its provider is set up (Gemini's
   `setupComplete`, Phonic's `ready_to_start_conversation`) and the attachment is accepted,
   whichever comes last: before both, no audio can flow.
4. **`browser_audio_ready`.** The browser sends `/media-ready` once its attachment is open and its
   capture worklet and playback are running. The host turns it into `browser_audio_ready` only
   while the Run is `starting` (`mediaReady` in `worker/runtime-core/host/hostedRun.ts`), as for
   Realtime.

Frames that arrive before the Run is live meet the closed gate and are dropped.

**Ending follows the strategy `runtime.ending` announces**
(`worker/shared/contracts/runtimeEnding.ts`, from PR #85). On `graceful_agent_completion` the
browser lets the audio it already received finish playing, then releases. On `hard_stop` it clears
its playback and stops capture at once. A close of the attachment follows the same rule, so a close
after a graceful announcement does not cut the farewell. The announcement travels on the event
stream, which can arrive after the attachment closes, so the media session also sends the strategy
as a last control message, `media.ending { strategy }`, before it closes the attachment. An
attachment that closes with no strategy known is treated as `hard_stop`.

### The attachment token and its checks

A Run accepts its media attachment only from the page its application started it for:

- **The token.** At the Start, Runtime makes the Run's attachment token, 32 random bytes in
  base64url (`makeAttachmentToken` in `worker/runtime-core/host/attachmentToken.ts`), and gives it
  to the application in the Start's reply, as `attachmentToken` beside `formats`
  (`wsMediaReplySchema` in `worker/shared/contracts/runtimeConnection.ts`). The Run holds it in
  memory alone: it is in no URL, no log, no diagnostic record and no stored row, and a restart,
  which ends the Run ([invariant 4](../invariants.md)), leaves none to keep. A repeated exchange
  answered by the same object gives the same token; one answered after a restart gives none.
- **The subprotocol.** A browser sets no header on a WebSocket, so the page offers the token as a
  subprotocol, beside `ws-media-v1` (`attachmentProtocols`): `ws-media-token.<token>`. The Run's
  upgrade selects `ws-media-v1`, never the token. `WsMediaSession.attach(url, attachmentToken)`
  (`src/browser/wsMediaSession.ts`) opens the socket so.
- **The Run's check.** Before it accepts the attachment, the Run compares the offered token with
  its own in constant time. A missing, wrong or other Run's token is refused with 403
  (`media_attachment_forbidden`), and the Run's one attachment stays free for the right page.
- **The origin.** Runtime's own URL refuses with 403 an upgrade whose `Origin` is not one its
  application allows (`allowedOrigins` of `runtimeEntry`, from the application's configuration;
  none when unset). The Lab answers only its own page, so it refuses another `Origin` with 403
  before its router, and forwards its page's upgrade to Runtime without the page's `Origin`, its
  subprotocols kept (`attachLabRunMedia` in `worker/lab/routes/labRuntime.ts`). Runtime's own URL
  still needs the Run's token from an upgrade with no `Origin`.

Only `ws-media-v1` executions, Gemini Live and Cascade, have a token: a Realtime Start and its
reply carry none.

### The input gate under `not_allowed`

Because the participant's audio passes through the object, the object can keep speech out of the
provider entirely while the agent speaks, which WebRTC does not allow. The media session holds one
gate with three states:

- `open`: frames go to the provider as they arrive;
- `drop`: frames are discarded;
- `silence`: each frame is replaced by a frame of zeros of the same length, so the provider still
  receives a steady stream, paced by the browser's own capture.

Each execution declares which closed state it uses. Under `allowed` the gate stays open.

- **Cascade: `drop`.** Its speech-to-text stream runs only while listening.
- **Gemini: `drop`.** With `activityHandling: "NO_INTERRUPTION"`, Gemini itself discards speech
  made while the agent talks rather than queuing it for the next turn, and a `drop` gate gives the
  same result under the Runtime's control (#86). Gemini closes a socket that receives no input for
  about two minutes, far longer than any output holds the gate closed (the closing cap is 45 s).
- **Phonic: `silence`.** About 45 s of zeros, during and after the agent's speech, made no phantom
  turn (#87). Phonic closes the socket (code `4506`) when no frame arrives for
  `websocket_timeout_sec`, 60 s by default, so the media session sends zeros on its own if the
  browser's frames stall. That loop runs in the media session's `Scope`, so it stops when the
  session closes or the object is torn down, and never outlives the Run.

The core decides when the gate changes, through commands from Carry out, like any other I/O at the
edge ([invariant 2](../invariants.md)). The gate starts closed when the browser attaches. Under
`allowed` it opens when the Run goes live. Under `not_allowed` it stays closed until the opening
output has played, or opens when the Run goes live if the agent does not speak first; after that,
it closes when an output starts and opens a cushion after that output's `PlaybackEnd`, or when the
output is cancelled. Starting closed means no frame can reach the provider in the gap between the
first output's audio and Carry out's command to close. **Audio frames never
enter the Run's inbox**: at 50 frames per second each would cost a pass and a storage write
([invariants 1 and 3](../invariants.md)). They go from the browser socket to the provider socket
inside the driver, and only the provider's events (transcripts, turn ends, tool calls) become inbox
events, as in Cascade before.

Speech that still reaches the provider, for example through a late gate change, follows invariant 8
as it stands: it never counts as a participant turn.

**Speech that spans the end of an output is clipped.** When the participant starts speaking about
a second before the agent's output ends and goes on past it, Gemini under `NO_INTERRUPTION`
transcribes and answers only the part after the end; the head is lost and never reported. A `drop`
gate gives the same result (#86's addendum, with the gate emulated in the probe client). That is
`not_allowed` working as intended, but the participant's turn then starts mid-sentence: "On mange
toujours chez mes parents." for "Ah, et le dimanche, on mange toujours chez mes parents.". With
frames dropped, Gemini's `audioOffset` counts only the audio it received, so a driver cannot read it
as time since the start.

**An early end of turn is the bigger risk under `not_allowed`.** In every pass of the follow-up
prompt test, Gemini took a 1.5 s hesitation in the participant's answer for the end of the turn and
started replying. With barge-in allowed it stopped itself within half a second. Under
`not_allowed` nothing would stop it: the agent would speak over the rest of the answer, and the gate
would drop that rest. OpenAI did the same once in yesterday's comparison. Tuning Gemini's voice
detection (its end-of-speech sensitivity and silence duration) was not tested.

### Cancelling an output

Neither provider has an equivalent of OpenAI's `response.cancel`. The media session gives every
execution the same cut whatever the provider offers: once an output is cancelled, the session sends
`output.cancelled`, discards the provider's later audio for it and stops counting it toward the
playhead. Barge-in under `allowed`, Stop and the `finish` hand-off all use this. What the provider
must also be told stays in its execution:

- **Gemini** cuts its reply about 25 ms after a `clientContent` message with `turnComplete: true`,
  which the `finish` hand-off uses before the farewell (#86).
- **Phonic** has nothing that stops speech at once in its default mode: `reset` cuts about 3.6 s
  late and wipes the conversation's memory, and `unmute` cuts in 84 ms only in push-to-talk mode,
  which hands turn-taking to the client (#87). Its `finish` hand-off needs no cut: with the tool's
  `require_speech_before_tool_call: false` and `forbid_speech_after_tool_call: true`, a prompt
  `tool_call_output`, then the farewell as a `say` with `interruptible: false`, the model says
  nothing of its own around the call.
- **Stop** closes the provider's socket for both.

**The text of a cut reply is trimmed to what played.** Gemini's transcript deltas ride on its audio
frames, and the audio arrives about a second ahead of playback, so at a cut the text received
covers more than the participant heard: in #86's barge-in run, 2.24 s of audio had arrived but only
about 1.2 s could have played. So the media session tells the execution how much of a cancelled
output had played by its playhead, and the execution keeps the text of that audio.

On Gemini that can only be best effort. #86's addendum logged every frame against word times. The
transcript arrives in deltas of 1 to 6 words, about one per second of audio, at fixed audio
positions rather than word boundaries, and a delta's words end a median 0.54 s after the audio that
carried it. Keeping every delta whose frame has played matches the heard words in 37 % of simulated
cuts, between 4 words short and 5 words long. Spreading each delta's words evenly over the audio up
to the next delta does better: the same words in 45 % of cuts, within 2 words in 95 %. The execution
does that, and the Record's `cut: true` text is then right to about two words, plus the playhead's
own drift. Phonic's `interrupted_response.text` is exactly the text of the audio streamed before the
cut, which its pacing in real time keeps close to what played (#87).

**An output's text is filed only once the output completes uncut.** The Record's `markCut`
(`worker/runtime-core/record/record.ts`) writes a cut output's text only when the entry's text is
still empty. If an execution filed the whole text early (`output_text_final`, recorded as
`agent_text`), a later cut would keep the full sentence the participant never heard. So WebSocket
executions hold the text back until the output ends uncut, and a cut output gets the trimmed text
through the cut instead.

### One execution per provider protocol

Keep separate executions: `realtime` (OpenAI over WebRTC, as now), `gemini-live`, `phonic` and
`cascade`. The last three share the media session and `ws-media-v1`, and every execution shares
#67's decoupled host. A generic speech-to-speech execution would bring back the capability layer
M1 deleted: the two providers differ in their farewells, cancellation, keepalive, session limit and
transcript events, so a shared layer would be mostly per-provider branches.

Three follow-ups line up with #67:

- **Stored Start reply:** `reply` in `worker/runtime-core/host/storedState.ts` is OpenAI's answer
  (`{ sdp, diagnostics }`). It becomes a union by profile: `realtime-v1` keeps `sdp`; `ws-media-v1`
  carries the formats the browser plays and sends. That moves `storedVersion` from 9 to 10, with a
  consequence to plan for. A Run stored at version 9 then has a Start its codec refuses
  ([invariant 5](../invariants.md)). At its next wake the host still hangs up its OpenAI call,
  since the call row keeps its own version, and announces the end. But the delivery target lives
  in the Start, so no terminal result and no `runtime.controller_completed` go out for it
  (`endUndecodable` in `worker/runtime-core/host/hostedRun.ts`). Decision: take a clean single-version
  bump to `storedVersion = 10` with no version-9 Start compatibility branch, matching v1 through v9.
  voiceflare runs locally with no live deployment, and EventPulse stays on M1.
- **#67's list grows by three files:** `worker/runtime-core/host/storedState.ts` (the reply above),
  `worker/runtime-core/host/hostDiagnostics.ts` (`realtime_execution` as a degradation source) and
  `worker/runtime-core/host/diagnosticCatalog.ts` (the catalog imports the Realtime diagnostics
  directly).
- **Language:** Start accepts `en` and `fr` today (`runtimeLanguageValues` in
  `worker/shared/contracts/runtimeStart.ts`). M2's plan already moves to Start accepting a language
  tag that each execution checks against its provider and voice. Each provider then takes its own
  form of it: for example `fr-FR` for Gemini's `languageCode`, `fr` for Phonic's
  `default_language`. (Done in [#108](https://github.com/meaningfool/voiceflare/issues/108): Start
  requires a language tag, and each execution checks its support.)

### Invariant 4 and a provider socket that is replaced

Invariant 4 is about the object: when it restarts, its memory is gone, and the Run always ends as
`runtime_failed`. A provider socket replaced while the object keeps running is not a restart.

#86 found Gemini's session resumption usable but not dependable. A new socket set up with the last
`sessionResumptionUpdate` handle carried on the conversation. But once a session closed after 515 s
and its handle no longer resumed it. The `goAway` warning never came in a 15-minute session with
steady input, so its lead time is unmeasured, and the `sessionResumption.transparent` option the
issue assumed does not exist. If socket swaps are built, the rule would be:

- **The resumption handle lives in memory only.** It is never written to storage nor put in the
  stored execution handle, so a restarted object has nothing to resume with and ends the Run as
  invariant 4 requires.
- **The swap happens inside the driver.** The inbox, the Lifecycle and the Record carry on. The
  driver reports the swap as a diagnostic, holds the input gate in `drop` until the new socket is
  ready, and bounds the swap with a `Wait` timer whose expiry is a provider failure, so a swap that
  never completes ends the Run.
- **A restart has nothing to hang up, but still needs the pending input.** A WebSocket provider's
  session ends when its socket closes, and the socket dies with the object, so these executions
  store no call. Their stored handle carries what Ending needs after a restart to report the
  participant's last answer truthfully: whether speech was buffered and not yet committed, and the
  commit still awaiting its transcript, as Realtime's handle does (`inputBuffered` and
  `awaitedCommit` in `worker/runtime-core/executions/realtime/handle.ts`; Cascade's had
  `heardCommit`). Identifiers for diagnostics go with them.

The first slice should support only interviews that fit on one socket, as #86 recommends: the
execution refuses at Start a Run whose `durationMs` plus `maximumClosingDurationMs` exceeds 10
minutes, since the closing runs on the same socket, and a `goAway` or an unexpected close ends the
Run as a provider failure. Socket swaps come later, if longer interviews need them.

## Framing benchmark

Base64 JSON (`cascade-media-v1`'s framing) compared with binary frames, on local `workerd`
(Miniflare 4) in a cloud container, on 2026-12-08. A front Worker forwards the WebSocket upgrade to
a Durable Object, as Lab forwards it to the Runtime. A Node client sends 16 kHz participant chunks.
For each chunk the object decodes it as `mediaSession.ts` does and sends back one agent chunk of the
same duration at 24 kHz, so both directions run at once. CPU is the whole `workerd` process's, read
from `/proc` (10 ms resolution); its idle CPU was nil.

At real time, 60 s of full-duplex audio:

| Chunk | Framing     | Bytes in / out per chunk | `workerd` CPU per audio second | Round trip p50 / p99 |
| ----- | ----------- | ------------------------ | ------------------------------ | -------------------- |
| 20 ms | base64 JSON | 979 / 1,369              | 14.3 ms                        | 0.58 / 1.74 ms       |
| 20 ms | binary      | 649 / 969                | 11.3 ms                        | 0.54 / 1.98 ms       |
| 40 ms | base64 JSON | 1,832 / 2,649            | 14.2 ms                        | 1.04 / 2.86 ms       |
| 40 ms | binary      | 1,289 / 1,929            | 11.3 ms                        | 1.02 / 2.51 ms       |

As fast as possible, 50,000 chunks:

| Chunk | Framing     | CPU per chunk, both directions |
| ----- | ----------- | ------------------------------ |
| 20 ms | base64 JSON | 66 µs                          |
| 20 ms | binary      | 18 µs                          |
| 40 ms | base64 JSON | 109 µs                         |
| 40 ms | binary      | 22 µs                          |

What this says:

- **At real time, any framing is cheap:** about 1.1 to 1.4 % of one core per call, and a round trip
  under 3 ms. The fixed cost of handling each message dominates, not the encoding.
- **Binary costs a quarter to a fifth of the CPU** per chunk once the encoding shows, and sends
  about 30 % fewer bytes: roughly 650 kbit/s rather than 940 kbit/s for both directions, which
  counts on a mobile connection.
- **The chunk size barely changes the CPU at real time,** but every 20 ms more in a capture chunk
  adds 20 ms before the provider hears the participant. Hence 20 ms frames from the browser.
- **The provider's side stays base64 JSON.** Both Gemini and Phonic take and give audio as base64
  inside JSON (#86, #87), so the object encodes each frame once toward the provider whatever the
  browser's framing. Binary on the browser's side saves the second encode and decode.

Limits: one local hop rather than Lab's binding to the Runtime, a container's CPU rather than
Cloudflare's edge, compatibility date `2025-01-01` rather than the repository's, and memory is not
compared, since neither framing keeps frames once forwarded.
Running the same under Alchemy's full `pnpm dev` stack is still to do; it adds Lab's hop but not a
different runtime.

## Provider findings

What the probes settled for this note.

| Point                           | Gemini 4 Live (#86)                                                                                                               | Phonic 1.1 (#87)                                                                                                                                                         |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Closed input gate               | `drop`: `NO_INTERRUPTION` already discards speech over the agent                                                                  | `silence`: zeros make no phantom turn                                                                                                                                    |
| Cancelling an output            | `clientContent` with `turnComplete: true` cuts it in about 25 ms; Stop closes the socket                                          | Nothing immediate in its default mode; quiet `finish` flags, then `say`; Stop closes the socket                                                                          |
| Text of a cut reply             | Arrives up to about 1 s ahead of playback, in clumps: spread over its audio and trimmed by the playhead, right to about two words | `interrupted_response.text` matches the audio streamed before the cut                                                                                                    |
| Speech spanning an output's end | Clipped: only the part after the end is transcribed and answered, gate or not                                                     | Not tested                                                                                                                                                               |
| Early end of turn               | A 1.5 s hesitation ended the turn in every prompt-test pass                                                                       | Not tested                                                                                                                                                               |
| Output pacing                   | About 1.1 s ahead of real time; `turnComplete` about 1.1 s after the last frame                                                   | Real time: one 20 ms chunk every 20 ms, silence included between turns, so the execution forwards only the audio between `assistant_started_speaking` and the turn's end |
| Connection limit                | Closes after about 2 minutes with no input; no `goAway` seen in 15 minutes; resumption works but once failed                      | Closes after `websocket_timeout_sec` (60 s) with no input; no call length limit seen                                                                                     |
| Audio on the wire               | Binary frames of JSON with base64 audio; `Blob` in workerd unless `binaryType = "arraybuffer"`                                    | JSON with base64 audio                                                                                                                                                   |

Still open: for Gemini, the `goAway` lead time under a steady 16 kHz stream, and whether tuning its
voice detection prevents early ends of turn; for Phonic, its concurrency limit, which the probe did
not reach.

### Gemini wire rules to carry into implementation

Captured from [#86](../research/gemini-4-live-ws-probe-2026-12-08.md) so the `gemini-live`
implementation does not rediscover them:

- **Upgrade and auth:** `fetch()` with `Upgrade: websocket` and `x-goog-api-key` in the header
  (never in the URL) on `v1beta` `BidiGenerateContent`.
- **Binary JSON frames:** set `ws.binaryType = "arraybuffer"` before `accept()`; otherwise workerd
  delivers `Blob`. Ignore empty `{}` heartbeat frames interleaved with audio.
- **Model alias:** `models/gemini-4-live` resolves to `"version": "3.1-flash-live-03-2026"` as of
  2026-12-08; log the resolved `version` from `GET /v1beta/models/gemini-4-live`.
- **Thinking and tools:** pin `thinkingLevel: "MINIMAL"` with `behavior: "BLOCKING"` on `finish`.
  `LOW` refuses `BLOCKING` at setup (`1007`) and fires premature `turnComplete` on filler speech.
- **Language pinning:** always set `generationConfig.speechConfig.languageCode` (such as `"fr-FR"`
  or `"en-US"`); omitting it defaults voices to `"en-US"` conditioning.
- **Mid-call tool removal and farewell:** wrap the empty list as
  `{"contextUpdate": {"tools": {"tools": []}}}` (`{"contextUpdate": {"tools": []}}` closes the
  socket with `1007`), then prompt the exact farewell with `clientContent` (`turnComplete: true`).
  A `clientContent` (`turnComplete: true`) during an active reply also cancels it in about 25 ms.
- **Transcripts and cuts:** `inputTranscription` arrives once per turn alongside `ACTIVITY_END`;
  `outputTranscription` arrives in clumps roughly once per second of audio, ahead of playback.
  Withhold `output_text_final` until an output finishes uncut, and on a cut spread each delta's
  words evenly over its audio span up to the playhead.
- **Clocks and usage:** behind a `drop` gate, `voiceActivity.audioOffset` counts only received
  audio, not elapsed call time. `usageMetadata` arrives once per turn with `turnComplete`, and
  `promptTokenCount` is that turn's context size rather than an additive counter.
- **VAD tuning:** default `realtimeInputConfig` ended the turn on every 1.5 s hesitation; tune and
  verify `automaticActivityDetection` (`END_SENSITIVITY_LOW` and `silenceDurationMs`) in the
  `gemini-live` slice, especially under `not_allowed`.
- **Paid tier for real interviews:** Google AI Studio's free tier may use input data; real
  participant calls must run on the paid tier.

## Decisions (locked 2026-12-09)

1. **M2 order and scope (`ws-media-v1` + `gemini-live` first).** Shape and build `ws-media-v1`
   together with `gemini-live` right after `#67` and `#81`, ahead of M2's Cascade voice, Realtime
   text, Cascade text, and turn-timing slices. Cascade voice then builds on the same `ws-media-v1`
   media layer. Include Gemini VAD tuning (`END_SENSITIVITY_LOW` and `silenceDurationMs`) as an
   explicit check in the `gemini-live` slice.
2. **Playback end.** Keep the object's `PlaybackEnd` estimate as the Lifecycle's only signal, with
   a 150 to 200 ms jitter cushion for opening the live `not_allowed` gate and browser
   `output.played` logged as a diagnostic only.
3. **Gemini's first slice.** Cap `durationMs` plus `maximumClosingDurationMs` below 10 minutes at
   Start, and end the Run as a provider failure on `goAway` or an unexpected close. Defer live
   socket swaps to a later slice if longer interviews need them.
4. **The `storedVersion` bump (9 to 10).** Take a clean single-version bump with no version-9 Start
   compatibility decoder.
5. **Phonic 1.1.** Keep parked until Enterprise zero-retention and EU residency are settled.
