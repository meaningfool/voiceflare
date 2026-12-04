# Where the flow lives: Pipecat, package 7 and tighter conversation/execution designs

Status: research note. Observations, four design options and a proposal for
discussion. It changes no plan and authorizes no work.

The accepted target design that came out of this research is recorded in
[runtime target design](../plans/runtime-target-design.md) (2026-11-05).

Date: 2026-11-04. Supersedes this morning's draft on reasoning layers above the
model, which the user judged not insightful enough. Extended the same day with
a definition of durability, the history of the step hand-off, the "flow as a
reducer" variant, and queues and priority, then with a second spike phase on
Cascade and a paper design for Realtime.

Revision read: package 7's latest pushed head,
[`claude/consolidation-neutral` at `24c25f2`](https://github.com/meaningfool/eventpulse/tree/24c25f2dacd7d1ef76f5839e8c0968cb03451bff),
not yet on `main` (`961f9ec`). Code links point to that commit. Pipecat facts
come from its v1.15.0 source and documentation (released 2026-10-29). The
spikes ran on branch `spike/flow-reducer` from `24c25f2`, on stand-ins only.

## The question

The user asked two things:

1. What Pipecat's frames and Flows really are, compared with EventPulse's
   event-driven state machine.
2. What tighter integration between conversation and execution could look
   like: flows made of nodes that may assume their execution (for example,
   within Cascade any speech input, model and speech output are substitutable
   within their type), while new flows must still be built from nodes that obey
   defined rules, as in Pipecat. The user suspects package 7 over-engineered
   the split and that engineering less now, and re-abstracting later, may be
   better.

Four options were designed independently by separate agents against package
7's code, each walked through the same six cases. A fifth agent read Pipecat's
source. Their key claims were spot-checked against the code.

## Answer

Pipecat Flows is a state machine, like EventPulse's Conversation modules.
Frames are how it acts on the audio, the way EventPulse's kit operations are.
The difference that matters is who decides a move and how the decision reaches
the audio. In Pipecat, the flow decides and acts on the pipeline directly, in
memory. In EventPulse, Runtime decides each move, stores it, then hands the new
step to a kit that is already speaking, and the kit must reconcile the two.
That hand-off, not closure, is where avoidable machinery and scattered fixes
concentrate. Runtime's durability is about closure (every Run ends with one
truthful outcome and a delivered result, even across a restart), not about
resuming a conversation, which never happens.

The four options converge on three moves: let the code that knows the
execution decide moves; name the small set of operations each execution
offers, with contract tests before a flow may use one; keep Runtime's
completion kernel as it is. The lead candidate after a fifth design is the
"flow as a reducer" variant below, which keeps the reducer discipline the
project adopted for timing problems and removes the hand-off.

A second spike phase moved all three Cascade pairs to flows. The six rules hold
on Cascade, with named exceptions, and every free suite passes, but production
code grows by 433 lines against package 7. The growth sits in Runtime, which
must keep its step dispatch while Realtime still uses it. The agreed exit
criterion therefore fails, and the recommendation is to stop the migration,
land #1018 and #1022 on package 7, and keep the six rules as the documented
target (see [Phase 2 result](#phase-2-result-2026-11-04-stop)).

At the user's request, a third phase moved one Realtime scenario, Questions, to
a flow. The design holds there in every free test, with Level 1 untouched and
no stored-format change, and a strict "store, then act" order inside each
command was kept. But production code grows further, to +1,448 lines against
package 7 in all, because both executions now carry both paths. Whether the end
state pays can be measured for free by moving the last two Realtime pairs and
deleting both node paths (see
[Phase 3 result](#phase-3-result-2026-11-05-holds-on-realtime-for-questions)).

## A mental model (proposal)

Routing in package 7 is decided case by case: some events reach the
Conversation before Level 1, Stop is Level 1's alone, the interview deadline
skips Level 1, and the kits write, read and decide on their own. A model with
one rule per role:

- **The kit is ears and hands.** It turns media into events and carries out
  commands. It decides nothing.
- **The flow is the interviewer.** While the Run is live, it decides the next
  move and proposes it; it can ask to end, but cannot end.
- **Level 1 is the referee.** It keeps the clock and the hard limits, handles
  Stop and failures, decides the end, and writes the record. It disposes: it
  accepts or refuses what the flow proposes, and has the last word.
- **There is one inbox.** Events come from three emitters only (the kit, the
  browser, the clock), are decided one at a time, stored, and only then acted
  on.

```text
Kit (ears) ──┐                     ┌─ Stop · failure · hard cutoffs ─▶ Level 1 (referee)
Browser    ──┼─▶ one inbox ─▶──────┤                                   ▲      │
Clock      ──┘                     └─ conversation events ─▶ Flow ──proposal  │ phase
                                                (interviewer) ◀─────────────────┘
                                   then one write, then exactly one driver of the kit:
                                   the flow's commands while live,
                                   Level 1's effects once ending ─▶ Kit (hands)
```

Six rules, and where things stand:

| Rule                                                    | Today (package 7)                                                                                       | Spike phase 1 (Questions on Cascade)                                                               | Spike phase 2 (all Cascade pairs)                                                                                                                                                                                   |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. One inbox: nothing reaches a decision any other way  | No: direct writes and reads by the kit, completion callbacks; on Realtime the kit acts before the inbox | Mostly: completions are events, input closure is claimed at the entry; Stop still contains the kit | Partly: the kit's side doors into Runtime are gone, but its session still reads and writes Runtime's record directly (call identity, generation, start time, the opening claim, input eligibility), as in package 7 |
| 2. The kit decides nothing                              | No: kits sequence steps, keep timers that race Runtime's alarms, and reconcile handed-down steps        | Yes: speak, listen, cut, bounded by Runtime's deadline                                             | Yes, with guards: output closed, input eligibility, speech-only cuts, deadline cuts                                                                                                                                 |
| 3. The flow proposes, Level 1 disposes                  | Partly: the Conversation picks steps but Runtime hands them down; the interview deadline skips Level 1  | Yes, for receipts and timers                                                                       | Yes: Level 1 admits every tool call and timer; the flow only carries the step                                                                                                                                       |
| 4. Lifecycle events go to Level 1, which tells the flow | Partly: Stop is Level 1's, but the kit is contained first                                               | Partly: Stop, failure, session loss and cutoffs collapse into one revoke through containment       | Yes: a typed `ending` event after Level 1 decides, in the same write; media lost while live is the exception                                                                                                        |
| 5. One driver of the kit at a time                      | No: a handed-down step and Ending's effects can act at once                                             | Partly: Ending's effects still act on the interpreter directly                                     | Yes, with one exception: the media and release lifecycle bypasses the channel                                                                                                                                       |
| 6. Store, then act                                      | Yes                                                                                                     | Yes                                                                                                | Yes                                                                                                                                                                                                                 |

Read this way, the design work is removing exceptions to six rules. Rules 1, 4
and 5 need Ending to address the flow, and through it the kit, instead of
containing the kit directly. Alternatives considered: one machine per interview
(merging Level 1 into each flow) re-implements the end in every flow and lets a
buggy flow block it; a pipeline in Pipecat's style suits the inside of a kit but
spreads decisions across stages; separate actors exchanging asynchronous
messages recreate the hand-off, which is close to today.

### Why the model did not surface earlier

The same model was written down in August as intent.
[Voice Runtime architecture](voice-runtime-architecture.md#stable-responsibility-model)
names three responsibilities: the media and turn pipeline (the kit), the
interview coordinator (the flow) and the completion kernel (Level 1), with the
rules that "media reports semantic observations rather than deciding business
ending", "the coordinator requests speech or completion rather than
manipulating finalization fields" and "the completion kernel emits semantic
media commands rather than importing a vendor pipeline".
[Question-flow orchestration](interview-question-flow-orchestration.md) adds
that "finalization should pre-empt progression through one boundary". The code
drifted from it: the conversation-machine spike (#729) and the production plan
put the move decision in Runtime with a durable hand-off, so the kits had to
reconcile handed-down steps and grew sequencing and timers of their own, and
Ending reached into the kits directly. Explanations traced from the code are
case by case because the code is.

### Taking rules 4 and 5 to "yes"

Both gaps have one cause: Ending acts on the kit directly (it contains the kit
before Level 1 decides Stop, and its effects act on the kit's state while the
flow's commands may be in flight). For flow-run combinations:

- **Rule 4.** Skip the pre-decision containment. Level 1 decides Stop, failure
  or a cutoff first; the flow then receives a typed lifecycle event (the
  reason, graceful or immediate) and returns its commands. Stop, failure and
  cutoff behavior become explicit, testable transitions instead of one revoke.
- **Rule 5.** One command channel to the kit. Level 1's Ending effects keep
  their durable attempt records (the "don't repeat" promise) but are delivered
  through the same ordered interpreter queue as the flow's commands, and the
  flow's commands are refused once the phase is ending, as
  `interviewFinalizationEffectPolicy.ts` already does per stage for effects.
  Level 1's semantics (which effects, when) do not change; only their route
  does.

**Command granularity is a design choice.** Realtime's chain of waits does not
have to become one reducer step and one storage write per acknowledgement. A
coarse command ("move to the next question": settle the reply, update the
session, wait for playout, answer the tool, create the reply) can run as a
fixed sequence in the interpreter and report milestones, as long as it does not
branch on interview state and can be cancelled by a later command. That keeps
the kit deciding nothing while keeping #956's logic readable and the write
count low. Fine-grained events remain available where a decision is needed
between steps.

### Pros and cons of the design

Pros:

- One model with six checkable rules; every event has one decider.
- Fixes land in one place: five of the eight timing issues become one standard
  transition or one flow change; #1022 landed that way in the spike.
- Flows are testable as pure functions (state and event in, commands out)
  without audio; kits are testable as interpreters.
- Level 1 stays intact and independent: a faulty flow cannot block the end.
- It reuses existing patterns (Level 1's reducer and effects, the Conversation
  modules' `evaluate`).
- New behaviors (decision-model advisers, consent, verbatim speech) become
  transitions and commands, with no new node kinds in the kits.
- Migration can go one combination at a time: the spike runs beside the old
  path.

Cons:

- Migration cost: two paths coexisting meanwhile. The designer expected
  several thousand test lines to churn; for the three Cascade pairs it was
  about 700 (+250 / −465).
- Realtime needs its own interpreter and a decision about flow state across a
  side-connection reconnection; fine-grained states would hurt readability and
  add writes unless coarse commands are used.
- A few reactions faster than a decision stay as interpreter guards, a named
  exception to rule 2.
- Rules 4 and 5 touch Ending's delivery, the most guarded code in Runtime.
- A stored-format change carries a rollback hazard.
- The first spike phase regressed two closing details (a provider failure
  during Goodbye recorded "closing interrupted" rather than the provider code,
  and the closing deadline relied on Runtime's alarm alone); the second phase
  fixed both, with tests.
- Runtime keeps its step dispatch until every execution has moved, so the
  migration adds code until Realtime moves too (measured in phase 2).
- Product's Original on Realtime needs paid verification before it moves.

### A second, bounded spike phase

Free, on stand-ins, Cascade only, with exit criteria:

1. Rules 4 and 5 to "yes" for flow-run combinations, as above.
2. Port Goodbye and Original on Cascade to flows, then delete the Cascade kit's
   step-entry machinery and measure the net change in lines.
3. Fix the two closing regressions, with tests.
4. Realtime on paper only: its interpreter with coarse commands, and its
   reconnection policy, with the question move written both ways against
   `conversing.test.ts`.

Continue to a plan and issues if Cascade satisfies all six rules with a net
deletion and the reference-session, Lab-session and Cascade stand-in voice
suites pass; otherwise stop and land #1018 and #1022 on package 7.

### Phase 2 result (2026-11-04): stop

Five commits on `spike/flow-reducer` (`b789b6e`, `d5f2668`, `ee00783`,
`173b224`, `3197393`) move Goodbye, Original and Questions on Cascade to flows.
One exit criterion is met, one partly, and the net deletion is not.

| Exit criterion                  | Result                                                                                                                                                                 |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cascade satisfies all six rules | Rules 2–6 met with named exceptions; rule 1 only partly (see the rule table and below)                                                                                 |
| Net deletion of production code | **Not met: +1,150 / −717, +433 net** against `24c25f2`                                                                                                                 |
| Free suites pass                | Met: `pnpm check` (3,315 tests), `anti-slop:diff`, reference session 3/3, Lab session 4/4, Cascade stand-in voice sets for Original (7), Goodbye (3) and Questions (3) |

**How the inbox is implemented.** The spike built no new inbox. It reuses
Runtime's existing entry: the kit's events, the browser's Stop and the clock's
alarm all reach `acceptObservation` or the alarm handler, each wrapped in
`coordinatorStep`, which runs a step to completion without yielding inside the
single-threaded Durable Object. That entry exists in package 7. What the spike
changed is what bypasses it: the Cascade kit's references to reply identity,
input-closure claims, completion callbacks and `current()` went from 15 at
`24c25f2` to none, so completions now arrive as events. What it did not change:
the Cascade session still reads and writes Runtime's record directly in 12
places, as at `24c25f2` (call identity, generation, start time, the opening
claim and markers, input eligibility and other reads). The phase-2 scorecard
named only three of these. Ordering across emitters comes from the Durable
Object and run-to-completion steps, not from a queue; whether two steps can
interleave at a step's real asynchronous points was not checked.

What changed:

- **One ordered channel.** The flow's commands and Ending's operations enter one
  queue with one consumer, in arrival order. A per-phase table, modelled on
  Level 1's effect policy, refuses the flow's commands once the Run is ending.
  Stop still cuts audio at once: beginning the ending wakes a flow command that
  is waiting, and Ending's cut behind it interrupts the running output.
- **A typed ending event.** Containment before the decision is gone for
  Cascade. Level 1 decides Stop, failure, session loss or a cutoff, then tells
  the flow `{kind: "ending", reason, mode}` in the same write that records the
  ending.
- **Level 1 decides every transition.** The flow no longer decides moves: tool
  calls are admitted through the receipt's existing admission and timers
  through the existing runtime transition. The flow is told the step was
  entered and carries it out as `speak`, `listen` and `cut`. The pairs' own
  transition rules disappeared. In this shape, the "flow" is the execution's
  turn sequencer, and the Conversation module, through Level 1, is the
  interviewer.
- **`close_input` stays Level 1's effect.** Level 1 releases it to its own
  effect runner when the execution runs flows, instead of the host claiming it.
  That deletes the second dispatch path.
- **Deleted from the Cascade kit and session:** step entry, phase start, the
  closing machinery, containment, node types and the tool calls held until a
  reply ended. Seventeen kit unit tests for those contracts were retired; the
  behaviors are covered at platform level only.
- **Closing regressions fixed.** A provider failure during Goodbye records the
  provider's code again. The closing speech is bounded locally by the deadline
  Runtime passes, and the late cut is applied through the same timer path as
  the alarm, so the two cannot diverge. The wait for the last answer to settle
  before the closing still has no local bound.
- **Behavior changes:** Goodbye's and Original's tool calls are admitted while
  the reply streams, not at its end, so Goodbye's speech is cut earlier; a
  failure now also records a `sideband_failed` diagnostic.

Where the growth sits (checked by the parent session):

| Area                  | Change                                                                         |
| --------------------- | ------------------------------------------------------------------------------ |
| Cascade kit and pairs | +765 / −703 (+62): the flow (339 lines) replaces about as much kit code        |
| Runtime and host      | +385 / −14 (+371): flow hosting, the ending event, contracts, the failure code |
| Phase 2 alone         | +607 / −1,305 (−698), against phase 1's head                                   |

Runtime deletes almost nothing because Realtime still uses every step-dispatch
field. The node-only code in the coordinator is about 480 lines
(`#dispatchNode` is 377, `recoverNodeExecution` 59, the dispatch contract about
48); `#finishNode` is shared with flows. Deleting it requires moving Realtime,
which adds its own flows and a command interpreter, so the end state would be
near break-even. That end state was not measured.

The parent session re-ran the Cascade platform files, the Cascade kit tests and
the Original and Goodbye Runtime tests on the final head: 138/138.

### Realtime on paper

A separate agent designed Realtime against `conversing.test.ts` without
changing code:

- **Coarse commands.** "Move to the next question" is one command: a fixed
  sequence in the kit that never branches on interview state and reports its
  progress. About 10 lines of new structure, against about 40 plus three
  changes to event translation for one command per acknowledgement. Today's
  "play to the end" and #1022's "the move wins" differ by one field
  (`speech: "play_out" | "cut"`).
- **Reconnection.** Losing the side connection while live already ends the Run,
  so flow state never has to survive one. Keep flow state in memory, plus a pure
  `restore` from Level 1's record, to keep the restart exception without a
  stored-format change.
- **Rules.** Rule 2 holds in the interview sense; the kit still reacts to
  provider state. Rule 1 holds loosely: the kit resolves its own waits before
  Runtime stores the event, a declared exception. Of four decisions left in the
  kit, ending the interview on a failed reply moves to the flow; three closing
  judgements stay in the kit if they are reported as command failures.
- **Original on Realtime** issues no commands and keeps today's six-second
  cleanup. Proving it unchanged needs a new with-and-without comparison test and
  paid runs (Original A–F, Product A–F).
- **Effort (designer's estimate):** groundwork 2–3 days, Questions 3–4, #1022
  1–2, Goodbye about 1, Original 1–2: about 8–12 days.

### Phase 3 result (2026-11-05): holds on Realtime for Questions

Four commits on `spike/flow-reducer` (`546ddaf`, `8d82ec0`, `3c9a88a`,
`c6ae6df`) run Questions on Realtime as a flow. Goodbye and Original on Realtime
stay on the node path, unchanged; flow-running is now chosen per pair. None of
the stop conditions was hit: flow state stays in memory and a restart restores
it from Runtime's dispatch record; Level 1's decision code
(`interviewFinalizationFSM.ts`) is untouched; the `move` command never branches
on interview state; no model-facing wording changed.

- **Coarse commands.** `move` and `close` are fixed sequences in the kit,
  parameterised by the step, its content and `speech`. `move` is 155 lines
  against 129 for the old entry; the paper's "about 10 lines" was pseudo-code.
- **#1022** is `speech: "cut"`: the move cancels the calling reply, clears its
  audio and truncates its item. A deliberate `play_out` makes the new test
  fail.
- **Rules 4 and 5.** The typed `ending` event reaches the flow after Level 1
  decides; a command-policy table governs the one channel; ending the interview
  on a failed reply moved from the kit into the flow as a proposal; the closing's
  judgements stay in the kit but are reported as command failures.
- **The inbox experiment was kept.** A command's waits settle when a receipt
  answers them, but the command resumes only after Runtime has stored that
  receipt. One Questions scenario changed its timing; a new test fails without
  the hold. Risk: if a held receipt is never handed off, its command waits
  until the session closes; no test reaches that case.
- **Five small Runtime additions**, none in Level 1's decisions: the entry
  carries the step's identity and trigger; a flow may name a reply's step on
  the receipt that scoped it; a tagged reply is scoped on its first receipt; the
  translator keeps the operation tag on reply events; a failure fact carries its
  step so the controller's fence no longer drops the closing's deadline failure.

Rules on Realtime for Questions: 2, 3 and 4 hold with named exceptions; 5 holds
as a policy rather than a queue (the kit's reflexes interleave with commands);
6 holds inside commands after the experiment; 1 mostly holds: on arrival the
kit still runs standing reflexes (cancelling automatic or stale replies,
keeping output stopped) and classifies participant input.

| Check (on `c6ae6df`)                                  | Result                      |
| ----------------------------------------------------- | --------------------------- |
| `pnpm check`                                          | pass, 3,315 tests           |
| `pnpm anti-slop:diff` against `24c25f2`               | pass, 33 files              |
| Reference session, Lab session                        | 3/3, 4/4                    |
| Cascade platform and kit tests                        | 98 passed                   |
| Realtime kit and conversation tests (parent's re-run) | 366/366                     |
| Voice runs required by the verification guide         | not run: paid, and need UDP |

| Size (production)               | Change                     |
| ------------------------------- | -------------------------- |
| Phase 3, Realtime kit and pairs | +1,161 / −249 (+912)       |
| Phase 3, Runtime and host       | +146 / −47 (+99)           |
| All phases against `24c25f2`    | +2,418 / −970 (**+1,448**) |

The Realtime session file grew from 1,702 to 2,078 lines because it now runs
both the node path (Goodbye, Original) and the flow path (Questions); the new
flow is 397 lines. Tests: `conversing.test.ts`'s nine cases drive `move`; one
Questions scenario holding a Goodbye report past the closing deadline was
retired (Goodbye keeps it); three scenarios expecting no update before the
calling reply ends now expect it at once under #1022.

Behaviour changes and open risks: final input at the closing is settled with
no item rather than the last committed one (different only if an older
transcription is pending); under #1022 the question's update goes out before
the calling reply settles, a cancel can race a finished reply (logged, not
fatal), and the truncation point is estimated from when audio started; a
restored closing does not receive Runtime's held input-closure record
(untested); containment does nothing for a flow pair; the hold adds one Durable
Object write to each protocol step, unmeasured. The hold is implemented with a
module-level variable during synchronous observation, acceptable for a spike.

Unproven without paid Realtime runs: OpenAI's real event ordering and
cancel races, whether truncation trims audio and transcript over WebRTC, the
hold's latency, acknowledgement matching against real `session.updated`
events, buffered speech at Goodbye, and the required `questions-E`,
`goodbye-F` and `original-E` runs.

## Pipecat in two layers (observations)

**The pipeline is dataflow.** A linear chain of `FrameProcessor`s, run by a
`PipelineWorker` (`src/pipecat/pipeline/worker.py`). Each processor has a
priority queue (`FrameProcessorQueue` in
`src/pipecat/processors/frame_processor.py`): system frames (`InputAudioRawFrame`,
`InterruptionFrame`, `CancelFrame`) are handled at once and survive
interruptions; data and control frames are processed in order, and an
interruption drops those marked interruptible. A frame moves downstream or
upstream one hop at a time.

One cascade turn: the input transport pushes audio; speech input emits
`TranscriptionFrame`s; the user aggregator decides the turn is over (by
default with the Smart Turn model), adds the words to the shared context and
sends `LLMContextFrame` downstream; the model emits `LLMTextFrame`s; text-to-
speech emits `TTSAudioRawFrame`s; the output transport plays them and emits
`BotStartedSpeakingFrame` and `BotStoppedSpeakingFrame` in both directions; the
assistant aggregator adds the reply to the context. A tool result is written
into the context by the assistant aggregator, which then pushes
`LLMContextFrame` upstream for the next inference, waiting until the bot has
stopped speaking (`services/llm_service.py`, `LLMAssistantAggregator`).

**Flows is a state machine.** `FlowManager` (`src/pipecat/flows/manager.py`) is
a plain object outside the pipeline. Its control state is `current_node`, plus
a data dictionary, both in memory. It never processes frames. A transition:
the model calls an edge function; its handler returns `(result, next_node)`;
once the result is in the context and no other call is in progress,
`FlowManager` runs the node's pre-actions, queues
`LLMMessagesAppendFrame` or `LLMMessagesUpdateFrame` (append or reset),
`LLMSetToolsFrame` and, if the node replies at once, `LLMRunFrame` at the
pipeline's head, and sets `current_node`. `tts_say` queues `TTSSpeakFrame`;
`end_conversation` queues `TTSSpeakFrame` then `EndFrame`, which leaves only
after the audio ahead of it. Post-actions wait for `BotStoppedSpeakingFrame`
to reach the end of the pipeline (`flows/actions.py`). Nothing is persisted.

| EventPulse concept               | Pipecat's closest analogue                                                         |
| -------------------------------- | ---------------------------------------------------------------------------------- |
| State                            | A Flows node, `current_node`, in memory; no event queue, no exit actions           |
| Event that triggers a transition | An edge function's handler returning the next node, or `set_node_from_config()`    |
| Entry action                     | `pre_actions`, then the context and tools rewrite, then `LLMRunFrame`              |
| After the reply has played       | `post_actions`, released by `BotStoppedSpeakingFrame`                              |
| Kit operation                    | The processors themselves (speech input, model, speech output, transports)         |
| Graceful end and Stop            | `EndFrame` (queued behind audio) and `CancelFrame` (system frame, jumps the queue) |
| Out-of-band notification         | Event handlers (`on_user_turn_stopped`, `on_client_connected`) and observers       |
| Durable record                   | None                                                                               |

So frames are the media layer and correspond to the inside of EventPulse's
kits. Flows corresponds to the Conversation modules and is the same kind of
thing. Two differences: a Flows node acts on the execution directly (it can
say "speak this text", because it may assume a text-to-speech step), and Flows
runs next to the audio and keeps nothing durable. Flows does not support
OpenAI Realtime or other speech-to-speech models, because it changes nodes by
rewriting the model's context and tools mid-session
([Flows introduction](https://docs.pipecat.ai/pipecat/flows/introduction)).

## Where EventPulse's flow runs today (observations)

**Runtime runs two reducers; the kits run none.** At one ordered entry point in
the Durable Object, Runtime runs Level 1's reducer
(`advanceInterviewFinalization`, lifecycle and closure) and the Conversation's
reducer (`evaluate`, conversation moves), and writes both results in one
aggregate update. The kits are imperative code: Cascade's turn-taking loop
speaks then listens; Realtime's session is event handlers and waits. Audio,
partial transcripts and synthesis chunks stay in the kits; Runtime receives the
meaningful events (final participant words, replies with their tool calls,
output delivered or cancelled, failures, usage).

**Each move is decided in Runtime and handed to the kit.** Both run in the same
Durable Object, so this is not a network hop; it is a hand-off between two
components with their own timing. Runtime admits the tool-call receipt,
evaluates the Conversation, persists the visit
(`conversationVisit`, `conversationNodeExecution`) and dispatches the next
node to the kit (the step record goes pending, then claimed, then complete or
failed). The dispatch
(`NodeDispatchInput` in
[`implementationContracts.ts`](https://github.com/meaningfool/eventpulse/blob/24c25f2dacd7d1ef76f5839e8c0968cb03451bff/worker/runtime/implementationContracts.ts))
carries a deadline, a reporter, completion and failure callbacks, the reply and
tool call that caused the node, the input-closure state, and two hooks the kit
uses to coordinate with Runtime's Ending (`claimInputClosure`,
`observeOutputIdentity`). The kit then has to fit the new node around speech
already playing. On Cascade, tool calls are collected while the reply streams
and reported when it ends
([`turnTaking.ts`](https://github.com/meaningfool/eventpulse/blob/24c25f2dacd7d1ef76f5839e8c0968cb03451bff/worker/providers/cascade/turnTaking.ts)),
so the kit cannot know a call is a move until Runtime dispatches the next node.
That is why #1022 ("the move wins") is hard today.

**The stored records buy closure, not resumption.** Cascade's session states that after a
restart "Nothing reconnects, resumes or replays"
([`runtimeSession.ts`](https://github.com/meaningfool/eventpulse/blob/24c25f2dacd7d1ef76f5839e8c0968cb03451bff/worker/providers/cascade/runtimeSession.ts)),
and the interview ends interrupted. A live Realtime interview with activity
also ends interrupted after a restart. One exception: if the next step was
decided but not started, or the interview timer is overdue at restart, Runtime
reconnects the side connection and runs that step, for example Goodbye. The
[crash-recovery research](voice-runtime-simplification/07-crash-recovery-policy.md)
already noted that Product "does not resume conversation". Otherwise the
durable records serve the transcript (which step each piece of text belongs
to) and the ending's evidence.

**The split itself is small; the machinery around it is not.** Production
lines, by `wc -l`, excluding tests, type checks and test support:

| Part                            | Lines |
| ------------------------------- | ----: |
| Conversation modules            |   662 |
| Pairs                           |   560 |
| Registry                        |   760 |
| Cascade kit                     | 3,794 |
| Realtime kit                    | 6,335 |
| Runtime: finalization           | 8,039 |
| Runtime: conversation machinery | 4,543 |
| Runtime: everything else        | 7,501 |

Tests add about 51,000 lines, 41,000 of them in Runtime.

**Package 7 already has a node catalog, unnamed.** Both kits offer the same
three operations (conversing, closing, finishing by default), and Runtime's
durable node record has exactly three kinds: `ordinary`, `finishing`,
`retained_output`
([`conversationNode.ts`](https://github.com/meaningfool/eventpulse/blob/24c25f2dacd7d1ef76f5839e8c0968cb03451bff/worker/runtime/conversationNode.ts)).
The six pairs differ only in names and one predicate in Original's finishing.

## Durability, defined

An earlier analysis (2026-10-26, "what durability buys EventPulse") split
"durability" into four promises:

| Promise            | Meaning                                                                         | Needs stored state?             |
| ------------------ | ------------------------------------------------------------------------------- | ------------------------------- |
| **Survive**        | Decisions outlive the Durable Object: a restart keeps the end reason and result | Yes                             |
| **Don't repeat**   | A retry never sends the same command twice                                      | Partly                          |
| **Tell the truth** | One end reason; a transcript marked complete or incomplete                      | No; needed even without crashes |
| **Always finish**  | Deadlines and backstops; a Run never stays live forever                         | Only the deadline itself        |

**Closure** is the goal: every Run reaches exactly one truthful outcome and a
delivered result, never an unknown state (the repo's word for each obligation
reaching that state is "settle"). Durability is the means that keeps closure
true across a restart or deploy. It is not resumption.

It applies at two levels:

- **Level 1, the Run lifecycle** (Runtime, every execution): startup, live,
  ending, finalizing, ended, published. Stored: the accepted start, the first
  end reason to win, deadlines as alarms, final input and output obligations,
  the frozen transcript, usage, the publication outbox. This is the completion
  kernel; it buys closure, and every design keeps it.
- **Level 2, the live conversation inside "live"** (Conversation and
  execution). Stored: the active step (visit), the step handed to the kit and
  its status (pending, claimed, complete, failed, uncertain), which tool call caused
  which move, step timers. It mainly serves Level 1: Ending must know whether a
  closing was underway, which reply to wait for, and which text belongs to
  which step.

| Level 2 record                                               | Promise                     | Needed if the flow decided moves itself? |
| ------------------------------------------------------------ | --------------------------- | ---------------------------------------- |
| End reservation (reason, triggering reply and call, cutoffs) | Survive, tell the truth     | Yes, as a recorded fact                  |
| Closing deadline                                             | Always finish               | Yes, as an alarm                         |
| Text attribution to steps; tool-call records                 | Tell the truth              | Yes, as facts the flow reports           |
| Runtime being the one that decides the move                  | None by itself              | No                                       |
| The pending → claimed step hand-off                          | Don't repeat across a crash | Only for the Realtime restart exception  |

## Where the hand-off came from

Level 1 is built as a reducer with effects as data:
`advanceInterviewFinalization(aggregate, observation)` returns the new
aggregate, effects and events (`interviewFinalizationFSM.ts`); effects are
stored as pending records and run by `runInterviewFinalizationEffect`
(`interviewFinalizationEffectRunner.ts`), which records an attempt first and
names its crash points so an effect is never blindly repeated;
`interviewFinalizationEffectPolicy.ts` says which effects each stage may store
or run. That discipline is right for effects that must not repeat across a
crash, such as hanging up the provider or delivering the result.

The October conversation-machine spike
([#729](https://github.com/meaningfool/eventpulse/issues/729)) extended it to
conversation moves: its host contract made "durable logical progress and native
dispatch admission" mandatory, with the host committing "machine/execution
checkpoints and native command intent before admitting dispatch", and execution
handlers that "do not choose the next state". The production plan built from
that spike: "Runtime durably admits transitions and command intent/claims
before I/O"
([`conversation-production-promotion.md`](https://github.com/meaningfool/eventpulse/blob/24c25f2dacd7d1ef76f5839e8c0968cb03451bff/docs/plans/conversation-production-promotion.md)).
Work within a step already runs in the kit "with no per-turn durable claim".
The spike's assessment (#736, PR #746) already separated durable logical state
from actual session or media continuation.

## How events travel today, per execution (observations)

Traced at `24c25f2`.

**Where events are routed.**

|                                | Cascade                                                                                                                          | Realtime                                                                                                                                 |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Raw events arrive at           | `mediaSession.ts` `#receive` (browser audio); the Soniox, OpenAI Responses and Soniox speech-output adapters                     | Audio and playback go browser ↔ OpenAI and never reach EventPulse; sideband events arrive at `session.ts` `#arrive`                      |
| What decides what Runtime sees | `turnTaking.ts` (what becomes a turn-taking event) and `runtimeSession.ts` `#report` / `#observe`                                | `normalizeProviderRuntimeObservation` (`providerEvents.ts`); with `observeAllProviderEvents`, every parseable sideband event is reported |
| Stays in the kit               | Partial tokens, end-of-turn detection, text deltas, audio chunks, tool calls until the reply's stream ends, the kit's step state | The kit's waits, input-closure state, automatic cancel after Stop, receipts from retired connections                                     |
| Ordering                       | One queue (`#deliver`); the loop waits until Runtime has taken each report                                                       | One stream per connection (`#handOff`); the kit's own waits resolve in `#arrive`, before Runtime receives the same receipt               |

**Runtime's entry for one kit report** (`#acceptObservation` in
`interviewFinalizationCoordinator.ts`, inside `coordinatorStep`):

1. on Stop, contain the kit's current step first;
2. apply any overdue deadline (`#applyOverdueWorkBeforeIncoming`), the only
   planned yield;
3. the Conversation: attribute the receipt to a step, interpret tool calls
   through the pair, run `evaluate`, enter the new step
   (`prepareConversationReceipt`, `interpretConversationReceipt`,
   `enterConversationNode`);
4. Level 1: `advanceInterviewFinalization` on the result;
5. one storage write;
6. if a step was entered: write "claimed" and hand it to the kit, synchronously,
   through the pair (`#dispatchNode`);
7. effects run later, when the kit reports its queue drained.

Some paths bypass that entry: `observeOutputIdentity` and `claimInputClosure`
write directly without Level 1, `onComplete`/`onFailure` arrive as callbacks,
and the kits read Runtime state from storage. Stop is decided by Level 1 alone
(the Conversation runs only for diagnostics). The interview deadline (an alarm)
runs `evaluate` and enters the Goodbye step without Level 1. The closing
deadline is enforced twice, by Runtime's alarm and by a local timer in each
kit, which race.

**Example: the participant answers, the reply calls `next_question`.**

- _Cascade._ The reply streams to speech; when the model's stream ends, the kit
  reports `reply_generated` with the tool call; Runtime runs the Conversation
  (question 2), Level 1, one write, and hands question 2 to the kit; the kit
  marks the step "entering" and bounds it by the interview deadline; when reply 1
  finishes playing, `startPhase` checks the step is still current (reading
  storage), attributes the next reply directly (`observeOutputIdentity`, no
  Level 1), and speaks question 2.
- _Realtime._ `function_call_arguments.done` reaches `#arrive`, which queues it;
  Runtime runs the Conversation (question 2), Level 1, one write, and hands
  question 2 to the kit; the kit then runs a chain of waits, each resolved in
  `#arrive` before Runtime sees the same receipt: the reply's `response.done`,
  a `session.update` with question 2's instructions and its acknowledgement,
  the end of playout (`output_audio_buffer.stopped`), the tool's answer, a
  tagged `response.create`, the new reply's identity (written directly), and
  a restoring `session.update`.

**Example: the interview deadline while question 2 is spoken.** Runtime's alarm
runs `evaluate` (Goodbye), enters a finishing step that names question 2's
reply as cut and closes input, writes, and hands the closing to the kit. The
kit claims input closure, cancels question 2's reply, settles the last answer,
speaks Goodbye (Cascade: through the model today; Realtime: a tagged reply),
and reports `goodbye_completed`; the Conversation then completes and Level 1
starts Ending with `timebox_reached`.

**The same examples in the reducer variant.** The kit's callbacks, the
"claimed" write, the three imperative containment calls and the kit's
sequencing logic (Cascade's `converse`/`startPhase`/`boundEntry`/`close`;
Realtime's conversing and closing wait chains) become flow transitions and
commands, and every kit report goes through the one entry. The raw filtering in
the kits, the two queues, Level 1's Ending effects and the alarm path stay. On
Realtime, each acknowledgement in the chain above becomes its own event, flow
step and storage write, so a write now sits between consecutive commands; the
added latency must be measured.

## Four tighter designs

Each was designed against package 7's code with the same constraints: #1025,
#1022 and #1018 as decided; Product's Original on Realtime unchanged; Runtime's
completion kernel kept.

| Concern                     | Today                    | A: node library per execution             | B: shared node catalog                      | C: flow as plain code                      | D: frame pipeline                        |
| --------------------------- | ------------------------ | ----------------------------------------- | ------------------------------------------- | ------------------------------------------ | ---------------------------------------- |
| Interview structure         | Shared pure Conversation | Per execution, same table twice           | Shared flow graph                           | Per execution, ordinary code               | Cascade flows; Realtime keeps package 7  |
| Who decides a transition    | Runtime, then dispatches | Runtime; node pre-checks `wouldMove`      | Runtime; node pre-checks `liveExits`        | The flow; Runtime records steps, owns ends | Node manager in the Cascade session      |
| What a node can do          | Declare prompt and tools | Call its execution's contract, with hooks | Run its type's per-execution implementation | Anything the kit's flow API offers         | Queue frames and actions                 |
| Flow position durable       | Yes                      | Yes                                       | Yes                                         | No; only the end reservation               | No (Cascade)                             |
| Code (designers' estimates) | –                        | About −1,000 / +500                       | 1,500–2,000 changed, small net drop         | About −2,300 / +900                        | About +1,700; 4,300 test lines rewritten |

**A. One node library per execution** (Pipecat Flows style). Cascade offers
`llmTurn`, `say`, `finish`; Realtime offers `converse`, `repeat`, `finish`.
Flows are written per execution. Only Runtime's observation vocabulary, the
part of a node Runtime sees, and the input formats are shared. It removes the
costly indirection (pairs, the handler and reporting layer, a shared content
type carrying OpenAI's stored prompt) and gives #1022, #1025 and Clef natural
homes through node hooks (`onToolCall` mid-stream, `beforeReply`). It pays by
duplicating the interview's structure, the one part that really is
execution-independent. Its designer recommends it if experiments happen mainly
on Cascade.

**B. One flow language, a shared node catalog.** Flows are written once from
catalog types (`converse`, `close({ sentence })`, `finish`), each with a
contract and one implementation per execution. Pairs disappear. It is largely
package 7 with node kinds made explicit, so it is cheap. Its full form adds a
third version axis and drifts toward a lowest-common-denominator catalog or a
Cascade catalog with a Realtime appendix, and it keeps cross-execution sharing
as the organizing principle. Its designer recommends only a thin version.

**C. A flow is plain code.** Each interview type on each execution is one
Effect module that drives its kit; Runtime keeps time, Stop and the end
reservation, and the flow decides everything else. The Runtime-to-execution
contract shrinks to about five operations and a flow reads top to bottom. The
cost is a risky kernel refactor: visit identity runs through the transcript
inventory, tool-call records and the persistence decoder, and a tool call and
its transition stop being one transaction, so Stop can win in between. One
Realtime recovery case is lost. Its designer judges it the best fit for the
user's intent, if Clef or a consent flow is next.

**D. A Pipecat-style frame pipeline in TypeScript.** Cascade's turn-taking
loop is half-duplex (speak, then listen); about 480 of its lines carry audio
and about 350 more handle transitions Runtime decides. Effect fiber
interruption already cancels the model, synthesis and playback together.
Realtime cannot join because its audio never passes through Runtime. As a full
pipeline, it costs more than it returns. Four Pipecat ideas transfer without
frames:

1. speak a fixed text without the model (#1025 on Cascade);
2. a graceful end waits for the end of speech plus a margin, while Stop cuts at
   once (#1018);
3. a move interrupts: a decisive tool call cuts the speaking fiber (#1022);
4. only spoken words enter the model's history; the transcript keeps the
   generated text.

## Six cases

| Case                                 | Today                                          | A                                | B                                      | C                                       | D                          |
| ------------------------------------ | ---------------------------------------------- | -------------------------------- | -------------------------------------- | --------------------------------------- | -------------------------- |
| Goodbye is a fixed sentence (#1025)  | Workable: shared content type grows            | Natural: `say`, `repeat`         | Natural: `close({ sentence })`         | Natural: `kit.close(closing, sentence)` | Natural on Cascade         |
| "The move wins" (#1022)              | Awkward: kit learns of the move after dispatch | Workable: hook plus pre-check    | Workable: edge says cut, pre-check     | Natural: `converse` returns at the call | Natural on Cascade         |
| Clef advises each turn (Cascade)     | No home                                        | Natural: `beforeReply` hook      | Workable: Cascade-only slot            | Natural: listen, advise, reply          | Natural: advisor processor |
| Swap Soniox TTS                      | Natural                                        | Same                             | Same                                   | Same                                    | Same                       |
| Warm-up, consent, Questions, Goodbye | Awkward: new Conversation, pairs, kit ops      | Workable: `decide` per execution | Workable: new types on both executions | Natural: code; Questions loop copied    | Workable on Cascade        |
| Original on Realtime for Product     | Works                                          | Migration                        | Migration                              | Migration                               | Untouched                  |

In every design, a consent "no" needs a new end reason, which is a product
decision, and new advisor, consent or closing-wrapper wording needs the user's
approval.

## Where the four designs converge

1. **The Conversation modules are not the cost; the boundary they imply is.**
   The cost is the indirection around 660 lines of pure modules: pairs, the
   handler and reporting layer in admission, a shared content type carrying
   OpenAI's stored prompt into Runtime, and kit operations with no room for
   node-local behavior.
2. **Every design that handles #1022 well lets the code that knows the
   execution act before the hand-off.** A and B use a pre-check; C and D move
   the decision to that code. A pre-check is a sign the decision sits in the
   wrong place.
3. **What matters is who decides, not whether the position is stored.** The
   transcript and ending evidence keep their records as facts reported by the
   flow; Runtime need not make the decision. (The reducer design below still
   stores the flow's state, in the same write.)
4. **The rule the user wants already has a shape:** named node operations per
   execution, each with contract tests before a flow may use it.
5. **Runtime's completion kernel stays and does not shrink** in any design. It
   is the part EventPulse needs and Pipecat lacks.
6. **Provider swapping within a type already works** through Cascade's Effect
   services, and no design changes it.

## The flow as a reducer (fifth design)

Option C's plain code gives up the reducer discipline the project adopted after
earlier timing bugs: with code interrupted from outside, "what if Stop arrives
between the move and the cut?" is answered by interruption rules nobody sees.
A fifth design keeps the reducer and removes the hand-off.

**Shape.** Level 1 is unchanged. The Conversation's reducer becomes a flow
written for one execution: `step(state, event) -> { state, commands, facts }`.
Commands are that execution's kit operations (ask the model with these
instructions, tools and history; speak this text; cut the current reply;
listen; close input and settle the last answer; end after playout). Facts are
what Runtime records for closure (step entered, end requested with its
triggering reply and tool call and closing deadline, tool-call outcome, text
attribution, input settled, closing limitation, completed, failed). The kit
becomes an interpreter that runs commands and reports their completion as
events. Standard lifecycle transitions (Stop, deadlines, failure, session lost)
are written once; a flow adds only its own transitions, reusing its
Conversation module's `evaluate`.

**Where it runs.** Still two reducers at the same ordered entry point. Today,
for a kit report, the Conversation's interpretation and `evaluate` run first,
then Level 1, then one write, then the hand-off; Level 1 alone decides Stop;
the interview-deadline move runs `evaluate` without Level 1 (see the trace
below). In the variant, `flow.step` takes the Conversation's place in that
sequence (it sees the event and the current lifecycle phase, such as an end
already reserved by Stop), Level 1 applies the facts it emits, everything is
written in the same update, and only then are its commands given to the kit:
Level 1's own "store, then run" order. The exact order within the step is one
of the spike's questions. Running the flow before Runtime's
ordering, or treating end requests as asynchronous commands, were both
rejected: the first changes Level 1's input fence and transcript admission;
the second gives every move a pending period during which speech continues.
Today there is no atomicity gap (a tool call and the move it causes are one
aggregate update), and this design keeps that.

**Ending.** Level 1 keeps the final-input obligation, the cutoffs and the first
winner; the flow holds input closure when it starts a closing (replacing
`claimInputClosure`), proposes the closing deadline that Runtime arms, waits for
the closing reply, and reports the settled last answer (replacing
`settleInputClosure`).

**The eight timing issues of packages 5–7, today and in this design:**

| Issue                                         | Today                                           | Reducer design                                         |
| --------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------ |
| #945 Stop, expiry or failure while moving     | Split across the Cascade loop and Runtime       | One standard transition, inherited                     |
| #960 Text of a reply cut by the deadline      | Runtime guesses which reply was cut             | The flow names the reply it cut                        |
| #929 Goodbye at expiry, on Stop, on failure   | Each kit, plus Runtime renaming failure reasons | One closing fragment per kit plus standard transitions |
| #1022 The move wins                           | Both kits, Runtime and the model history        | One Questions transition, plus a mid-stream tool event |
| #1018 Last reply heard to its end             | Three places                                    | One standard finishing phase                           |
| #931 Closing cancelled before its first text  | Level 1 rule                                    | Still Level 1                                          |
| #1030 Answer not yet recognized at Stop       | Level 1 rule                                    | Still Level 1, with a cleaner source                   |
| #956 Realtime's moving reply plays to its end | A sequential wait                               | Explicit states; harder to read                        |

The hand-off is why fixes were spread across both kits and Runtime; the
closure rules stay Level 1 work in any design; Realtime's step-by-step waits
read worse as states. A Cascade restart ends the interview as today. Keeping
the Realtime restart exception moves the dispatch status machine into the flow
rather than removing it.

**Code (designer's estimates).** Out: the 16-field step dispatch, admission
(637 lines), about 650 lines of the coordinator, about 440 of
`conversationObserve.ts`, about 300 of the Cascade loop, about 450 across the
two kit sessions; pairs become flows. In: about 350 lines of flow contract and
standard lifecycle, about 800 for six flows. Level 1, the Conversation
modules, and the kits' connections, media and providers stay. Sharing one
transition table across executions is not worth it: the Conversation module
already is that table.

**Risks.** The flow's view of the current reply and Level 1's must agree (the
flow's facts must win for attribution); a few reactions faster than a decision
stay as interpreter guards; several thousand test lines churn; a stored-format
change has a rollback hazard; Product's Original on Realtime needs paid runs
before it moves.

**Spike.** Free, on stand-ins: host a Questions·Cascade flow with the standard
transitions, applying its facts through the existing `enterConversationNode`,
with Level 1 and Realtime untouched. It passes if #945's 14 platform tests and
the Goodbye closing tests pass unchanged and #1022's Cascade side then lands as
a change to the flow alone. It is killed if the interpreter still needs the old
step-entry machinery or hosting the flow forces a restructuring of Runtime's
observation path.

**Spike result (2026-11-04): passed.** On a local branch `spike/flow-reducer`
from `24c25f2` (commits `ececf69`, `67235c5`, `d9e474a`; pushed as `spike/flow-reducer`),
Questions·Cascade runs as a pure flow hosted at Runtime's ordered entry.

- **No kill criterion hit.** The flow never reaches the old step entry
  (`enterNode`, `boundEntry`, `startPhase`, the `entering` branch, `contain`,
  `claimInputClosure`). The interpreter is the existing `speakOutput` and
  `listenForTurn` behind three commands (`speak`, `listen`, `cut`). Hosting
  added three insertions to `#acceptObservation` without changing its order.
- **Tests.** The variant commit changed no test file; the Questions and Goodbye
  platform tests, the Cascade kit tests and the Questions Conversation tests
  passed (105/105), and `pnpm check` and `pnpm anti-slop:diff` passed.
  Re-run by the parent session on the final head: the two platform files pass
  (25/25).
- **#1022** landed as one kit event (`tool_call_seen`, mid-stream) plus a flow
  change: speech beside `next_question` is cut at once, kept in the transcript
  under its step, left out of the model's history, and question 2 is asked with
  no listening in between. Its tests reverse the old rule: one test changed,
  four scenarios that held "the moving reply still playing" were retired, one
  test was added; a deliberate regression makes the new test fail.
- **Bends.** Level 1 withholds `close_input` during a finishing step, so the
  host claims input closure in the same write that records Goodbye; Stop,
  failure, session loss and closing cutoffs arrive through the existing
  containment call and collapse into one `revoke`; Runtime passes the step
  deadline when it commits, and the interpreter bounds each `speak` by it; the
  flow's state lives in the session and stale decisions are dropped at commit.
- **Size.** 10 files, +1,304 / −100, with nothing deleted yet because the other
  five pairs still use the old path.
- **Open.** A provider failure during Goodbye now records `closing_interrupted`
  rather than the provider code; the closing deadline relies on Runtime's alarm
  alone; neither is tested for flow runs. `test:reference-session`,
  `test:lab-session` and the free Cascade stand-in voice sets were not run.
  Realtime needs its own interpreter, and its side-connection reconnection may
  outlive in-memory flow state.

## Queues and priority

A single ordered queue for decisions raises the question Pipecat answers with
priority lanes. Two kinds of priority must be told apart:

- **Control must not wait behind work.** Pipecat needs a system-frame lane
  because its processors do slow work while holding their queue. In a reducer
  with an interpreter (the Elm architecture's `update` returning commands,
  Redux-loop, sagas), each decision is pure and takes microseconds while slow
  work runs outside as cancellable commands; a Stop waits only behind a few
  decisions, then its "cut everything" command interrupts running work.
- **Reordering decisions is usually unwanted.** If `finish_interview` arrived
  before Stop, the truthful end reason is the agent's. Level 1's first-winner
  arbitration depends on arrival order. EventPulse already has one deliberate,
  time-based priority rule: overdue deadlines are applied before an incoming
  event (`applyOverdueWorkBeforeIncoming`).

Media stays out of the decision queue (control plane versus data plane): the
kit turns audio and transcript fragments into a few meaningful events per turn.
Late events after a cut are ignored by id and phase, where Pipecat discards
queued frames behind an interruption. The same ideas appear in actor systems
(one mailbox, one message at a time; Erlang/OTP, Akka's control-aware
mailboxes; Durable Objects' input gates), statecharts (SCXML's run-to-completion
steps, an internal queue processed before external events, cancellable invoked
services) and Erlang's `gen_statem` (inserted and postponed events).

## Proposal

The design holds on both executions in free tests, but every phase so far has
added code, because both executions now carry both paths. Its payoff, deleting
Runtime's step dispatch and the kits' node paths, needs Goodbye and Original on
Realtime moved too. No open defect requires the redesign: #1022 and #1018 can
land on package 7.

1. **Measure the end state for free before paying for anything.** Move Goodbye
   and Original on Realtime to flows on the spike branch, delete Runtime's step
   dispatch and both kits' node paths, and run the free suites. Continue only
   if the end state deletes more production code than package 7 has, or if the
   user accepts the growth for the clarity of the six rules.
2. **Only then, paid verification:** the Realtime voice runs the verification
   guide requires, with the user's approval, including Product's Original.
3. **Otherwise stop:** keep `spike/flow-reducer` as the reference, land #1018
   and #1022 on package 7, and keep the six rules as the documented target and
   a review rule (a change should not add a kit decision, a direct write or a
   second driver of the kit).
4. **Revisit when** a Realtime change has to rework step dispatch anyway or a
   new combination is added.
5. **Re-abstract on signals:** a shared pure transition table per interview
   type when a structural fix has to be made twice or the copies drift; a
   shared helper at its third copy; a declarative graph when organizers
   configure flows in Product or there are more than about eight flows; durable
   resume if live restarts appear in Product or interviews grow past about
   fifteen minutes.

Decision it needs from the user: run the free end-state measurement (step 1),
or stop now (step 3).

## Limits

- Package 7 was read at `24c25f2`; unpushed local work was not seen, and open
  pull requests such as #1034 may change details.
- The options' line deltas are their designers' estimates. Spot checks
  confirmed: Cascade collects tool calls during the reply; its session states
  that nothing reconnects, resumes or replays; the node record has three kinds;
  the dispatch carries the named hooks.
- The reducer design was produced by one agent against the code; the spikes
  implemented it for the three Cascade pairs and Questions on Realtime, on
  stand-ins and fakes. Paid Cascade and Realtime voice suites were not run. The
  Realtime effort estimate is one agent's, and the full-migration line
  estimates remain the designer's.
- Pipecat behavior comes from source and documentation, not from running it.

## Sources

- [Six-combination consolidation plan](https://github.com/meaningfool/eventpulse/blob/24c25f2dacd7d1ef76f5839e8c0968cb03451bff/docs/plans/six-combination-consolidation.md)
- [Adding a combination](https://github.com/meaningfool/eventpulse/blob/24c25f2dacd7d1ef76f5839e8c0968cb03451bff/docs/operations/adding-a-combination.md)
- [Voice Runtime architecture](voice-runtime-architecture.md) and
  [question-flow orchestration](interview-question-flow-orchestration.md),
  2026-08-31
- Issues #947, #1018, #1022, #1025, #1026; the timing issues #929, #931, #945,
  #956, #960 and #1030
- The conversation-machine spike #729, its assessment #736 and PR #746;
  [`conversation-production-promotion.md`](https://github.com/meaningfool/eventpulse/blob/24c25f2dacd7d1ef76f5839e8c0968cb03451bff/docs/plans/conversation-production-promotion.md)
- [Crash-recovery policy research](voice-runtime-simplification/07-crash-recovery-policy.md)
- [SCXML](https://www.w3.org/TR/scxml/) (statechart event processing) and the
  [Elm architecture](https://guide.elm-lang.org/architecture/)
- Pipecat v1.15.0 [source](https://github.com/pipecat-ai/pipecat/tree/v1.15.0/src/pipecat):
  `frames/frames.py`, `processors/frame_processor.py`, `pipeline/worker.py`,
  `services/llm_service.py`, `flows/manager.py`, `flows/actions.py`
- Pipecat documentation: [pipeline](https://docs.pipecat.ai/pipecat/learn/pipeline),
  [Flows introduction](https://docs.pipecat.ai/pipecat/flows/introduction),
  [Flows actions](https://docs.pipecat.ai/pipecat/flows/actions)
- Cloudflare: [Clef](https://developers.cloudflare.com/changelog/post/2026-10-01-clef-workers-ai/),
  [Clairic](https://blog.cloudflare.com/clairic-extraction-model/)
