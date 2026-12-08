# WebSocket speech-to-speech probes (2026-12-08)

The standalone scripts behind
[gemini-4-live-ws-probe-2026-12-08.md](../gemini-4-live-ws-probe-2026-12-08.md) and
[phonic-1-1-ws-probe-2026-12-08.md](../phonic-1-1-ws-probe-2026-12-08.md). They are kept so the
traces can be reproduced. Like the notes, they are a dated snapshot: not Runtime code, not
maintained, and not part of the build or the checks.

They spend real money and send audio to Google and Phonic. Run them only with the maintainer's
agreement, with generated test speech only, never interview audio.

## Running

Node 22 or later. In a scratch directory outside the repository, install `miniflare@4` (for the
workerd scripts), then:

```sh
export GEMINI_API_KEY=... PHONIC_API_KEY=...   # never commit, never print
export PROBE_OUT=/some/scratch/dir             # traces, WAVs and the audio ledger land here
# Behind an HTTPS proxy, Node's built-in WebSocket needs NODE_USE_ENV_PROXY=1.

node tts.mjs en_q "Hi, I think the onboarding was a bit confusing, but the support team was great."
# ... the other sentences: en_done, en_barge, fr_q, fr_done (texts in the notes)

node gemini.mjs setups                 # setup-only checks, no audio
node gemini.mjs interview lang=en thinking=MINIMAL behavior=BLOCKING
node gemini.mjs barge handling=NO_INTERRUPTION
node gemini.mjs cancel
node gemini.mjs lifetime keepaliveMs=1000   # about 17 minutes
node workerd-gemini.mjs

node phonic.mjs configs
node phonic.mjs wire kind=valid        # or kind=sayInput|instructions|replyInterruptible|unmute
node phonic.mjs gate
node phonic.mjs interview lang=fr
node workerd-phonic.mjs
```

`lib.mjs` holds the shared session: a 20 or 40 ms microphone pump in real time, a trace with audio
and secrets stripped, a ledger of audio seconds and call time per provider, and the agent's audio
saved as WAV. `condense_gemini.py` and `condense_phonic.py` fold a saved trace into the text form
used in the notes.
