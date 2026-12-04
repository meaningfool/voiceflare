# Runtime target design

Status: accepted by the user on 2026-11-05; D19–D23 and the clarifications to
the directives, S4, R1, R8, X7 and the code structure were added the same day,
after the review of the spike's first step. D24–D28, E7, the amended D7, D20
and D21, capabilities and the execution contract, typed timers and the values
to review were added the same day, after the spike's second step. D25's limit
on events, D20's presence in closing and the questions to revisit after Phase B
were added on 2026-11-06, after the spike's third step; the same day, after the
independent review of Phase A, presence renewal (D20), the execution handle
(R12), the execution's warnings and output stages, and clarifications to D6,
D7, R8 and X4; and, for Phase B, the replacement of package 7 in two stages,
the outward vocabulary, D9's deferral, the code's home under
`worker/interview/` and D29 (usage); and D30 (stored state) and D31 (a failed
write), after the Effect practices review; and, with #1129, where the task
runner's I/O lives (R3, code structure); and, on 2026-11-20, the user's answers
to the questions and values revisited after Phase B (#1082), with their
follow-up issues and the order they land in; and, on 2026-11-23, the outcome of
#1229, which moves runtime-led designs to the runtime's
[next version](interview-runtime-next-version.md); and, on 2026-11-23, the
interruption setting of each Run (#1228), which replaces D9 and amends X3;
and, on 2026-11-24, the participant's language for each Run (#1225), added to
D11; and, on 2026-11-24, endings that never cut the interviewer and the
closing's maximum duration as a setting (#1227), which amend D5, D6, E3 and E5;
and, the same day, Product's settlement cutoff allowing the default cap (#1227,
D5 and the values reviewed); and, on 2026-11-26, the correction to D12, D22
and answer 7: the result delivered to Lab and Product carries no warnings
(#1273). It defines the intended structure of the voice
interview runtime. Nothing here is implemented yet; the [delivery](#delivery) section says how it will be
proven and built.

Related:

- Research and the path to this design:
  [where the flow lives](../research/where-the-flow-lives-2026-11-04.md).
- Decisions already taken in #1004's sub-issues and adopted here: #1018 (the
  2 s margin), #1022 (the move wins), #1025 (the closing sentence), #1020 with
  #975 (execution settings at Start).
- Base revision for the first spike: the #1004 integration branch
  `claude/package5-findings-integration` at `b6b5831`, which is package 7 plus
  those decisions.

Identifiers in this document (`S1`, `D4`, `R7`, `X3`, `E2`, `B1`) are stable.
Code and tests cite them; see [traceability](#traceability).

## Requirements

The design exists to meet these requirements, stated by the user:

1. Layers to reason in: what an interview does, apart from how an execution
   makes it happen.
2. Closure: every Run ends with one truthful outcome and a delivered result,
   even across a restart. A conversation is never resumed.
3. A design may assume its execution, but obeys defined rules and interfaces.
4. Timing: Stop cuts audio at once; the move wins (#1022); on a normal end the
   last reply is heard to its end (#1018); Goodbye says a known sentence
   (#1025); an interview time limit and a hard closing cutoff.
5. Decisions are testable as pure functions, without audio.
6. Rules hold without exceptions, and the code's structure shows the design.
7. One pass per event through a fixed list of stages.
8. What is the same for every interview is kept apart from what is custom.
9. Clear names; every term defined.
10. Background work whose result arrives at any time is handled without a
    case for every step.
11. What a tester or an organizer may tweak is declared in a contract.

## Vocabulary

| Name      | What it is                                                                                                                                                                                                                                                    | Kind                                          | Memory    |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- | --------- |
| Driver    | Holds a socket or an audio stream; sends provider operations and delivers raw messages to the inbox. On Cascade, turn detection lives here. Decides nothing.                                                                                                  | per execution                                 | in memory |
| Performer | The execution's logic, with two faces. Translate (S1) turns raw messages into typed events and keeps the playback state. Carry out (S4) turns accepted moves and directives into driver commands, runs procedures and applies the execution's rules (X1–X10). | per execution                                 | in memory |
| Design    | One per interview design (Original, Questions, Goodbye, …). Decides what the interviewer does next and proposes it.                                                                                                                                           | custom                                        | in memory |
| Lifecycle | The Run's phases, Stop, failures, hard deadlines, the end reason, the directives of closing and Ending, attempt records. Applies proposals; only it changes the phase.                                                                                        | invariant                                     | stored    |
| Record    | What the Run stores as true: transcript filed by step, tool calls, final-input evidence, usage, warnings; and the result delivered from it.                                                                                                                   | invariant                                     | stored    |
| Task      | Work outside the voice path whose result the Design wants: a decision or extraction model, a classifier, custom code. Started by the Design, run by the task runner, answered as an event.                                                                    | runner invariant; task kinds shared or custom | –         |

- **Event:** something that happened, entering the inbox, from a driver, the
  browser, the clock, a task or the Runtime itself.
- **Proposal:** what the Design outputs in one pass: either moves or exactly
  one request.
- **Move:** something to do now while live. A closed list: `speak(source,
  inFlight)` (source: a model reply, or a source a capability adds, such as a
  verbatim sentence; `inFlight`: cut what is playing, or let it finish),
  `cut(output)`, `start_task`, `cancel_task`, `set_timer`, `clear_timer`.
- **Request:** a change of phase, which only the Lifecycle makes. Exactly two:
  `close(farewell, inFlight)` (farewell: a sentence or none) and
  `fail(cause)`.
- **View:** what the model should have now, computed from the Design's state:
  two base fields, the step label and the instructions with notes folded in,
  plus the fields of the capabilities the design requires (D7).
- **Directive:** what the Lifecycle requires of the execution: the closing
  directive when closing starts (close input; it also carries the farewell,
  `inFlight` and the closing output's id, which the Lifecycle names); Ending's
  operations (cancel a reply, stop output, settle the last answer, discard
  later input, release the session).
- **Command:** one driver call, issued only by Carry out.
- **Step:** a position in a design, held in its state and named by the view's
  step label. **Output:** one interviewer utterance; it belongs to the step
  current when it was created (an automatic reply: the step of the view it
  started from, X1).
- **Reply mode:** who starts the reply when the participant stops speaking:
  automatic (the execution) or held (the Design). Each mode is a capability.
- **Execution contract:** what every execution implements because the Run
  needs it, whatever the design: connecting and releasing the session,
  reporting outputs, participant turns and words, tool calls with the tools
  each output's view offered, carrying out the closing directive and Ending's
  operations, reporting the result warnings it declares (package 7's, under
  the same names, D22), reporting usage (D29), keeping its execution handle (R12), reporting
  failures. An output is requested when Carry out asks for it, started when
  the provider begins producing it, ended when the provider has produced all
  of it, played when its audio has finished playing, and cut when it stopped
  before that; every execution reports the same stages. A design never asks
  for it.
- **Capability:** something a design may ask of an execution, defined once in
  its own module: a name, a version, the typed fields it adds (to the view, to
  `speak`'s sources or to execution settings) and the conformance tests an
  execution must pass to offer it. A design requires capabilities; an
  execution offers them, given its settings; the Run checks the pairing at
  Start (D25).
- **Timer:** a typed value its owner (the Lifecycle, the Design or a Performer)
  sets on the clock: an id, the owner and a body of the owner's own type. When
  it falls due, the clock delivers one kind of event, timer fired, carrying
  the timer unchanged; only its owner interprets it (D26).
- **Procedure:** a fixed sequence of provider operations Carry out uses for one
  move, written as data; it never reads interview or Run state.
- **Closing allowance, cutoff, margin:** the closing's maximum length, declared
  by the design; a hard deadline the Lifecycle enforces; the 2 s after the last
  reply has played (#1018).
- **Pass:** the handling of one event: the stages, one write, then the
  commands. **Route table:** the one table saying which stages each kind of
  event visits.

## Decisions

Accepted on 2026-11-05 unless another date or issue is given.

- **D1. Stage order.** Every event goes through Translate, Design, Lifecycle,
  Carry out, Record, in that order, in one pass. Data only flows forward.
- **D2. The Design proposes, the Lifecycle applies.** The Lifecycle never
  refuses a proposal; only it changes the phase. When its own event (the time
  limit without a close) takes the Run out of live, that pass's moves are
  dropped with the Design.
- **D3. A proposal is either moves or one request.**
- **D4. The Design's lifetime.** Created with the Run; its first view sets up
  the call; its opening moves are applied when the Run goes live; it acts until
  closing starts and is dropped when the Run leaves live.
- **D5. Closing is a Lifecycle phase.** Entered by `close`, which carries only
  the farewell (a sentence or none). Each execution builds the closing from it
  (#1025). Input closes when closing starts. No closing cuts the interviewer
  (decided with the user on 2026-11-20, #1227): the output in flight plays to
  its end, then the farewell, if there is one. With no farewell, the output in
  flight is the closing's last output; with neither, the margin starts at once.
  The closing's maximum duration is a setting of every design's input,
  `maximumClosingDurationMs`: Goodbye's and Questions' inputs require it, as
  package 7's did, and Original's may leave it out, which gives 45 s, as
  Product's Original inputs do; the Lab sends 45 s by default. It is a cap: the
  closing still ends once its last output has played and the margin passed
  (R8). The default is the policy value `defaultMaximumClosingDurationMs`,
  from which Product's settlement cutoff takes the time it allows for the
  closing, so a closing within its cap never makes a completed Response late
  (decided with the user on 2026-11-24, #1227). Unchanged: Stop still
  silences at once (X9), X2 still cancels a reply the execution did not
  request, and the move still cuts the speech beside it (D17). (Amended on 2026-11-24 with #1227:
  `close` also said whether to cut the output in flight, and Original's closing
  allowance was package 7's 10 s finishing window.)
- **D6. The time limit** is a Lifecycle deadline the Design hears first: the Run
  closes if the Design answers with `close` in that pass, otherwise it ends
  with `timebox_reached` (a `fail` request in that pass still fails it, D12).
  Every design closes on it, Original included, which has no farewell: the
  interviewer's words in flight finish, then the farewell if the design has one
  (#1227). Accepted side effect: when the time limit falls while a question is
  asked, the participant hears the end of a question they can no longer answer,
  then the goodbye. (Amended on 2026-11-24 with #1227: Original ended without a
  closing.)
- **D7. The minimal view.** Two base fields: the step label, and the
  instructions with notes folded in. Every other field comes with a capability
  the design requires: the tools with `tool_calls`, the reply mode's values
  with `automatic_reply` and `held_reply`. No history setting and no voice in
  the view. Every design requires at least one reply mode, and each step's
  reply mode is one the design requires; a design requiring only one uses it
  in every step. (Amended after step 2: the tools and the reply mode were base
  fields; the reply mode requirement was added after the review of Phase A.)
- **D8. Automatic replies** start from what the model already had, on both
  executions; the Design's changes apply from the next reply.
- **D9. Interruption is a setting of each Run, enforced by the runtime on
  every execution** (decided with the user on 2026-11-20 and 2026-11-23,
  #1228; it had been "the participant can always interrupt", deferred after
  Phase B on 2026-11-06). The Start request's top-level `interruption` is
  `allowed` or `not_allowed`; a Start without it gets `not_allowed`, package
  7's experience. Every execution reads the same field, and the execution
  contract requires every execution to honour it. Product sends none; the Lab
  chooses it per Run.
  - **Allowed:** the browser keeps the microphone on while the interviewer
    speaks; speech over the interviewer cuts it at once (X3), and the
    participant's words are a normal turn. Cascade keeps a listening
    opportunity open while live, which the browser takes at once.
  - **Not allowed:** the browser switches the microphone off while the
    interviewer speaks, as a noise measure only: leaks are assumed. Speech that
    still reaches the provider while the interviewer speaks never cuts it and
    never becomes a turn the model answers: the execution marks its commit
    ignored, no Design hears it, and the Record keeps its words marked as
    spoken over the interviewer and ignored. On Realtime the reply OpenAI may
    start from it is cancelled before it is heard, and the item is deleted
    from OpenAI's conversation once its transcription came back. On Cascade
    its text never enters the model's history. Cascade's Performer tells the
    browser to listen once each output has played, as package 7 does.
  - The interviewer speaks while an output is being produced or its audio
    plays, as the execution observes it.
  - In closing, input stays closed in both modes. Realtime keeps
    `interrupt_response` off in both: OpenAI never cuts on its own.
- **D10. Tasks** replace advisers: any work outside the voice path, started by
  the Design, its result an event.
- **D11. Input and state.** A design's input is a versioned, strict contract
  with the Lab or Product, frozen and passed read-only; the Design's state is
  private and has no outside contract. Execution settings are their own
  contract, chosen at Start (#975, #1020). The participant's language is one
  setting for the whole Run (decided with the user on 2026-11-23, #1225): the
  Start request's top-level `language`, `en` or `fr`; a Start without it gets
  `en`, and one naming any other is refused before any provider work with
  `unsupported_language:` and the language. Every execution reads the same
  field and hands it to its speech providers: OpenAI's transcription of the
  participant on Realtime; on Cascade, both speech providers, Soniox's
  `language_hints` and Gradium's `language` for speech input and Soniox's
  `language` for speech output. Gradium's speech output has only a voice, and
  each of its voices speaks one language: a Run that names no voice speaks
  with its language's, Everly in English and Manon in French (user,
  2026-11-24), and a Start naming a voice of another language is refused
  before any provider work, naming the voice and the language
  (`unsupported_voice:Everly:fr`). The model needs no setting. Product sends
  none; the Lab chooses it per Run and offers the voices of that language.
- **D12. The outcome keeps Product's contract:** outcome and one end reason
  from the existing list. The warnings stay with the Runtime (D22). The
  Lifecycle sets the end reason from what
  caused the end; designs never supply it. A `close` in the time-limit pass
  ends with `timebox_reached`; any other `close` ends with
  `agent_requested_end`, since the interviewer side ended it. A Stop carries
  its cause, the end reason package 7 gives the outside request that asked
  for it: `/complete` names it (`participant_stopped` for Stop,
  `participant_disconnected` for a page that left), and Product's required
  stop, like a failed readiness disposition, gives `runtime_failed`. A Stop
  while starting or live ends the Run with that reason; a closing keeps its
  own (R8); in Ending, a Stop for `runtime_failed` adds
  `runtime_failed_during_finalization` unless the Run was already failing.
  Ending as the agent is never a Stop's cause: the host ignores a
  `/complete` naming `agent_requested_end` while live and takes it as the
  participant's Stop once closing, as package 7 does. (The Stop's cause was
  added on 2026-11-06, with #1076.)
- **D13. A pure Carry out,** with procedures written as data and one desired
  provider state. Confirmed for implementation once the write latency per pass
  on Realtime has been measured (Phase B). Measured by comparison with package
  7 on the same scenarios (decided on 2026-11-06): saves per provider event and
  bytes per save, locally, on Cascade stand-ins and on paid Realtime voice runs.
  D13 is confirmed if the new runtime saves no more often and no larger per
  event than package 7; otherwise a probe on Cloudflare measures the real
  durable wait. Each pass writes one transaction holding only what changed.
  **Confirmed on 2026-11-07** (by the orchestrator under the user's
  delegation, for the user's review; #1081, PR #1162). On the same scenarios
  the new runtime saved 3.4 to 6.7 times less often per provider event than
  package 7, and its saves were smaller
  ([save cost](../research/runtime-target-save-cost-2026-11-07.md)), so no
  Cloudflare probe was needed. Still unmeasured: Cloudflare's durable wait
  between a procedure's commands. On the paid Realtime runs those gaps were 50
  to 169 ms, most with a save between them.
- **D14. A restart always ends the Run.** No decided step runs after a restart.
- **D15. Store only what changes the Lifecycle or the Record,** not every
  provider message.
- **D16. Names:** Driver, Performer (Translate, Carry out), Design, Lifecycle,
  Record, Task, View, Capability, execution contract, Timer; reply modes
  automatic and held.
- **D17. The move wins** (#1022): speech beside `next_question` is cut. The
  [next version](interview-runtime-next-version.md) revisits it.
- **D18. The margin is 2 s** (#1018).
- **D19. Ending has a 10 s cutoff,** like package 7's finalization window. At
  the cutoff, operations still outstanding are recorded as failed with package
  7's timeout warnings, and the Run ends.
- **D20. Starting and presence.** Package 7's two starting bounds, held as one
  deadline that is replaced: the execution must connect within 30 s of the
  Run's creation, then the browser's audio must be ready within 15 s;
  otherwise the Run fails. Presence follows package 7: the presence deadline
  is set 15 s after the Run goes live, and each browser presence report moves
  it to 15 s after that report, unless the report says the participant's
  media is absent and the previous report already did. So absent media, or a
  browser that stops reporting, ends the Run with `participant_disconnected`
  15 s later. The deadline keeps running in closing, where reports still renew
  it and running out ends the closing like Stop: the end reason is kept, with
  `closing_interrupted` if the final output had not played. A presence
  deadline due at exactly the time limit comes after it, as in package 7.
  (Package 7 ignores presence in closing.
  Renewal by reports was added after the review of Phase A; the grace had
  started only on a report of absence.)
- **D21. A restart is handled first,** before any deadline that fell due while
  the Runtime was down, so a Run that stopped running ends as `runtime_failed`
  (from closing, with `closing_recovery_uncertain`, or with
  `agent_output_not_fully_delivered` when the closing's last output is the
  reply left to finish).
- **D22. Warnings keep package 7's names:** closing and Ending produce every
  warning package 7 produces, under the same names. The warnings stay with the
  Runtime: in the Run's diagnostics, and in the completion it answers `/state`
  and `/complete` with and sends as `runtime.controller_completed`. The result
  delivered to Lab and Product carries none, as the [terminal results plan](interview-runtime-product-terminal-results-boundary-shape.md#product-versus-diagnostics)
  decided on 2026-09-02 (reconfirmed on #1273, 2026-11-26).
- **D23. Phases:** starting, live, closing, ending, ended, delivered. There is no
  separate finalizing phase.
- **D24. Original takes literal instructions only.** Package 7's provider
  prompt reference is not carried over: nothing sends one, and a reference has
  no place in the view. If stored prompts are wanted, they come back as a
  capability.
- **D25. Capabilities are registered; the execution contract is not a
  capability.** Each capability is a module (see
  [capabilities](#capabilities-and-the-execution-contract)). A design's types
  allow a capability's fields only when it requires that capability. An
  execution may offer a capability only if it passes that capability's
  conformance tests. A capability adds nothing the Lifecycle or the Record
  must understand; changing what they understand is a change to the execution
  contract. A capability adds view fields, `speak` sources and execution
  settings; it cannot add a kind of event, so a new kind of event from an
  execution is an execution contract change. The tool call event, its route,
  X4 and its Record entry therefore belong to the execution contract, as do
  the tools each output's view offered; `tool_calls` lets a design offer
  tools, and an execution that doesn't offer it never reports a call. (Added
  after step 3.) The first capabilities are `automatic_reply`, `held_reply`,
  `tool_calls` and `verbatim_sentence` (an exact sentence while live). The
  closing's farewell belongs to the execution contract.
- **D26. Typed timers.** The clock delivers one kind of event, timer fired,
  carrying the timer its owner set. Each owner declares its timer type as a
  tagged union and matches it exhaustively, so a new kind of timer is a new
  variant, not a new event. The Performer's timers are `Wait` (its expiry is a
  provider failure) and `PlaybackEnd` (Cascade knows only when an output
  should finish playing; its expiry is the output played). Effect practice:
  timer types are `Schema` tagged unions, with one codec for stored timers;
  time is read through Effect's `Clock` (`TestClock` in tests). Waiting is the
  clock driver's timer table and one Durable Object alarm, not `Effect.sleep`
  or `Schedule`, which keep the wait in memory and lose it on a restart.
- **D27. Delivery is retried by a Lifecycle timer.** Delivery sends the frozen
  result to whoever started the Run (Product or the Lab). Each attempt is
  bounded. After a temporary failure, the Lifecycle sets a `DeliveryRetry`
  timer whose time is computed from the attempt count; retries stop 30 s after
  the result froze. A permanent refusal stops them at once. The delivery
  status, delivered, blocked or expired, is recorded with the Run. Each
  attempt is written, with a `DeliveryRetry` timer for when the next would be
  due had it failed at its bound, before it goes out, and its outcome names
  it: an attempt lost with the Runtime goes again on this schedule, under the
  same frozen result, and none is counted twice; the alarm catches a failed
  attempt rather than leaving it to the platform's own retries. (Added on
  2026-11-06 with #1077, from the Effect practices review.)
- **D28. The closing's outputs are filed under the step label `closing`,**
  since closing is a Lifecycle phase. Product reads no step labels.
- **D29. Usage is reported by the execution** (decided on 2026-11-06). Each
  execution reports a usage event whenever a provider reports consumption, as
  package 7 collects it: per OpenAI response on Realtime, per speech-input,
  model and speech-output call on Cascade. Translate reads it and the Record
  stores it; the Design, the Lifecycle and Carry out ignore it. The result's
  usage is built from the Record in package 7's `runtimeUsage` format.
- **D30. Stored state goes through versioned Effect Schema codecs** (decided
  with the user on 2026-11-06, after the Effect practices review). Everything
  the host stores, the Lifecycle with its timers and the execution handle, the
  Record and later the delivery status, has an Effect Schema codec, contained
  to `worker/interview/`; Zod stays everywhere else, the Start, browser and
  result contracts included. A pass writes a small Lifecycle row and appends
  its Record change as its own row, so its cost does not grow with the
  interview. Each stored shape carries a version, and its decoder accepts only
  the current one and refuses a property the shape does not declare
  (`onExcessProperty: "error"`); each raw read goes through `boundary(...)`. A
  row that does not decode, after a deploy for example, ends the Run as
  `runtime_failed` with a diagnostic naming the shape, its version and the
  reason; the Run is never resumed or silently reset. The
  [Alchemy migration plan's decision 3a](alchemy-migration.md#3-one-schema-language)
  later made Effect Schema the only schema language: Zod and `boundary(...)`
  left `worker/interview/` in #1330, and each raw read is the codec's own
  decode.
- **D31. A failed write latches** (decided with the user on 2026-11-06, after
  the Effect practices review). The host runs the pass, then its write; only
  once the write commits does it adopt the pass's state and send its commands.
  A write that throws sends none of that pass's commands, keeps nothing of the
  pass and resets the object, so its next wake, by the alarm or a browser
  request, ends the Run from the last stored state through the restart path as
  `runtime_failed`, hanging up the Run's exact call (D21).

Deferred until a design needs them: a history setting in the view, voice per
step and interruption per step (each would come as a capability; interruption
per Run is D9's setting), new end reasons.

Numbers set during implementation: each task kind's maximum duration, the cap
on running tasks, procedure timeouts.

Values and settings reviewed with the user on 2026-11-20 (#1082). These hold
as package 7's values: the 2 s margin (D18); Ending's 10 s cutoff (D19);
Realtime's wait, 9 s after Ending starts, for the transcript of an answer
committed before Ending, after which the session is released with the answer
pending (package 7's drain checkpoint; X8, D22); Cascade's waits on Ending's
settlement of the last answer: 1 s while no words were recognized, after which
nothing is left to settle (package 7's quiet second), and until 9 s after
Ending starts for words recognized and not settled, after which the session is
released with them pending (the drain checkpoint; X8, D22); the 30 s and 15 s
starting bounds and the 15 s presence grace (D20); delivery's 4 s attempts,
2 s to 8 s retry waits and 30 s limit (D27), which Product's own cutoff
matches; procedure timeouts, which are X8's wait. These change:

- The wait for OpenAI to acknowledge a command (X8, the spike's own value:
  package 7 has none) goes from 10 s to 5 s, so that a stuck interview fails
  sooner (#1231, done on 2026-11-24). Past it, the Run fails as a provider
  failure, as it did at 10 s.
- Original's 10 s closing allowance gives way to one closing length for every
  design, a setting with 45 s by default (#1227, done on 2026-11-24: D5).
  Product's settlement cutoff follows it: the time it allows for the closing
  goes from 10 s to the default cap, 45 s, and a five-minute interview's
  cutoff from 06:20 to 06:55 after Product received its start. Ending's 10 s
  cutoff (D19), the 30 s delivery limit (D27) and the cutoffs of Responses
  already admitted are unchanged (decided with the user on 2026-11-24, #1227).
- Realtime's `interrupt_response`, off as in package 7 for Phase B (D9), gives
  way to an interruption setting for each Run (#1228, done on 2026-11-23:
  `interrupt_response` stays off in both modes, and Carry out cuts when the
  Run allows interruption).
- OpenAI's semantic VAD eagerness defaults to `low` in place of `medium`: a
  turn ended too early, on a filler or a thinking pause, costs more than a
  slightly slower reply (decided with the user on 2026-11-24, without the
  planned Lab trial, #1231). A Run that chooses its eagerness, as the Lab lets
  it, keeps that choice; the Lab's own default is `low` too.

## Stages

| ID  | Stage     | State                       | Inputs                                                                                       | Outputs                                                          |
| --- | --------- | --------------------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| S1  | Translate | the Performer's (in memory) | a raw driver message, or one of the Performer's timers                                       | one typed event; the playback state                              |
| S2  | Design    | the Design's (in memory)    | conversation events not tied to cut outputs, its timers, task results, the time-limit notice | a proposal; the view                                             |
| S3  | Lifecycle | stored                      | lifecycle events, its timers, the proposal, the playback state                               | phase changes, applied moves, directives, timers, the end reason |
| S4  | Carry out | the Performer's (in memory) | the phase, applied moves, directives, the view, acknowledgements                             | commands                                                         |
| S5  | Record    | stored                      | everything above                                                                             | record changes                                                   |

After S5: one write if stored state changed, then the commands go out.

## Route table

The Design column applies only while the Run is live. A raw message holding
several events becomes one event per pass; the others wait at the front of the
inbox. The clock delivers one kind of event, timer fired; its row depends on
the timer's owner and type (D26). A Performer's timer becomes, in Translate,
the event its type names, and that event's row applies.

| Event                                                                                                          | S1 Translate                                                                   | S2 Design              | S3 Lifecycle              | S4 Carry out                                    | S5 Record |
| -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ---------------------- | ------------------------- | ----------------------------------------------- | --------- |
| Browser audio ready (browser); execution connected (driver)                                                    | driver's only                                                                  | –                      | goes live when all are in | releases the opening moves                      | yes       |
| Participant turn ended; participant text final (driver)                                                        | yes                                                                            | unless ignored (D9)    | applies the proposal      | automatic reply                                 | yes       |
| Participant words heard, before their commit (driver)                                                          | yes                                                                            | –                      | –                         | –                                               | yes       |
| Output words produced, before the output's end (driver)                                                        | yes                                                                            | –                      | –                         | –                                               | yes       |
| Output text final, before the output's end (driver)                                                            | yes                                                                            | –                      | –                         | –                                               | yes       |
| Participant started speaking (driver)                                                                          | yes                                                                            | –                      | –                         | cuts the output if interruption is allowed (X3) | yes       |
| Tool call; output started or ended (driver)                                                                    | yes                                                                            | if offered and not cut | applies the proposal      | answers the call (X4)                           | yes       |
| Acknowledgement for a running procedure (driver)                                                               | yes                                                                            | –                      | –                         | yes                                             | yes       |
| Outcome of an Ending operation (driver)                                                                        | yes                                                                            | –                      | yes                       | yes                                             | yes       |
| Usage reported (driver)                                                                                        | yes                                                                            | –                      | –                         | –                                               | yes       |
| Provider failure, connection lost (driver)                                                                     | yes                                                                            | –                      | yes                       | yes                                             | yes       |
| Final output played, while closing (driver)                                                                    | yes                                                                            | –                      | yes                       | yes                                             | yes       |
| Output cut by the provider (driver)                                                                            | yes                                                                            | –                      | –                         | yes                                             | yes       |
| Timer fired, a Performer's (clock)                                                                             | becomes a provider failure (`Wait`) or the final output played (`PlaybackEnd`) | as that event's row    | as that event's row       | as that event's row                             | yes       |
| Stop, with its cause (browser, or the application that started the Run; D12)                                   | –                                                                              | –                      | yes                       | yes                                             | yes       |
| Browser presence report (browser)                                                                              | –                                                                              | –                      | yes                       | –                                               | yes       |
| Timer fired, the Lifecycle's `TimeLimit` (clock)                                                               | –                                                                              | may propose `close`    | yes                       | yes                                             | yes       |
| Timer fired, the Lifecycle's `Starting`, `PresenceGrace`, `ClosingCutoff`, `MarginEnd`, `EndingCutoff` (clock) | –                                                                              | –                      | yes                       | yes                                             | yes       |
| Timer fired, the Lifecycle's `DeliveryRetry` (clock)                                                           | –                                                                              | –                      | yes                       | –                                               | yes       |
| Timer fired, the Design's (clock); task result                                                                 | –                                                                              | yes                    | applies the proposal      | yes                                             | yes       |
| Delivery outcome (Runtime)                                                                                     | –                                                                              | –                      | yes                       | –                                               | yes       |
| Restart (Runtime)                                                                                              | –                                                                              | –                      | yes                       | fresh, if not yet ended                         | yes       |

## Rules

- **R1. Every event enters the inbox.** From a driver, the browser, the clock,
  a task or the Runtime itself. Overdue deadlines come before the next outside
  event, except after a restart: the restart comes first (D21).
- **R2. One pass per event,** through S1 to S5 as the route table says; then
  one write if stored state changed; then the commands.
- **R3. Stages are pure** reducers over their own state. Only drivers and the
  task runner do I/O; only the pass reads or writes stored state. The task
  runner's I/O, running the tasks, lives in `host/`; its bookkeeping and the
  task kinds stay pure in `tasks/` (see [code structure](#code-structure)).
- **R4. The Design proposes, the Lifecycle applies** (D2, D3).
- **R5. The Design is created with the Run and acts only while live** (D4). It
  sees conversation events not tied to cut outputs, its timers, its tasks'
  results and the time-limit notice; never lifecycle events.
- **R6. The input is fixed** (D11).
- **R7. What the model receives is declared, not edited.** While live, the view
  of the Design's state; in closing, the closing each execution builds from the
  farewell.
- **R8. The Lifecycle owns every end:** the phases (D23), the end reason
  (D12), the warnings (D22), every hard deadline (starting, presence, the time
  limit, the closing cutoff, the Ending cutoff; D19, D20), delivery and its
  retries (D27), closing input, the
  time-limit rule (D6), and the end of closing: the final output played plus
  the margin, or the cutoff, whichever comes first (with the warning
  `closing_cutoff_exhausted` if the final output had not played, the reason
  kept). It never runs
  design code.
- **R9. Only Carry out commands drivers, and drivers never sequence.** Carry out
  holds one desired provider state and runs one procedure at a time,
  pre-empted at defined points.
- **R10. What is the same for every design belongs to the execution** (X1–X10).
- **R11. One clock.** No timer changes Run or interview state except through a
  clock event. Every timer is typed by its owner, and the clock never
  interprets one (D26). Drivers may bound their own I/O and report failures as
  events.
- **R12. Two kinds of memory.** Stored: the Lifecycle, with an opaque execution
  handle, and the Record. The handle holds what the execution needs to carry
  out Ending after a restart (for Realtime, as package 7 keeps them: whether
  input was buffered, whether the answer last committed still awaited its
  transcript, and whether the side connection was open; for Cascade, the
  commit of words heard and not settled, which package 7 keeps with its final
  input); the execution
  updates it through its reports, and the pass writes it. In memory: the Design,
  the Performer, the drivers. A restart while live or closing ends the Run
  (D14).

## Execution rules

- **X1. Automatic replies** start from the view already applied (D8): Realtime,
  by OpenAI; Cascade, by Carry out in the turn-end pass, from the view as it
  stood before that pass. A `speak` the Design proposes in that pass acts on
  the reply already started.
- **X2. Only expected replies may play.** A reply the execution did not request
  is allowed only in an automatic step, while live, with no procedure running;
  otherwise Carry out cancels it.
- **X3. Interruption** (D9): when the Run allows interruption and the
  participant starts speaking over the interviewer, the output is cut by Carry
  out, on both executions, and the Record marks it cut. When it does not, the
  output plays on and the speech's commit is ignored (D9). Realtime keeps
  `interrupt_response` off (D9), so OpenAI cuts nothing itself. In closing,
  input is closed. (Amended on 2026-11-06 with D9's deferral: on Realtime,
  OpenAI had cut the output; and on 2026-11-23 with the interruption setting,
  #1228.) On Realtime WebRTC, OpenAI still clears the audio playing and
  truncates the reply when it hears speech, `interrupt_response` off or not:
  the runtime does not fight it, Translate reports that output cut by the
  provider, and the Record marks it cut with the text it had then (amended
  with voiceflare#10).
- **X4. Every tool call is answered** with a fixed output before the next reply.
  A call to a tool that the view the model held when its reply started (on
  Realtime, the session OpenAI acknowledged) doesn't offer, or from
  a cut output, is recorded and never reaches the Design; calls during closing
  are recorded only.
- **X5. One desired state, one procedure at a time.** The desired provider state
  is the latest view plus what a running procedure temporarily needs. A new
  move or directive pre-empts the procedure at a defined point. Restored values
  come from the current view, never from a value saved earlier.
- **X6. The closing is the execution's** (#1025): Cascade speaks the sentence
  through speech output without a model; Realtime has the model repeat it with
  no history, no tools and the lowest reasoning, wrapped in the approved
  wording.
- **X7. Participant words carry their step.** "Turn ended" and "text final" are
  separate events, tagged with the step current when the input was committed
  and with a commit identity; the Record files participant words by commit
  order, not by arrival.
- **X8. Waits are bounded.** A procedure waiting for an acknowledgement sets a
  `Wait` timer; when it fires, Translate reports a provider failure. On
  Realtime, OpenAI has 5 s to acknowledge a command (#1231). A
  `PlaybackEnd` timer is not a wait: Cascade sets it for when an output should
  finish playing, and when it fires, Translate reports the output played
  (D26).
- **X9. Stop is heard at once:** the browser silences playback locally; the cut
  follows in the pass.
- **X10. Faults in custom code fail the Run.** The runner catches exceptions in
  the Design and checks each view against the base view schema and the fields
  of the capabilities the design requires.

## The Design API

A design is one folder with:

1. **An input contract:** a versioned, strict schema of what the Lab or Product
   provides (questions, instructions, tool descriptions, the closing sentence,
   durations). Model-facing wording arrives this way and needs the user's
   approval.
2. **Declarations:** the capabilities it requires (imported from their
   modules), task kinds used, its timer type, where the time limit and closing
   allowance come from.
3. **Logic:** its state type and three pure functions: `start(input)` returns
   the first state and the opening moves; `on(state, event, input)` returns the
   new state and a proposal; `view(state, input)` returns the view.

Task results and timers are delivered whatever the step; the Design matches
task results by id and its timers by type and id. Each kind of state has one
way to change: the Design's state directly; what the model knows through the
view, from the next reply; the Record never by the Design; the phase only by a
request.

## Capabilities and the execution contract

Two kinds of requirement on an execution (D25):

|                        | Who needs it                                                | Can a design ask for it?                                                 |
| ---------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------ |
| **Execution contract** | the Run itself: the Lifecycle and the Record, for every Run | no; a design never mentions it, and an execution without it runs nothing |
| **Capability**         | a design that wants the feature                             | yes; a design requires it, an execution offers it                        |

A capability module holds:

1. **A name and a version.**
2. **The typed fields it adds:** to the view (per step), to `speak`'s sources
   (a new way to produce an utterance), or to execution settings (per Run).
   It cannot add a kind of event (D25).
3. **Conformance tests** that every execution claiming it must pass.

Neither a design nor an execution owns a capability; both import it. An
execution lists the capabilities it offers given its settings (Cascade with
one model may force a tool call and with another may not). The Lifecycle and
the Record never import capabilities. A capability offered by only one
execution is how a design assumes its execution without naming it.

## Examples

These are the acceptance scenarios; tests carry their identifiers.

- **E0. Opening on Realtime.** The first view sets up the call; the opening
  `speak` is applied when browser audio is ready and the execution connected.
- **E1. `next_question` on Realtime.** The reply calls `next_question`; the
  Design moves to the next question with `speak(model, cut)`; Carry out
  answers the call and runs the move procedure; the cut reply is recorded
  under its step.
- **E2. Stop while a question is spoken.** Ending at once with
  `participant_stopped`; the Design is not called.
- **E3. The time limit while a question is spoken.** The Design answers with
  `close(sentence)`, or `close(none)` on Original; closing with
  `timebox_reached`; the question plays to its end, then the execution's
  closing says the sentence, if there is one; the margin; the end.
- **E4. A held step with a completeness check on Cascade.** A task, a timer as
  fallback, ids from a counter, the timer cleared on the result.
- **E5. Original on Realtime: `finish_interview`.** `close(none)`; closing with
  `agent_requested_end`; the reply plays out; the margin; the end. A reply that
  only calls the tool, with no words and no audio, has nothing left to play.
- **E6. A restart while live.** The Run ends; a fresh Performer carries out
  Ending's directives through the stored execution handle.
- **B1. A background lookup** whose result is folded into the view as a note,
  whatever the step.
- **B2. A background theme tracker** that only updates the Design's state.
- **B3. A task result arriving during a Realtime move procedure** (X5).
- **E7. Capabilities at Start.** A design that requires a capability the
  execution doesn't offer is refused at Start; paired with an execution that
  offers it, the capability's view field reaches the model; a design that
  doesn't require it cannot set the field.

## Code structure

```text
worker/interview/
  host/         the Run's Cloudflare server object, storage, alarm, browser event
                stream, Start and result translators, delivery
  run/          inbox, clock, pass runner, route table, write, act, fault harness
  lifecycle/    phases, directives, end reasons, attempt records
  record/       transcript, evidence, result delivery
  capabilities/ one module per capability: its fields and conformance tests
  executions/
    contract/   the execution contract: events, playback state, base view schema, timers
    cascade/    translate, carryOut, procedures, closing, driver
    realtime/   translate, carryOut, procedures, closing, driver
  tasks/        task runner and shared task kinds
  designs/
    api/        the Design API and its test harness
    original/  questions/  goodbye/
  catalog.ts    which design may run on which execution
```

All of the new runtime lives under `worker/interview/` (decided on 2026-11-06),
apart from package 7's folders, which the switch-over deletes; package 7's
provider connections stay in `worker/providers/` and serve the drivers.
`host/` runs `run/` inside Cloudflare. `run/` is the composition root. Each
piece declares the types it consumes and produces; `run/` composes the pieces,
and the compiler checks that the types fit where values cross.

Import rules, checked by lint (`.oxlintrc.json`): a design imports only
`designs/api` and `capabilities/`; `lifecycle/` and `record/` import nothing from
`capabilities/`, `executions/`, `tasks/` or `designs/`; an execution imports
its contract, `capabilities/` and its providers, never `lifecycle/` or a
design; `capabilities/` imports neither designs nor executions; `tasks/` never
imports `lifecycle/` or `record/`; only `catalog.ts` imports individual
designs. Across the folder's edge: nothing outside `worker/interview/` imports
it except tests and, from the switch-over, the Runtime worker's entries, which
import only `host/`: since #1192, the full Runtime's (`worker/runtime.ts`), each
deployment's own, which declares the combinations it serves and imports no
other execution, and the routes they share; from
outside, it imports only the shared contracts (`worker/shared/`), and only
`host/` and the execution drivers may also import package 7's provider
connections and delivery code. No piece but `host/` and the drivers touches
Cloudflare or does I/O. The task runner is split along that line (decided on
2026-11-06, with #1129): `tasks/` keeps which tasks are running, pure, and the
task kinds, each an Effect describing its work and its maximum duration; the
host runs them, after the pass's write, and puts each result in the inbox. A
task that fails or outlasts its kind's maximum duration delivers nothing, and
the host records a diagnostic; the Design's own timer is its fallback (E4).

Lint fences the rest (#1086): outside `host/` and the drivers
(`executions/<execution>/driver*.ts`), and apart from tests, a module reads no
timer, clock, random source or I/O global, runs no Effect and starts no Effect
wait or promise, imports nothing from `cloudflare:*` and keeps no module-level
`let` or `var`. Every `switch` under `worker/interview/` covers each variant of
its union, so a new event, move, request or timer fails where it is missed.

## Traceability

The code must show this design, and the design must be traceable from the
code:

- **Folders mirror the pieces** listed in [code structure](#code-structure).
- **Types carry the rules:** closed unions for events, moves and requests; a
  proposal typed as moves or one request; no storage or I/O in the Design API.
- **Modules cite identifiers:** each module's header names its piece and the
  identifiers it implements (for example `R4`, `X5`), linking to this
  document.
- **Tests cite identifiers:** test names start with the identifier they prove
  (`R4 · …`, `E1 · …`).
- **Lint enforces the import rules** and the fence above. In VoiceFlare, no
  check reads the identifiers any more: the interview design check, which
  failed on an identifier without a module or a test, an unknown citation or
  an execution's capability without conformance tests, was removed when the
  import rules moved into lint.

## Delivery

**Phase A: a spike of the pure core,** in
`docs/exploration/spikes/disposable-runtime-target/` on branch
`spike/runtime-target` from `b6b5831`, following the
[spike guide](../exploration/spikes/README.md). It builds the stages, the
Lifecycle, the Record, the three designs and both Performers as pure code, and
runs E0–E7 and B1–B3 on both executions, and each capability's conformance
tests on every execution that offers it, against recorded provider message
sequences. It concludes whether the rules hold without exceptions. It stops
early if a rule needs an exception, the Lifecycle needs step knowledge, a
procedure must branch on interview state, or a design must see lifecycle
events. Concluded on 2026-11-06: the rules hold without exceptions, with caveats
Phase B fixes when it moves the core; the conclusion is in
[Phase A's research record](../research/runtime-target-phase-a-2026-11-06.md).

**Phase B: end to end,** started on 2026-11-06 on the integration branch
`claude/runtime-target-integration`, from Phase A's head with #1004's latest
merged in. The new runtime replaces package 7's runtime on that branch, in two
stages (decided on 2026-11-06; it had been a host Lab could select beside
package 7):

1. **Built beside package 7, unreachable.** The core moves into `worker/`,
   with the review's fixes, and gains its host, its drivers over package 7's
   provider connections, and adapters to the existing Start, browser and
   result contracts. Only its own tests reach it, through those contracts.
   Outward, the host speaks package 7's language: the browser events,
   Product's results and the records the voice tests read keep package 7's
   names, translated from the core's own; a test changes only where a record
   describes package 7's inner workings, with the reason in its pull request.
   Package 7 keeps serving every Run and its tests stay green, so the branch
   works at every step.
2. **One switch-over.** `RunController` serves the new runtime, and package 7's
   runtime code and internal tests are deleted, after checking that the new
   runtime's tests cover what package 7's tests prove. Work merged into
   package 7 meanwhile, such as the Cascade providers branch, is carried over
   first. Package 7's black-box suites and voice scenarios then run unchanged
   against the new runtime. Done on 2026-11-07 by #1080: `RunController` is the
   host, the Runtime worker's entry imports only `host/`, and a Run package 7
   stored before the deploy is ended on waking, never resumed.

The write latency per pass is measured (D13), and paid runs follow with the
user's approval. Phase B is implementation, delivered through issues and the
verification guide. The branch reaches `main` only after #1004's branch has.

**After Phase B, revisit with the user** these questions from the spike's
third step, with what Phase B observed (Phase A's research record holds the
evidence):

1. Whether a capability should be able to add a kind of event; today a new
   kind is an execution contract change (D25).
2. A presence grace that runs out in closing: like Stop, as D20 says, or an
   end with `participant_disconnected`.
3. Whether the participant may interrupt the interviewer (D9, X3). Phase B
   keeps package 7's non-interruptible microphone on both executions. Allowing
   interruption changes the browser code Lab and Product share, Lab's Cascade
   page and the voice tests' microphone checks, and on Realtime needs
   `interrupt_response` on; what OpenAI does with each setting is to be
   observed.
4. Whether OpenAI accepts a tool call's answer while its reply is still
   running; package 7 answers after the reply finishes (X4).
5. Whether cutting the speech beside `next_question` at once (D17) sounds right
   in real calls; package 7 lets it finish.
6. The 10 s wait for OpenAI to acknowledge a command (X8).
7. The outward vocabulary: the host keeps package 7's event and record names;
   whether to rename them to the plan's vocabulary, and what that would change
   in Lab, Product and the voice tests.
8. The completeness reasons that differ from package 7's by design (the
   coverage inventory's finding 15): a Realtime reply cut before its final
   transcript, Cascade words recognized before a failure while live,
   `closing_response_inventory_unresolved`, and a reply whose words the
   Record does not have at a restart, which gives `conversation_evidence_gap`
   on both executions, without package 7's pending item on Realtime, and on
   Cascade while the model still generates, where package 7 reports complete;
   and whether Product should see them. Also the streamed words of a Realtime
   reply that OpenAI cancels or fails on its own before its final transcript:
   the core keeps them, where package 7 loses them (finding 16). And the
   warnings after a Realtime restart or a side connection lost while live
   (finding 15): the core gives no `session_close_unconfirmed`, and with an
   answer awaiting its transcript it warns `session_closed_with_pending_input`,
   where package 7 does not.
9. A reply whose only content is a tool call the runtime ignores. In #1081's
   paid Cascade evaluation Q, Cerebras repeated `next_question` instead of
   asking question 2. The repeat was ignored, as package 7 ignores it, nothing
   was spoken, and the Run stayed silent until its time limit. Should such a
   reply prompt another reply?

**Answered with the user on 2026-11-20** (#1082; the primer used for the
review, the decisions and the follow-up issues are on that issue):

1. A capability still cannot add a kind of event (D25). A new kind of event
   goes into the execution contract when a feature needs one.
2. A presence grace that runs out in closing ends it like Stop, as D20 says:
   the end reason is kept, with `closing_interrupted` if the final output had
   not played. Presence and the other Lifecycle rules apply per phase, never
   per design step. On the same topic, the closing stays a Lifecycle phase,
   and a design keeps no goodbye node in live. However an interview ends, by
   `finish_interview` or by the time limit, the output in flight finishes, and
   then the design's farewell plays if it has one. `close` keeps only the
   farewell, Original gets a closing on the time limit too, and the closing's
   length becomes one setting for every design, 45 s by default (#1227).
3. Interruption becomes a setting of each Run, enforced by the runtime on every
   execution, not allowed by default (#1228). Switching the microphone off in
   the browser is a noise measure only, since leaks are assumed. With
   interruption allowed, speech over the interviewer cuts it (X3). Without it,
   that speech never cuts the interviewer and never becomes a turn the model
   answers, and the Record keeps the words as ignored. D9 and X3 change with
   #1228. "Participant started speaking" is already in the execution contract.
4. X4 stays: a tool call is answered at once, even while its reply is still
   speaking. The final voice runs add the Realtime evals `original-A` and
   `original-B` to check that OpenAI accepts the early answer.
5. D17 stays (the move wins). The runtime's
   [next version](interview-runtime-next-version.md) revisits it, leaning
   towards letting the words play to the end (#1229, 2026-11-23).
6. The acknowledgement wait becomes 5 s (#1231).
7. The live events that Runtime sends the browser take this plan's names (#1230).
   Product's stored results keep theirs: outcome and end reasons (D12). They
   hold no warnings (D22).
8. The completeness and warning differences listed above are accepted.
   Organizers keep seeing complete or incomplete only.
9. Provider-led designs keep ignoring such a reply. In the next version, a
   runtime-led design's runtime asks for words after every move (#1229,
   2026-11-23).

Added during the review, from a job-voice-demos test on package 7 (Realtime,
Goodbye, in French):

- A reply that OpenAI started on its own during `finish_interview`'s move to
  closing was heard before package 7 cleared it. X2 cancels such a reply when
  its creation arrives, but OpenAI sends audio at the same instant. The final
  voice runs report every reply X2 cancels and whether any of its audio reached
  the browser. An audible one gets its own issue.
- Two follow-ups: the participant's language for each Run (#1225, D11), and
  switching the microphone off as soon as OpenAI starts a reply (#1226).

**Decided with the user on 2026-11-23** (#1229, the shaping of runtime-led
designs):

- **Runtime-led designs move to the runtime's next version** (#1238). Building
  them now would delay this branch. The direction decided while shaping and the next
  version's open questions are in the
  [next version plan](interview-runtime-next-version.md). The evidence is in the
  [next version research](../research/interview-runtime-next-version-research-2026-11-23.md).
- **No boundary changes on this branch.** Original, Goodbye and Questions keep
  their behaviour, D17 and X2 included.
- **Questions' known limits on this branch.** Questions runs only in the Lab.
  - On both executions, words the model writes beside `next_question` are
    heard until they are cut (D17).
  - On Realtime, a reply OpenAI starts on its own during the move can be heard
    before X2 cancels it.
  - A reply that only repeats a call is ignored, and the Run stays silent until
    its time limit (question 9 above, #1081).
- **Five follow-ups land on `main` after the merge (#1233),** grouped under
  #1237: #1225, #1226, #1227, #1230 and #1231. None of them fixes a regression
  on this branch.

**Before this branch reaches `main`:**

- #1229.
- Then #1228, revised against #1229's decisions before it starts. On this
  branch, words that slip through before the microphone switches off cut the
  interviewer (X3), which `main` does not do. #1228 lands at least the part
  that stops them. Landed with both modes (D9): by default, words that slip
  through are ignored and never cut the interviewer. The user's
  real-microphone trial of `allowed` in the Lab is their own check and does not
  block the merge into `main`.
- The final voice runs follow on the combined head.
