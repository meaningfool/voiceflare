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

## WebSocket speech-to-speech providers (2026-12-08)

- [gemini-4-live-ws-probe-2026-12-08.md](gemini-4-live-ws-probe-2026-12-08.md): wire probe of
  Google's `gemini-4-live` `BidiGenerateContent` WebSocket from workerd and Node, for
  [#86](https://github.com/meaningfool/voiceflare/issues/86) under
  [#89](https://github.com/meaningfool/voiceflare/issues/89). Sanitized traces and go/no-go answers
  on frame decoding, thinking level, the `finish` tool, verbatim farewells, interruption,
  transcript order and the connection lifetime.
- [phonic-1-1-ws-probe-2026-12-08.md](phonic-1-1-ws-probe-2026-12-08.md): wire probe of Phonic's
  `phonic-1.1` speech-to-speech WebSocket from workerd and Node, for
  [#87](https://github.com/meaningfool/voiceflare/issues/87). Sanitized traces and go/no-go answers
  on the agentless config, data retention, field names, verbatim `say`, silence gating,
  cancellation, `interrupted_response` and operational limits.
- [ws-s2s-probes-2026-12-08/](ws-s2s-probes-2026-12-08/): the standalone probe scripts behind both
  notes. Not Runtime code, not part of the build.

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

- `gemini-4-live-ws-probe-2026-12-08.md` and `phonic-1-1-ws-probe-2026-12-08.md` were written in
  voiceflare for [#86](https://github.com/meaningfool/voiceflare/issues/86) and
  [#87](https://github.com/meaningfool/voiceflare/issues/87) from standalone probes run on
  2026-12-08; they describe Google's and Phonic's services on that date, not voiceflare's code.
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
