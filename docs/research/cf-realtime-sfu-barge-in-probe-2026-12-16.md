# Cloudflare Realtime SFU Buffer Mode barge-in: blocker check

Date: 2026-12-16. Status: read-only research snapshot for
[#136](https://github.com/meaningfool/voiceflare/issues/136) (parent
[#135](https://github.com/meaningfool/voiceflare/issues/135)). It records what Cloudflare's Realtime
SFU and its WebSocket adapter did on this date. The numbers come from three runs of a throwaway
probe on GitHub-hosted runners. It is not a specification and will not be kept up to date.

## Verdict

**No blocker found**, provided the `cf-realtime-sfu` adapter clocks its own feed to the SFU.

Strategy A was measured with a clocked adapter. The adapter sends the SFU exactly one 20 ms frame
per 20 ms of wall clock: agent audio when it holds some, silence otherwise. It empties its own short
queue on `output.cancelled`. Measured this way, the p95 tail heard after `output.cancelled` left
the Durable Object was **159 ms and 147 ms** over 25 cancels in each of two runs. Both are under
the **250 ms** bar. The `ws-media-v1` baseline on the same rig was 54 ms and 71 ms at p95.

Instant Stop holds: muting the remote track silences playback about 55 ms later, whatever the SFU
still holds.

The bar is not met two ways, and the clocked adapter's result has one condition:

- **An adapter that does not clock its feed misses the bar.**
  - **Stopping packets between outputs:** p95 325 ms to 1,079 ms.
  - **A timer that adds silence when no output plays:** p95 887 ms to 1,324 ms, growing with every
    cancel.
  - **Why:** Buffer Mode has no flush. Audio fed faster than real time piles up in the SFU and
    stays there. Gaps in the feed inflate the browser's jitter buffer.
- **Strategy C, muting on `output.cancelled`, fails the drain condition on its own.**
  - Unmuting on the next `output.started` lets the cancelled reply's stale audio into the start of
    the next one. With a 250 ms gap, p95 88 ms to 139 ms leaked, up to 197 ms. With the clocked feed
    and no gap, the median leak was 112 ms to 129 ms.
  - Strategy A does not need it.
- **The jitter buffer must stay small.** Once something has inflated the browser's jitter buffer,
  the clocked adapter inherits its delay.
  - The third run's clocked series came last, after the unclocked feeds had pushed the buffer to
    about 475 ms. It started at a 650 ms tail and took about a minute to fall to 173 ms, so its
    p95 was 657 ms.
  - A clocked adapter never makes those gaps itself. Network jitter on the browser's leg could
    still inflate the buffer, which this rig did not test.

| Requirement (#136)                         | Result                                                                                                |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| Instant Stop under invariant 8             | **Holds.** Remote track muted to silence: p50 55 ms, p95 57 ms to 61 ms (5 per run, 3 runs).          |
| Strategy A, adapter stops sending          | **Passes when clocked.** p95 159 ms and 147 ms. Unclocked feeds fail (see below).                     |
| Strategy B, SFU-side flush                 | **No flush API** (docs, below). Not testable.                                                         |
| Strategy C, browser mutes the remote track | **Fails the drain condition.** Stale audio reaches the next reply, even when it starts 250 ms later.  |
| `ws-media-v1` baseline, same rig           | p95 80 ms, 54 ms and 71 ms over three runs.                                                           |
| GA status                                  | Generally available since 2026-09-30.                                                                 |
| Durable Object routing                     | Works: the SFU dialed a front Worker route that forwards the upgrade to the object. Token in the URL. |
| Resampling                                 | Out of the verdict, as #136 asks. The probe used linear 24 kHz mono to 48 kHz stereo.                 |

## Setup and method

### Where it ran

WebRTC needs outbound UDP, so the probe ran on GitHub-hosted `ubuntu-latest` runners, from a
push-triggered workflow on a branch that never merges. A STUN binding to `stun.cloudflare.com:3478`
was answered on every run.

### Topology

- **The agent.** One probe Durable Object plays the agent under `wrangler dev` on the runner.
  Nothing was deployed.
- **The public endpoint.** The SFU must dial a public `wss://` URL. The maintainer's named
  Cloudflare Tunnel provided it: its connector ran on the runner, and its published hostname
  pointed at `wrangler dev`.
  - An earlier attempt with a cloudflared quick tunnel failed: its hostname never resolved from the
    runners.
- **The receiver.** Playwright's Chromium 153 on the same runner, so the object's clock and the
  page's clock are the same machine's. The clock offset was under 1.2 ms.

### The agent's audio

- **Pacing.** The audio goes through voiceflare's real media session
  (`worker/media/mediaSession.ts` at `c3402cc`). That paces it at 1x real time in 20 ms frames with
  the 60 ms cushion, and clears its queue on `cancelOutput`.
- **The tone.** Each output is a synthetic 24 kHz tone, 700 Hz and 1,300 Hz in turn, lasting
  2.5 s. There was no AI provider and no provider key.
- **Two transports:**
  - **`ws-media-v1`:** the page's media WebSocket through the tunnel. The page plays frames as the
    Lab does and stops them on `output.cancelled`.
  - **`cf-realtime-sfu` stand-in:** an SFU WebSocket ingest adapter (`location: "local"`, so Buffer
    Mode, `inputCodec: "pcm"`) dials the object's `/ingest` route through the tunnel.
    - The object resamples each frame to 48 kHz stereo PCM16 and wraps it in the adapter's
      `Packet`.
    - The page subscribes to the adapter's track in an SFU session over WebRTC.
    - `output.*` controls reach the page out of band, over a separate `/control` WebSocket.

### How the tail is measured

- **Taps.** An `AudioWorklet` runs a Goertzel detector over 10 ms windows at each tone's frequency
  on two taps:
  - `player`: what the participant hears;
  - `raw`: on WebRTC, a never-muted clone of the remote track, which shows the stale queue.
- **The tail.** The time from the object's `Date.now()` just after `output.cancelled` leaves it to
  the cancelled tone's last crossing above -20 dB on the `player` tap. Crossings are stamped with
  the output timestamp of the audio context, so the tail includes the browser's output latency.
- **The rig's floor.** A loopback rehearsal of `ws-media-v1`, with no tunnel, measured a tail of
  about 42 ms.
- **Sample size.** Each series is 25 cancels at a random 400 ms to 900 ms into the output.

### Feeds into the SFU (`feed`)

- **`stop`:** each frame as the media session sends it, and nothing between outputs.
- **`silence`:** the same, plus a 20 ms zero frame on a 20 ms timer whenever no output has sent
  for 30 ms.
- **`clocked`:** the adapter owns the clock.
  - It sends one frame per 20 ms of wall clock, catching up after a late timer.
  - The media session's frames wait in the adapter's own queue, so the 60 ms cushion stays in the
    object, where `output.cancelled` drops it.
  - The SFU only ever receives exactly 1x real time.

### Series

- **`pause` mode (Strategy A):** cancel, then wait 1.5 s before the next output.
- **`chain` mode (Strategy C):** the object starts the next output 0 ms or 250 ms after the cancel.
  The page mutes the `player` clone (`enabled = false`) on `output.cancelled` and unmutes it on the
  next `output.started`.

### Probe code and runs

The probe lives on branch `claude/inspiring-noether-1x68q6-136-probe`, under `probe/sfu-barge-in/`
and `.github/workflows/sfu-probe.yml`. It never merges.

| Run                                                                                   | Probe commit | Series                                                 |
| ------------------------------------------------------------------------------------- | ------------ | ------------------------------------------------------ |
| 1 ([49874318048](https://github.com/meaningfool/voiceflare/actions/runs/49874318048)) | `ec1bb6e`    | Baseline, `stop`, `silence`, C gap 0, C gap 250        |
| 2 ([49876753294](https://github.com/meaningfool/voiceflare/actions/runs/49876753294)) | `6145f7c`    | Baseline, `clocked` A and C first, then run 1's series |
| 3 ([49878956475](https://github.com/meaningfool/voiceflare/actions/runs/49878956475)) | `12a4ae5`    | As run 2, plus `clocked` A again at the end            |

Every printed line and the results file were sanitized. They hold no token, App ID, tunnel
hostname, tunnel or connector ID, SFU session or adapter ID, SDP or IP address.

## Results

All times are in milliseconds. "Tail" is the heard tail at -20 dB; the -30 dB tails differ by a
few milliseconds except where noted.

### Baseline: `ws-media-v1`

| Run | p50 | p95 | Max | First audio p50 |
| --- | --- | --- | --- | --------------- |
| 1   | 76  | 80  | 80  | 134             |
| 2   | 49  | 54  | 54  | 109             |
| 3   | 67  | 71  | 71  | 126             |

The baseline travels through the tunnel twice: from the object to Cloudflare's edge and back to the
runner. So it is pessimistic too.

### Strategy A: the adapter stops sending

| Feed                | Run | Tail p50 | Tail p95 | Max   | Receiver jitter buffer (mean delay) | RTP packets in a 900 ms gap |
| ------------------- | --- | -------- | -------- | ----- | ----------------------------------- | --------------------------- |
| `clocked`           | 2   | 144      | **159**  | 161   | 25                                  | 23                          |
| `clocked`           | 3   | 132      | **147**  | 147   | 33                                  | 23                          |
| `clocked`, run last | 3   | 645      | 657      | 658   | 475                                 | 22 to 23                    |
| `stop`              | 1   | 915      | 1,079    | 1,079 | 769 (target 1,540)                  | 0                           |
| `stop`              | 2   | 310      | 326      | 330   | 11                                  | 0                           |
| `stop`              | 3   | 309      | 325      | 326   | 18                                  | 0                           |
| `silence`           | 1   | 1,041    | 1,324    | 1,324 | 1,214 (18 of 25 still on at 1.5 s)  | 23                          |
| `silence`           | 2   | 588      | 894      | 934   | 20                                  | 23                          |
| `silence`           | 3   | 535      | 887      | 903   | 21                                  | 22 to 23                    |

#### Clocked

The tail is steady: no cancel left more than 161 ms in either clean run. It is about 75 ms to
105 ms above the baseline: the SFU hop, Opus, and a 25 ms to 33 ms jitter buffer.

The SFU sent about 23 RTP packets per 900 ms, about 40 ms of audio per packet, for both the clocked
and the `silence` feeds. So run 1's `silence` numbers did not come from too few frames, which was
a hypothesis recorded in commit `6145f7c`.

#### Stop

With no packets between outputs, the SFU sends nothing in the gaps. The browser's jitter buffer
then behaves differently depending on what came before:

- **Run 1:** `stop` came first, and the jitter buffer's target rose to about 1.5 s.
- **Runs 2 and 3:** `stop` came after the clocked feed, and the buffer stayed small. The tail was
  still 220 ms to 330 ms, in two clusters about 80 ms apart, so the SFU held 150 ms to 250 ms more
  audio by the cancel than its 80 ms first-audio latency implies.
  - The probe did not isolate why.
  - That audio then plays out with nothing to stop it.

#### Silence filler

The tail grows by about 30 ms per cancel, from 160 ms to 930 ms over 25 cancels. Each output's
cushion burst puts the feed briefly ahead of real time. Buffer Mode keeps the excess, and a
continuous feed never drains it.

#### Clocked, run last

The third run's last clocked series is the same feed as its first. It ran after the chain series
had pushed the browser's jitter buffer target to about 480 ms.

- Its tails stayed at about 650 ms for the first dozen cancels, then fell steadily to 173 ms by the
  25th, about 60 s later.
- The excess is in the receiver (a mean jitter-buffer delay of 475 ms), not in the SFU.

### Strategy C: the browser mutes the remote track

| Feed      | Gap to next output | Run | Mute after cancel p50 | Tail p95 | Stale queue depth p50 / p95 | Stale audio heard after the unmute, p50 / p95 / max |
| --------- | ------------------ | --- | --------------------- | -------- | --------------------------- | --------------------------------------------------- |
| `stop`    | 0                  | 1   | 38                    | 1,584    | 902 / 1,584                 | 934 / 1,546 / 1,604                                 |
| `stop`    | 0                  | 2   | 10                    | 1,624    | 1,045 / 1,624               | 1,065 / 1,613 / 1,674                               |
| `stop`    | 0                  | 3   | 30                    | 1,589    | 926 / 1,589                 | 907 / 1,559 / 1,627                                 |
| `stop`    | 250                | 1   | 35                    | 478      | 334 / 478                   | 0 / 139 / 197                                       |
| `stop`    | 250                | 2   | 8                     | 456      | 335 / 456                   | 21 / 115 / 139                                      |
| `stop`    | 250                | 3   | 27                    | 423      | 337 / 423                   | 5 / 88 / 107                                        |
| `clocked` | 0                  | 2   | 10                    | 151      | 139 / 151                   | 129 / 141 / 142                                     |
| `clocked` | 0                  | 3   | 30                    | 147      | 143 / 147                   | 112 / 117 / 119                                     |

- **Muting works.** Where the next output started after the stale queue had drained, the heard tail
  was 62 ms to 96 ms. That is the out-of-band `output.cancelled` (8 ms to 38 ms after the cancel)
  plus the track mute.
- **The stale queue does not drain before the next reply.** In buffer mode the next output's audio
  queues behind the cancelled one's: on the `raw` tap it starts the moment the stale audio ends.
  So unmuting on the next `output.started` replays the stale audio into the participant's ear:
  - **`stop` feed, no gap:** the queue grows by about 65 ms per back-to-back cancel, the cushion
    again, to 1.6 s.
  - **`stop` feed, 250 ms gap:** p95 88 ms to 139 ms leaks, up to 197 ms.
  - **Clocked feed:** the queue is the fixed pipeline, about 140 ms, which still leaks into a reply
    that starts at once.
- **What C would need.** It would have to hold the mute until the stale audio has played out. With
  no in-band marker in `Packet`, the page cannot see where the stale audio ends.

### The Stop check

The page set `enabled = false` on the `player` clone 500 ms into an output while the SFU kept
sending; the `raw` tap kept hearing it.

- The player was silent p50 55 ms later, with a p95 of 61 ms, 61 ms and 57 ms in the three runs
  and none unfinished.
- About 40 ms of that is the rig's own output latency and detection window.
- Stop does not depend on the SFU's queue.

### The extra hop

The object sat on the runner behind the tunnel, not next to the SFU as in production, so the
measured tails are somewhat pessimistic.

- **The tunnel.** WebSocket round trips from the page to the object through the tunnel took p50
  19.6 ms, 18.0 ms and 44.2 ms in the three runs, against 0.4 ms over loopback. That covers four
  traversals between the runner and Cloudflare's edge.
- **The extra leg.** The SFU path adds one traversal over production, from the object to the edge:
  about 5 ms to 11 ms here. The distance from that edge to the SFU is unknown.
- **The browser's leg.** WebRTC round trips from the runner to the SFU were 62 ms, 38 ms and 25 ms.
  That leg exists in production too.

## Docs check (Strategy B, GA, routing)

These were read from Cloudflare's pages on 2026-12-16. The WebSocket adapter page and the SFU API
page were last modified on 2026-12-09.

- **No flush API (Strategy B).**
  - The adapter has two endpoints: `POST /apps/{appId}/adapters/websocket/new` and
    `.../adapters/websocket/close`.
  - Its only message is `Packet { uint32 sequenceNumber = 1; uint32 timestamp = 2; bytes payload = 5; }`.
    Ingest uses only `payload`, and no control, flush or marker message exists.
  - "The API selects the mode from `location`; a `mode` field does not change it": `local` is
    ingest in buffer mode, `remote` is egress in stream mode.
  - The session's `tracks/close` with `force: true` stops a track's media flow without an SDP
    exchange. The docs do not say it discards packets already buffered. Closing the adapter would
    tear down the publication, and ingest adapters do not reconnect, so it is no per-cancel flush.
- **GA.** The changelog entry of 2026-09-30, "Realtime SFU WebSocket adapter is generally
  available", follows the open beta of 2025-08-29. The adapter page says "The WebSocket adapter is
  generally available."
- **Durable Object routing.**
  - **What the docs say:**
    - The SFU dials a publicly reachable `wss://` endpoint itself.
    - It sends no custom headers and follows no redirects, so a scoped token in the URL
      authenticates it.
    - An egress adapter retries the same endpoint for up to 15 s; an ingest adapter does not
      reconnect and has to be recreated.
  - **What the probe showed:** on all three runs the SFU dialed a front Worker route
    (`/run/<id>/ingest?k=<token>`). The route checked the token and forwarded the upgrade to the
    Durable Object with `stub.fetch(request)`, and the object accepted it. The docs show no Worker
    or Durable Object setup of their own; the changelog names "a Durable Object" as a valid
    receiver.

## What this means for a `cf-realtime-sfu` adapter

These are findings for whoever builds the adapter, not decisions.

- **The adapter owns a 1x clock.**
  - It sends one 20 ms frame per 20 ms from the moment it connects, with silence between outputs.
  - It keeps the media session's cushion in its own queue and drops that queue on
    `output.cancelled`.
  - Anything fed faster than real time stays in the SFU for the rest of the call, and gaps in the
    feed inflate the browser's jitter buffer.
- **Stop stays a local mute.** Invariant 8's instant Stop needs nothing from the SFU.
- **Barge-in under `allowed` is Strategy A.** Expect about 75 ms to 105 ms more than
  `ws-media-v1`. A browser mute on `output.cancelled` can shorten what is heard only if the page
  also knows when to unmute without replaying stale audio, which the adapter's wire does not tell
  it.
- **What this probe did not test:**
  - the jitter buffer's recovery under real network jitter or loss on the browser's leg;
  - calls longer than a few minutes;
  - an ingest adapter dropping mid-call.

## Sources

- **Probe runs:** the three GitHub Actions runs above, on 2026-12-16. They ran `main` at `c3402cc`
  with the probe branch's commits on top, the last being
  [`12a4ae5`](https://github.com/meaningfool/voiceflare/commit/12a4ae5bfc7a5dc0197bcc053c2fc0bc8e89834e).
- **Cloudflare docs:**
  - [WebSocket adapter](https://developers.cloudflare.com/realtime/sfu/media-transport-adapters/websocket-adapter/);
  - [Media transport adapters](https://developers.cloudflare.com/realtime/sfu/media-transport-adapters/);
  - [SFU API](https://developers.cloudflare.com/realtime/sfu/https-api/);
  - [Realtime changelog](https://developers.cloudflare.com/realtime/changelog/).
