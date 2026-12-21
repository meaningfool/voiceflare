# Runtime-led direction (after M2)

> **Status: reconciled into [v1-and-next-roadmap.md](v1-and-next-roadmap.md) on 2026-12-16.**
> Minimal v1 scope is ticketed in [#132](https://github.com/meaningfool/voiceflare/issues/132)
> under [#134](https://github.com/meaningfool/voiceflare/issues/134), and post-v1 increments remain
> unshaped until v1 lands. This note preserves the original broad bets and three-layer decision
> framing from after [M2](m1-m2-provider-led-core.md). Revisit and challenge every concept below as
> `#132` and the Next increments are shaped.

The research behind it is in [`docs/research/`](../research/README.md), mainly the
[synthesis on structuring conversation logic](../research/conversation-logic-structures-2026-12-01.md).

## Broad bets we currently believe in

- **Two modes chosen once per Run:** provider-led (M1/M2) and runtime-led (after M2). No mixing
  modes mid-conversation.
- **Decide, then speak** in runtime-led mode: no reply starts unless the runtime asks, and no
  words written before or beside a decision reach the participant.
- **Cascade is the natural home for runtime-led.** OpenAI Realtime owns the conversation loop and
  memory on OpenAI's server, so runtime-led on Realtime fights its design and stays out of scope
  (or unverified bottom priority).
- **Single-step nodes only.** Drop multi-step nodes (`Flow -> Node -> Step`) to avoid a nested
  state machine. Revisit output chaining (for example acknowledgement + exact sentence) only if a
  concrete need requires it.
- **Plain TypeScript interpreter, no `@typeonce/effect-machine`.** Keep the core dependency-free
  beyond `effect`; write bounded exploration tests as a small test helper when needed.

## Decision-model layering (from 2026 framework research)

Keep three distinct jobs separate rather than stuffing all of them into one synchronous LLM call:

1. **Turn-end detection (driver / execution layer):** Decides when a silence commits a turn
   (provider endpointing or acoustic turn-completion model), so mid-thought pauses stay inside one
   turn instead of bouncing through the dialogue manager.
2. **Decision step (after turn commit, before speaking):** Calls typed observers (fast
   classifiers, deterministic functions, or the execution's LLM) on the committed turn, runs pure
   rules, then starts the speaking call.
3. **Parallel / async enrichers (side loop):** Acoustic tone readers or slower background tasks
   write into shared data without moving the conversation.

Starting rule for **barge-in while deciding**: if the participant speaks again while a decision
call is in flight, cancel or discard that decision, append the new speech to the pending turn
buffer, and re-run the decision once the new pause commits.

## Open concepts to challenge and shape after M2

None of the following are settled yet:

- **What a node actually is** (its exact shape, data lifetime, and how designs author flows).
- **Observations, rules, and decision failure handling** (what happens when a decision model
  returns invalid output, plain text, or times out, and real measured latency on Cascade voice).
- **Repairs** (stop, repeat, clarify, skip, silence nudges) as overridable defaults rather than
  rigid non-replaceable engine rules.
- **Side loop and background tasks** (when reintroduced, reference the pre-M1 ~180-line
  `TaskBook` + `admitResult` + bounded `Effect.forkDetach` pattern in git history).
- **Tools that return data** (parameters, receipts, and behavior across both modes).
- **Context management** for long Cascade runs and **Record extensions** for structured
  outcomes/collected data.
- **Text simulation on Cascade (`text-v1`)** for evaluating multi-node flows and decision models
  without STT or TTS (deferred from M2; OpenAI Realtime and Gemini Live stay voice-only).
