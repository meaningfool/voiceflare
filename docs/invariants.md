# Runtime invariants

These nine rules hold for every Run, on every execution. Breaking one causes race conditions,
state corruption, ghost calls or lost results, so a change that would break one is a redesign, not
a fix. Everything else, from exact timeout values to the list of end reasons, is a
[changeable default](#changeable-defaults) kept in code and configuration.

The runtime core is `worker/interview/` today; M1 gives it a neutral name (see the
[plan](plans/m1-m2-provider-led-core.md)). Its I/O edges are `host/` and the execution drivers.

1. **Single ordered pass per event.** Every event enters one ordered inbox and runs one synchronous
   pass (`Translate -> Design -> Lifecycle -> Carry out -> Record`) before the next event begins.
   _Why:_ prevents concurrent turns, timers, and provider callbacks from interleaving and
   corrupting state.
2. **Pure core; I/O only at the edges.** Everything inside the runtime core is pure (no clocks,
   random sources, I/O globals, or module-level mutable state). Only `host/` and execution drivers
   perform I/O. _Why:_ guarantees deterministic replay and fast unit tests without audio. Enforced
   by oxlint.
3. **Durable write commits before commands go out; failed writes latch.** Commands leave only
   after the pass's atomic storage write commits. If a write fails, no commands go out and the
   Durable Object resets so the next wake ends the Run from the last stored state. _Why:_ prevents
   sending audio or provider actions for state that failed to save.
4. **A restart always ends the Run and never resumes.** Conversation state lives in memory; only
   Lifecycle, an opaque execution handle, and Record are stored. A restart while live or closing is
   handled before overdue timers and always ends the Run as `runtime_failed`, hanging up the
   provider call via the stored handle. _Why:_ prevents ghost calls, broken mid-flight restores
   across deploys, and runaway provider billing.
5. **Stored state is versioned and strictly decoded.** Every stored row carries a schema version
   decoded strictly with Effect Schema. An undecodable row ends the Run loudly as `runtime_failed`
   rather than resetting or guessing. _Why:_ prevents silent state corruption across deploys.
6. **Lifecycle owns phases, deadlines, and termination.** Conversation logic can only propose
   `close` or `fail`. Only Lifecycle changes phase, enforces every hard timeout (connect,
   audio-ready, presence grace, time limit, closing cap, Ending cutoff, provider command wait), and
   fails the Run cleanly if custom code throws. _Why:_ guarantees every Run terminates with one
   truthful outcome even if a browser vanishes, a provider hangs, or custom code faults.
7. **One durable clock.** All Run deadlines live in one durable timer table backed by a single
   Durable Object alarm and return as typed inbox events. Never use `Effect.sleep` for Run state.
   _Why:_ deadlines survive Durable Object eviction/restarts and stay deterministic under
   `TestClock`.
8. **The runtime enforces interruption and instant Stop.** Browser microphone muting is treated as
   noise reduction only (leaks are assumed). The runtime enforces `allowed` vs. `not_allowed` on
   every execution, keeps OpenAI's `interrupt_response` off, and Stop silences playback locally in
   the browser immediately. _Why:_ prevents leaked audio from triggering phantom turns or
   unintended cuts, while keeping Stop instantaneous.
9. **Append-only Record, commit-ordered transcript, retried frozen delivery.** Record writes append
   incrementally rather than rewriting the whole history, participant words file by commit order
   rather than transcript arrival order, and the frozen terminal result retries delivery on a
   durable timer until its cutoff. _Why:_ keeps Durable Object write latency flat over long calls,
   keeps transcripts in order, and prevents silently dropped results.

## Known gaps

- **Invariant 8 does not hold on Realtime yet:
  [#10](https://github.com/meaningfool/voiceflare/issues/10).** In a `not_allowed` Run, speech
  that reaches OpenAI while the interviewer speaks makes OpenAI clear the interviewer's audio,
  although `interrupt_response` is off, and the Record does not mark the reply cut. Until M1 fixes
  it, the Lab page's microphone switch-off is the only protection. The live voice suite keeps a
  known-gap test for it (see [verification](operations/verification.md#the-known-gap)).

## Changeable defaults

These are code and configuration, not invariants. Keep them in code and revisit them freely when
needed:

- Closing never cuts words in flight, 2 s post-playout margin, 45 s default closing cap, and the
  current deadline values (30 s connect, 15 s audio ready, 15 s presence grace, 10 s Ending cutoff,
  5 s Realtime ack wait, 30 s delivery retry window).
- The five end reasons (`agent_requested_end`, `timebox_reached`, `participant_stopped`,
  `participant_disconnected`, `runtime_failed`).
- Keeping internal runtime warnings in diagnostics rather than the delivered application result.
- Exact-sentence closing mechanics and fixed tool-call outputs (until data-returning tools are
  shaped).

Most of the values live in `worker/interview/lifecycle/lifecycle.ts` and
`worker/shared/contracts/interviewLifecyclePolicy.ts`, and the end reasons in
`worker/shared/runtimeControllerCallback.ts`.
