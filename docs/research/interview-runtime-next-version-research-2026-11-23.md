# Interview runtime next version: research

Date: 2026-11-23. Status: the evidence gathered while shaping
[#1229](https://github.com/meaningfool/eventpulse/issues/1229), from 2026-11-20
to 2026-11-23. This page reports observations. The decisions taken from them
are in the [next version plan](../plans/interview-runtime-next-version.md) and,
for the current branch, in the
[runtime target design](../plans/runtime-target-design.md#delivery).

## Sources and revisions

- **EventPulse code:** `claude/effect-practices-integration` at `044cb8d`, under
  `worker/interview/`. The boundary map (`docs/boundary-map.json`) predates
  that code and still describes package 7, so it was not used.
- **OpenAI Realtime:** the openai-python and openai-node SDK types, and the
  voice activity detection guide, read from 2026-11-20 to 2026-11-22.
- **LiveKit Agents:** docs, and the source at
  [`0547f52`](https://github.com/livekit/agents/tree/0547f529b6c8b6b1b599ccf4ef92c95940f6a4dc)
  (v1.8.13), read on 2026-11-22 and 2026-11-23.
- **Pipecat and Pipecat Flows:** docs, and the source at
  [`218a7f8`](https://github.com/pipecat-ai/pipecat/tree/218a7f83635639c6a36ed45747a6644fdc1eeeff),
  after v1.17.0, where Flows lives in `pipecat.flows`. Read on 2026-11-22 and
  2026-11-23.
- **Hosted voice platforms:** the public docs of Bland, Retell, Vapi,
  ElevenLabs, Synthflow and the OpenAI Agents SDK, read on 2026-11-23.
- **Papers and posts** on dual-system voice agents and agent harnesses, read on
  2026-11-22. Each is linked where it is cited.

Nothing on this page was measured. No runtime-led design has been built, so
the latency of the approaches below is unknown.

## The problem as observed

Questions is the only design with several steps. It moves to the next question
when the model calls `next_question`, a tool call inside the model's reply.

- **Words written for the old step reach the participant.** The model can
  write words and call `next_question` in the same reply. Those words are
  written for the question being left, sometimes as a follow-up about it. On
  both executions they reach speech before the call is known, and the runtime
  cuts them when the call arrives (D17).
- **Prompting has not kept words and moves apart.** The Questions presets
  already say "Do not speak in a response that calls either tool."
  (`src/apps/lab/content/presets.ts`, `worker/runtime/testing/sampleInterviews.ts`).
  The model sometimes speaks anyway. When it obeys, the reply can carry
  nothing to say: in #1081's paid Cascade evaluation Q, Cerebras repeated
  `next_question` instead of asking question 2, the repeat was ignored, and
  the Run stayed silent until its time limit.
- **On Realtime, OpenAI can start a reply nobody asked for.** With automatic
  replies on, a short noise or an "um" during a move can end a turn, and OpenAI
  replies on its own. The runtime turns automatic replies off during a move
  and cancels unexpected replies (X2), but both race OpenAI. In a
  job-voice-demos test on 2026-11-20 (package 7, Realtime, Goodbye), a reply
  OpenAI started during `finish_interview`'s move to the closing was heard
  before it was cleared.

## Today's code

At `044cb8d`:

- **Automatic replies are not a client setting.** `prepareTurnDetection`
  (`worker/providers/openaiRealtime/preparedModelSession.ts`) turns
  `create_response` on, and each step's view sets it
  (`worker/interview/executions/realtime/procedures.ts`).
- **Production serves one design.** Product's Runtime serves only
  `original-interview-realtime`. Questions runs only in the Lab, on Realtime
  by default and on Cascade, with the voice scenarios `@voice-questions` and
  `@voice-G3`. Product interviews last at most 20 minutes.
- **Capabilities.** All three designs (Original, Goodbye, Questions) require
  `automatic_reply` and `tool_calls`. Both executions also offer `held_reply`
  and `verbatim_sentence`, which no design requires. Each offered capability
  has conformance tests run against each execution, and
  `scripts/check-interview-design.ts` fails when one does not.
- **Original and Goodbye differ by their ending.** Both offer only
  `finish_interview`. Goodbye's closing speaks a fixed sentence; Original's
  has none. #1227 makes every closing let the words in flight finish, after
  which only the farewell differs.
- **Cascade.** The execution keeps the whole history in memory, with no
  truncation, and streams the model's text to speech as it arrives. A turn ends
  by Soniox's endpoint detection, or by our own rule over Gradium's pause
  probabilities.
- **Tool choice on Cascade.** Cerebras and OpenAI's Responses API both accept
  `tool_choice: "required"`, and the Cascade code already sends a tool choice
  when a request has one (`worker/providers/cascade/cerebrasChatCompletions.ts`,
  `openaiResponses.ts`).
- **Words while the participant speaks.** The runtime receives a marker that
  words were heard, without the words. The text arrives after the turn ends.
- **Tools carry no data.** Every tool is a signal: a name and a description, no
  parameters, and a fixed output (X4).

## What a Realtime reply can be asked to do

From OpenAI's SDK types and guides:

- One `response.create` can set, for that reply only: its own `tools`;
  `tool_choice` (`auto`, `none`, `required`, or a named function);
  `output_modalities`, either `["audio"]` or `["text"]`, never both;
  `instructions`, `input`, `conversation: "none"`, `max_output_tokens` and
  `metadata`. Temperature can't be set for one reply.
- `required` does not rule out words. A reply "may have two [items], in which
  case the second will be a function call."
- With `create_response` and `interrupt_response` both false, "the model will
  never respond automatically but VAD events will still be emitted."
- `idle_timeout_ms` works with server VAD only. The runtime uses semantic VAD.
- Realtime models hear the audio themselves. The input transcript comes from a
  separate, asynchronous recognizer and is "a rough guide".
- The audio a reply produces goes from OpenAI to the browser directly. The
  runtime cannot hold it back.

## One moment, seven ways

One moment of a Questions interview. The interviewer has asked question 1,
"What did you enjoy most?". The participant answers "The keynote, especially
the live demo." The design wants to move to question 2, "What did you think of
the venue?". P1, P2, X1 and X2 run today; R1, R2 and R3 are sketches.

| Case                                 | What happens                                                                                                                                                                                                 | Who starts the reply            | Can a reply start that nobody planned?    | Can the participant hear words written for the old question? |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------- | ----------------------------------------- | ------------------------------------------------------------ |
| **P1** Original or Goodbye, Realtime | OpenAI hears the turn end and replies. The reply may also call `finish_interview`                                                                                                                            | OpenAI                          | Only at the hand-over to the closing      | No step changes, so there is no old question                 |
| **P2** Original or Goodbye, Cascade  | The execution calls the model at the turn end with the instructions and `finish_interview`, and streams its words to speech                                                                                  | The execution, deciding nothing | No                                        | No step changes                                              |
| **X1** Questions, Realtime           | OpenAI replies "That's great to hear!" and calls `next_question`. The runtime cuts the words, switches the session to question 2 and asks for a reply                                                        | OpenAI, then the runtime        | Yes: an "um" during the switch starts one | Yes, until the cut                                           |
| **X2** Questions, Cascade            | The model's words stream to speech, then the call arrives. The runtime cuts the speech and calls again for question 2. A reply with only a call says nothing                                                 | The runtime                     | No                                        | Yes, until the cut                                           |
| **R1** Two requests, Realtime        | Automatic replies stay off for the whole Run. At the turn end, a text request with a choice required returns `next_question`. Then an audio request with question 2's instructions and no tools speaks       | The runtime                     | No                                        | No: the words are written after the decision                 |
| **R2** Two calls, Cascade            | The same on Cascade. Call 1 requires a choice; call 2 has no tools and streams to speech                                                                                                                     | The runtime                     | No                                        | No                                                           |
| **R3** One call, words held, Cascade | One call with question 1's instructions and the choices. The execution holds the words until the call ends. With no move, it speaks them. With `next_question`, it drops them and calls again for question 2 | The runtime                     | No                                        | No: words are released only once no move came with them      |

What the cases show:

- **Two failures, not one.** A reply nobody planned only happens on Realtime
  with automatic replies. Words written for the old question can be heard on
  both executions.
- **The number of model calls decides nothing.** X1 and X2 make two calls and
  still fail. R3 makes one call when staying on the question.
- **Where the words go decides what is possible.** On Realtime the audio goes
  straight to the browser, so a decision that must come before any word needs
  its own request (R1). On Cascade the runtime stands between the model and
  speech, so it can decide first (R2) or hold the words (R3).

## The stages of a reply

Every reply goes through the same stages. Each execution gives each stage to
the provider or to the runtime.

| Stage                      | Realtime                                                     | Cascade                                                                     |
| -------------------------- | ------------------------------------------------------------ | --------------------------------------------------------------------------- |
| Listen                     | OpenAI hears the audio. Its transcript only feeds the Record | Soniox or Gradium, streaming words to the driver as they are heard          |
| Detect the end of the turn | OpenAI's semantic VAD                                        | Soniox's endpoint detection, or our rule over Gradium's pause probabilities |
| Decide                     | OpenAI's model, inside its reply                             | The model, inside the same call that writes the reply                       |
| Write the reply            | OpenAI's model                                               | Cerebras or OpenAI's text model                                             |
| Speak                      | OpenAI                                                       | Soniox or Gradium                                                           |

## When one reply both speaks and moves

How others handle a reply whose words belong to the step being left.

|                                                           | Who decides the move                                              | Words written for the old step                             | What keeps them in check                        |
| --------------------------------------------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------- | ----------------------------------------------- |
| LiveKit Agents                                            | The speaking model, by a tool call in its reply                   | Played to the end; the next step speaks after              | Prompts. The docs recommend announcing handoffs |
| Pipecat Flows                                             | The speaking model, by a tool call                                | Played to the end, while the next step's call already runs | Prompts                                         |
| Retell, Bland, Synthflow                                  | A separate transition evaluation after the turn, before the reply | None are spoken: the new step writes the reply             | The structure                                   |
| Vapi Squads, ElevenLabs agent transfer, OpenAI Agents SDK | The speaking model, by a tool call                                | Spoken, often as a deliberate "let me transfer you"        | Prompts                                         |

### LiveKit Agents

- **Text reaches speech before the call is known**
  (`voice/generation.py`, `_llm_inference_task`). Text goes to text-to-speech
  as it arrives; tool calls go to a separate channel. A streaming
  text-to-speech may hold the last sentence until the stream ends
  ([#5826](https://github.com/livekit/agents/issues/5826)).
- **The text plays to the end.** Only a user interruption cuts it, and an
  interrupted handoff "never takes effect"
  ([tools](https://docs.livekit.io/agents/logic/tools/definition.md)).
- **The agent switches after playout** (`voice/agent_activity.py`). Tools run
  during playout, and `update_agent()` runs once both are done: "The tool call
  and subsequent LLM reply are completed prior to the handoff." A tool that
  returns `(NewAgent(), "msg")` makes the old agent reply first, with
  `tool_choice="none"`.
- **The next step speaks from `on_enter`,** whose default does nothing. A
  `generate_reply()` there uses the new agent's instructions and tools.
- **The old text stays with the old agent.** A new agent "starts with a fresh
  conversation history" unless given one
  ([handoffs](https://docs.livekit.io/agents/logic/agents-handoffs.md)).
- **Its survey example is an interview with our problem.**
  `examples/survey/agent.py` moves on when a record tool completes a task. Its
  test notes the model "may respond conversationally before calling a
  completion tool."
- **No step type forces a tool call with no text.** `tool_choice` can be set
  per reply or per agent. The workflow docs advise announcing handoffs
  ([workflows](https://docs.livekit.io/agents/logic/workflows.md)).
- **On Realtime,** LiveKit keeps the session through a handoff. It cancels the
  reply (`response.cancel`), clears the audio, then updates the instructions,
  context and tools. During the update it blocks new turns and drops replies
  the server starts on its own.
- **Related issues:** [#6569](https://github.com/livekit/agents/issues/6569)
  (Gemini drops audio on a tool call mid-utterance),
  [#8426](https://github.com/livekit/agents/issues/8426) (speaking then calling
  breaks a provider's history),
  [#6002](https://github.com/livekit/agents/issues/6002) (Gemini cannot honour
  `tool_choice="none"`),
  [#7916](https://github.com/livekit/agents/issues/7916) (an empty reply after
  a task).

### Pipecat Flows

- **Text first, tools after the stream** (`services/openai/base_llm.py`). Text
  is pushed as it arrives; function calls run once the stream ends.
- **The text plays to the end.** Moving to a node sends no interruption.
- **The next node does not wait for playout** (`flows/manager.py`). Its task
  messages, tools and a new model run are queued when the function's result
  reaches the context. Open issue
  [pipecat-flows#209](https://github.com/pipecat-ai/pipecat-flows/issues/209):
  the run "can arrive before, during, or after the speech… so it often REPEATS
  itself."
- **The old text stays in the context** with the default `APPEND` strategy, and
  can land after the tool result
  ([pipecat#2787](https://github.com/pipecat-ai/pipecat/issues/2787)). `RESET`
  drops it.
- **Prompts are the only guard.** Its examples say "Call complete_intake right
  away, without saying anything first." and "call complete_order in a later
  turn, never in the same turn." `NO_RESPONSE`, `transition_only` and
  `respond_immediately` change what happens after a call, not the words that
  came with it ([functions](https://docs.pipecat.ai/pipecat/flows/functions.md)).
- **No speech-to-speech.** "Speech-to-speech models such as Gemini Live, OpenAI
  Realtime, Ultravox, and Nova Sonic aren't supported, because Flows moves
  between nodes by rewriting the LLM's context and tools mid-session and those
  APIs don't expose that."
  ([introduction](https://docs.pipecat.ai/pipecat/flows/introduction.md))

### Hosted flow builders

- **Retell Conversation Flow:** "transition conditions are evaluated
  independently of response generation." A node transition model decides
  after each user turn; "If it transitions, the next reply follows the new
  node's prompt." Retell's older multi-prompt agents moved by tool calls and
  are deprecated
  ([transitions](https://docs.retellai.com/build/conversation-flow/transition-condition.md),
  [multi-prompt](https://docs.retellai.com/build/single-multi-prompt/write-multi-prompt)).
  Skip Response speaks and moves without waiting.
- **Bland Conversational Pathways:** after the user's turn, a routing model
  picks an edge by its label, or a comparison picks it deterministically. The
  event log runs `transcript.user`, then `node.transition`, then the new node's
  `transcript.assistant`
  ([pathways](https://docs.bland.ai/tutorials/pathways.md),
  [call events](https://docs.bland.ai/tutorials/pathway-call-events.md)).
- **Synthflow Flow Designer:** a Branch node "never speaks" and picks the next
  node by rule or by prompt
  ([nodes](https://docs.synthflow.ai/flow-designer-nodes.md)).
- **Vapi:** Workflows, which evaluated conditions by model, were retired on
  2026-08-18. Vapi said models could not "maintain awareness of the current
  node's instructions"
  ([migration](https://docs.vapi.ai/workflows/legacy-migration.md)). Squads
  hand off by a tool the speaking model calls, and a line written "in the same
  response that calls a tool" is spoken first
  ([dynamic messages](https://docs.vapi.ai/tools/dynamic-tool-messages.md)).
- **ElevenLabs:** agent transfer is a tool the model calls. Workflow edges can
  be model conditions, expressions or unconditional; the docs don't say when
  they are evaluated
  ([workflows](https://elevenlabs.io/docs/eleven-agents/customization/agent-workflows.md)).
- **OpenAI Agents SDK:** a handoff is a tool. The session is updated with the
  new agent, and the tool output starts its reply
  ([`realtime/session.py`](https://github.com/openai/openai-agents-python/blob/main/src/agents/realtime/session.py)).
  OpenAI's Realtime prompting guide tells the model to say a preamble when
  "preparing an escalation or handoff."

None of these publishes the latency of a separate transition step.

### Decision models

- **LiveKit** has `llm.DecisionModel` (probability, choice and score kinds), used
  only by its realtime delegation detector, not by handoffs.
- **Pipecat** has classifiers that answer a question "without a conversation
  LLM turn" ([classifiers](https://docs.pipecat.ai/pipecat/learn/classifiers.md)),
  including Jev, "TypeSafe's hosted classification model", at about 0.1 s
  ([Jev](https://docs.pipecat.ai/api-reference/server/classifiers/jev.md)).
  Voicemail detection and turn completion use them; Flows doesn't. They are
  utilities any part of a pipeline can call.

## A fast talker and a slower thinker

The pattern has a research name,
[Talker-Reasoner](https://arxiv.org/html/2410.08328v1) (DeepMind, 2024): the
Talker holds the conversation, and the Reasoner plans, calls tools and keeps a
belief state the Talker reads. The variants differ by who waits for whom.

| Instance                                                                                       | How the work is split                                                                                                                                                     | Who waits                                                  |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| [Talker-Reasoner](https://arxiv.org/html/2410.08328v1)                                         | The Reasoner writes a belief state in JSON; the Talker reads it with the history                                                                                          | Nobody by default. The Talker can wait at planning moments |
| [OpenAI chat-supervisor demo](https://github.com/openai/openai-realtime-agents)                | The realtime model handles small talk; one tool sends the rest to a text model, whose answer it reads out                                                                 | The talker, after "One moment."                            |
| [OpenAI GPT-Live delegation](https://developers.openai.com/api/docs/guides/live-delegation.md) | A backend handles reasoning and tools. `thinking.append` gives facts the model "can use later without saying them"; `commentary.append` gives text to say                 | Nobody                                                     |
| [Ping-Ponder](https://aclanthology.org/2026.sigdial-1.14.pdf) (SIGDIAL 2026)                   | Two agents share slots and proposals; planning starts from partial intent                                                                                                 | Nobody                                                     |
| [Decagon Alto](https://decagon.ai/blog/introducing-alto)                                       | A fast model answers or hands off to a reasoning model                                                                                                                    | Only on handoff                                            |
| [Sierra](https://sierra.ai/blog/voice-latency)                                                 | A cascade run as a concurrent graph of small and large models                                                                                                             | Progress messages                                          |
| LiveKit, Pipecat                                                                               | [Subagent delegation](https://docs.livekit.io/agents/logic/patterns/subagent-delegation); [LLMWithBackend](https://docs.pipecat.ai/pipecat/learn/llm-with-backend), alpha | Nobody; the result comes back as a later reply             |

Our side loop's notes match the variant where the thinker only informs and
nobody waits, as in Talker-Reasoner's default. GPT-Live's `thinking` channel is
the closest provider feature. Its `commentary` channel is a command, which our
side loop never sends. The Talker-Reasoner paper's warning about this variant
is replies built on a stale belief.

## What LiveKit and Pipecat let you build

| Pattern                                                                | LiveKit Agents 1.8                                             | Pipecat                                       | In our terms                                    |
| ---------------------------------------------------------------------- | -------------------------------------------------------------- | --------------------------------------------- | ----------------------------------------------- |
| The framework runs a cascade                                           | `AgentSession`                                                 | A pipeline with turn strategies               | Our Cascade execution                           |
| A speech-to-speech model runs the loop                                 | OpenAI Realtime with its own turn detection                    | The same                                      | Provider-led on Realtime                        |
| The framework detects the turn end, the model replies                  | `turn_detection=None` plus its own detector                    | `turn_detection=False` plus Smart Turn        | Not one of our modes                            |
| Half cascade: a realtime model writing text, a separate text-to-speech | Documented as "half-cascade"                                   | An example only                               | Not explored                                    |
| Steps through a conversation                                           | Agents with handoffs; `AgentTask` and `TaskGroup`              | Flows: nodes with task messages and functions | Runtime-led                                     |
| Silent context injection                                               | `append_thinking`, `update_instructions`                       | `LLMMessagesAppendFrame` with `run_llm=False` | Our notes                                       |
| Injection that triggers a reply                                        | Async tools: `ctx.update()`, then a reply once idle            | Async functions; `run_llm=True`               | Not offered: notes never trigger a reply        |
| A hook between the turn end and the reply                              | `on_user_turn_completed`: add context, edit, or stop the reply | Pre-actions on entering a node                | Not offered                                     |
| Start the reply before the turn is confirmed                           | Preemptive generation, on by default, cascade only             | Eager turn strategies                         | Not offered                                     |
| Hold a reply for an unfinished turn                                    | A turn detector reading audio and the agent's last message     | "Filter incomplete turns"                     | Keep listening, in Questions' candidate choices |
| Check in after a silence                                               | `user_away_timeout`                                            | `user_idle_timeout`                           | A runtime-led design's own initiative           |
| Long conversations                                                     | `ChatContext.truncate`, summaries at handoff                   | Auto-summarization, off by default            | None                                            |

Both are Python-first; LiveKit also has a Node package. Neither has a
Lifecycle or a Record like ours.

## Working while the participant speaks

Nothing is analyzed today until the turn has ended.

| Pattern                                   | What it does                                                                                                                | Where                                                                                                                                             |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Incremental dialogue processing           | Each module passes small units forward as soon as it has them, and can take one back when the recognizer changes its mind   | [Schlangen and Skantze, 2011](https://aclanthology.org/2011.dnd-2.11/)                                                                            |
| Speculative reply on an early end of turn | Draft the reply on a likely end of turn; discard it if the participant goes on. Deepgram reports 50 to 70% more model calls | [Deepgram Flux](https://developers.deepgram.com/docs/flux/voice-agent-eager-eot); [LiveKit](https://docs.livekit.io/agents/logic/turns/tuning.md) |
| Speculative tool calls                    | Start lookups from the partial transcript. Only calls that change nothing run early                                         | [Speculative Interaction Agents](https://arxiv.org/html/2605.13360v2); [Stream](https://getstream.io/blog/speculative-tool-calling-voice/)        |
| Thinking while listening                  | A speech model reasons on each chunk as it arrives; 56.9% of tool calls finished before the turn ended                      | [SHANKS, ACL 2026](https://arxiv.org/abs/2510.06917)                                                                                              |

- Streaming analysis is the side loop fed with words as they are heard instead
  of the finished turn. Since the side loop sends notes only, a note built on
  half a sentence can't make the interviewer say anything.
- Partial words change as more audio arrives, and participants correct
  themselves. A note built on words that later changed has to be replaceable or
  marked as provisional.
- On Cascade, Soniox and Gradium already stream words to the driver; passing
  them on would be a new event. On Realtime the audio goes from the browser to
  OpenAI, which transcribes only once the turn is committed, so partial words
  would need a second listening path.

## What a harness does, and what we have

"Harness" is an established term: Anthropic calls the Claude Agent SDK "a
powerful, general-purpose agent harness", and LangChain
[separates](https://www.langchain.com/blog/agent-frameworks-runtimes-and-harnesses-oh-my)
framework (abstractions), runtime (durable execution) and harness ("batteries
included"). The voice world says framework (LiveKit, Pipecat), orchestrator or
agent runtime.

| What a harness does                               | Our runtime                                                                                |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| The agent loop and its limits                     | The main loop. The Lifecycle's deadlines play the role of limits                           |
| Running tools                                     | Tools are signals with a fixed output. The model never gets data back                      |
| Permissions and approval                          | None; tools change nothing                                                                 |
| Managing the context window                       | None. Cascade sends the whole history each time; on Realtime, OpenAI manages it            |
| Memory across sessions                            | None, by design: a conversation is never resumed                                           |
| Sub-agents                                        | Tasks in the side loop, returning notes                                                    |
| Hooks                                             | The design sees every event in order. Nothing checks a reply before it is spoken           |
| Tracing                                           | The Record keeps the transcript, tool calls, usage and warnings. No timings per model call |
| Guardrails on output                              | The exact farewell, and cancelling replies nobody asked for                                |
| Lifecycle, deadlines, closing, a delivered result | Phases, the time limit, closing, presence, Stop, Ending, restart, delivery with retries    |

## Tools as signals

Our tools carry no data. Known platforms have the same kind of tool.

| Platform                                                                                       | Name                     | Signals the model can send                                                                                                               |
| ---------------------------------------------------------------------------------------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| [ElevenLabs Agents](https://elevenlabs.io/docs/eleven-agents/customization/tools/system-tools) | System tools             | `end_call`; `skip_turn`, which "signals the agent to remain silent until the user speaks again"; `transfer_to_agent`; language detection |
| [Vapi](https://docs.vapi.ai/tools/default-tools)                                               | Default tools            | `endCall`, `transferCall`, `dtmf`                                                                                                        |
| [LiveKit Agents](https://docs.livekit.io/agents/prebuilt/tools/end-call-tool/)                 | Prebuilt tools; handoffs | `EndCallTool`. A tool that returns an Agent hands over                                                                                   |
| [Pipecat Flows](https://docs.pipecat.ai/pipecat/flows/functions)                               | Edge functions           | A function with `transition_to`; a `transition_only` one has no code at all                                                              |
| [OpenAI Agents SDK](https://openai.github.io/openai-agents-python/handoffs)                    | Handoffs                 | `transfer_to_<agent>`                                                                                                                    |

ElevenLabs, Vapi and LiveKit ship a fixed set the platform understands.
Pipecat Flows lets each flow define its own. Many still return data to the
model; ours return a fixed output.

Where a real tool, one that returns data, could run:

|           | In the main loop                                                               | Through the side loop                                                                                              |
| --------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| How       | The runtime runs the tool, and the result goes back before the model continues | The call is only a signal. The side loop runs the work as a task, and the result comes back as a note              |
| Who waits | The talker, often after a filler line                                          | Nobody. A later reply uses the result                                                                              |
| Known as  | Ordinary function calling                                                      | GPT-Live delegation with `thinking.append`; async tools in LiveKit and Pipecat, except that theirs trigger a reply |

## Limits

- Retell's docs don't say how transitions run with a speech-to-speech model,
  and ElevenLabs' don't say when workflow edges are evaluated.
- Vapi Squads on OpenAI Realtime is not documented.
- Whether Cerebras returns words alongside a required tool call was not
  tested.
- No latency was measured: not the extra request of R1 and R2, not the held
  reply of R3.
