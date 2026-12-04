# Structuring live conversation logic: voice-agent frameworks and hosted builders

Filed on 2026-12-03 for [#1238](https://github.com/meaningfool/eventpulse/issues/1238): research notes on voice-agent frameworks gathered on 2026-12-01, behind the [synthesis on structuring conversation logic](conversation-logic-structures-2026-12-01.md) and the [next version plan](../plans/interview-runtime-next-version.md). Sourced findings are kept apart from the researcher's own inferences. Links and versions are as read on 2026-12-01.

Scope: how Pipecat (core and Pipecat Flows), LiveKit Agents (Python and Node) and five hosted builders (Retell, Bland, Vapi, ElevenLabs, Synthflow) structure conversation logic. Not covered here, because EventPulse's 2026-11-23 research page already covers them: what happens to words in a reply that also calls a tool, handoff timing against playout, and Realtime limits.

Pinned sources (all read 2026-12-01):

- **Pipecat** `pipecat-ai/pipecat` at [`f1235b1`](https://github.com/pipecat-ai/pipecat/tree/f1235b185cd035ba6b6c80bc87cdf180496fa6e2) (committed 2026-12-01; latest release v1.17.0, 2026-11-22). Flows lives in `src/pipecat/flows/` since v1.5.0. Short form below: `PC/<path>`.
- **Pipecat Flows (archived standalone)** `pipecat-ai/pipecat-flows` at [`96223f4`](https://github.com/pipecat-ai/pipecat-flows/tree/96223f4e9ea6f84651e379978be6560cf3ae50c8) (final release 1.4.0, 2026-07-05).
- **Pipecat Flows Editor** `pipecat-ai/pipecat-flows-editor` at [`41921f0`](https://github.com/pipecat-ai/pipecat-flows-editor/tree/41921f0f8e04a43b558eb5f9b5ddefad76198193) (2026-11-23).
- **LiveKit Agents (Python)** `livekit/agents` at [`a8f4907`](https://github.com/livekit/agents/tree/a8f4907ae9a3afe1ee1e4ff8d70cf36590d7eca3) (2026-12-01; `livekit-agents` version 1.9.0). Short form: `LK/<path>`.
- **LiveKit Agents (Node)** `livekit/agents-js` at [`de50051`](https://github.com/livekit/agents-js/tree/de500510ec836fd081da2fc48e5d97c8b42cdf29) (2026-12-01; `@livekit/agents` 1.11.0).
- Hosted builder docs (docs.retellai.com, docs.bland.ai, docs.vapi.ai, elevenlabs.io/docs, docs.synthflow.ai), read as raw Markdown on 2026-12-01. These docs carry no version, so each one is dated by the day it was read.

Throughout, "the source says" is kept apart from "I infer". Inferences only appear under **Inferences**.

---

## Q1. Pipecat core: frames, processors, pipelines, the worker, observers, context, function calling, turn strategies, and where conversation logic lives without Flows

### Takeaway

Pipecat core has no conversation-structure abstraction. A bot is a dataflow pipeline of frame processors passing typed frames, run by a `PipelineWorker`. Without Flows, "conversation logic" lives in four places: the LLM's context and tool set, which frames mutate; function handlers, whose result properties decide whether the LLM runs again; event handlers on transports and controllers (idle, connect), which queue frames into the worker; and custom frame processors. Turn-taking is a separate, pluggable strategy layer, and slow thinking is a separate worker that speaks to the conversation through messages.

### Cited Findings

- **Pipeline and processors.** A `Pipeline` is a `BasePipeline` of `FrameProcessor`s ([PC/pipeline/pipeline.py L91](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/pipeline/pipeline.py#L91), [PC/processors/frame_processor.py L203](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/processors/frame_processor.py#L203)). `ParallelPipeline` "processes frames through multiple sub-pipelines concurrently", and "system frames are handled specially to maintain pipeline coordination" ([PC/pipeline/parallel_pipeline.py L25](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/pipeline/parallel_pipeline.py#L25)). The Flows `warm_transfer` example uses a parallel pipeline to play hold music while the flow briefs a human agent ([PC/examples/flows/README.md](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/examples/flows/README.md)).
- **The worker.** `PipelineWorker` "manages the execution of a pipeline, handling frame processing and worker lifecycle", with heartbeats, idle detection, observers and event handlers. `PipelineTask` has been its deprecated alias since 1.3.0 ([PC/pipeline/worker.py L211](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/pipeline/worker.py#L211)). Outside code (Flows included) acts on the conversation by `worker.queue_frame(s)` ([PC/flows/manager.py L880-L891](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/flows/manager.py#L880-L891)).
- **Workers and a bus.** `BaseWorker` "connects to a `WorkerBus`, registers itself in the shared registry, accepts activation/deactivation, and exchanges job requests/responses with other workers" ([PC/workers/base_worker.py](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/workers/base_worker.py)). `LLMWorker` adds `@tool` methods and defers "frames queued during tool execution… until all tools complete" ([PC/workers/llm/llm_worker.py L66](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/workers/llm/llm_worker.py#L66)). The Flows example `multi_worker_handoff.py` hands a conversation between a Flows worker and a free-form `LLMWorker` router "over the bus, sharing one conversation context" ([PC/examples/flows/README.md](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/examples/flows/README.md)).
- **Observers.** An observer can "view all frames that flow through the pipeline without needing to inject processors into the pipeline structure" ([PC/observers/base_observer.py](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/observers/base_observer.py)).
- **Interruptions drop queued frames.** An `InterruptionFrame` discards plain control frames still queued. Issue [pipecat#6578](https://github.com/pipecat-ai/pipecat/issues/6578) (closed, 2026-11) shows the effect on Flows: a barge-in during a node's `tts_say` pre-action dropped the `ActionFinishedFrame`, `_set_node()` never finished, and "the LLM runs with no instructions and no tools: the conversation looks alive, but the flow is effectively dead." The fix marks those frames uninterruptible ([PC/flows/actions.py L53, L72](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/flows/actions.py#L53)). Pipecat 1.12.0 (2026-09-25) likewise made a transition's context and tools frames uninterruptible, after "an interruption could leave the LLM running with the previous node's context and tools" ([PC/CHANGELOG.md](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/CHANGELOG.md), PR #5837).
- **LLM context.** The conversation state the framework knows about is a universal `LLMContext` (messages, tools), kept by an `LLMContextAggregatorPair`. Its user aggregator turns transcripts into user messages; its assistant aggregator records the bot's text and function calls and tracks `has_function_calls_in_progress` ([PC/processors/aggregators/llm_response_universal.py L647, L1832, L2935](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/processors/aggregators/llm_response_universal.py#L2935)). Context is changed by frames: `LLMMessagesAppendFrame(messages, run_llm)` ([PC/frames/frames.py L973](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/frames/frames.py#L973)), `LLMMessagesUpdateFrame` (replace), `LLMSetToolsFrame`, `LLMUpdateSettingsFrame` (system instruction) and `LLMRunFrame`. Flows itself uses exactly these ([PC/flows/manager.py L940-L1021](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/flows/manager.py#L940-L1021)).
- **Function calling.** `register_function(function_name, handler, cancel_on_interruption, timeout_secs, cancellable_by_llm)`. A call with `cancel_on_interruption=False` is asynchronous: "the LLM continues the conversation immediately" ([PC/services/llm_service.py L1426](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/services/llm_service.py#L1426)). A handler answers through `params.result_callback(result, properties=FunctionCallResultProperties(run_llm, on_context_updated, is_final))`. `run_llm` says whether the LLM runs after the result, `on_context_updated` is a callback once the result is in the context, and `is_final=False` marks an intermediate result of an async call ([PC/frames/frames.py L1076-L1096](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/frames/frames.py#L1076)). This callback is the hook Flows builds its transitions on (Q2).
- **Turn strategies.** `UserTurnStrategies` default to start `[VADUserTurnStartStrategy, TranscriptionUserTurnStartStrategy]` and stop `[TurnAnalyzerUserTurnStopStrategy(LocalSmartTurnAnalyzerV3)]` ([PC/turns/user_turn_strategies.py L104](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/turns/user_turn_strategies.py#L104)). The variants each move the turn-end decision somewhere else:
  - `FilterIncompleteUserTurnStrategies`: the LLM starts each response with ● (complete), ◐ or ○ (incomplete), and "Only ● finalizes the user turn" (L219).
  - `ClassifierUserTurnStrategies`: "a classifier decides from the user's words, and the bot's last line, whether the user finished their thought" (L283).
  - `EagerUserTurnStrategies`: answers a predicted end of turn, held until confirmed and "discarded if the user resumes speaking" (L350), using `SpeculationGate` ([PC/turns/speculation_gate.py](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/turns/speculation_gate.py)).
- **Events that are not turns.** `UserIdleController` times "the silence after the bot finishes speaking" and emits one of two events:
  - `on_user_turn_idle` after `user_idle_timeout`, when no background work is running.
  - `on_user_waiting` after `user_waiting_timeout`, while a `BackgroundWorkStartedFrame` is outstanding, such as an async function call or an `LLMWithBackend` task.

  The timers start on `BotStoppedSpeakingFrame` and are cancelled when the user or the bot starts speaking. A reply "the LLM chose to leave unspoken" (an `LLMMarkerResponseFrame` of kind `"silent"`) restarts them, and "A handler that answers with nothing starts it over by hand, with `wait_for_user()`" ([PC/turns/user_idle_controller.py L31-L83](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/turns/user_idle_controller.py#L31)). `EmptyUserTurnConfig` handles "a user turn [that] can start on voice activity alone and then end with no transcript", for example a cough. It can append a developer message and run the LLM once ([PC/turns/empty_user_turn.py L20](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/turns/empty_user_turn.py#L20)).

- **A slow thinker beside the talker.** `LLMWithBackend`: "The frontend is any LLM service, text or speech-to-speech, and holds the conversation." Its `delegate` tool "returns at once". Backend output is "appended to the frontend's conversation as a message marked `Backend:`, spoken or silent as the backend's flag says." "A second request joins the first, and a correction changes or stops it" ([PC/pipeline/llm_with_backend/**init**.py](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/pipeline/llm_with_backend/__init__.py)). `BackendOutput.prefers_spoken` "is just a hint to the frontend" ([PC/workers/llm/backend_llm_worker.py](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/workers/llm/backend_llm_worker.py)).

### Inferences

- In core Pipecat, the only conversation state the framework understands is the `LLMContext` plus the tool set. Everything else (which question we are on, counters) is application state in closures or processors. Logic that is not the LLM runs as a side effect of frames and handler callbacks, not as a step function over state.
- Pipecat's model is a set of concurrent asynchronous actors (processors, controllers, workers) coupled by queued frames. Several Flows bugs (Q2) come from the ordering of those frames: an interruption drops a frame, or a timer fires during a transition. A single-pass reducer avoids that class of problem by design.
- The idle controller's split between idle and waiting on background work maps onto a design that must tell "participant silent" apart from "we are waiting on the side loop".

### Gaps

- I did not read the frame-processor queueing code. The rule that queued control and data frames drop on interruption unless marked uninterruptible comes from issue #6578, the changelog and the Flows source, not from reading `frame_processor.py`.
- Pipecat publishes no comparative latency for its turn strategies or for `LLMWithBackend`.

---

## Q2. Pipecat Flows: nodes, functions, transitions, state, static vs dynamic and the YAML return, the editor, and known issues

### Takeaway

A Flows node is a bundle of prompt and tools: role message, task messages, functions, pre- and post-actions, a context strategy and `respond_immediately`. `FlowManager` is a small interpreter that, on entering a node, rewrites the LLM's context and tools and optionally runs the LLM. A transition always starts with the LLM calling a function. Code decides where it leads: the handler returns `(result, next_node)`, or a YAML branch table maps a field of the result to a node. Application code can also call `set_node_from_config` at any time. State is a flat dict, `flow_manager.state`.

The data form had a reversal:

- Static flows, a JSON graph, were deprecated in 0.0.19 (2025-08) and removed in 1.0.0 (2026-04), with no rationale published.
- A new declarative `FlowConfig` YAML returned in Pipecat 1.9.0 (2026-09-10) as the recommended default, with branch tables and later subflows.
- The visual editor was revived as an editor of that YAML.

### Cited Findings

**Unit of state: `NodeConfig`**

- Fields: `task_messages` (required), `name`, `role_message`, `role_messages` (deprecated 1.5.0), `functions`, `pre_actions`, `post_actions`, `context_strategy`, `respond_immediately`, `metadata` and `parent`. `role_message` is "sent as the LLM's system instruction via `LLMUpdateSettingsFrame`… the system instruction persists across node transitions until a new node explicitly sets `role_message` again." `respond_immediately`: "Whether to run LLM inference as soon as the node is set (default: True)" ([PC/flows/types.py L182-L245](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/flows/types.py#L182)).
- `ContextStrategy`: `APPEND` (default), `RESET` and `RESET_WITH_SUMMARY`. The last is deprecated since 1.5.0 in favour of pushing an `LLMSummarizeContextFrame` in a pre-action ([PC/flows/types.py L134-L178](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/flows/types.py#L134)). APPEND sends `LLMMessagesAppendFrame` and RESET sends `LLMMessagesUpdateFrame` ([PC/flows/manager.py L998-L1005](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/flows/manager.py#L998)). The deprecated summary path waits at most 5 s and falls back to APPEND ([same file, L955-L990](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/flows/manager.py#L955)).

**Functions**

- `FlowsFunctionSchema(name, description, properties, required, handler, cancel_on_interruption=False, timeout_secs=None, metadata=None)`. A "direct function" instead takes its schema from its signature and docstring ([PC/flows/types.py L380-L424](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/flows/types.py#L380)). Handlers take `(args, flow_manager)`. The 0- and 1-argument forms are deprecated (pipecat-flows 1.1.0, 2026-05-07) ([pipecat-flows CHANGELOG](https://github.com/pipecat-ai/pipecat-flows/blob/96223f4e9ea6f84651e379978be6560cf3ae50c8/CHANGELOG.md)).
- **`transition_to` and `transition_callback` are gone.** They were deprecated in 0.0.18 (2025-06-27), when "consolidated" functions arrived, and removed in 1.0.0 (2026-04-15): "Use a consolidated `handler` that returns a tuple `(result, next_node)`, or use direct functions" ([pipecat-flows CHANGELOG](https://github.com/pipecat-ai/pipecat-flows/blob/96223f4e9ea6f84651e379978be6560cf3ae50c8/CHANGELOG.md); PR [#253](https://github.com/pipecat-ai/pipecat-flows/pull/253)). Pipecat-flows 1.3.0 (2026-06-18) made `handler` required, since the old optionality "was a holdover from the removed `transition_to`/`transition_callback` fields" (same changelog).
- **Return contract** (`ConsolidatedFunctionResult = tuple[Any, NodeConfig | None | _NoResponse]`, [PC/flows/types.py L248-L300](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/flows/types.py#L248)):
  - `(result, NodeConfig)`: an edge function; transition.
  - `(result, None)`: a node function; stay and run the LLM.
  - `(result, NO_RESPONSE)`: stay and do not run the LLM. Added in 1.6.0 (2026-07-21): "The next response can then be triggered by the next user utterance, or programmatically another way" ([PC/CHANGELOG.md](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/CHANGELOG.md)).
  - `(None, next)`: transition-only; "FlowManager substitutes an acknowledgement result" (`{"status": "acknowledged"}`).
  - `(result, TRANSITION_IN_YAML)`: the flow config decides the next node, which only works for a config-built flow.

**How a transition is decided and executed**

- **Decision.** The LLM decides by calling a function. The function's code, or the YAML, decides where the call leads. In `transition_func`, a node function sets `run_llm=not is_no_response`. An edge function stores `_pending_transition` and answers `result_callback(result, properties=FunctionCallResultProperties(run_llm=False, on_context_updated=self._check_and_execute_transition))` ([PC/flows/manager.py L533-L604](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/flows/manager.py#L533)).
- **Execution waits for the result to land in the context and for all parallel calls to finish.** `_check_and_execute_transition` runs the transition only "if not assistant_aggregator.has_function_calls_in_progress" ([PC/flows/manager.py L606-L618](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/flows/manager.py#L606)).
- **Entering a node** (`_set_node`) runs in this order:
  1. pre-actions;
  2. build the tool set, global functions first and then the node's own;
  3. queue the context frame and `LLMSetToolsFrame`, both marked `interruptible = False`;
  4. update `current_node`;
  5. fire `on_node_entered` and send `RTVIFlowNodeEnteredFrame`;
  6. if `respond_immediately`, queue an `LLMRunFrame`;
  7. post-actions, which wait for the node's first LLM response when `respond_immediately` is false.

  ([PC/flows/manager.py L748-L891](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/flows/manager.py#L748)).

- **Transitions decided in code.** `set_node_from_config(node_config)` is public ([PC/flows/manager.py L669](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/flows/manager.py#L669)). The examples README lists flows "driven from outside the conversation. Nodes set from transport events, a parallel pipeline playing hold music, another worker handing off over the bus" ([PC/examples/flows/README.md](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/examples/flows/README.md)). The FlowConfig docs mention reaching "Any node by name, for the rare case where code needs to jump into the graph" ([docs: flow configs](https://docs.pipecat.ai/pipecat/flows/flow-configs.md), read 2026-12-01).
- **Actions.** Built in: `tts_say`, `end_conversation`, and `function` ("Execute inline functions in the pipeline"). Custom actions are added with `register_action()` ([PC/flows/actions.py](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/flows/actions.py)).

**Global functions and state**

- `FlowManager(global_functions=[...])` (pipecat-flows 0.0.22, 2025-11-18): "available at every node in a flow without needing to be specified in each node's configuration" ([pipecat-flows CHANGELOG](https://github.com/pipecat-ai/pipecat-flows/blob/96223f4e9ea6f84651e379978be6560cf3ae50c8/CHANGELOG.md); [PC/flows/manager.py L163-L221](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/flows/manager.py#L163)). The flow has no notion of a global node: a global function is just a tool, and it can return a node.
- `flow_manager.state` is "a persistent dictionary that maintains data across node transitions" ([PC/flows/manager.py L233-L261](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/flows/manager.py#L233)). It is process memory; nothing in the module persists it. In FlowConfig, `{{ key }}` placeholders in prompts and `tts_say` text are filled from state "each time it enters the node". A missing key raises `FlowError` ([PC/flows/config.py L95-L160](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/flows/config.py#L95)).

**Static vs dynamic, and the declarative return**

- pipecat-flows 0.0.19 (2025-08-25): "Static Flows are now deprecated and will be removed in v1.0.0. Use Dynamic Flows in their place." The deprecation covered the `flow_config` argument and the `FlowConfig` type ([pipecat-flows CHANGELOG](https://github.com/pipecat-ai/pipecat-flows/blob/96223f4e9ea6f84651e379978be6560cf3ae50c8/CHANGELOG.md)). PR [#176](https://github.com/pipecat-ai/pipecat-flows/pull/176) ("Deprecate flow_config arg and FlowConfig type", 2025-08-19) also deprecated the Flows Editor. Its body gives no reason. Static flows were removed in 1.0.0 (PR [#253](https://github.com/pipecat-ai/pipecat-flows/pull/253), 2026-04-15), together with the `__function__:` handler lookup "(was for static flows)". An open draft PR [#259](https://github.com/pipecat-ai/pipecat-flows/pull/259) (2026-04-16) showed "the underlying FlowManager is capable of working with a static flow, even though it isn't part of the API."
- Flows moved into `pipecat-ai` in 1.5.0 (2026-07-04) under `pipecat.flows`, and the standalone package was frozen at 1.4.0 ([PC/CHANGELOG.md](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/CHANGELOG.md)).
- **Pipecat 1.9.0 (2026-09-10) added a new `FlowConfig`**, which "describes a Pipecat Flows conversation as data so a bot can load its flow at runtime."
  - Tools stay in Python and return `(result, TRANSITION_IN_YAML)`.
  - A function that only moves the conversation is a YAML `transition_only` entry with a `description` and no code.
  - The next node is named, or chosen by a branch table "keyed on a field of the result".
  - Building the `Flow` reports every unresolved tool, handler or variable together, as one `FlowReferenceError`.
  - A JSON Schema ships in the repo.

  Source: [PC/CHANGELOG.md](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/CHANGELOG.md), PR #5628; [PC/flows/flow_config.schema.json](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/flows/flow_config.schema.json).
  - `Branch(field, cases, default)`: "When omitted, an unmatched value stays on the current node" ([PC/flows/config.py L179-L207](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/flows/config.py#L179)).
  - Node `context_strategy` in YAML is only `append` or `reset` ([L326-L415](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/flows/config.py#L326)).
  - **Subflows** (1.17.0, 2026-11-22): "a set of nodes written once under `flows` and run by any node that names it as its `flow`". `return` leads to the running node's `return_to`. A subflow's nodes are "copied in once for each node that runs it, under the name `<node>.<subflow node>`", and "A subflow's nodes cannot run subflows" ([PC/flows/config.py L417](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/flows/config.py#L417); [PC/flows/flow.py header](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/flows/flow.py)).
  - A `Flow` "is a FlowConfig joined to the code it names". It compiles the config into ordinary `NodeConfig` dicts that the same `FlowManager` runs ([PC/flows/flow.py](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/flows/flow.py)).

- **Current guidance.** "Start declarative with a flow config." Move to Python only when a tool needs a strict parameter schema, "A node has to be built at runtime", or "Something outside the conversation drives the flow". Also: "Because the flow is data, one deployed bot can run whichever flow a session calls for… Someone who is not an engineer can change what the bot says or where a step leads without a deploy" ([docs: Flows introduction](https://docs.pipecat.ai/pipecat/flows/introduction.md), read 2026-12-01). The `AGENTS.md` that `pipecat init` writes "directs coding agents to build a new flow as a `FlowConfig` YAML file plus a Python tools module" ([PC/CHANGELOG.md](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/CHANGELOG.md), 1.9.0).
- **Speech-to-speech is unsupported.** "Speech-to-speech models such as Gemini Live, OpenAI Realtime, Ultravox, and Nova Sonic aren't supported, because Flows moves between nodes by rewriting the LLM's context and tools mid-session" ([docs: Flows introduction](https://docs.pipecat.ai/pipecat/flows/introduction.md)). The feature request for realtime endpoints, [pipecat-flows#66](https://github.com/pipecat-ai/pipecat-flows/issues/66), has been open since 2024-12-18.

**Editor**

- At `41921f0` (2026-11-23): "Build a flow with a coding agent, then visualize it here… The document it edits is Pipecat's `FlowConfig` YAML… The canvas is a view of that file." It validates with Pipecat's JSON Schema and the loader's graph warnings: "unreachable nodes, dead ends, and branches that always go one place." "The handoff to code is a list": every handler and `{{ key }}` the config needs ([pipecat-flows-editor README](https://github.com/pipecat-ai/pipecat-flows-editor/blob/41921f0f8e04a43b558eb5f9b5ddefad76198193/README.md)). Earlier requests to edit or visualize dynamic, code-built flows went unmet while the editor served only static flows: [pipecat-flows#109](https://github.com/pipecat-ai/pipecat-flows/issues/109) (2025-03), [#125](https://github.com/pipecat-ai/pipecat-flows/issues/125) ("Export JSON from existing code for visualization… to communicate with non-tech stakeholders").

**Observability and testing**

- 1.17.0 added `on_node_entered`, called with a `NodeEntered(node, previous_node, function, metadata, function_metadata, parent)` ([PC/flows/types.py L426](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/flows/types.py#L426)). It also added an RTVI `flow-node-entered` message for clients and eval scenarios that "can expect a `flow_node` event" ([PC/CHANGELOG.md](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/CHANGELOG.md)).
- The Flows examples "are covered by behavioral evals that drive the bot end-to-end and assert on which Flows functions fire and what the bot says back", run with `pipecat eval run` over scripted and simulated scenarios ([PC/examples/flows/README.md](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/examples/flows/README.md); for example [PC/evals/release/scenarios/scripted/restaurant_reservation.yaml](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/evals/release/scenarios/scripted/restaurant_reservation.yaml)).

**The interview example**

- [PC/examples/flows/yaml/podcast_interview/flow.yaml](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/examples/flows/yaml/podcast_interview/flow.yaml) has the nodes `introduction → topic → interview → conclusion → final`. The `interview` node re-enters itself through `next_question` (`transition_only`, `transition_to: interview`). The prompt carries the counting: "Once you've thoroughly explored an aspect (typically after 3-5 exchanges), use the next_question function… After covering 3 key aspects of the topic, use the wrap_up function." The handlers "None of them chooses the next node" ([handlers.py](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/examples/flows/yaml/podcast_interview/handlers.py)).

**Known issues and design complaints** (GitHub, as of 2026-12-01)

- [pipecat#6362](https://github.com/pipecat-ai/pipecat/issues/6362) (open, 2026-10-24): when the LLM calls an edge function and a node function in parallel, the outcome depends on which finishes first. Either the user gets "Two answers to one turn: one from the old node, then one from the new node", or "the transition is silently dropped". Cause: the node function's `run_llm=True` "overrides the aggregator's own rule of waiting until every call in the group is done." It cites earlier [pipecat#3925](https://github.com/pipecat-ai/pipecat/issues/3925) (a global tool with several intents gives several responses).
- [pipecat#5091](https://github.com/pipecat-ai/pipecat/issues/5091) (open, 2026-07-21): "`respond_immediately` auto-run races an in-flight user turn — node's opening message is generated and spoken twice."
- [pipecat#5700](https://github.com/pipecat-ai/pipecat/issues/5700) (closed, 2026-09): "`cancel_on_interruption=False` means both 'this operation must survive an interruption' and 'render this operation as an asynchronous task in the LLM context'". Flows functions default to it, so a transition's `{"status": "acknowledged"}` was shown to the model as an async result it should report.
- [pipecat#6578](https://github.com/pipecat-ai/pipecat/issues/6578): a barge-in during a pre-action left a node half-set (see Q1).
- [pipecat-flows#67](https://github.com/pipecat-ai/pipecat-flows/issues/67) (2024-12): in an "Interview Bot with Dynamic flow handling", the "LLM asks a question on its own" before the new node's context arrives.
- [pipecat-flows#148](https://github.com/pipecat-ai/pipecat-flows/issues/148) (2025-06, "Flow node without LLM call") and [#211](https://github.com/pipecat-ai/pipecat-flows/issues/211) (open, 2025-10, "TTS only node?"): with a `tts_say` pre-action, "the LLM is still invoked", and "As soon as an LLM is in the loop, there's uncertainty about what will be said."
- [pipecat-flows#132](https://github.com/pipecat-ai/pipecat-flows/issues/132) (2025-05): node creation syntax too verbose, compared with LiveKit's.
- [pipecat-flows#228](https://github.com/pipecat-ai/pipecat-flows/issues/228) (2026-01): how to run work in parallel with a node.

### Inferences

- Flows keeps two decisions apart. _Whether_ to move is the LLM's choice of function; _where_ to go is code or a YAML branch table. Its deterministic routing (branch on a result field) only runs after the LLM chose to call the tool. A code-decided move with no LLM involved goes through `set_node_from_config` from outside the graph, and that is not expressible in YAML.
- The YAML is a compiled-down form: `Flow` turns the config into the same `NodeConfig` dicts that code-built flows use. Pipecat ended with a declarative front end over a code-level representation run by one interpreter, not with one or the other.
- The state model is minimal: one shared mutable dict, plus the LLM context as the conversation record. Node-local state (for example "follow-ups asked on this question") has no home except the dict or a closure. The interview example avoids the need by leaving counts to the prompt.
- Most open bugs are races between asynchronous inputs (a parallel function call, an in-flight user turn, an interruption) and a transition that takes several frames. They are typical of transitions executed as a sequence of queued effects, not as one atomic state change.

### Gaps

- No published reason was found for deprecating static flows in 2025, nor for reintroducing a data form in 2026. PR #176 and #253 bodies, the changelog and the docs state only the change. Whether the rationale was the editor's limits, maintenance cost or LLM coding agents is unknown.
- I did not find an official "graph vs code" design discussion from Pipecat beyond the "Which form to use" guidance.

---

## Q3. LiveKit Agents (Python 1.9.0, Node 1.11.0): Agent, AgentSession, handoffs, AgentTask, TaskGroup, userdata, hooks, ChatContext, timers

### Takeaway

LiveKit has no graph object, and workflows are plain Python or TypeScript control flow. The unit is an `Agent`: instructions, tools, optional model overrides, and lifecycle hooks. An `AgentSession` runs one active agent at a time and carries typed `userdata`. Control moves in three ways:

- **Handoff:** a tool returns an Agent (the LLM chose it), or code calls `session.update_agent()`.
- **`AgentTask[T]`:** a short-lived agent that is awaited like a coroutine and completes with a typed result, which turns a sub-conversation into a function call.
- **`TaskGroup`:** a beta, ordered sequence of tasks, where the LLM can regress to a visited task.

Non-turn events are session-level events (`user_state_changed` to "away") handled by application code. Users ask for a declarative layer, conditional task groups, and resumable state.

### Cited Findings

**Agent and its hooks** ([LK/voice/agent.py](https://github.com/livekit/agents/blob/a8f4907ae9a3afe1ee1e4ff8d70cf36590d7eca3/livekit-agents/livekit/agents/voice/agent.py))

- `on_enter` ("Called when the task is entered"), `on_exit`, and `on_user_turn_completed(turn_ctx, new_message)`: "Called when the user has finished speaking, and the LLM is about to respond. This is a good opportunity to update the chat context or edit the new message" ([L336-L353](https://github.com/livekit/agents/blob/a8f4907ae9a3afe1ee1e4ff8d70cf36590d7eca3/livekit-agents/livekit/agents/voice/agent.py#L336)). Raising `StopResponse` inside it makes the activity "ignore this turn" ([LK/voice/agent_activity.py L3208-L3214](https://github.com/livekit/agents/blob/a8f4907ae9a3afe1ee1e4ff8d70cf36590d7eca3/livekit-agents/livekit/agents/voice/agent_activity.py#L3208); [LK/llm/tool_context.py L172](https://github.com/livekit/agents/blob/a8f4907ae9a3afe1ee1e4ff8d70cf36590d7eca3/livekit-agents/livekit/agents/llm/tool_context.py#L172)).
- **The hook can change the reply's inputs.** A preemptive generation is discarded "after `on_user_turn_completed` because the transcript, chat context, tools, or tool choice changed" ([LK/voice/agent_activity.py ~L3290](https://github.com/livekit/agents/blob/a8f4907ae9a3afe1ee1e4ff8d70cf36590d7eca3/livekit-agents/livekit/agents/voice/agent_activity.py#L3280)). `update_instructions`, `update_tools` and `update_chat_ctx` exist on `Agent` ([L199-L276](https://github.com/livekit/agents/blob/a8f4907ae9a3afe1ee1e4ff8d70cf36590d7eca3/livekit-agents/livekit/agents/voice/agent.py#L199)).
- `on_user_turn_exceeded` defaults to a short `generate_reply(..., allow_interruptions=False, tool_choice="none")` when "the user has been speaking for too long" ([L354-L372](https://github.com/livekit/agents/blob/a8f4907ae9a3afe1ee1e4ff8d70cf36590d7eca3/livekit-agents/livekit/agents/voice/agent.py#L354)). The overridable pipeline nodes are `stt_node`, `llm_node`, `tts_node`, `transcription_node` and `realtime_audio_output_node` (L374-L503).

**Session, state, handoff**

- `AgentSession[Userdata_T](userdata=...)`: "Arbitrary per-session user data". Reading it unset raises `ValueError` ([LK/voice/agent_session.py L405, L498, L821-L829](https://github.com/livekit/agents/blob/a8f4907ae9a3afe1ee1e4ff8d70cf36590d7eca3/livekit-agents/livekit/agents/voice/agent_session.py#L405)). Tools receive `RunContext[Userdata_T]`, which exposes `session`, `speech_handle`, `function_call`, `userdata`, `disallow_interruptions()`, `wait_for_playout()` and `update()` for progress updates ([LK/voice/events.py L48-L187](https://github.com/livekit/agents/blob/a8f4907ae9a3afe1ee1e4ff8d70cf36590d7eca3/livekit-agents/livekit/agents/voice/events.py#L48)).
- **Handoff by code.** `update_agent(agent)` "immediately block[s] the old activity from accepting new user turns during the transition window", then runs `_update_activity_task` ([LK/voice/agent_session.py L1940-L1962](https://github.com/livekit/agents/blob/a8f4907ae9a3afe1ee1e4ff8d70cf36590d7eca3/livekit-agents/livekit/agents/voice/agent_session.py#L1940)).
- **Handoff by tool.** A tool output that carries an `agent_task` leads to `self._session.update_agent(new_agent_task)` ([LK/voice/agent_activity.py L4471-L4498](https://github.com/livekit/agents/blob/a8f4907ae9a3afe1ee1e4ff8d70cf36590d7eca3/livekit-agents/livekit/agents/voice/agent_activity.py#L4471)).
- `ChatContext` provides `copy` (filters such as `exclude_instructions`, `exclude_function_call` and `exclude_handoff`), `truncate`, `merge` and `_summarize` ([LK/llm/chat_context.py L529-L928](https://github.com/livekit/agents/blob/a8f4907ae9a3afe1ee1e4ff8d70cf36590d7eca3/livekit-agents/livekit/agents/llm/chat_context.py#L529)).
- The tasks docs say "A task starts with an empty chat context by default"; pass `chat_ctx` to include history ([docs: tasks](https://docs.livekit.io/agents/logic/tasks.md), read 2026-12-01).

**AgentTask** ([LK/voice/agent.py L890-L1165](https://github.com/livekit/agents/blob/a8f4907ae9a3afe1ee1e4ff8d70cf36590d7eca3/livekit-agents/livekit/agents/voice/agent.py#L890))

- `AgentTask(Agent, Generic[TaskResult_T])` with `complete(result | Exception)`, `done()` and `cancel()`. `await task` raises if it is "not re-entrant, await only once". It "should only be awaited inside tool_functions or the on_enter/on_exit methods of an Agent".
- On await, the old activity is paused (`previous_activity="pause"`) and the task becomes the active agent until it completes. Then control returns to the awaiting code.
- With a realtime model that lacks `manual_function_calls`, it logs "using AgentTask inside a function tool may have unexpected behavior."
- Docs: tasks are "short-lived units of work that run to completion and return a typed result" ([docs: workflows](https://docs.livekit.io/agents/logic/workflows.md), read 2026-12-01).

**TaskGroup (beta)** ([LK/beta/workflows/task_group.py L46-L201](https://github.com/livekit/agents/blob/a8f4907ae9a3afe1ee1e4ff8d70cf36590d7eca3/livekit-agents/livekit/agents/beta/workflows/task_group.py#L46))

- "TaskGroup orchestrates a sequence of multiple AgentTasks. It also allows for users to regress to previous tasks if requested." `add(task_factory, id, description)`.
- `on_enter` pops a task id from a local `task_stack`, builds the task from its factory, gives it a copy of the shared chat context, and awaits it.
- After the first task, it adds an `out_of_scope(task_ids)` tool whose description lists visited task ids and descriptions, so the LLM can "regress to other tasks according to what the user requested to modify." Regressing completes the current task with `_OutOfScopeError`, and the group pushes the chosen ids back onto the stack.
- When done it summarizes the group's context into one message (`summarize_chat_ctx=True`) and completes with `TaskGroupResult(task_results)`. `on_task_completed` is an async callback.
- Docs: experimental, "the API might change in a future release". Do not call `session.shutdown()` from `on_task_completed`; raise an exception and catch it around `await task_group` ([docs: tasks](https://docs.livekit.io/agents/logic/tasks.md)).
- **Node** has `Agent<UserData>` with `onEnter`, `onExit` and `onUserTurnCompleted` ([agents-js agent.ts L167-L369](https://github.com/livekit/agents-js/blob/de500510ec836fd081da2fc48e5d97c8b42cdf29/agents/src/voice/agent.ts#L167)), `AgentTask` (L740), and `TaskGroup` ([agents/src/workflows/task_group.ts L43](https://github.com/livekit/agents-js/blob/de500510ec836fd081da2fc48e5d97c8b42cdf29/agents/src/workflows/task_group.ts#L43)). Tasks are created with `AgentTask.create<T>()`, and "Prebuilt tasks are not available in Node.js" ([docs: tasks](https://docs.livekit.io/agents/logic/tasks.md)).

**Documented workflow patterns** ([docs: workflows](https://docs.livekit.io/agents/logic/workflows.md), read 2026-12-01)

- Five patterns: single agent plus tools; supervisor; subagent delegation; agent handoffs; task groups.
- Advice: "Split only for a concrete limitation", such as instruction bloat, conflicting tool access, multi-turn data collection or backtracking. Each pattern "adds complexity, latency, or context management overhead". "Announce handoffs, preserve relevant context to avoid repetition."
- Context at handoffs is explicit: pass `chat_ctx`, summarize, or start fresh. There is no state-machine or graph pattern on the page.

**Timers and user away**

- `user_away_timeout` (default 15.0 s) sets "the user state as 'away' after this amount of time after user and agent are silent." If a realtime session still has background work running, the window restarts ([LK/voice/agent_session.py L448, L540-L542, L2250-L2283](https://github.com/livekit/agents/blob/a8f4907ae9a3afe1ee1e4ff8d70cf36590d7eca3/livekit-agents/livekit/agents/voice/agent_session.py#L2250)). Reacting to it is application code.

**The interview example** ([LK/examples/survey/agent.py](https://github.com/livekit/agents/blob/a8f4907ae9a3afe1ee1e4ff8d70cf36590d7eca3/examples/survey/agent.py))

- A candidate screening run as `SurveyAgent.on_enter` → `TaskGroup` of `IntroTask`, `GetEmailTask`, `CommuteTask`, `ExperienceTask` and `BehavioralTask`. Each task's `on_enter` calls `generate_reply(instructions=...)`. A shared `disqualify` tool ends the call.
- `BehavioralTask._check_completion()` (L182) completes once three record tools have filled three keys. Otherwise it calls `generate_reply(instructions="Continue incrementally collecting the remaining answers…")`. Completion is decided in code from accumulated tool results, while the LLM decides when to call each record tool.
- It uses `user_away_timeout=10.0` and a `user_state_changed` handler that nudges every 10 s while "away" (L362 onward).
- Its test helper "keeps nudging until every expected tool name appears", because "the LLM often replies" conversationally first ([test_survey_agent.py](https://github.com/livekit/agents/blob/a8f4907ae9a3afe1ee1e4ff8d70cf36590d7eca3/examples/survey/test_survey_agent.py)).

**Testing.** `RunResult` with the expect API (`is_message`, `is_function_call`, `contains_function_call`, `skip_next_event_if`), `AgentHandoffEvent`, and `mock_tools` ([LK/voice/run_result.py L87, L116, L612-L779, L1157](https://github.com/livekit/agents/blob/a8f4907ae9a3afe1ee1e4ff8d70cf36590d7eca3/livekit-agents/livekit/agents/voice/run_result.py#L87)). The docs recommend unit tests in text mode ("a cost-efficient and deterministic way to test agent behavior") for turn-level behavior, and Agent Simulations for "multi-turn behaviors such as conversation flow" ([docs: testing](https://docs.livekit.io/agents/start/testing.md), read 2026-12-01).

**Complaints and requests** (GitHub, as of 2026-12-01)

- [#2469](https://github.com/livekit/agents/issues/2469) (2025-06): "setting up a large or complex workflow requires a significant amount of boilerplate code… For comparison, Bland AI's Pathways feature provides a much simpler abstraction". It points to a community `declarative_flow.py` example.
- [#959](https://github.com/livekit/agents/issues/959) (2024-10): make multi-state workflows simpler.
- [#5697](https://github.com/livekit/agents/issues/5697) (open, 2026-05): "Conditional Task Group". The current TaskGroup is linear, and the reporter builds one "using topological sort given tasks and edges with conditions."
- [#8595](https://github.com/livekit/agents/issues/8595) (open, 2026-11-17): a TaskGroup cannot resume from saved progress, because "The task stack and the results are locals of `on_enter`, rebuilt from scratch on every entry."
- Concurrency bugs at task and handoff seams:
  - [#4661](https://github.com/livekit/agents/issues/4661): awaiting an AgentTask in a tool deadlocks.
  - [#5371](https://github.com/livekit/agents/issues/5371): `run()` hangs with deeply nested AgentTasks.
  - [#5150](https://github.com/livekit/agents/issues/5150): a handoff fails when the tool returning the Agent runs in parallel with a reply-producing tool.
  - [#6858](https://github.com/livekit/agents/issues/6858): a handoff deadlocks when a preemptive generation is parked.
  - [#8307](https://github.com/livekit/agents/issues/8307) (open): a task-completing tool call returned alongside a parallel call is dropped from the next task's context.

### Inferences

- LiveKit's unit of conversation structure is "who is speaking now (which Agent), with what instructions and tools". The structure lives in the host language's control flow (`await` sequences, `if` statements, instance attributes). This is option (A), design as code, but imperative and async, not a pure reducer. State is spread over `userdata`, task instance attributes, coroutine locals and `ChatContext`, so it cannot be snapshotted or resumed (#8595).
- `on_user_turn_completed` is the one documented place where code runs after the user's turn and before the reply. It can change instructions, tools, context or tool choice, or suppress the reply. It is the closest LiveKit primitive to "the runtime decides first, then asks the model for words". The documented transition mechanisms (handoff tools, `complete()` from tools, TaskGroup `out_of_scope`) still put the decision in the model's tool calls.
- TaskGroup's regression tool is a "repair" mechanism expressed as a tool the LLM calls, much like Retell's go-back conditions or Bland's global nodes.

### Gaps

- I did not verify whether `session.update_agent()` called inside `on_user_turn_completed` makes the new agent answer the same turn. The source shows `_new_turns_blocked` set immediately, and the reply path skips when it is set, so the turn may simply be dropped. Not tested.
- I did not read the agents-js implementation of AgentTask in depth. Beyond the docs' notes (prebuilt tasks Python-only, `AgentTask.create`), parity was checked only by class names and hooks.

---

## Q4. Hosted builders: Retell, Bland, Vapi, ElevenLabs, Synthflow

### Takeaway

Four of the five still offer a node-and-edge graph with a fixed set of edge kinds: an LLM-judged natural-language condition, a deterministic comparison over variables, and unconditional/else/skip edges. They all add global nodes or global cases for off-path moments, and some form of variable store. Retell and Bland run the transition check as a separate step after the user turn; Synthflow's Branch node and ElevenLabs' expression edges are non-speaking evaluations.

The 2026 trend runs away from graph-first designs:

- Vapi retired Workflows on 2026-08-18, saying models could not keep track of node instructions and next-step conditions.
- Bland rebuilt around "agents" in September 2026, where a graph is an optional sub-pathway for steps that must run in a guaranteed order.
- Retell warns about rigid flows, pushes multi-turn subagent nodes, and adds a "flex mode" that compiles the graph into one prompt.
- ElevenLabs added "procedures", free-form by default and structured for must-not-skip steps.

### Cited Findings

**Retell Conversation Flow** (docs read 2026-12-01)

- **Node types:**
  - dialogue: Subagent (with tools), Conversation (no tools; Prompt or Static Sentence);
  - data: Extract DV;
  - action: Function, Code (JavaScript sandbox), SMS, MCP;
  - call control: Call Transfer, Transfer Agent, Press Digit, End;
  - structure: Logic Split (branches "immediately on entry — the agent doesn't speak") and Subflow (a reusable group of nodes that returns via an exit node).

  A conversation node "can hold a multi-turn conversation within a single node" ([Nodes and edges](https://docs.retellai.com/build/conversation-flow/node.md)).

- **Edges:** regular (prompt or equation), Else, Always, and Skip Response ("transitions as soon as the agent finishes speaking, without waiting for a reply") (same page).
- **Evaluation order:**
  1. Always edge;
  2. equation conditions, "top to bottom and the first condition that evaluates true wins";
  3. prompt conditions, where "the LLM evaluates all prompt conditions together, alongside any global node entry conditions, and picks the single best match — or none";
  4. Else;
  5. "Stay".

  Timing: conversation and subagent nodes are checked "after each user turn"; function, code, MCP and extract nodes "after the tool result arrives"; logic split "immediately on entry" ([Transition conditions](https://docs.retellai.com/build/conversation-flow/transition-condition.md)). Each transition and go-back can "set up to 10 variables", which is not available in flex mode (same page).

- **Two models, decision kept apart from words:** "transition conditions are evaluated independently of response generation. Conversation flow agents use two models for these tasks… The node transition model decides whether to stay in the current node or transition to another node. Both models see the global prompt, the node prompt, and conversation history… If it transitions, the next reply follows the new node's prompt." Node prompts should not tell the agent to transition, and conditions should not say what to say ([Best practices](https://docs.retellai.com/build/conversation-flow/best-practices.md)).
- **Rigidity warning.** "Callers may provide several details at once or change an earlier answer, and the connections between nodes may not accommodate that." With separate name and phone nodes, a caller who gives both in one reply still needs "another caller reply before leaving that node". The recommendation is subagent nodes that "handle multiple conversation turns and call tools as needed". Also: "The more transitions available from a node, the less likely the node transition model is to choose the correct one" ([Best practices](https://docs.retellai.com/build/conversation-flow/best-practices.md)).
- **Global nodes.** "Can be reached from any node". Jump conditions can be a prompt, an equation, or combined with All/Any. "Local equation edges take priority over global conditions." "Go back to previous node" comes with go-back conditions. "Prevent Immediate Re-Trigger pauses the global node for a set number of Node steps", default 3, so that a caller's phrasing cannot keep re-triggering it. "Each global node adds a transition option… increasing the number of choices the node transition model must distinguish" ([Global node](https://docs.retellai.com/build/conversation-flow/global-node.md)).
- **Memory skip.** "Use memory to skip this node" skips a node when "available information satisfies an outgoing transition condition" ([Conversation node](https://docs.retellai.com/build/conversation-flow/conversation-node.md)). Node-level LLM override: "a cheaper model for simple routing and a stronger one for complex steps" (same page).
- **Flex mode.** It compiles a flow into "one structured prompt made of Tasks and available Tools". "If you use flex mode for more than 20 nodes, performance might degrade and agent might have higher hallucination risk". "Only use Prompt edge, avoid using Equation edge". "LLM might not always follow the static text instruction". In rigid mode "only the active node's prompt is sent to the LLM" ([Flex mode](https://docs.retellai.com/build/conversation-flow/flex-mode.md)). It was released 2025-12-22 ([Retell changelog](https://www.retellai.com/changelog/flex-mode-advanced-warm-transfer-60-languages-and-more)).
- **Testing.** The LLM Playground can "inspect tool calls and transitions, and replay any turn". The canvas highlights the current node during tests. Simulation and batch testing exist ([Retell llms.txt index](https://docs.retellai.com/llms.txt); [Transition conditions](https://docs.retellai.com/build/conversation-flow/transition-condition.md)).

**Bland Conversational Pathways → Bland Agents** (docs read 2026-12-01)

- **Routing.** "The agent will make decisions based on the labels you put in the pathways… and the dialogue generated will be based on the instructions you set in the nodes." A node **Condition** ("loop condition") keeps the agent on the node "until the condition is fulfilled". The optional Decision Guide holds example user inputs mapped to pathways ([Pathways](https://docs.bland.ai/tutorials/pathways.md)).
- **Global nodes** "take precedence over the condition decisions made by the agent". "After entering a Global Node, the agent will execute the instructions inside the Global Node, and then automatically return to the node it was at before". Forwarding is optional. `{{lastUserMessage}}` and `{{prevNodePrompt}}` help steer back (same page).
- **Variables.** `{{var}}` comes from `request_data`, built-ins, or per-node extraction. "Enabling variable extraction introduces slight latency, since the agent must extract variables from the conversation before generating dialogue for the next node" (same page).
- **Event log.** `node.transition` records "Every routing decision". `decision_source` is `"llm"`, `"deterministic"` ("a value-comparison edge matched"), `"single_route"` or `"flex_llm"`. A `synthetic_wait` route is "the 'none of the above' option the runtime adds so the agent can decline every route and keep listening". `loop_condition` events record evaluations ([Pathway call events](https://docs.bland.ai/tutorials/pathway-call-events.md)).
- **Testing.** Unit tests per node: pick a node and a historical call's user message, optionally replace it, set an "LLM grading goal", and optionally generate "Simulated variations" (5 rephrasings). Expanded logs show the loop condition with a likelihood score and the route chosen versus the alternatives ([Pathways](https://docs.bland.ai/tutorials/pathways.md)).
- **September 2026 re-architecture:** "Agents are the successor to conversational pathways… a new architecture that places more emphasis on the agent, but still offers the control of pathways". Production agents had to migrate by November 15, 2026. "A pathway's node graph becomes a pathway inside an agent", and the global prompt becomes the agent's system prompt ([Migrate to agents](https://docs.bland.ai/platform/migrate-to-agents.md)). In the new builder: "Most agents start as a single prompt. You add structure only where the conversation needs it, rather than starting from a graph and filling it in." A Pathway is chosen "when the steps have to happen in a guaranteed order: a scripted disclosure, a verification sequence". Each pathway needs a **Routing condition** that "decides when the conversation enters it". **Guardrails** are rules "checked live during the call" with optional actions ([Agent builder](https://docs.bland.ai/agents/agent-builder.md)).

**Vapi Workflows → Squads** (docs read 2026-12-01)

- "Workflows will be retired on August 18, 2026. From August 19, 2026 onward, existing workflows will no longer run." Reason: "current AI systems aren't yet capable of acting as truly autonomous agents that can: 1. Maintain awareness of the current node's instructions 2. Understand all possible next steps and the conditions required to reach them. In contrast, the Squads pattern has consistently led to better results" ([Workflows migration](https://docs.vapi.ai/workflows/legacy-migration.md)).
- **Mapping:** Conversation Node → Squad member (an assistant); Edge condition → Handoff tool "with a description of when to transfer"; Global Node → an assistant with a broad handoff condition; Extract Variables → variable extraction in the Handoff tool. Logical conditions (`{{ customer_tier == "VIP" }}`) become "use variable extraction to capture the value, then reference it in the Handoff tool description" (same page).
- **Consolidation advice.** "Do not assume a 1:1 mapping… Start by bundling as much of the workflow as you can into a single assistant. Squads work best for linear, unidirectional flows… If two stages would repeatedly hand off to each other… consolidate them into one assistant — frequent cyclical handoffs add latency and can introduce hallucinations" (same page).
- **Testing:** Simulations and Evals ("mock conversations, response validation, tool-call checks") ([Vapi llms.txt index](https://docs.vapi.ai/llms.txt)).

**ElevenLabs Agent Workflows and Procedures** (docs read 2026-12-01)

- **Workflow JSON** has `nodes` and `edges` keyed by id ([Workflows](https://elevenlabs.io/docs/eleven-agents/customization/agent-workflows.md)). Node types:
  - `start`;
  - subagent (`override_agent`: append to or override the prompt, LLM, voice, knowledge base, tools and procedure visibility);
  - Say (Literal or Prompt);
  - Dispatch tool, which "guarantee[s] the tool is called" and has success and failure edges;
  - Update state, which "always applies its updates at that point in the graph";
  - Start procedure;
  - Agent transfer, Transfer to number, End.

  Edges are forward or backward. A condition is an LLM condition ("Natural language condition evaluated by the LLM"), an Expression ("Deterministic evaluation… based on data structure"), or none (unconditional). The page does not say when LLM conditions are evaluated. Python and JS have a `Workflow` builder, where "An `Expr` is evaluated against dynamic variables, without calling the LLM" ([Workflow builder](https://elevenlabs.io/docs/eleven-agents/customization/agents-as-code/workflows.md)). Analytics overlay per-node entries and edge distributions on the graph.

- **Procedures** ([Procedures](https://elevenlabs.io/docs/eleven-agents/customization/procedures.md)) have a trigger, matched by the agent "on any turn" unless visibility conditions limit it (including by `system__current_workflow_node_id`), and content.
  - "Free-form procedures are the default choice… the agent can recover when a conversation goes off script."
  - "Reach for a structured procedure when the cost of a skipped or reordered step is high". "Reach for a workflow when you need routing logic or per-step model control".
  - Structured step types: Ask ("the only step that pauses for the user"), Tell, Say (verbatim), Tool, If (ordered arms with LLM conditions), Sub-procedure, System tool (end call), Retry. "While inside the structured procedure, the agent focuses on each step in isolation" ([Structured procedures](https://elevenlabs.io/docs/eleven-agents/customization/procedures/structured-procedures.md)).
- **System tools** include `skip_turn` ("remain silent until the user speaks again") and `transfer_to_agent`. This is per EventPulse's 2026-11-23 page and was not re-read today.

**Synthflow Flow Designer** (docs read 2026-12-01; [Nodes](https://docs.synthflow.ai/flow-designer-nodes.md))

- Global Settings hold "Personality & Background" and "Objections & Special Cases" (a Case trigger plus Instructions, handled "anywhere in the call").
- Node types:
  - Greeting Message: fixed, "speaks once and moves to the next node immediately";
  - Conversation: collects typed variables and "pauses the flow until the user gives a valid answer", with optional validation;
  - Message: "speaks a fixed message word for word… without waiting";
  - Branch: "never speaks or waits for input". Each branch is a Deterministic Rule (variable/operator/value, AND/OR) or a Prompt, "evaluated top to bottom and the first match wins", and needs an always-true fallback;
  - Jump To: no return. "Make sure every loop has an exit, such as a Branch that checks whether retries are exhausted";
  - Trigger Subflow: returns;
  - Custom Action, Call Transfer, Real-Time Booking, End Call.
- Warning: "Never place a Branch node directly after the Greeting Message… the flow gets stuck."
- Testing: Test Center simulations and a Simulation Cases API ([Synthflow llms.txt index](https://docs.synthflow.ai/llms.txt)).

### Inferences

- The hosted graphs share a small vocabulary of rule kinds: an LLM condition, an equation or expression over variables, always/else/skip, a "loop until condition met" on a node, global entry with return, and a cooldown counter (Retell's re-trigger cooldown in node steps). None of the docs I read offers a timer or silence as an edge condition. Silence and away handling are platform settings outside the graph, as in the open frameworks.
- Every builder that kept a graph also added an escape hatch to code or expressions: Retell Code node, Bland `customCode` node, ElevenLabs CEL expressions and Update state, Synthflow Custom Action. A fixed set of rule kinds was not enough for any of them.
- The retreat from graphs is aimed at open, service-style conversations ("callers may provide several details at once or change an earlier answer"). The vendors keep graphs, or structured procedures, for steps whose order is mandatory: verification, disclosure, payment.

### Gaps

- Retell's docs say the node transition model is separate but not which model it is, its latency, or how it is prompted. Bland's docs do not say whether the routing call and the dialogue call run in sequence or overlap. ElevenLabs does not document when LLM edge conditions are evaluated.
- I did not re-read Vapi's Squads handoff docs today, only the migration guide.
- No vendor publishes error rates for graph mode against agent mode. The claims of "better results" (Vapi) and "might degrade" (Retell flex) come without numbers.

---

## Q5. Across all: separating "what next" from "the words", leaving the planned path, and testing

### Takeaway

Two families exist:

- **The speaking model decides the move by a tool call:** Pipecat Flows, LiveKit handoffs and tasks, Vapi Squads, ElevenLabs agent transfer.
- **A separate step decides after the user turn, and then the reply is written for the chosen node:** Retell (an explicit "node transition model"), Bland (a routing model or a deterministic edge, logged with `decision_source`), Synthflow Branch and ElevenLabs expression edges, which never speak.

No open framework ships code that decides on every turn before the reply as a first-class abstraction. LiveKit's `on_user_turn_completed` and Pipecat's ability to set a node from any code are the hooks that allow it. Off-path handling is "a global something" everywhere: a global function or tool, a global node with return and cooldown, procedures with triggers, or TaskGroup regression. Testing converges on LLM-judged multi-turn simulations plus assertions on which transition, tool or node fired.

### Cited Findings

|               | Who decides the move                                                                                                                                                                                                                                          | Deterministic option                                                                                                                                                                                      | Off-path mechanism                                                                                                                                                                                             | State store                               | How a flow is tested                                                                                                                                                                                     |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pipecat Flows | LLM calls a function; code or YAML picks the node ([manager.py L533-L618](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/flows/manager.py#L533))                                                             | Branch table on a result field; `set_node_from_config` from code ([config.py L179](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/flows/config.py#L179)) | `global_functions`                                                                                                                                                                                             | `flow_manager.state` dict                 | `pipecat eval` scenarios, `flow_node` events ([CHANGELOG 1.17.0](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/CHANGELOG.md))                                      |
| LiveKit       | LLM calls a tool returning an Agent or completing a task; or code calls `update_agent` ([agent_session.py L1940](https://github.com/livekit/agents/blob/a8f4907ae9a3afe1ee1e4ff8d70cf36590d7eca3/livekit-agents/livekit/agents/voice/agent_session.py#L1940)) | Any Python; `on_user_turn_completed` before the reply                                                                                                                                                     | Shared tools; TaskGroup `out_of_scope` ([task_group.py L166](https://github.com/livekit/agents/blob/a8f4907ae9a3afe1ee1e4ff8d70cf36590d7eca3/livekit-agents/livekit/agents/beta/workflows/task_group.py#L166)) | Typed `userdata`, task attributes, locals | `RunResult` expectations, `mock_tools`, simulations ([run_result.py](https://github.com/livekit/agents/blob/a8f4907ae9a3afe1ee1e4ff8d70cf36590d7eca3/livekit-agents/livekit/agents/voice/run_result.py)) |
| Retell        | Separate node transition model after the user turn ([best practices](https://docs.retellai.com/build/conversation-flow/best-practices.md))                                                                                                                    | Equation edges first; logic split; code node                                                                                                                                                              | Global nodes with go-back and re-trigger cooldown ([global node](https://docs.retellai.com/build/conversation-flow/global-node.md))                                                                            | Dynamic variables, set on transitions     | Playground inspects transitions; simulations                                                                                                                                                             |
| Bland         | Routing model on edge labels; or deterministic edges ([call events](https://docs.bland.ai/tutorials/pathway-call-events.md))                                                                                                                                  | Value comparisons; custom code node                                                                                                                                                                       | Global nodes with auto-return ([pathways](https://docs.bland.ai/tutorials/pathways.md)); now guardrails and routing conditions                                                                                 | Variables, per-node extraction            | Per-node unit tests from real calls with LLM grading                                                                                                                                                     |
| Vapi Squads   | Speaking model calls a handoff tool ([migration](https://docs.vapi.ai/workflows/legacy-migration.md))                                                                                                                                                         | None at the handoff; deterministic conditions moved into the tool description                                                                                                                             | An assistant with a broad handoff condition                                                                                                                                                                    | Variables extracted at handoff            | Simulations, Evals                                                                                                                                                                                       |
| ElevenLabs    | Workflow edges (LLM, expression, unconditional); agent transfer tool ([workflows](https://elevenlabs.io/docs/eleven-agents/customization/agent-workflows.md))                                                                                                 | Expressions; structured procedure steps                                                                                                                                                                   | Procedures with triggers on any turn ([procedures](https://elevenlabs.io/docs/eleven-agents/customization/procedures.md))                                                                                      | Dynamic variables; Update state node      | Analytics on the graph; tests API                                                                                                                                                                        |
| Synthflow     | Branch node that never speaks ([nodes](https://docs.synthflow.ai/flow-designer-nodes.md))                                                                                                                                                                     | Deterministic rules                                                                                                                                                                                       | "Objections & Special Cases" in Global Settings                                                                                                                                                                | Collected and action-result variables     | Test Center simulations                                                                                                                                                                                  |

- **What a node is, across all:** a scoped prompt plus a tool set (Pipecat node, LiveKit Agent, Retell conversation or subagent node, Vapi assistant, ElevenLabs subagent node). The sources motivate the scoping by the model's limits: "monolithic prompts with many tools lead to hallucinations and lower accuracy" ([Pipecat Flows introduction](https://docs.pipecat.ai/pipecat/flows/introduction.md)); "instruction bloat, conflicting tool access" ([LiveKit workflows](https://docs.livekit.io/agents/logic/workflows.md)); "Prompts are also how you manage context" ([Bland agent builder](https://docs.bland.ai/agents/agent-builder.md)).
- **Interview-shaped examples leave the step logic to the model or to ad hoc code.** Pipecat's podcast flow puts "after 3-5 exchanges" and "After covering 3 key aspects" in the prompt ([flow.yaml](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/examples/flows/yaml/podcast_interview/flow.yaml)). LiveKit's survey completes a task in Python when three keys are filled ([survey/agent.py L182](https://github.com/livekit/agents/blob/a8f4907ae9a3afe1ee1e4ff8d70cf36590d7eca3/examples/survey/agent.py#L182)).
- **Saying nothing is a first-class outcome in several places:** Pipecat `NO_RESPONSE` ([types.py L248](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/flows/types.py#L248)); LiveKit `StopResponse` ([agent_activity.py L3212](https://github.com/livekit/agents/blob/a8f4907ae9a3afe1ee1e4ff8d70cf36590d7eca3/livekit-agents/livekit/agents/voice/agent_activity.py#L3212)); Bland's `synthetic_wait` "none of the above" route ([call events](https://docs.bland.ai/tutorials/pathway-call-events.md)); Pipecat's "silent" marker response restarting the idle timer ([user_idle_controller.py](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/turns/user_idle_controller.py#L31)); Pipecat `FilterIncompleteUserTurnStrategies` ◐/○ markers ([user_turn_strategies.py L219](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/turns/user_turn_strategies.py#L219)).
- **Composition:** Pipecat subflows, flattened per use, with no nesting ([config.py L417](https://github.com/pipecat-ai/pipecat/blob/f1235b185cd035ba6b6c80bc87cdf180496fa6e2/src/pipecat/flows/config.py#L417)); LiveKit nested AgentTasks and TaskGroups through `await`; Retell subflows with exit nodes ([node.md](https://docs.retellai.com/build/conversation-flow/node.md)); ElevenLabs Sub-procedure steps ([structured procedures](https://elevenlabs.io/docs/eleven-agents/customization/procedures/structured-procedures.md)); Synthflow Trigger Subflow ([nodes](https://docs.synthflow.ai/flow-designer-nodes.md)).

### Inferences

- The "separate decision" family (Retell, Bland) is the closest public analogue of a runtime-led design, but there the decider is a second LLM, not code. Their docs name its two failure modes: too many choices lowers accuracy, and node boundaries force extra turns.
- Across all of them, the variable store is flat, global and in memory. Node-local counters have no first-class place except Retell's re-trigger cooldown and Synthflow's advice to keep a retries variable.

### Gaps

- No source publishes an accuracy or latency comparison between a separate transition step and a tool-call transition.

---

## Q6. What transfers to EventPulse's runtime-led interviews (my observations, kept separate from the facts above)

### Takeaway

This section contains observations only. No framework already implements option (A) or (B) as EventPulse frames them. Pipecat Flows is closest to "(C) both": a declarative graph format compiled into code-level node objects run by one interpreter, with code as the escape hatch. The hosted builders show the limits of a fixed rule-kind graph, and also the value of logging every routing decision with its source. EventPulse's reducer model is stricter than anything surveyed: one pass, then a durable write, then commands. That strictness avoids the race bugs that fill the open trackers.

### Cited Findings

- Each inference below rests on findings in Q1–Q5, and each cites the finding it draws on.

### Inferences

1. **(A) and (B) are not exclusive in practice.** Pipecat's 2026 design is declarative YAML for the graph and the "where next", Python handlers for the work, and `Flow` compiling the YAML into the same `NodeConfig` the code path uses (Q2). For EventPulse, this suggests a design-as-reducer core (A), with an optional declarative interview format (B) compiled into such a reducer, rather than a generic interpreter that has to own every rule kind.
2. **A fixed set of rule kinds grows a code kind.** Every graph builder added code or expression nodes (Retell Code node, Bland customCode, ElevenLabs CEL and Update state, Pipecat handlers) (Q4). If EventPulse picks (B), it should plan for that from the start. Its counters and timers need a home that none of the surveyed graphs provides as an edge kind: no surveyed graph has a timer edge, and only Retell has a counter-like cooldown (Q4, Q5).
3. **The decision is made after the turn and before the words.** The surveyed systems that already work this way (Retell, Bland) use a second LLM over natural-language conditions. EventPulse wants code to decide. An LLM judgment is still needed in some cases, for example "did the answer cover the question?". The model then becomes an input to the reducer (a typed classification or a side-loop note), not the decider. Pipecat's classifiers (cited in the 2026-11-23 page) and its `FilterIncompleteUserTurnStrategies` (Q1) are examples of a model answering a narrow question that code then acts on.
4. **Interviews suit graphs better than service calls do.** The retreat from graphs (Vapi, Bland, Retell's rigidity warning, ElevenLabs free-form procedures) is driven by callers who jump between topics or give several details at once (Q4). An interview is more linear: questions, follow-ups, a closing. Vapi itself says handoff stages "work best for linear, unidirectional flows". The rigidity costs may be smaller for EventPulse, but two remain relevant: an answer that covers the next question, and a request to return to an earlier topic. Retell's memory skip, LiveKit TaskGroup regression and Bland's global-node auto-return are the patterns found for these (Q3, Q4).
5. **State placement.** All surveyed systems keep conversation state as a flat in-memory dict plus the LLM context, and LiveKit cannot resume a TaskGroup because its state lives in coroutine locals (#8595, Q3). EventPulse already owns state in reducer state with a durable write, so the per-design state (current question, follow-ups asked, timers armed) should stay explicit data, not interpreter internals or closures. That rules out LiveKit-style await-based sequencing as a model, though not as inspiration for how a step reads.
6. **Non-turn events belong inside the same pass.** In Pipecat and LiveKit, silence, away, interruptions, parallel tool results and in-flight user turns are handled by separate controllers or callbacks that race the transition machinery (Pipecat #5091, #6362, #6578; LiveKit #5150, #6858; Q2, Q3). EventPulse's single reducer pass over every event (turn, timer, interruption, side-loop note) is the structural answer to that class of bug. The design abstraction should take those events as inputs ("say nothing yet" as a proposal, like `NO_RESPONSE`, `StopResponse` or Bland's synthetic wait), not just turns.
7. **Record every decision with its source.** Bland's `node.transition` event records the routes available, the one chosen, and `decision_source` (llm, deterministic, single_route, flex_llm). Pipecat 1.17 added `on_node_entered` and `flow_node` eval events (Q2, Q4). For EventPulse, the reducer's proposal plus the rule that produced it, kept in the Record, would give the same debuggability and a direct target for tests.
8. **Testing.** Every framework tests flows with LLM-in-the-loop simulations and judged outcomes, and LiveKit's own survey test has to "keep nudging until every expected tool name appears" (Q3). A code-decided design can be tested deterministically: events in, proposals out, no model. This is a testing tier none of the surveyed frameworks can offer for their transition logic, because their transitions are model outputs.
9. **The side loop.** Pipecat `LLMWithBackend` and LiveKit subagent delegation both feed results back as conversation messages that may be spoken (`prefers_spoken`, a later reply) (Q1, Q3). EventPulse's plan that notes never trigger a reply is stricter. For the design abstraction, a note is one more event type the reducer consumes, like Bland's variables extracted "before generating dialogue for the next node" (Q4), but asynchronous.
10. **Named outcomes and composition.** Typed task results (LiveKit `AgentTask[T]`, TaskGroup results keyed by id) and subflows with explicit return points (Pipecat `return`/`return_to`, Retell exit nodes) are the composition idioms that recur (Q3, Q5). A question with its follow-ups, completing with a typed outcome, is the natural composable unit for an interview design, whichever of (A) or (B) is chosen.

### Gaps

- None of these observations has been tried in EventPulse. Whether a code-decided transition plus a separate words request is fast enough on Realtime and on Cascade is still unmeasured, as the 2026-11-23 page notes.
