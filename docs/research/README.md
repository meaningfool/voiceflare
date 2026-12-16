# Research

Dated research notes — voiceflare's own audits and notes carried over from
[EventPulse](https://github.com/meaningfool/eventpulse), where voiceflare's runtime was first
built. They are read-only history: each records what was found, compared or proposed on its date,
about the code of that time. They are not live specifications, and nobody keeps them up to date.
What holds now is in the code, in [the invariants](../invariants.md) and in
[the plans](../plans/).

The EventPulse files are copied verbatim. Their relative links point into EventPulse's tree (its
plans, other research and code) and may not resolve here; follow them in EventPulse at the revision
named under [Sources](#sources).

## Realtime SFU barge-in (2026-12-16)

- [cf-realtime-sfu-barge-in-probe-2026-12-16.md](cf-realtime-sfu-barge-in-probe-2026-12-16.md):
  blocker check for [#136](https://github.com/meaningfool/voiceflare/issues/136). Measures
  Cloudflare Realtime SFU Buffer Mode barge-in latency against invariant 8 and the 250 ms bar, with
  the `ws-media-v1` baseline on the same rig. Verdict: no blocker found, provided the adapter clocks
  its own feed to the SFU at 1x real time. Also covers instant Stop, the missing flush API,
  Strategy C's stale-audio leak, GA status and routing the SFU to a Durable Object.

## Operating model, benchmarks, audio limits, and DO SQLite (2026-12-16)

- [operating-model-benchmarks-2026-12-16.md](operating-model-benchmarks-2026-12-16.md): dated
  comparison of VoiceFlare against LiveKit Agents, Pipecat, and Cloudflare `agents/voice` (unit
  economics, burst elasticity, EU residency, text vs. audio eval behavior), Cloudflare Workers audio
  WASM and Workers AI capabilities (`Silero VAD v5`, `@cf/pipecat-ai/smart-turn-v2`), and a
  code-level plus `workerd` `cursor.rowsWritten` audit of DO SQLite writes, `diagnostic_log`,
  cleanup, and Cloudflare Workers Logs/Traces OTLP limits. Backs
  [operating-model-and-evals-direction.md](../plans/operating-model-and-evals-direction.md).

## WebSocket speech-to-speech providers (2026-12-08, 2026-12-10)

Wire probes under [#89](https://github.com/meaningfool/voiceflare/issues/89) and
[#114](https://github.com/meaningfool/voiceflare/issues/114), from Node and `workerd`. The
[`ws-media-v1` proposal](../plans/ws-media-v1.md) and
[M2 Gemini Live plan](../plans/m2-ws-media-gemini-live.md) draw on them.

- [gemini-4-live-late-tools-probe-2026-12-10.md](gemini-4-live-late-tools-probe-2026-12-10.md):
  follow-up probe of `models/gemini-4-live` for
  [#114](https://github.com/meaningfool/voiceflare/issues/114). Reproduces early `finish` calls
  during the opening, verifies adding tools mid-call with `contextUpdate`, documents the
  speech-before-opening stall and `toolConfig` `1007` refusals, and records farewell transcript
  variance.
- [gemini-4-live-ws-probe-2026-12-08.md](gemini-4-live-ws-probe-2026-12-08.md): Google's
  `gemini-4-live` `BidiGenerateContent` WebSocket, for
  [#86](https://github.com/meaningfool/voiceflare/issues/86). Sanitized traces and go/no-go answers
  on frame decoding, thinking level, the `finish` tool, verbatim farewells, interruption,
  transcript order and the connection lifetime.
- [phonic-1-1-websocket-probe-2026-12-08.md](phonic-1-1-websocket-probe-2026-12-08.md): Phonic's
  `phonic-1.1` WebSocket, for [#87](https://github.com/meaningfool/voiceflare/issues/87). Sanitized
  traces and go/no-go verdicts on verbatim `say`, silence gating, interruption reporting,
  cancellation and limits.

## Testing strategy (2026-12-07)

- [testing-strategy-audit-2026-12-07.md](testing-strategy-audit-2026-12-07.md): baseline audit of
  voiceflare's test suite and guardrails on `main` at `03e6382` (post-PR #28 and PR #29), ahead of
  Milestone 2. Records the five systemic failure classes observed, tool prioritization, and the
  three-phase execution roadmap under [#30](https://github.com/meaningfool/voiceflare/issues/30).

## Structuring conversation logic (2026-12-01)

- [conversation-logic-structures-2026-12-01.md](conversation-logic-structures-2026-12-01.md): the
  synthesis of the five notes below. How conversation logic settles between graphs and code, and
  the decisions that come before a runtime-led design.
- [conversation-logic-dialogue-management-2026-12-01.md](conversation-logic-dialogue-management-2026-12-01.md):
  classic and LLM-era dialogue managers, from VoiceXML and GUS to Rasa and LLM agent frameworks.
- [conversation-logic-general-engineering-2026-12-01.md](conversation-logic-general-engineering-2026-12-01.md):
  general approaches to stateful, event-driven control logic: state machines and statecharts,
  behavior trees, reducers and event sourcing, durable workflows, rule engines, atoms.
- [conversation-logic-tardigrade-atoms-2026-12-01.md](conversation-logic-tardigrade-atoms-2026-12-01.md):
  Tardigrade's atoms, and its author's argument about state machines versus atoms.
- [conversation-logic-voice-frameworks-2026-12-01.md](conversation-logic-voice-frameworks-2026-12-01.md):
  how Pipecat and Pipecat Flows, LiveKit Agents and hosted voice builders structure conversation
  logic.
- [conversation-state-anti-patterns-2026-12-01.md](conversation-state-anti-patterns-2026-12-01.md):
  state-related bugs and anti-patterns in voice-agent, dialogue and workflow frameworks.

## The runtime's design

- [interview-runtime-next-version-research-2026-11-23.md](interview-runtime-next-version-research-2026-11-23.md)
  (2026-11-23): the evidence behind the runtime's next version: what a Realtime reply can be asked
  to do, a reply that both speaks and moves, working while the participant speaks, tools as
  signals, and Realtime's limits.
- [where-the-flow-lives-2026-11-04.md](where-the-flow-lives-2026-11-04.md) (2026-11-04): Pipecat's
  frames and Flows compared with the runtime of the time, durability, and the design options that
  led to the runtime target design. M1 retired that design; it stays readable in
  [`docs/plans/` at the `alchemy-cutover-baseline` tag](https://github.com/meaningfool/voiceflare/tree/alchemy-cutover-baseline/docs/plans).
- [voice-agent-hard-parts.html](voice-agent-hard-parts.html) (2026-10-02): a visual explainer, to
  open in a browser, of why voice agents are hard to build, from the two connections to
  interruption, decisions and surviving a crash.

## Effect

- [effect-patterns.md](effect-patterns.md) (2026-10-06): Effect patterns found in other codebases,
  indexed by the problem each solves.

## Sources

- `cf-realtime-sfu-barge-in-probe-2026-12-16.md` was written in voiceflare for
  [#136](https://github.com/meaningfool/voiceflare/issues/136). It draws on three runs of a probe on
  GitHub-hosted runners against `main` at `c3402cc`, and on Cloudflare's docs read the same day. The
  probe stays out of `main`, on branch `claude/inspiring-noether-1x68q6-136-probe` at `12a4ae5`.
- `operating-model-benchmarks-2026-12-16.md` was compiled on 2026-12-15 and 2026-12-16 from vendor
  documentation, live web checks, code inspection of `main` at `0aad2dc` (pre-PR `#123` and
  `#124`), and a scratch `workerd` (1.20260730) `cursor.rowsWritten` probe run outside the
  repository.
- `gemini-4-live-late-tools-probe-2026-12-10.md` was written in voiceflare for
  [#114](https://github.com/meaningfool/voiceflare/issues/114) from a standalone Node 24 probe run
  against `main` at `3b05dc0`; the temporary probe script was deleted after the runs.
- `gemini-4-live-ws-probe-2026-12-08.md` and `phonic-1-1-websocket-probe-2026-12-08.md` were
  written in voiceflare for [#86](https://github.com/meaningfool/voiceflare/issues/86) and
  [#87](https://github.com/meaningfool/voiceflare/issues/87) from standalone probes run against
  `main` at `f8ae708`. They describe Google's and Phonic's services on that date, not voiceflare's
  code. The probe scripts stay out of `main`, at commit `9a1154c`.
- `testing-strategy-audit-2026-12-07.md` was written in voiceflare for
  [#32](https://github.com/meaningfool/voiceflare/issues/32) against `main` at `03e6382`.
- The five `conversation-logic-*` notes and `conversation-state-anti-patterns-2026-12-01.md` come
  from EventPulse pull request [#1372](https://github.com/meaningfool/eventpulse/pull/1372), branch
  `claude/beautiful-lovelace-wj9unc` at
  [`7d8dc28`](https://github.com/meaningfool/eventpulse/tree/7d8dc283ad146cceadb2a742775019c82c524045).
  Their links to `../plans/interview-runtime-next-version.md` point to that branch's plan.
- The other four come from EventPulse `main` at
  [`6b2b01a`](https://github.com/meaningfool/eventpulse/tree/6b2b01a439ae3f0422e75d8d92630749e7e2c3de).
- `voice-agent-hard-parts.html` is dated by the page itself. `effect-patterns.md` has no date of its
  own; it is dated by the EventPulse commit that added it.
