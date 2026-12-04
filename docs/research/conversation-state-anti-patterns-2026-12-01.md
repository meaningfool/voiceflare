# Conversation state anti-patterns in other frameworks

Filed on 2026-12-03 for [#1238](https://github.com/meaningfool/eventpulse/issues/1238): research on state-related bugs and anti-patterns gathered on 2026-12-01, behind the [synthesis on structuring conversation logic](conversation-logic-structures-2026-12-01.md) and the [next version plan](../plans/interview-runtime-next-version.md). Sourced findings are kept apart from the researcher's own inferences. Links and versions are as read on 2026-12-01.

Two passes: voice-agent frameworks, then dialogue and workflow frameworks. The rules adopted from them are rules 1 to 10 of the plan's rules for state.

## State anti-patterns in voice-agent frameworks

Research date: 2026-12-01. Scope: Pipecat core and Pipecat Flows (`pipecat-ai/pipecat`,
including `src/pipecat/flows/`, and the archived `pipecat-ai/pipecat-flows`), LiveKit
Agents (`livekit/agents`, `livekit/agents-js`), and the public docs of Retell, Bland,
Vapi and ElevenLabs.

Method: GitHub issue search API (bodies read in full from the API), github.com issue
pages via WebFetch for comments and resolutions, `raw.githubusercontent.com` for
`src/pipecat/flows/manager.py` at `main`, official docs pages read on 2026-12-01.
"Open/closed" is the state on 2026-12-01. Merge status was checked with `is:merged`
searches; where a PR was closed but did not appear as merged, these notes say so.
Quotes are from issue or PR bodies unless marked "(page fetch)", which means a
summarising fetch returned the wording and it was not checked character by character.

Already known and not repeated here: `flow_manager.state` flat dict and FlowError on a
missing `{{key}}`; LiveKit `userdata`/task attributes/coroutine locals and #8595;
Pipecat #6362, #5091, #6578 (and the earlier-notes items #3925, #5700, #4661, #5371,
#5150, #6858, #8307).

---

### 1. The model's context becomes a second source of truth

The app's state and what the model "believes" diverge. Most cases come from an
interruption or cancellation landing between a state change and the context write.

- **pipecat-flows#234** (2026-02-17, closed 2026-02-28)
  https://github.com/pipecat-ai/pipecat-flows/issues/234
  An interrupted transition function: "The LLM responds as if the function completed
  (e.g., "Good, the information has been recorded")" … "But no flow transition occurs —
  the bot stays on the current node". The model believes it moved; the manager did not.
  Fix: **pipecat-flows#237** (merged 2026-02-28) defaults `cancel_on_interruption` to
  `False` for all Flows functions, so they "run to completion even during user
  interruptions". (That default later caused #5700, already known.)
- **pipecat-flows#246** (2026-03-27, closed 2026-07-02): an orphan entry in
  `_function_calls_in_progress` after a barge-in makes `has_function_calls_in_progress`
  stay true, so "The node transition never fires — the flow is stuck".
  https://github.com/pipecat-ai/pipecat-flows/issues/246
- **pipecat#5731** (PR, 2026-09-13, closed unmerged 2026-09-20) diagnosed: when the
  interruption drops `LLMSetToolsFrame`, "the LLM runs the **new** node while still
  advertising the **previous** node's tools … `FlowManager` and the LLM service
  disagree about which tools are live for the rest of the call."
  https://github.com/pipecat-ai/pipecat/pull/5731
  Fix that landed: **pipecat#5835** (frames carry an `interruptible` flag) and
  **pipecat#5837** (merged 2026-09-18): Flows queues the node's context frame and tools
  frame as uninterruptible "so the functions the LLM can call always match the node
  it's on". https://github.com/pipecat-ai/pipecat/pull/5837
  Same class: **pipecat#5263** (2026-08-09, closed 2026-11-30): interruption drops the
  control frames that decrement the Flows "ongoing actions" counter, so `post_actions`
  "never run again for the rest of the session". Fix: #5912 "Keep Flows action
  completion frames through interruptions" (merged).
- **pipecat#6383** (open, 2026-10-26) and **pipecat#6505** (2026-10-31, closed "not
  planned" 2026-11-20): a cancelled tool call is written to context as `CANCELLED` even
  when its side effect already happened. Refund test: committed 5/5 while in flight, the
  agent said "The refund was canceled". #6505 measured that "Mm-hmm." / "Okay, thank you."
  / background TV cancel the call and the agent then says something false (e.g. 38 of 40
  runs for "Okay, thank you."). `CANCELLED` "reads to the model as "this didn't happen"".
  https://github.com/pipecat-ai/pipecat/issues/6383 ,
  https://github.com/pipecat-ai/pipecat/issues/6505
  Response: maintainer (page fetch, 2026-11-20) "We don't plan to add tool-call-specific
  turn gating or a "point of no return" API"; wording fixes **#6623** ("Tell the model a
  cancelled sync tool call has an unknown outcome") and **#6693** ("Settle a cancelled
  function call with what is known of its outcome") are both open PRs.
- **pipecat#4936** (2026-07-02, closed 2026-08-13): `function_call_timeout_secs` posted
  a `None` result but left the handler running as a zombie; "its late result is silently
  dropped (double-side-effect risk)". Fix **pipecat#5291** (merged 2026-08-13): the
  handler is now cancelled, and "A result reported after a call has settled … is
  rejected at `LLMService`". https://github.com/pipecat-ai/pipecat/pull/5291
- **livekit/agents#6424** (open, 2026-07-14) and **#8272** (open, 2026-10-29): with
  realtime models, an interrupted reply is dropped from the local `chat_ctx` but stays in
  the provider's server-side conversation. "On the next turn the model believes it said
  something the user never heard." #8272 points at a `TODO(theomonnom): remove the
  message from the serverside history` still on `main`.
  https://github.com/livekit/agents/issues/6424 , https://github.com/livekit/agents/issues/8272
- **livekit/agents#3702** (2025-10-22, closed 2026-03-14): tool results lost on
  interruption, so the model re-ran `create_reservation` and created duplicate orders.
  **livekit/agents#6227** (merged 2026-06-26): when a tool from an earlier turn is still
  running, LiveKit injects "an ephemeral in-progress `function_call`/`function_call_output`
  pair … into the copy of the chat context fed to the LLM only. It is recomputed every
  turn and never persisted or forwarded, so it is superseded as soon as the real output
  lands and a placeholder can never go stale." This is the clearest primary-source
  example of _context derived from state per inference_.
  https://github.com/livekit/agents/pull/6227
- **livekit/agents#8827** (open, 2026-11-28): a tool result stays in the chat context
  when the user cuts off the reply that tells it, "and the model treats it as said", so
  the user never learns, e.g., that a cancellation failed. Proposal: hold each result
  until a speech that tells it plays out; otherwise add a note of what was heard and what
  is still owed. Narrower PR **#6859** (open, 2026-08-14) adds
  `{"output": …, "reply_interrupted": true}`.
  https://github.com/livekit/agents/issues/8827
- Spoken text vs context:
  - **pipecat#4996** (2026-07-10, closed 2026-11-17): played TTS text lost from context on
    interruption, "the bot audibly repeats itself".
  - **pipecat#3023** (2025-11-11, closed 2026-02-18): text spoken before a tool call
    never reaches the context.
  - **pipecat#4261** (2026-04-09, closed 2026-06-10): word-timestamp TTS frames without
    punctuation "become the canonical assistant message stored in `LLMContext`".
  - **livekit/agents-js#2457** (2026-09-09, closed 2026-09-10): an interrupted reply is
    committed to ChatContext twice.
  - **pipecat-flows#281** (merged 2026-06-05): `tts_say` text now appended to context by
    default (`append_text_to_context`), because scripted speech the model never saw
    made it repeat itself.
- Two copies of context inside one framework:
  - **livekit/agents#5021** (PR 2026-03-06, superseded by merged **#5114**): `_remote_chat_ctx`
    and `_agent._chat_ctx` update at different times; `update_chat_ctx` in that window
    "treats it as intentionally removed, and sends a delete event" for an in-flight
    function call. https://github.com/livekit/agents/pull/5021
  - **livekit/agents#4062** (2025-11-24, closed "not planned" 2026-06-03):
    `AgentSession.history` and `Agent.chat_ctx` "loosely synced"; reporter: "We are solely
    using `Agent._chat_ctx` … it's the single source of truth."
- Tools remembered from context, not from the API call: **pipecat-flows#230**
  (2026-01-27, closed 2026-04-23). Maintainer (page fetch): LLMs "will call tools from the
  context, regardless of what's in the API call"; tracked into pipecat#4300. An attempt to
  carry "deactivated" stubs of old-node functions (**pipecat-flows#232**) closed unmerged.
- **pipecat-flows#276** (PR 2026-05-29, closed unmerged 2026-06-03) claimed RESET left
  the LLM service on its cached history. Maintainer (page fetch): "I ran an example and
  confirmed `ContextStrategy.RESET` clears context correctly as-is"; with
  `respond_immediately=False` the new context "syncs on the next user turn", "by design".
  Not a confirmed bug, but a documented lag between state and the model's context.

EventPulse rule: _build the model's input from committed state at every inference;
nothing the provider or a placeholder holds counts as state, and an interruption can
only add an event, never drop half a transition._

### 2. Transition applied as several effects; instructions/tools changed mid-tool

- **livekit/agents#7917** (open, 2026-10-18): on Gemini Live, `update_instructions()` and
  `update_tools()` inside a tool don't apply to that tool's reply. Example given: "a
  `confirm_ready` tool that swaps the welcome instructions for the interview
  instructions gets a first question written without the interview instructions."
  Updates inside the tool: secret word known 0 of 4; before the turn: 4 of 4.
  https://github.com/livekit/agents/issues/7917
- **livekit/agents#4242** (2025-12-12, closed 2026-03-18): same on the pipeline path;
  workaround is calling `generate_reply()` manually and returning `None`.
- **pipecat#3888** (merged 2026-03-02): an `LLMMessagesUpdateFrame` (Flows RESET)
  silently removed runtime-added turn-completion instructions; they are now re-injected.
- **pipecat-flows#111** (merged 2025-03-29): a pre-action that calls `set_node` used to
  be overwritten by the outer `set_node` continuing; now it returns early.
- **pipecat#7071** (open PR, 2026-11-30): a cancelled `initialize` left FlowManager
  unusable; fix keeps "the existing initialized state after node entry so a retry cannot
  append the initial context again".

EventPulse rule: _a transition is one reducer step that yields the new state; the next
model call is rebuilt from it, never patched in place by the code that decided it._

### 3. Node-scoped things leaking into the next node or agent

- **pipecat-flows#269** (2026-05-12) / **#270** (merged 2026-05-20): when adjacent nodes
  declare the same function name, "the second node's handler is silently ignored. The
  tool schema sent to the LLM is updated correctly … but the closure that actually fires
  belongs to the first node. No log, no warning, no exception."
  https://github.com/pipecat-ai/pipecat-flows/issues/269
  Regressed in core: **pipecat#4822** (2026-06-19, closed 2026-09-23) after the move to
  context-driven tool registration.
- **pipecat#5337** (2026-08-15, closed 2026-08-17): an exam bot moving examiner → feedback
  node behind `LLMSwitcher`: "Bot spoke the last examiner question after the feedback
  node had already started", and the feedback document "mixed both streams". Maintainer
  (page fetch): "The designed intent is for a service to finish its current action before
  switching"; no code change. https://github.com/pipecat-ai/pipecat/issues/5337
- **pipecat#4979** (2026-07-08, closed 2026-08-11): after a multi-worker handoff the
  deactivated worker still ran a completion on the shared `LLMContext`, so replies
  repeated 2–3 times. Fix merged: **pipecat#4995** "NO_RESPONSE function outcome".
- **pipecat-flows#288** (open PR, 2026-06-19): the `role_message` settings frame is not
  scoped to the manager's own LLM, so "a sibling worker's LLM picks up the delta and
  adopts this worker's system instruction".
- Pipecat Flows docs: `role_message` is "kept until another node sets its own"
  (https://docs.pipecat.ai/pipecat/flows/flow-configs.md, page fetch). A node that omits
  it inherits the previous node's persona by default.
- **livekit/agents-js#1264** (open, 2026-04-16): after a tool spawns an `AgentTask`, the
  `functionCallStorage` async context "persisting into subsequent `generateReply()`
  calls … forces `toolChoice = "none"`"; tool calls are dropped silently.
- **livekit/agents#7632** (2026-10-05, closed 2026-10-23): an async tool's late reply is
  routed to the next activity during a handoff; when paused under an `AgentTask`, "The
  task agent is then asked to summarize results that aren't in its chat context."
  https://github.com/livekit/agents/issues/7632

EventPulse rule: _everything a node owns (tools, handlers, timers, pending generation,
persona) is keyed to that node's instance and discarded on exit; nothing is inherited
implicitly._

### 4. Stale or overlapping results applied after the state moved on

- **livekit/agents-js#2717** (open, 2026-10-13): a handoff tool awaited ~350 ms of
  backend work; a second user turn ran on the source agent, saw the placeholder "The tool
  call is still in progress.", and called the same handoff. "`updateAgent` chains it
  behind the first transition … instead of treating it as stale"; two destination
  instances, the scripted greeting spoken twice. The reporter asks to "Reject or warn on
  stale handoff results from an activity already being replaced … use the originating
  activity or transition identity". Linked PR #2853 open.
  https://github.com/livekit/agents-js/issues/2717
- **livekit/agents#4729** (2026-02-06, closed 2026-08-10): one intent triggers two
  `AgentTask`s; "expected to receive only one AgentTask from the tool executions" and the
  call goes silent.
- **livekit/agents#6399** (open, 2026-07-13): parallel tool calls with dependent writes
  (`save_room_preference` must precede `save_meal_preference`); only workarounds are
  `parallel_tool_calls=False`, a wrapper tool, or locks.
- **livekit/agents#2454** (2025-05-30, closed 2025-06-09): two copy-modify-`update_chat_ctx`
  paths (`llm_node`, `on_enter`): "the last to update overwrites the previous one"; the
  user's lock failed because `self.chat_ctx` "is not always up to date".
- **pipecat#4611** (2026-06-01, closed 2026-07-24): a second response cycle started
  before the first flushed; "two cycles are then committed to the context as **one
  merged, corrupted assistant message**".
- **pipecat#4912** (2026-06-29, closed 2026-07-08): "a single user turn produces multiple
  LLM generations … (no per-turn idempotency)".
- **pipecat#4053** (2026-03-17): a late transcription between turns set `_text`, which
  was not reset at the next turn start: a "'one turn behind' bug".
- Proposals in both projects to drop stale results with an "epoch guard":
  livekit/agents#8578 (open, 2026-11-15), pipecat#6823 (open, 2026-11-15).

EventPulse rule: _every event names the node instance (epoch) it was produced for; the
reducer drops events for a non-current instance, except background results, which may
only update shared data._

### 5. Summaries and truncation rewriting what the conversation "knows"

- **pipecat#6905** (open, 2026-11-20): a background summary applied after the app
  replaced history with corrected data: "After the old summary lands, the context says
  "Alice, 125 Main Street" and the corrected messages are gone. There's no error."
  https://github.com/pipecat-ai/pipecat/issues/6905
- **pipecat#6628** (open, 2026-11-09): a still-running async tool is summarised as
  running, so "the summary records the task as still running even after its result has
  been delivered", and the result arrives for a `tool_call_id` no longer in context.
- **pipecat#5595** (2026-09-02, closed 2026-09-22): summarisation replaced a leading
  `developer` prompt: "the assistant continued after the 21st message with no
  instructions at all".
- **pipecat#5504** (2026-08-31, closed 2026-09-06): the summariser's
  `messages_since_summary` "never resets"; fixed by #5642 ("track real message count").
- **pipecat#3989** (open, 2026-03-11, 9 comments): request to exclude tool results and
  injected data from summarisation, which otherwise causes "loss of critical structured
  information".
- **pipecat-flows#248** (merged 2026-04-06): `RESET_WITH_SUMMARY` deprecated; it blocked
  the pipeline while summarising. Pipecat 1.9 FlowConfig offers only `append`/`reset`.
- **livekit/agents#4843** (2026-02-16): `ChatContext.truncate` "loses developer
  instructions, duplicates system, and can exceed max_items".
- LiveKit's own handoff-summary example **#4951** (2026-02-26, closed, not shown as
  merged) relied on private `chat_ctx._summarize()` and a monkey-patched
  `session._prev_agent`.

EventPulse rule: _a summary is a derived view of the transcript, never a store of
declared data; declared data is rendered into context from state, so compression
cannot lose or revert it._

### 6. Handoffs that copy, strip or lose history ad hoc

- LiveKit docs (https://docs.livekit.io/agents/logic/agents-handoffs.md, page fetch,
  read 2026-12-01): "By default, each new agent or task starts with a fresh conversation
  history"; to keep it, pass `chat_ctx`; "When you pass `chat_ctx.copy()`, the copy
  includes any instructions in the chat context by default."
- **livekit/agents#5284** (2026-03-31): `AgentTask` merged back with hard-coded
  `exclude_function_call=True`, so "Tool call history is permanently lost". Merged fix
  **#5288** (2026-04-03) adds `preserve_function_call_history` (default `False`).
- **livekit/agents#4106** (2025-11-26, closed 2025-11-28): the user's triggering utterance
  ("I want to know the weather condition") sometimes missing from the context the
  AgentTask receives, "and cause hallucination issues".
- **livekit/agents#4792** (2026-02-11): chat order not preserved after a TaskGroup task
  (Gemini realtime).
- **livekit/agents#8606** (open, 2026-11-17): user text sent during a handoff "never
  reaches the chat context, it is never answered, and the app is not told".
- LiveKit tasks docs (https://docs.livekit.io/agents/logic/tasks.md, page fetch):
  `TaskGroup(summarize_chat_ctx=…)`; tasks are rebuilt from a factory "when revisited".
- Vapi squads docs (https://docs.vapi.ai/squads/handoff/context-and-variables, page
  fetch): messages and variables travel separately; filtering history with
  `previousAssistantMessages`/`none` does "not erase values already in the variable
  bag"; "If the same key is set more than once, the later value wins."

EventPulse rule: _a node never receives a copied chat object; its view is derived from
shared data plus an explicitly declared transcript window._

### 7. Session state kept in process globals or on shared objects

- **pipecat#4256** (2026-04-08, closed 2026-04-27, 14 comments): no way to share state
  across tools. Maintainer's first suggestion (page fetch, 2026-04-08): "put any shared
  state in its own file/module and have all tools access that", with the caveat "you'd
  have to get a little bit fancier if you intended to run multiple pipelines in the same
  process". Outcome: **pipecat#4371** `tool_resources` (2026-04-27), broadened by
  **#4395** (merged 2026-05-01) to `PipelineTask(app_resources=…)`, read via
  `params.app_resources` and `FrameProcessor.pipeline_task`. Untyped: examples
  `cast(MyAppResources, …)`.
- **pipecat#3095** (open, 2025-11-19): workaround "`llm.client_id = "ABC"`", i.e.
  monkey-patching session data onto the LLM service.
- **pipecat#4765** (2026-06-16): one `Pipeline` reused across sessions silently drops
  TTS audio; "Fresh pipeline per session: 700/700 fine."
- **livekit/agents-js#2993** (open, 2026-11-13): a static boolean guards RPC
  registration, so only the first Room per process gets the handler.
- **livekit/agents-js#1336** (open, 2026-04-28): the global Pino logger has no per-job
  context; the workaround swaps `globalThis[Symbol.for('@livekit/agents:logger')]`.
- **pipecat#5466** (open, 2026-08-27): encrypted reasoning items stored under one
  constant namespace leak between providers sharing an `LLMContext`.

EventPulse rule: _no module-level or service-level mutable state; everything a session
needs is in its reducer state or passed as immutable configuration._

### 8. Untyped, stringly or silently-missing variables (hosted builders)

- **Retell** (https://docs.retellai.com/build/dynamic-variables, page fetch, read
  2026-12-01): values must be sent as strings ("send a number as `"42"`"); "a variable
  with no assigned value remains in its raw form with the curly braces intact"; "An empty
  string counts as a value." Transition docs
  (https://docs.retellai.com/build/conversation-flow/transition-condition.md): "No
  numeric coercion — `"18"` and `"18.0"` are different strings"; "If either side is
  empty or not a number, the equation evaluates to **false** — it never throws";
  equation conditions run before prompt conditions.
  Community thread 3572 (2026-08-29): Equation transitions fall through to Else although
  a Code Node read back the right values; numeric comparisons fail when values are
  stored as strings. Staff asked for call IDs (2026-08-31); no root cause posted.
  https://community.retellai.com/t/equation-transitions-fall-through-to-else-despite-correct-dynamic-variables-and-code-node-readback/3572
- **ElevenLabs** (https://elevenlabs.io/docs/agents-platform/customization/personalization/dynamic-variables,
  page fetch): overview says a variable "can hold any JSON value", troubleshooting says
  "Values are strings, numbers, or booleans only" (docs disagree); tool-response
  assignment: "If the field or path doesn't exist, nothing is updated"; unset variables
  stay as literal `{{variable_name}}` in tests.
- **Vapi**: dynamic variables "you must provide a value for each variable"
  (https://docs.vapi.ai/assistants/dynamic-variables); handoff extraction "is best
  effort" and "A required schema property is not guaranteed to be available in the
  destination prompt"; aliases "are not applied by the current handoff path".
- **Bland** (https://docs.bland.ai/tutorials/pathways): extracted types `string`,
  `integer`, `boolean`; no documented behaviour for a missing variable. Bland University
  (https://university.bland.ai/modules/3/lesson-2): referencing an extracted variable in
  a later node adds latency "because to access that variable the Agent would have to
  re-extract it" — the value is re-derived from the transcript, not read from state.
  Bland University's troubleshooting lesson lists "Variable Extraction Related Errors" as
  one of three main categories of pathway issues
  (https://university.bland.ai/modules/6/lesson-2).
- Pipecat Flows: placeholders "are rendered with `str()`"; the docs tip is to store
  values "already formatted for speech" ("`"81.00"` reads better than the `81.0`")
  (https://docs.pipecat.ai/pipecat/flows/state-management.md). Rendering happens on node
  entry only (`_render_node` in `src/pipecat/flows/manager.py`), so a value a handler
  writes during a node does not reach that node's prompt until it is re-entered; the docs
  show a self-loop (`update_coverage` → `quote_results`) "with no code behind it" used to
  re-render.

EventPulse rule: _shared data has a declared schema decoded at every write; an unknown
key or wrong type is an error at design load or at the write, never a literal
placeholder or a silent no-op; formatting for speech happens when context is rendered._

### 9. Progress and counters left to the model

- **livekit/agents#3254** (2025-08-25, closed "not planned" 2026-02-26): an interview agent
  tracks `current_topic`/`topics_covered` through a `change_topic_state` tool. The model
  said "Let's move on to a new topic…" without calling the tool. Contributor reply
  (page fetch, 2025-08-26): "it's related to the prompt and LLM used, maybe explicitly ask
  the LLM to call this tool before switch the topic."
  https://github.com/livekit/agents/issues/3254
- **pipecat#5256** (2026-08-08, closed same day): in interview-style flows DeepSeek
  "frequently produces a natural-language follow-up instead of calling the transition
  function, even when the user has already answered", making progression "dependent on
  model-specific tool-call propensity rather than an explicit transition policy".
  Maintainer (page fetch): "Flows uses tools a definitive signal that an action is taken.
  There isn't another way"; advice: pick a reliable tool-calling LLM, prompt engineering,
  keep context summarised. https://github.com/pipecat-ai/pipecat/issues/5256
- **pipecat#1691** (2025-04-29): an interview bot in Flows "automatically advances through
  all questions without waiting for user input … the LLM is answering its own questions".
- **Retell** support (community thread 2450, 2026-04-23): for nodes where callers loop on
  the same question, staff recommend a global node with an LLM prompt condition such as
  "user has repeated the same question multiple times"; no counter mechanism is offered.
  https://community.retellai.com/t/escaping-frustrating-loops/2450
- **Bland University**: "Stuck and Looping Agents" is the first of three main pathway
  issue categories, producing "long looping transcripts".
- **ElevenLabs** went the other way: `system__current_subagent_turns` ("Number of agent
  turns in the current workflow node; resets to `0` on node transition"), and docs that
  advise moving turn-counter checks out of the prompt into "a workflow edge expression
  condition or a structured procedure If step expression, such as
  `system__agent_turns >= 5`" (page fetch). Its workflows also distinguish an Update
  state _tool_ (model decides when) from an Update state _node_, which "always applies
  its updates at that point in the graph"
  (https://elevenlabs.io/docs/agents-platform/customization/agent-workflows).
- **Vapi** retired Workflows on 2026-08-18 for Squads, saying current AI systems "aren't
  yet capable of acting as truly autonomous agents" that track the current node and
  next steps (page fetch); for deterministic values it advises capturing them "via a
  tool or API response rather than relying on transcript extraction"
  (https://docs.vapi.ai/workflows/legacy-migration).

EventPulse rule: _counters and limits are node-owned data incremented by reducers and
checked by rules; the decision model reports per-turn facts and never counts or moves
the interview itself._

### 10. State that cannot be serialised, inspected or replayed

- **livekit/agents#8595** (known). Also **livekit/agents#4626** (2026-01-26, closed
  2026-07-27): "Some AgentEvent are not serializable" (an `ErrorEvent` carrying an LLM
  instance) — users logging session events to S3 hit it.
- **pipecat#6301** (open, 2026-10-21): after a resumed Gemini Live reconnect "every
  settled tool result is sent again" — resumption replays from provider state, not from
  an app log.
- **livekit/agents-js#2346** (open, 2026-08-25): provider session resumption lost the
  conversation; the model greeted the user again mid-call.

EventPulse rule: _state is plain data and every change comes from a logged event, so a
reducer replay over the log reproduces any interview._

---

### Could not confirm

- Whether LiveKit `userdata` is enforced as typed at runtime (docs only require the
  type on `AgentSession`); no issue found showing type confusion in `userdata`.
- No GitHub issue found where module-level state actually leaked one caller's data into
  another session in Pipecat or LiveKit Python; the evidence is the maintainer's
  module-level suggestion (pipecat#4256) and process-static flags in agents-js.
- No Bland or Vapi doc states what happens when a referenced variable is missing at
  render time.
- What PRs #6623 / #6693 finally change: both open on 2026-12-01.

## State anti-patterns in dialogue and workflow frameworks

Research date: 2026-12-01. Scope: Rasa (classic slots and forms, CALM flows), Dialogflow CX, Microsoft Bot Framework and the Microsoft 365 Agents SDK, LangGraph, XState and statecharts. Pipecat, LiveKit and hosted voice builders are out of scope.

Purpose: EventPulse wants a state shape that rules out known mistakes. Its runtime runs one ordered pass of pure reducers per event, then one durable write. A restart ends the interview. The candidate shape has typed shared data, node-owned data dropped on exit, per-turn facts from a decision model mapped to transitions by rules, background results that may only update shared data, node-owned timers cancelled on exit, and model context derived from state.

Method: official docs fetched directly, GitHub issues read as HTML (the GitHub search API worked; per-repo API calls were refused), PyPI release metadata for dates, and the LangGraph source read from raw.githubusercontent.com to check two claims. Quotes are short and were checked against the fetched page. Where a page summarised rather than quoted, I paraphrase and say so.

### Contents

1. Rasa
2. Dialogflow CX
3. Bot Framework and Microsoft 365 Agents SDK
4. LangGraph
5. XState and statecharts
6. Cross-framework anti-patterns and rules for EventPulse
7. Not confirmed

---

### 1. Rasa

#### 1.1 Classic slots and forms: one global bag, manual forgetting

Classic Rasa keeps every slot in one tracker-wide namespace. Forms fill slots and leave them filled.

- Form deactivation resets only `requested_slot`. The 3.x forms page says `action_deactivate_loop` "will deactivate the form and reset the requested slot". Other slots keep their values. Developers reset them by returning `SlotSet(None)` or `AllSlotsReset` from a custom action. https://legacy-docs-oss.rasa.com/docs/rasa/forms
- A re-activated form asks only for empty slots ("By default, Rasa will ask for the next empty slot"), so a value left from an earlier form silently skips a question. Same page.
- Slots carry over into new sessions by default. The domain docs say `carry_over_slots_to_new_session` "determines whether existing set slots should be carried over to new sessions", default `true`. https://legacy-docs-oss.rasa.com/docs/rasa/domain

#### 1.2 Implicit filling from anywhere in the conversation

- Issue #6958, opened 2020-10-07, "Add more flexibility to (or a way to deactivate) automatic slot filling with unique entity mappings". A 2020 change (PR #6757) let entities fill form slots from anywhere and overwrite existing values; the reporter wrote "there is no way to deactivate this behaviour". A maintainer replied "We explicitly made it this way as most users want to validate the new slot values." Closed in January 2023 during the move to Jira, with no specific fix. https://github.com/RasaHQ/rasa/issues/6958
- Rasa 3.0 (PyPI 2021-11-23) replaced auto-fill with explicit, global slot mappings in the domain. The migration guide says the new mechanism "replaces the implicit slot setting via auto-fill of slots with entities of the same name", that `action_extract_slots` "runs in the background automatically after each user turn", and that "Adding `conditions` is required to preserve the behavior of slot mappings from 2.0". https://legacy-docs-oss.rasa.com/docs/rasa/migration-guide
- The Rasa blog post on 3.0 slots (2021-12-03) gives the reason: the old shortcuts saved time but "the cost of this time savings was unexpected behaviour, duplicated effort and developer confusion." It shows `conditions` with `active_loop` and `requested_slot` to confine a mapping to one form. https://rasa.com/blog/slots-in-rasa-open-source-3-0

What Rasa did: removed name-based auto-fill, made every mapping explicit, and added mapping conditions so a slot is only written while a given form (later, a given flow) is active.

#### 1.3 `influence_conversation`: which state drives decisions

- Rasa 2.0 (PyPI 2020-10-08) deprecated the `unfeaturized` slot type in favour of `influence_conversation: false` on any slot type (2.0 release notes, migration blog). https://rasa.com/blog/migrating-your-rasa-1-x-assistant-to-rasa-2-0
- The domain docs: "if you leave out `influence_conversation` or set it to `true`, that slot will influence the next action prediction". So by default every stored value steers dialogue policy, and the developer must opt values out. https://legacy-docs-oss.rasa.com/docs/rasa/domain
- `requested_slot` is ignored by policies unless redeclared as a featurised categorical slot (forms page).

Lesson: separate "data we keep" from "data that decides the next step", and make the second set small and explicit.

#### 1.4 CALM flows: reset at flow end by default

CALM moved to the opposite default from classic forms.

- Flow steps page: "By default, all slots filled via `collect` steps are reset when a flow completes." `reset_after_flow_ends: false` opted out, and "Configuring `reset_after_flow_ends` in collect steps is deprecated in version `3.11.0`". https://www.rasa.com/docs/reference/primitives/flow-steps.md
- Flows page: "By default, slots set in a `collect` and `set_slot` step are reset when the flow ends." Keep values with the flow-level `persisted_slots` list. Training fails if a flow uses both mechanisms, or if `persisted_slots` names a slot the flow does not set. "slots set in custom actions are automatically persistent by default". https://www.rasa.com/docs/reference/primitives/flows.md
- Rasa Pro 3.11.0 is on PyPI dated 2024-12-11, so the move from a per-step flag to a flow-level declaration landed then.
- Called flows do not reset on return. "Slots of a child flow will not be reset when the control comes back to the parent flow. Instead, they will be reset together with the slots of the" parent (flow steps page).
- A `collect` step is skipped if its slot is already filled. `ask_before_filling: true` makes the assistant clear the value and ask again (flow steps page). A stale shared value can therefore skip a question, the same failure as classic forms.

Complaints:

- Forum, 2024-05-08: slots set in flows and in custom actions "tends to reset after the flow ends". Rasa staff: "Yes, that is by design." https://forum.rasa.com/t/the-slots-that-are-set-in-the-custom-actions-and-flows-are-being-reset-after-the-flow-ends/61886
- Forum, 2025-02-20, Rasa Pro 3.11.3: `from_llm` slot values disappeared after another flow was started with `call`, even with `persisted_slots` set. No resolution in the thread. https://forum.rasa.com/t/llm-slot-value/66270

Lesson: lifetime is the hard part. Rasa now ties a value's lifetime to the flow that collected it and makes keeping it past the flow an explicit, validated declaration. The parent/child exception and the "already filled, so skip" default still produce surprises.

#### 1.5 LLM-filled slots and controlled slots

- `from_llm` is the default CALM mapping (new in 3.9.0). The slots page: the command generator "is allowed to fill this slot at any point in the conversation flow". Mappings can be gated with conditions on `active_flow`. https://www.rasa.com/docs/reference/primitives/slots.md
- Rasa Pro 3.12 (PyPI 2025-03-19) added the `controlled` mapping. "Slots that only define the new `controlled` slot mapping will not be available to be filled by the NLU or LLM components." The docs name the risk of mixing mapping types, "the risk of the slot being filled by the NLU or LLM components in a probabilistic manner", and say slots that "capture state or context necessary for the assistant to function are good examples" of controlled slots.
- Also from 3.12, the LLM command generator may not correct NLU-filled slots unless `allow_nlu_correction: true`.
- 3.12 added slot `validation` with `rejections`; the assistant "will not proceed with the conversation until the user provides a valid value for the slot".

What Rasa did: split model-writable state from runtime-owned state, with a declaration per slot.

#### 1.6 State in the prompt versus typed state (CALM's reasons)

- "Task-Oriented Dialogue with In-Context Learning", Bocklisch, Werkmeister, Varshneya, Nichol, arXiv 2402.12234, submitted 2024-02-19. The LLM translates conversation into a small command language and business logic runs deterministically. https://arxiv.org/abs/2402.12234
- "Thinking CALMly" doc: "Business logic embedded in LLM prompts leads to inconsistent, on-the-fly decisions." "In CALM assistants, LLMs keep the conversation fluent but don't guess your business logic." For ReAct-style agents, "Debugging is tough because you have to read through lots of unstructured text to guess why things went wrong". https://rasa.com/docs/rasa-pro/building-assistants/thinking-calmly
- Command generator doc: the model emits commands such as `StartFlowCommand`, `CancelFlowCommand`, `SetSlotCommand`. The prompt is built from state (`current_flow`, `flow_slots`, `available_flows`, history). https://rasa.com/docs/pro/customize/command-generator.md

This is the closest public precedent for EventPulse's "decision model reports facts, rules decide".

#### 1.7 Stored state, schema drift and event replay

Rasa's tracker is a log of events (`SlotSet`, `ActiveLoop`, `UserUttered`...). Slot values come from applying those events. https://rasa.com/docs/reference/integrations/action-server/events/

- Issue #4887, opened 2019-12-02, Rasa 1.4.6: "Rasa logs clogged with 1000s of entries after slots or templates are removed". Users whose stored history held "a slot or template in your conversation history that no longer exists" caused errors like "Tried to set non existent slot 'topic'". Closed by the reporter 2019-12-06 without a confirmed fix. A December 2020 comment reports the same errors. https://github.com/RasaHQ/rasa/issues/4887
- Issue #10235, opened 2021-11-16, Rasa 3.0.0rc2: "/restart in rasa shell results in 'zombie' slots". After a restart "old values come back to life". Cause: two `UserUttered` events with the same text, intent and entities were treated as identical, so the form collected `SlotSet` events from the wrong place in the log. Fixed in PR #10295, closed 2021-11-30. https://github.com/RasaHQ/rasa/issues/10235

Lessons: renaming or removing a field breaks every stored log that still mentions it. Events need identity (a sequence number), not equality by content.

#### 1.8 Concurrency, timers and testing

- Lock stores: Rasa uses a "ticket lock mechanism to ensure that incoming messages for a given conversation ID are processed in the right order" and "locks conversations while messages are actively processed". The in-memory lock store "should not be used when multiple Rasa servers are run parallel". Rasa Pro's ConcurrentRedisLockStore "ensures that only one Rasa instance can handle a conversation at any point in time." https://legacy-docs-oss.rasa.com/docs/rasa/lock-stores
- Reminders: scheduled with `ReminderScheduled`, cancelled with `ReminderCancelled` (by name, intent or entities), optional `kill_on_user_message`. "All reminders are cancelled whenever you shutdown your Rasa server." https://legacy-docs-oss.rasa.com/docs/rasa/reaching-out-to-user
- E2E assertions (`slot_was_set`, `slot_was_not_set`, `flow_started`, `flow_completed`, `flow_cancelled`, `action_executed`, `bot_uttered`, ...) became generally available in 3.12. Assertions run against tracker events per user step. https://rasa.com/docs/reference/testing/e2e/assertions.md

---

### 2. Dialogflow CX

#### 2.1 Every value ends up in the session

Parameter doc (https://docs.cloud.google.com/dialogflow/cx/docs/concept/parameter):

- "When a parameter of any type is set at runtime, the parameter is written to the session and becomes a session parameter."
- "When form filling is done, the filled parameters are written to the session by Dialogflow CX."
- "When a page initially becomes active, and during its active period, any form parameter with the same name as a session parameter is automatically set to the session parameter value."
- "You can set any parameter value to null, which indicates that the parameter has not been set."
- Parameters that share an ID or display name across intents or forms should share entity type and settings, otherwise "use unique parameter ID or display name for each definition". Webhook code should treat names as case-insensitive.
- CX may fill several form parameters in one turn, a behaviour that "shouldn't be relied on".

The combination is a scope leak. A form value outlives its page, and a later page with a parameter of the same name is pre-filled from it.

Complaint: Google Developer forum, "Dialogflow CX - reset $page.params.status", 2023-08-10. A user returning to an earlier part of the flow found `$page.params.status` already "FINAL" and the form skipped. On 2024-05-31 the poster wrote "Still cannot find a way to reset the $page.params.status of another page." The only suggestion is to null the form parameter with a parameter preset on the route; no confirmation that it worked. https://discuss.google.dev/t/dialogflow-cx-reset-page-params-status/127061

#### 2.2 Narrower scopes added later

Same parameter doc:

- Flow-scoped parameters (`$flow.`): "These parameters can only be referenced while the flow they are defined in is active." "They are not persisted into the session parameters." When a child flow returns, "all child flow-scoped parameter values are discarded." The doc adds: "If you want to verify that parameter values are retained during a session, it is simpler to use session parameters."
- Request-scoped parameters exist only for the current request.
- Intent parameters are short-lived; the doc points to session references instead.

I could not confirm when flow-scoped parameters launched. The release-notes feed I could fetch covers only recent entries.

Lesson: CX's default is session-wide; narrower scopes are opt-in and the docs still steer people to the session.

#### 2.3 Session lifetime and revival

Session doc (https://docs.cloud.google.com/dialogflow/cx/docs/concept/session): a session "remains active and its data is stored for 30 minutes after the last request", extendable to 24 hours with `session_ttl`. State that can be recorded and revived is "`QueryResult.current_page` and `QueryResult.parameters`", and the "Handler call stack will not be revived with this approach." The page does not say what happens to a live session when the agent or flow version changes.

#### 2.4 Generative playbooks: parameters by inference and by name

Playbook parameters doc (https://docs.cloud.google.com/dialogflow/vertex/docs/concept/parameters): page and session parameters pass into a playbook only "if the target playbook has an input parameter with the same name". "Playbooks, unlike flows, don't support injecting parameter values with a particular syntax"; they "depend on examples with distinct parameter values to help them infer how parameters should be used." Output parameters of a routine playbook "become session parameters when the playbook completes."

Lesson: in the LLM-era part of CX, the model decides values by example, and coupling between flows and playbooks is by name.

#### 2.5 Testing

Test case doc (https://docs.cloud.google.com/dialogflow/cx/docs/concept/test-case): legacy test cases require the same matched intent and active page per turn; session parameters are checked only if tracked, and the run fails on "missing/unexpected parameters or parameter value mismatches". Transition coverage reports which handlers a test exercised. The simulator can inject parameters.

---

### 3. Bot Framework and Microsoft 365 Agents SDK

#### 3.1 Scopes

- State buckets: user (per user per channel), conversation, private conversation. Dialog state lives in conversation state through a dialog state accessor. https://learn.microsoft.com/en-us/azure/bot-service/bot-builder-concept-state (ms.date 2024-10-09)
- Adaptive dialogs and Composer add memory scopes with lifetimes: `user` ("don't expire"), `conversation` (life of the conversation), `dialog` ("retained until the dialog ends"), `this` (current action, e.g. `this.turnCount`), `turn` ("expire at the end of the turn"), `settings` (read-only). The doc advises: "When creating a property, also consider how long the property needs to exist." https://learn.microsoft.com/en-us/composer/concept-memory (archived Composer docs)
- The Agents SDK does not support Composer or adaptive dialogs, so those scopes are gone there. Classic dialogs remain "for compatibility". https://learn.microsoft.com/en-us/microsoft-365/agents-sdk/bf-migration-dotnet (ms.date 2025-09-04)

#### 3.2 Explicit save and last write wins

State concept page:

- Accessor `set` only updates a per-turn cache; "you must call the state management object's _save changes_ method".
- "Bot state implements a 'last write wins' behavior, where the last write will stamp over the previously written state. This may work for many applications but has implications, particularly in scaled-out scenarios".

"Implement custom storage for your bot" (ms.date 2024-10-09, https://learn.microsoft.com/en-us/azure/bot-service/bot-builder-custom-storage) is the clearest primary write-up of the anti-pattern I found:

- Default flow: load state, run dialog, send outbound activities immediately, save at the end "overwriting the old state".
- If the save fails, "state has implicitly slipped out of sync with what the user sees on the channel", which "can be worse than if the state update succeeded but the user didn't receive the response messages."
- The pizza example: two quick messages ("mushrooms", "cheese") handled by two instances. Both get confirmed, one write wins, and "the pizza arrives, it only contains mushroom or cheese, but not both."
- The fix "does three things that the default implementation in the SDK doesn't do: 1. It uses ETags to detect contention. 2. It retries the processing when an ETag failure is detected. 3. It waits to send outbound activities until it has successfully saved state."
- It assumes logic can be retried, ideally idempotent, and suggests writing the turn as a function from (old state, activity) to (activities, new state).

"Write directly to storage" (https://learn.microsoft.com/en-us/azure/bot-service/bot-builder-howto-v4-storage): an `eTag` of `*` means "the last writer wins"; with a real eTag a stale write fails with "etag conflict key=".

Complaint: microsoft/teams-sdk #2540, opened 2025-07-16, "Storage: error writing ... due to eTag conflict" after sending 5 or 6 messages quickly, even with `MemoryStorage`. Maintainer (2025-10-15): "This happens when two updates occur simultaneously." Closed as developer support, with advice to pick a merge strategy and retry. https://github.com/microsoft/teams-sdk/issues/2540

#### 3.3 Agents SDK: automatic save, and version checks only in late 2026

- "State is automatically loaded and saved" in `AgentApplication`. https://learn.microsoft.com/en-us/microsoft-365/agents-sdk/state-concepts (ms.date 2025-07-17)
- `IStatePropertyAccessor` is deprecated in favour of `IAgentState`; do not combine `AutoSaveStateMiddleware` with `AgentApplication` (migration guide).
- Agents-for-net #1012, opened 2026-09-14: "`SaveChangesAsync` always does an unconditional last-write-wins `WriteAsync`", so a slow turn finishing after a later turn overwrites the later turn's state. Fixed by PR #883, which added an `IStorageV2` with a version on read and an expected version on write, closed 2026-09-22. https://github.com/microsoft/Agents-for-net/issues/1012
- Agents-for-net #1102, opened 2026-11-21: the check did not cover the first record. Two overlapping first turns both saw "no record" and "the later one replaces the earlier one"; "Nothing is thrown or logged". Closed 2026-11-24 via PR #1105. https://github.com/microsoft/Agents-for-net/issues/1102
- Related, title only (not read): Agents-for-net #1046 "IStorageV2: stale IStoreItem writes overwrite newer data, and writes after a failed container creation are lost silently" (closed 2026-10-10) and #959 "DialogState deserialization fails ... when state contains nested JSON objects" (closed 2026-08-04, after the move from Newtonsoft to System.Text.Json).

So about eight years after v4 shipped (2018) with last-write-wins, its successor added conditional writes, and the first-write hole was closed one week before this research.

#### 3.4 Persisted dialog stacks and redeploys

The dialog stack (dialog IDs and per-dialog state) sits in conversation state, so a deploy that renames or removes a dialog strands live conversations.

- The JS error text is "DialogContext.continueDialog(): Can't continue dialog. A dialog with an id of '...' wasn't found." (quoted on a Lightrun mirror of a botbuilder-js issue; I could not open the original issue). One user fixed it by clearing stored conversation state.
- Response, 2020: "Bot Change Detection" (botbuilder-dotnet PR #3804, ported to Java in botbuilder-java #496 on 2020-04-27) added a per-dialog-instance version, `GetVersion()`, `DialogSet.GetVersion()`, and a `versionChanged` event fired when deployed dialogs changed between turns. https://github.com/microsoft/botbuilder-java/issues/496
- June 2020, dotnet PR #4015 (port issue botbuilder-java #578, 2020-06-02): "disable throwing exception if dialog change not handled". https://github.com/microsoft/botbuilder-java/issues/578
- The JS `getVersion()` doc comment in botbuilder-dialogs 4.23.3 still says an unhandled `versionChanged` causes an error and the bot's error handler runs; returning an empty string disables tracking. https://app.unpkg.com/botbuilder-dialogs@4.23.3/files/src/dialog.ts . The .NET and JS behaviours appear to differ; I did not test either.

#### 3.5 Status and inspection

- The Bot Framework SDK and Emulator are archived on GitHub; "Support tickets for the Bot Framework SDK will no longer be serviced as of December 31, 2025." (banner on the custom storage page)
- Inspection middleware lets a second Emulator show user and conversation state per turn. https://learn.microsoft.com/en-us/azure/bot-service/bot-service-debug-inspection-middleware

---

### 4. LangGraph

#### 4.1 One value per step unless a reducer says otherwise

- A key without a reducer is a `LastValue` channel. Source (`libs/langgraph/langgraph/channels/last_value.py`, main, read 2026-12-01): "Stores the last value received, can receive at most one value per step", and raises `InvalidUpdateError` with "At key '{key}': Can receive only one value per step. Use an Annotated key to handle multiple values." (error code `INVALID_CONCURRENT_GRAPH_UPDATE`).
- Troubleshooting page: fan-out writes to the same key need a reducer, e.g. `Annotated[list, operator.add]`. https://docs.langchain.com/oss/python/langgraph/errors/INVALID_CONCURRENT_GRAPH_UPDATE.md
- The error is easy to trigger by accident. langchain-ai/docs #904, opened 2025-10-13: the official interrupts example failed with "At key 'status': Can receive only one value per step". A maintainer explained the static edges made the nodes parallel although routing was really conditional via `Command`: "They should be removed." Still open. https://github.com/langchain-ai/docs/issues/904
- Older reports: langgraph #2336 (2024-11-05, retry in parallel processing), #1964 (2024-10-02, parallel subgraphs), #6446 (2025-11-14, parallel subgraphs with shared keys). Titles from GitHub search; not read in full.

#### 4.2 Reducer order, Overwrite and resets

- Docs: "updates from a parallel superstep may not be ordered consistently"; to get an order, "write the outputs to a separate field in the state together with a value with which to order them". https://docs.langchain.com/oss/python/langgraph/graph-api-control-flow
- The source sorts writes before applying them: `_algo.py` has "sort tasks on path, to ensure deterministic order for update application". So order is deterministic but follows task path (node naming), not arrival time or meaning. A forum answer (2026-08-24) makes the same point and warns that relying on "last node in sort order" is unsafe. https://forum.langchain.com/t/how-to-modify-specific-item-in-a-state/4428
- With a merging reducer, "returning an empty value does not clear the field" (state doc). Clearing needed a workaround until `Overwrite`: PR #6286 "feat(langgraph): add Overwrite to bypass reducer", merged 2025-10-27. "When a node returns a value wrapped with `Overwrite`, the reducer is bypassed". Only one node may `Overwrite` a key per superstep, and an `Overwrite` "discards regular updates that other nodes write to the same key in that super-step." https://docs.langchain.com/oss/python/langgraph/graph-api-state.md
- Forum, 2025-07-21, unanswered: "state updates from parallel branches are merged together before being passed to downstream nodes", asking for branch isolation. https://forum.langchain.com/t/question-why-does-langgraph-merge-state-from-parallel-branches-instead-of-branch-isolation/602

#### 4.3 Atomicity claims versus open bugs

- Docs: a superstep is "transactional: if any branch raises, none of that superstep's updates apply to state." (control-flow page)
- #9748, opened 2026-11-19, LangGraph 1.2.23: with `durability="exit"`, a superstep that raised `InvalidUpdateError` still had its list appends saved, and the resumed run returned `{'docs': ['x', 'x']}`. Reproduced by two other users; no maintainer reply yet. https://github.com/langchain-ai/langgraph/issues/9748
- #9712, opened 2026-11-15, LangGraph 1.2.22: after one `INVALID_CONCURRENT_GRAPH_UPDATE`, "`get_state()` raises, so the caller cannot inspect the thread" and every later `invoke` raises, "so the thread is stuck for good". Recovery is `update_state(..., as_node=...)`, which the error does not mention. "On a server, one bad parallel write makes a conversation thread fail on every request, including state reads." Open. https://github.com/langchain-ai/langgraph/issues/9712
- Title only: #8039 (2026-06-10) "durability="sync": put_writes/put persistence order is unenforced, so post-crash recovery (replay vs re-execute) is host-dependent".

#### 4.4 Undeclared and unvalidated state

- #8320, opened 2026-07-10, langgraph 1.2.9: "StateGraph silently drops node output keys not declared in TypedDict", "no warning, no error". Open; maintainers have not decided between a warning and a strict mode. https://github.com/langchain-ai/langgraph/issues/8320
- Pydantic state: "Runtime validation only occurs on inputs to the first node in the graph, not on subsequent nodes or outputs." (state doc)
- #6491, opened 2025-11-24: a node appended `None` to a `List[str]` Pydantic field; the checkpoint saved, then reads failed. "LangGraph validates node INPUT ... but does NOT validate node OUTPUT". A later reproduction on 1.2.11 calls it "latest-checkpoint poisoning". Open, with competing PRs and no maintainer direction. https://github.com/langchain-ai/langgraph/issues/6491

#### 4.5 Schema changes against stored checkpoints

Backward compatibility page (https://docs.langchain.com/oss/python/langgraph/backward-compatibility.md):

- "every change you ship is effectively a backward-compatible API change with respect to your existing checkpoints." Existing threads run on the latest graph.
- Add keys as `NotRequired`; keep removed keys "for at least one drain cycle"; "Rename through _add-then-remove_"; tightening a type means "Existing checkpoints will not satisfy the new schema."
- "the only topology change that can break an interrupted thread is renaming or removing a node."
- Suggests stamping a behaviour version on state at thread start and branching on it.

Bugs:

- #9001, opened 2026-09-19 (reproduced on 1.0.0 through 1.2.11): after redeploying without a state key, a thread paused by `interrupt_before` re-interrupts on every resume, silently. Open, with PR #9108. https://github.com/langchain-ai/langgraph/issues/9001
- #9086, opened 2026-09-26: a `tuple` reducer channel comes back from a msgpack checkpoint as a `list`; the next `invoke` raises and "every subsequent call on the thread raises the same error." Open. https://github.com/langchain-ai/langgraph/issues/9086

#### 4.6 Messages as state versus typed channels

- `INVALID_CHAT_HISTORY`: an `AIMessage` with `tool_calls` and no matching `ToolMessage`, typically after an interrupted run resumed with a new human message. The fix is manual repair through `get_state` and `update_state`. https://docs.langchain.com/oss/python/langgraph/errors/INVALID_CHAT_HISTORY.md
- LangChain blog "Context Engineering for Agents", 2025-07-02: "an agent's runtime state object can also be a great way to isolate context"; "One field of the schema (e.g., `messages`) can be exposed to the LLM at each turn"; "the schema can isolate information in other fields for more selective use." https://langchain.com/blog/context-engineering-for-agents
- Trimming uses `RemoveMessage` with `REMOVE_ALL_MESSAGES` under the `add_messages` reducer (short-term memory docs).
- Private and input/output schemas "do not hide channels from streaming". The docs describe no lifetime for a private channel; my reading is that its value stays in the checkpoint until overwritten (inference, not documented).

#### 4.7 Inspect and replay

`get_state`, `get_state_history` and `update_state(..., as_node=...)` give per-checkpoint inspection and forking (backward compatibility page, INVALID_CHAT_HISTORY page). The open bugs above show that an inconsistent checkpoint can block even `get_state`.

---

### 5. XState and statecharts

#### 5.1 Booleans versus finite states

- Richard Feldman, "Making Impossible States Impossible", elm-conf 2016 (YouTube oEmbed confirms the title and the elm-conf channel; I did not confirm the exact day). https://www.youtube.com/watch?v=IcgmSRJHu_8
- Kent C. Dodds, "Make Impossible States Impossible", 2018-09-10. He first heard the phrase "from David Khourshid in his talk at React Rally 2017" and credits Feldman's earlier talk. https://kentcdodds.com/blog/make-impossible-states-impossible
- Kent C. Dodds, "Stop using isLoading booleans", 2020-03-02: "Use a state machine or an enum. Not a boolean." Derived booleans kept in state leave you open to impossible states. https://kentcdodds.com/blog/stop-using-isloading-booleans
- David Khourshid, "Redux is half of a pattern (1/2)", 2020-01-20: with state machines "you're not allowed to have `isLoading === true && isSuccess === true` at the same time"; "there is a clear distinction between finite and extended state"; reducers should decide the next state from "both the current finite state and the event". https://stately.ai/blog/2020-01-20-redux-is-half-a-pattern-1-2

#### 5.2 The extended state debate

- XState v4 docs: extended state is data "that can be potentially infinite"; "In XState, extended state is known as context." https://xstate.js.org/docs/guides/context.html
- Matt Pocock, "Should this be a state or in context?", 2021-04-29: "You should be keeping most of your state in context" (form values, API data), but use states to gate events; with booleans, "We'll soon see an explosion of booleans", and a boolean-based machine is "basically a single state". https://stately.ai/blog/2021-04-29-should-this-be-a-state-or-in-context
- Stately finite-states doc: ask whether a combination can exist; if not, model separate states. "Don't create multiple finite states until it becomes apparent that the behavior of your logic differs". https://stately.ai/docs/finite-states
- statecharts.dev on guards: a guard is "exactly the type of if tests that lead to problems and complexity"; "Heavy use of guards with complicated guard conditions should be avoided." https://statecharts.dev/glossary/guard.html

The working consensus: data in context, modes in states, and promote a context flag to a state once it changes which events are allowed.

#### 5.3 Ordering of state updates and effects

- XState v4 batched `assign` actions and ran them before other actions: "the context is updated before other actions are executed." `predictableActionArguments: true` fixed it as opt-in. (v4 context docs)
- v5 (released 2023-12-01, https://stately.ai/blog/2023-12-01-xstate-v5): "Actions are now in predictable order by default"; "Assign actions will always run in the order they are defined." https://stately.ai/docs/migration.mdx
- PR #3540 (merged 2022-08-23) regrouped action processing; a maintainer asked to document it "if it differs from the SCXML algorithm (which I suspect it does)". https://github.com/statelyai/xstate/issues/3540
- Context is immutable: "Do not mutate the `context` object"; mutation may affect "the `context` of other actors". https://stately.ai/docs/context
- XState v6 (beta per its docs) makes transitions single functions returning a context patch, with side effects pushed onto an `enq` queue, and deep-freezes context in development so an in-place write "throws a `TypeError` and errors the actor". https://stately.ai/docs/xstate/v6/xstate-v5-to-v6
- #5834, opened 2026-10-26: in v6 alpha.70 an entry context patch mutated a snapshot callers already held ("Snapshots are immutable" was the expected behaviour). Fixed by #5835, closed 2026-10-29. https://github.com/statelyai/xstate/issues/5834

#### 5.4 Per-state data and timers

- v6 adds per-state context types through `setup({ states })`, replacing v4 Typestates. A transition into a state whose schema is not satisfied "must supply the required fields in a `context` patch." The guide does not say state-specific fields are cleared on exit, and runtime checks run only when validation is on (v5-to-v6 guide).
- Delayed transitions: "Delayed transition timers are canceled when the state is exited." https://stately.ai/docs/delayed-transitions

#### 5.5 Persistence and migrations

- v5 persistence doc: "if the machine or actor logic changes, the restored state may be incompatible with the new logic." It recommends event sourcing as "less prone to incompatible state". https://stately.ai/docs/persistence
- v6: machines carry `id` and `version`; `machineVersions()` and `migrate` validate and migrate old snapshots; invalid snapshots put the actor in an `'error'` status instead of throwing; "Use a runtime Standard Schema such as Zod to reject invalid persisted data"; "`types<T>()` provides TypeScript inference only and does not validate at runtime"; "Snapshots persisted by v5 or by v6 alphas use other shapes and are not read on restore." https://stately.ai/docs/xstate/v6/persistence
- #5979, opened 2026-11-28 by David Khourshid, backlog: "Version durable checkpoints for long-running actor systems", asking for machine identity, version, checkpoint format version, and "an actionable error before restoring unsupported data". https://github.com/statelyai/xstate/issues/5979

---

### 6. Cross-framework anti-patterns and rules for EventPulse

Each item names the anti-pattern, the evidence, what the projects did, and a rule EventPulse could adopt.

1. **One global bag with manual forgetting.** Values outlive the step that collected them and later pre-fill or skip questions. Evidence: Rasa forms, CALM `collect` skip, CX session parameters and the 2023-2024 `$page.params.status` thread. Response: CALM resets flow slots by default with `persisted_slots` (3.11, 2024-12); CX added `$flow` parameters discarded on return; Bot Framework adaptive dialogs had `dialog`, `this`, `turn` scopes. Rule: node-owned data is a field of the node's variant, so leaving the node removes it. There is no reset step to forget.

2. **Implicit writes by name or by "any time" mappings.** Evidence: Rasa #6958 (2020) and 3.0 global mappings; CX "same name as a session parameter is automatically set"; CX playbook propagation by name. Response: Rasa removed auto-fill and added mapping conditions. Rule: shared data changes only through a named reducer handling a typed event. No field is filled because a name matches.

3. **Model output writing state directly.** Evidence: Rasa `from_llm` can fill "at any point"; CX playbooks infer parameters from examples. Response: Rasa 3.12 `controlled` slots that no NLU or LLM component can fill, plus `allow_nlu_correction`. Rule: the decision model returns typed per-turn facts only. Rules map facts to transitions and writes. The model has no write path to shared or node data.

4. **Undeclared or unvalidated writes reaching storage.** Evidence: LangGraph #8320 (silent drop), #6491 (invalid output checkpointed), Pydantic validates only first-node input. Rule: every field is declared with a type; a reducer result is decoded against the full schema before the durable write, and an unknown key fails the event.

5. **Partial commits and poisoned records.** Evidence: LangGraph #9748 (failed superstep partly saved), #9712 (thread unreadable after one error). Rule: one event, one reduction, one write. If any reducer or the schema check fails, nothing is written and the previous record stays readable.

6. **Last write wins between overlapping handlers.** Evidence: Bot Framework "last write wins" tip and pizza example; teams-sdk #2540; Agents-for-net #1012 and #1102 (fixed Sep and Nov 2026). Rasa's answer is a per-conversation ticket lock. Rule: one ordered queue per interview, and the durable write is conditional on the version read, including the first write (create-only).

7. **Effects sent before state is committed.** Evidence: Bot Framework default sends activities during the turn and saves after; the fix buffers activities "until it has successfully saved state". Rule: reducers return effects as data; the runtime performs them only after the write succeeds.

8. **Mutually exclusive booleans.** Evidence: Feldman (2016), Dodds (2018, 2020), Khourshid (2020), Pocock (2021). Rule: the interview phase and each node's sub-phase are one discriminated union. A boolean is allowed only for data that does not change which events are valid.

9. **Merge order defined by the engine, not the domain.** Evidence: LangGraph docs say parallel updates "may not be ordered consistently"; source sorts by task path; `Overwrite` (2025-10-27) needed to clear a merged key. Rule: no fan-in merges. Each field has one writer per event, and order comes from the event sequence number.

10. **Timers outliving their node.** Evidence: XState cancels `after` timers on exit; Rasa reminders need explicit `ReminderCancelled` or `kill_on_user_message`. Rule: a timer belongs to a node instance and carries its id. Leaving the node cancels it, and a late expiry for a node that is no longer current is dropped by the reducer.

11. **The prompt as the source of truth.** Evidence: Rasa CALM paper and "Business logic embedded in LLM prompts leads to inconsistent, on-the-fly decisions"; LangGraph `INVALID_CHAT_HISTORY`; LangChain's advice to isolate fields from `messages`. Rule: model context is a pure function of committed state. Nothing is read back from the prompt or the model's transcript into state.

12. **Stored state read by a newer definition.** Evidence: Rasa #4887 (removed slots in old trackers), Bot Framework dialog IDs not found and `versionChanged`, LangGraph #9001 and #9086, XState "restored state may be incompatible" and v6 `machineVersions()`. Rule: every stored record carries the design version and runtime schema version. Since a restart ends the interview, no code path restores a live interview from a record, and readers of old records decode by version and fail loudly.

13. **Events matched by content.** Evidence: Rasa #10235 zombie slots (fixed 2021-11). Rule: every event has a per-interview sequence number and reducers never locate events by equality of content.

14. **Mutable snapshots.** Evidence: XState context immutability, v6 dev-mode deep freeze, #5834. Rule: reducers return new state; tests run with frozen inputs so an in-place write fails.

15. **State that can only be inspected live.** Evidence: Rasa e2e assertions on tracker events, CX tracked parameters and transition coverage, Bot Framework inspection middleware, LangGraph `get_state_history`, XState's event-sourcing advice. Rule: the event log plus pure reducers is the test harness. A recorded interview replays to the same states, and tests assert node, shared data and effects after each event.

### 7. Not confirmed

- Launch date of Dialogflow CX flow-scoped parameters.
- botbuilder-dotnet #6584 ("BlobStorage is not tracking changes in state causing outdated state to be saved") and #6716 ("Failed to continue dialog") returned 404 when fetched, so I cite neither.
- The exact day of Feldman's elm-conf 2016 talk.
- Whether botbuilder-js still throws on an unhandled `versionChanged`; the dotnet change in June 2020 stopped throwing, while the JS 4.23.3 doc comment says it throws.
- Agents-for-net #1046 and #959 were seen by title only.
- LangGraph #2336, #1964, #6446 and #8039 were seen by title only.
- Whether LangGraph private channels are ever cleared automatically. No doc says so; I infer they persist until overwritten.
