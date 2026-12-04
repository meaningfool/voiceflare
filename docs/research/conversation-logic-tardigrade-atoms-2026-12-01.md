# Tardigrade atoms and Arjun Kumar's argument about state machines versus atoms

Filed on 2026-12-03 for [#1238](https://github.com/meaningfool/eventpulse/issues/1238): research notes on Tardigrade's atoms and its author's posts gathered on 2026-12-01, behind the [synthesis on structuring conversation logic](conversation-logic-structures-2026-12-01.md) and the [next version plan](../plans/interview-runtime-next-version.md). Sourced findings are kept apart from the researcher's own inferences. Links and versions are as read on 2026-12-01.

Research date: 2026-12-01. Tardigrade is pinned at commit
`593ca911a6e5f136e07e0fd1237e6898dcbfd7d2` (committed 2026-12-01T12:44:01+11:00, "refactor(scheduler): delegate timeouts to handlers (#881)"; latest tag v0.59.0, 2026-11-15).
All repository links below point to that commit. `REPO` = `https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2`.
The X posts were read through `api.fxtwitter.com` (status and `/2/thread/<id>` endpoints), with `api.vxtwitter.com` and `cdn.syndication.twimg.com` as cross-checks. All three agree on text and timestamps.

## 1. What Arjun Kumar has written about state machines and atoms

### Takeaway

Arjun says state machines are "prone to exploding complexity as states and transitions increase". He does not reject them. He keeps a state machine for "a system's external contract to the world" and uses an atom graph for "its inner workings". He has published this view in one standalone post (2026-11-30), a six-post launch thread (2026-10-02) and the Tardigrade docs and notes. The Tardigrade docs written before atoms (and still published) describe each component, and each actor, as a Moore machine whose behavior is a function of the event log.

### Cited Findings

**Identity.**

- The X account @arjunkmrm (id 3232217942) shows the display name "june", location Singapore, and the bio "exploring composable, self-improving agent harness https://tardigrade.sh/. prev http://smithery.ai (acquired)". Source: [fxtwitter API, status 2127392818729558381](https://api.fxtwitter.com/arjunkmrm/status/2127392818729558381)
- In the repository, the essay "Telling forms from their shadows" (dated 2026-10-06) lists `author: Arjun` with `authorUrl: https://x.com/arjunkmrm` and signs off "[June](https://x.com/arjunkmrm)". The GitHub organisation is `clavia-labs`. Source: [REPO/notes/telling-forms-from-their-shadows.mdx](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/notes/telling-forms-from-their-shadows.mdx)

**Post A: https://x.com/arjunkmrm/status/2127392818729558381, posted Mon 30 Nov 2026 13:22:27 UTC.**
It is a long-form "note tweet" that quote-posts Josh Rosen. Full text, verbatim, with the t.co link expanded:

> Agent state machines (or other complex workflows) don't have to be written as literal state machines. An alternative and powerful approach is to use an atom graph.
>
> Atoms hold state values, which other atoms can read to derive their own state. Data dependencies through reads create a reactive state graph from the bottom up. Spreadsheets are a simple example of this. Each cell acts like an atom that can reference other cells to create new derived values.
>
> This gives a simple way to understand and describe complex applications compared to raw state machines, which are prone to exploding complexity as states and transitions increase. So while you can use state machine to describe a system's external contract to the world, you can model its inner workings using atoms.
>
> You can read more about how tardigrade implements this over here https://tardigrade.sh/docs/atoms

Source: [fxtwitter](https://api.fxtwitter.com/arjunkmrm/status/2127392818729558381); [syndication](https://cdn.syndication.twimg.com/tweet-result?id=2127392818729558381&token=a) confirms `created_at 2026-11-30T13:22:27.000Z`

- Engagement at retrieval: 3 replies, 5 reposts, 123 likes, 190 bookmarks, 6,374 views. The link card is titled "Atoms | Tardigrade", with the description "Learn how durable atoms hold state, and effect atoms propose actions." and the card image alt text "An agent harness as a function of an event log, shown as a trajectory derived from previous points." Source: [fxtwitter](https://api.fxtwitter.com/arjunkmrm/status/2127392818729558381); [syndication](https://cdn.syndication.twimg.com/tweet-result?id=2127392818729558381&token=a)
- The quoted post is by Josh Rosen (@JoshARosen), https://x.com/JoshARosen/status/2127115003962753108, posted Sun 29 Nov 2026 18:58:31 UTC. Verbatim:

  > Agent state machines have never been more critical.
  >
  > So where does the state live?
  >
  > - implicitly in the LLM's context window
  > - in the harness's memory and session history
  >   -in the sandbox's filesystem
  > - in application-managed state objects
  > - in persisted graph checkpoints
  > - in the orchestrator's event history
  >
  > Often across several of these, with no single source of truth.

  It had 38 replies, 247 likes and 27,899 views. Source: [fxtwitter (quote object)](https://api.fxtwitter.com/arjunkmrm/status/2127392818729558381)

- **Wording check against the user's paraphrase.** Post A names states and transitions as the source of complexity ("exploding complexity as states and transitions increase"). It does not mention "events" and does not use the word "intractable". Source: [fxtwitter](https://api.fxtwitter.com/arjunkmrm/status/2127392818729558381)

**Post B: https://x.com/arjunkmrm/status/2106049191957189030, posted Fri 2 Oct 2026 15:50:30 UTC.**
It opens a six-post self-thread. The full text of each post, verbatim, comes from the [fxtwitter thread endpoint](https://api.fxtwitter.com/2/thread/2106049191957189030). Every post except the last had one image.

- /1 (2106049191957189030, 15:50:30 UTC; 4 replies, 8 reposts, 118 likes, 75 bookmarks, 4,728 views):

  > /1 Introducing Tardigrade Atoms! ⚛️
  >
  > Atomic state management for durable cloud agents, powered by @EffectTS_ v4 atoms and event sourcing
  >
  > If you've used @dai_shi's Jotai atoms, this will be a delightful way to manage agent's state and side effects.
  >
  > Everything is an atom!
  > https://github.com/clavia-labs/tardigrade

  (@dai_shi is Daishi Kato, Jotai's author, according to the mention entity in [syndication](https://cdn.syndication.twimg.com/tweet-result?id=2106049191957189030&token=a).)

- /2 (2106049194641457307, 15:50:31 UTC):

  > /2 Durable atoms fold an immutable event log to derive state. This makes them crash proof.
  >
  > In this example, you can see the conversation history being derived from user and agent message events.

  The image shows `messages.ts`. A `MessageRecorded` event (`event({ type: "MessageRecorded", message: Message })`) feeds `durableAtom({ name: "chat.messages", input: MessageRecorded, schema: Schema.Array(Message), initial: [], reduce: (history, event) => [...history, event.message] })` and a derived `lastMessage = atom(get => get(messages).at(-1))`. The image comments read "The actor records both user input and model replies as events." and "A derived view updates when a new message is recorded." Source: [image](https://pbs.twimg.com/media/HTok_DmaAAAfl9D.jpg?name=orig)

- /3 (2106049197648883861, 15:50:31 UTC):

  > /3 Effect atoms derive state from other atoms and propose effects for the runtime to execute. This is of course made possible by using @EffectTS_
  >
  > Here you can see a tool call being implemented this way. However, inference, compaction and many other behavior of an agent could be described as pure functions of state in a similar way.

  The image shows `tools.ts`: `effectAtom(get => { const { pending: call, running } = get(pendingTools); const ready = call && !running; return { view: { call, running }, events: {}, acts: ready ? { tool: execute({ tag: call.callId, input: { call, counted: true }, onRequested: () => [{ type: "ToolCalled", ... }], onSettled: result => [{ type: "ToolReturned", ... }] }) } : {} } })`. Its comments read "get tracks this state; changes rerun this function.", "acts describes work for the runtime to execute.", "ToolCalled marks the queued call as running." and "ToolReturned removes the completed call from the queue." Source: [image](https://pbs.twimg.com/media/HTofupAbUAATwB4.jpg?name=orig)

- /4 (2106049201524383833, 15:50:32 UTC):

  > /4 Atoms compose! (they are monads)
  >
  > If you wanted to add a behavior like verification of output (like /goal), you can just wrap "infer" atom with a "goal" atom.
  >
  > Goal atom would react to the inference completion by proposing an effect to call another model (like a decision model or a language model) and run inference again using the output.

  The image shows `goal.ts`: `const goal = (agent: Atom<AgentOutput>) => effectAtom(get => { const result = get(agent); if (result.events.inference?.event.outcome !== "completed") return result; return { ...result, acts: { ...result.acts, verify: judge(get(answer)) } } })`, applied as `goal(yield* infer(atom(get => ({ system: ..., tools: get(budgetedTools), context: get(context) }))))`. Source: [image](https://pbs.twimg.com/media/HTowhkTakAAWTsT.jpg?name=orig)

- /5 (2106049204296831317, 15:50:33 UTC):

  > /5 This could be used for way more than agents.
  >
  > By composing atoms, we get a reactive state graph from the ground up without manually writing nodes and how they relate.
  >
  > A graph of an agent with budgets and permissions on tools might look like this:

  The image shows `researcher.graph()` rendered as Mermaid. One path runs event log → events → trajectory → messages → context compact → agent infer. A second runs event log → tools → permissions → budget → agent infer. Then agent infer → effects (model + tools) → "record results" → back to the event log. Source: [image](https://pbs.twimg.com/media/HTovNzBbAAAAMN5.jpg?name=orig)

- Closing post (2106049206607880243, 15:50:34 UTC, no "/6" prefix):

  > Still v0, and API might change. However, I'm fairly confident in this pattern! Huge credits to @dai_shi for introducing this.
  >
  > You can easily deploy this as a durable object on cloudflare or on your own cloud using celld. See https://github.com/clavia-labs/tardigrade/tree/main/docs/platforms

  Source: [fxtwitter thread](https://api.fxtwitter.com/2/thread/2106049191957189030)

**Earlier, state-machine-framed writing in the Tardigrade docs.**
The "Notes" section describes itself as "Notes and musings from the author" ([REPO/docs/notes/index.mdx](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/docs/notes/index.mdx)). Its essay "Why Tardigrade?" is first-person and undated, and its history at the current path goes back to at least 2026-09-04.

- It argues that a plain agent loop gets hard as "stateful conditions (permissions, budgets, _budgets and permissions for subagents_)" accumulate, and that "It is not obvious which parts of your code led to a specific agent behavior or how those parts interact with each other." Source: [REPO/docs/notes/why-tardigrade.mdx](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/docs/notes/why-tardigrade.mdx)
- The same essay frames the harness as a UI: "authoring a harness becomes a rendering problem". It continues: "Tardigrade defines an agent harness as a composition of components that define behavior. Each component is a state machine whose state is a projection of an immutable event log." Source: [why-tardigrade.mdx](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/docs/notes/why-tardigrade.mdx)
- Its core formula is "behavior = f(log)", with "A Tardigrade component is a state machine whose output is determined solely by its current state. This structure is also known as a Moore machine." It adds: "Composition is possible because each component is defined as a typed state machine using Effect TS." The interface it shows, `ComponentDefinition { name; initial(); step(state, event, context); output(state) }`, is imported from `tardie/deprecated/core`. In other words, the essay still describes the deprecated pre-atom API. Source: [why-tardigrade.mdx](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/docs/notes/why-tardigrade.mdx)
- The "Verifying behavior" page says: "In Tardigrade, the systems we build are defined as state machines... our state machine cannot exist in a certain set of unsafe states". It also says: "Since Tardigrade actors are state machines, we can use fast-check to explore sample trajectories". Source: [REPO/docs/concepts/verifying-actors.mdx](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/docs/concepts/verifying-actors.mdx)
- The Atoms page compares atoms to spreadsheet cells: "Atoms are the smallest state primitive of Tardigrade. Think of them like cells in a spreadsheet... They can easily compose on top of each other and make it easy to author complex logic." Source: [REPO/docs/concepts/atoms.mdx](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/docs/concepts/atoms.mdx); the live page at [tardigrade.sh/docs/atoms](https://tardigrade.sh/docs/atoms) (fetched 2026-12-01) has the same content.
- The "Telling forms from their shadows" essay (2026-10-06) is about Effect services and layers ("A short note on Effect services and layers"). Atoms appear in it only in passing, in an agent example. Source: [REPO/notes/telling-forms-from-their-shadows.mdx](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/notes/telling-forms-from-their-shadows.mdx)

### Inferences

- Arjun is not arguing "atoms instead of state machines" across the board. Post A places the two: a state machine for the outward contract, atoms for the internals. His own docs still treat the whole actor as a Moore machine over the event log (behavior = f(log)). Atoms are presented as a better way to author that machine, not as something that replaces its semantics.
- His complexity claim rests on composition: cross-cutting concerns such as budgets, permissions, compaction and goal checks can be added by wrapping or reading atoms rather than by editing one transition table. Neither post gives a measurement, a worked counterexample, or a size at which state machines become unmanageable. The claim is asserted and illustrated, not demonstrated.
- "They are monads" (post /4) is informal. The code shown composes by wrapping a function, `goal(infer(...))`. I found no monad laws stated or tested.

### Gaps

- I found no primary source that gives the surname "Kumar". X shows "june" / @arjunkmrm, and the repository says "Arjun". I am relying on the user's identification.
- Replies to the posts from other accounts (post A: 3 replies; post B /1: 4 replies, at least one of them the self-thread) could not be read. The public endpoints return only the author's own thread.
- The image on post B /1 and the card image on post A were not transcribed (only the card's alt text was read).
- A web search for "arjunkmrm tardigrade atoms state machines" returned nothing relevant. I found no blog posts, talks or other posts by him on this topic beyond those above. A full search of his X timeline was not possible without login.

## 2. What Tardigrade's atoms are and how they work at the current revision (593ca911, 2026-12-01)

### Takeaway

Tardigrade's atoms are thin wrappers over Effect 4's built-in `effect/reactivity` Atom and AtomRegistry. There are four kinds:

- `atom`: a pure derived or plain cell.
- `durableAtom`: a schema-validated reducer folded over the actor's append-only journal.
- `effectAtom`: a pure function of other atoms that returns `{ view, events, acts }` proposals.
- `act`: a typed definition of durable external work, whose implementation is supplied as an Effect Layer.

Ordering, durability and side-effect safety do not come from the atoms. They come from the actor runtime: one serialized admission queue, a per-thread journal, durable acceptance of each proposal (`EffectRequested`) before it runs, and results recorded as events.

### Cited Findings

**Primitives**

- `atom()` wraps `effect/reactivity`. It is either `NativeAtom.readable(read).pipe(NativeAtom.keepAlive)` for derived values or `NativeAtom.writable(...)` for source values "retained for the store lifetime". Source: [REPO/packages/core/src/atoms/atom.ts](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/packages/core/src/atoms/atom.ts)
- `runtimeAtom` rejects asynchronous projections: "Actor projections must resolve synchronously; return asynchronous work as an effect value". The actor definition repeats this check. Source: [atom.ts](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/packages/core/src/atoms/atom.ts); [REPO/packages/core/src/actor/definition.ts](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/packages/core/src/actor/definition.ts)

**Durable atoms**

- Options are `{ name, input: Schema<Event>, schema: Schema<State>, initial, reduce(state, event, metadata, position) }`. The source comment says: "durableAtom folds matching input events into validated state and supplies their zero-based journal positions. Schemas must be pure; reducers preserve unchanged references and leave published state unchanged. Plain-data states are frozen". Source: [REPO/packages/core/src/atoms/durable.ts](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/packages/core/src/atoms/durable.ts)
- Mechanics:
  - Events that do not match the `input` schema are skipped (`if (!accepts(event)) return state`).
  - Every changed state is re-validated against `schema` (an incremental validator, with a fallback to full decoding).
  - Replay resumes from the previous frame, an inherited state, a seed, or an atom checkpoint, then folds the suffix.
  - It throws `"EventLog source must be append-only"` if the position goes backwards.

  Source: [durable.ts](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/packages/core/src/atoms/durable.ts)

- Docs: "A durable atom is an atom backed by an append-only event log. Its value at any given point can be derived from the events that led to it. This makes the value survive across restarts and crashes." Source: [atoms.mdx](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/docs/concepts/atoms.mdx)
- Experimental variants exist. `durableAtom.family` is "a keyed collection of atoms" (`key: event => event.id`). `durableAtom.log` "projects matching events into ordered rows... you can read a page of rows without collecting the whole history into a single atom" (`messages.range({ order: "desc", limit: 20 })`). Both are imported from `tardie/experimental`. Source: [atoms.mdx](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/docs/concepts/atoms.mdx)

**Effect atoms and acts**

- `effectAtom(read, options?)` "derives a view and typed proposals". It returns `ActorOutput<View, Event, Services> = { view; events: Record<string, EventValue>; acts: Record<string, ActRequest | CancelRequest> }`. An optional `{ input, validate }` pair travels with the atom and validates incoming events at admission. `eventValue(event)` "describes a domain event without external work; its producer must withdraw it after delivery". Source: [REPO/packages/core/src/atoms/effect.ts](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/packages/core/src/atoms/effect.ts)
- Docs: "An effect atom proposes actions to be performed in the real world." The example `notify` effect atom returns `acts: get(count) > 0 && get(count) % 2 === 0 ? { notify: Notify.request({ input: get(count) }) } : {}`. The implementation is supplied separately: "`notifyLayer` supplies the implementation of `notify` to the host." Source: [atoms.mdx](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/docs/concepts/atoms.mdx)
- `act({ name, input, success, failure })` "defines typed durable work whose implementation is supplied by a layer. Implementations must tolerate redelivery with the same reference after a crash."
  - `.request({ origin?, input, onRequested?, onDeferred?, onSettled? })` creates the proposal. The callbacks "must be pure". They derive domain events "committed with durable acceptance" (`onRequested`) or "committed with the terminal decision" (`onSettled`).
  - `origin` "identifies the journal event that made this invocation ready and remains stable across reconstruction... Distinct invocations of the same atom and act require distinct origins".
  - Implementations receive an `AbortSignal`. Cancellation handlers "must tolerate repeated cleanup after reopening".

  Source: [REPO/packages/core/src/atoms/act.ts](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/packages/core/src/atoms/act.ts)

- `cancel(ref, reason)` "proposes durable cancellation of an accepted reference". Source: [effect.ts](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/packages/core/src/atoms/effect.ts)

**Store and graph**

- `createStore` owns an Effect `AtomRegistry` (with microtask scheduling). It can discover, from the reachable nodes, the event schemas and durable-atom declarations an actor uses. Source: [REPO/packages/core/src/atoms/store.ts](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/packages/core/src/atoms/store.ts)
- `actorGraph` "snapshots observed dependencies" and emits Mermaid. This is the `researcher.graph()` picture in post B /5. Source: [REPO/packages/core/src/atoms/graph.ts](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/packages/core/src/atoms/graph.ts)
- The graph and event catalog come from what is read at the initial state. The code says: "TODO: Discover subscriptions first read after a branch change; setup currently registers the graph observed from initial state" and "inspect reports initial graph declarations; conditional branches may be absent." Source: [definition.ts](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/packages/core/src/actor/definition.ts)

**Actors and methods**

- An actor is "an addressable entity with private state and behavior", built on the 1973 actor model. Its private state "is the actor's event log", and the outside world reaches it through typed methods. `actorMethod({ inputSchema, outputSchema, onReceive, result })` "maps an invocation into a declared event and derives its result from atom state". Each thread has its own log, and a per-instance "supervisor log" records thread allocation. Source: [REPO/docs/concepts/actors.mdx](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/docs/concepts/actors.mdx)

**Events, ordering and side effects (runtime)**

- `createActorStore` "instantiates an actor definition and owns its services, journal commits, and execution lifetime". All admissions go through `enqueue`, which offers work to one `Queue` (`admissions`) and runs each item `Effect.uninterruptible`. `appendNow` prepares the next snapshot from the current one plus one event, commits it, then appends any pending cancellations. `commit` appends to the journal at the expected `previous.position` and fails with `"Actor preparation belongs to an older runtime frame"` if the frame is stale. Source: [REPO/packages/core/src/runtime/execution.ts](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/packages/core/src/runtime/execution.ts)
- The drain loop handles one item at a time, in this priority:
  1. pending cancellations;
  2. the first proposed domain event (`snapshot.deliveries()[0]`);
  3. local recovery;
  4. act proposals (`snapshot.effects()`).

  For an act, it looks up the invocation in the journal. If it is absent, it appends an `EffectRequested` record (whose ref `{ seq, atom, act }` is allocated at the current position) before it dispatches execution. Execution runs in a forked scope with an `AbortSignal`. Source: [execution.ts](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/packages/core/src/runtime/execution.ts)

- The runtime's documented contract chain is: "per-thread journal → full replay / checkpoint + suffix → durable atoms -> derived graph → proposal {act, input} → serialized acceptance allocates ref → commit(request + domain follow-ups) → ... execute accepted ref → immediate / deferred handle → result admission → terminal + callbacks". Source: [REPO/packages/core/quint/README.md](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/packages/core/quint/README.md)
- Messages are validated before they are appended. External input is decoded against the actor's event schema, then `snapshot.validate(setup.effects, event)` runs the effect atoms' validators, then `MessageReceived` is appended. A reused message id with different content fails with `MessageConflict`. Source: [execution.ts](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/packages/core/src/runtime/execution.ts)

**Persistence and durability**

- Each thread's journal is a SQLite file on Bun or a Durable Object on Cloudflare. Source: [actors.mdx](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/docs/concepts/actors.mdx)
- The default checkpoint policy is `{ mode: "threshold", options: { everyEvents: 500 } }`, with atom checkpoints and a `maxBytes` bound. A failed journal commit leaves the store failed: "Actor state could not be persisted; recreate the actor store before retrying". Source: [execution.ts](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/packages/core/src/runtime/execution.ts)
- The atom checkpoint protocol is specified in Quint (`quint/checkpoint/atomCheckpoint.qnt`, `lazyAtomCheckpoint.qnt`, `acceptanceBinding.qnt`, `proposalCheckpoint.qnt` and others). Source: [REPO/packages/core/quint](https://github.com/clavia-labs/tardigrade/tree/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/packages/core/quint)

**How the agent loop is built from atoms**

- `Agent.make({ system, tools, context })` builds "An actor body containing the inference atom, standard agent methods, and its runtime layer". `Agent.compact(source)` is "A context atom that projects history and proposes summarization when needed". Source: [REPO/docs/agent.mdx](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/docs/agent.mdx)
- The durable atom `agent.inference.state` folds `TurnRequested`, `ModelCalled`, `ModelReturned`, `ModelFailed`, `OutputRejected`, `ToolReturned`, `TurnSettled` and `AbortRequested` into the turns plus `{ turnId, callId, needsReply, running, waiting }`. Its reducer throws on invalid sequences, for example `"Model call is unavailable"`, `"No matching running model call"`, `"Turn has no final answer"`, `"Outstanding tools must settle before ending a turn"` and `"Turn cancellation must drain accepted work before settlement"`. Source: [REPO/packages/agent/src/atoms/durable/inference.ts](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/packages/agent/src/atoms/durable/inference.ts)
- The `infer` effect atom reads the spend atoms (tool, token, USD, time), the agent input (tools atom and context atom) and the inference state. It returns a view whose `position` is one of `"stopping" | "configuring" | "running" | "settling" | "idle" | "waiting" | "preparing" | "ready"`.
  - When ready, it proposes an `inference` act (model generate). Its `onRequested` produces `ModelCalled`. Its `onSettled` produces `ModelReturned`, `ModelFailed` or `OutputRejected`.
  - Once the answer is in, it proposes a `TurnSettled` event.
  - On cancellation, it proposes `cancel(ref)` for pending work and synthetic `ToolReturned` events.

  Source: [REPO/packages/agent/src/atoms/infer.ts](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/packages/agent/src/atoms/infer.ts)

**Testing**

- The documented approach is "property checking using generated actor trajectories". fast-check samples inputs and model responses, and "safety rules" are synchronous predicates over the event log. "The checker calls every rule before execution with an empty event log and after every recorded event."
- The documented API (`ActorInvariants`) is imported from `tardie/deprecated/testing` and implemented in `packages/deprecated/core/src/testing/check.ts`.
- The docs say exhaustive checking is out of scope: "Though Tardigrade doesn't natively support this at the moment, you can easily model your agent state machine in TLA+".

  Source: [verifying-actors.mdx](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/docs/concepts/verifying-actors.mdx); [REPO/packages/deprecated/core/src/testing/check.ts](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/packages/deprecated/core/src/testing/check.ts)

- The runtime is covered by Quint models (cancellation, effect identity, attempt deadlines, checkpoints, terminal delivery and others) and by property tests under `packages/platform/test/properties`, for example `runtime/atom-checkpoint.ts`, `runtime/reference-acceptance-atomicity.ts` and `runtime/state-validation.ts` (the last uses fast-check). Source: [quint/README.md](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/packages/core/quint/README.md); [REPO/packages/platform/test/properties](https://github.com/clavia-labs/tardigrade/tree/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/packages/platform/test/properties)

### Inferences

- A Tardigrade atom graph is a reducer-plus-selector architecture over an event-sourced log. Durable atoms are the reducers (state, event) → state. Effect atoms are pure "selectors" that map current state to proposed events and work. Jotai-style dependency tracking decides which derived values recompute. It is not mutable Jotai state: durable state changes only when an event is appended.
- A proposal is a level-triggered derivation of current state, not an edge-triggered transition. It is re-derived after every append until the state changes and withdraws it. Event proposals "must withdraw" after delivery; act proposals are deduplicated by `origin` and by the journal's invocation lookup.
- The agent's own `infer` atom brings explicit states back (`position: "running" | "waiting" | ...`) along with reducer guards that throw on illegal transitions. A state machine therefore still exists at the core of the agent loop. It is distributed across a durable reducer and a derived view rather than written as a transition table.
- The trajectory checker in the docs belongs to the deprecated stack. I found no export of `ActorInvariants` outside `packages/deprecated` (repository grep). That suggests verification tooling has not yet been rebuilt around atoms.

### Gaps

- I did not run Tardigrade or its tests. Every behavioral statement comes from reading the source and docs at 593ca911.
- I did not find the exact rule for how several simultaneous proposals from different atoms are ordered beyond "first of `deliveries()` / `effects()`" (likely the order of record keys in graph traversal). I did not trace the implementation of `snapshot.effects()` in `runtime/replay.ts` (916 lines).

## 3. Whether Tardigrade had state machines and why they changed

### Takeaway

Yes. Until early October 2026, Tardigrade's authoring model was explicit Moore-style machines and "components" (`initial`, `step`, `output`), composed by "reconciling the transitions enabled by each component". Experimental durable atoms landed on 2026-09-27. The atom stack was promoted on 2026-10-02, the same day as the launch thread, and the component stack moved to `packages/deprecated`. The commits give no reasons. The stated reasons are Arjun's posts (composition, a graph that builds itself, complexity as states and transitions grow). Since EventPulse's 2026-10-03 review, the atom model has gained families, logs, schema inspection, unified checkpoints and an Effect 4.1.2 base.

### Cited Findings

- The deprecated `Machine` reads: "Machine is the smallest stateful computational unit in Tardigrade. It is a Moore-style state machine with a potentially infinite state space." Its interface is `Machine<Input, State, Output> { initial(); step(state, input); output(state) }`. Source: [REPO/packages/deprecated/core/src/machine.ts](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/packages/deprecated/core/src/machine.ts)
- The component model: "Tardigrade composes behavior by combining the views and reconciling the transitions enabled by each component. Effect composes the runtime services those transitions require." Source: [why-tardigrade.mdx](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/docs/notes/why-tardigrade.mdx)
- The migration guide still maps "`prepareStep` and dynamic context" to "A component whose `step(state, event)` tracks sufficient state and whose `output(state)` changes its view". Its client examples use `tardie/deprecated/client` and `tardie/deprecated/agent`. Source: [REPO/docs/migration/migrate.md](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/docs/migration/migrate.md)
- Timeline from the git history (commit subjects; none of these commits has a body):
  - 2026-08-14: `d3974674` "feat(core): check machine state names at both tiers (#8)"
  - 2026-08-21: `221ad353` "feat: compose actors from components (#185)"
  - 2026-08-25: `524ffebf` "fix(core): reconcile component transitions (#257)"
  - 2026-09-22: `169d8034` "feat: compose component interactions (#489)"
  - 2026-09-27: `4fedab32` "feat: add experimental durable atoms (#541)"
  - 2026-09-28: `d431bc1a` "feat(core): type atom contracts (#551)"
  - 2026-10-02: `3e407320` "refactor: promote actor stack (#589)" (the last commit touching `packages/deprecated` before the 0.39.0 release)
  - 2026-10-02: the launch thread
  - 2026-10-03: `c4feac42` "docs(readme): link component migration (#611)"
  - 2026-10-05: `4b3520c1` "chore(deprecated): drop unit tests (#662)" and `9615bab3` "chore: drop deprecated e2e suites (#679)"

  Source: [clavia-labs/tardigrade commit history](https://github.com/clavia-labs/tardigrade/commits/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2)

- `packages/deprecated` still ships at HEAD (agent, channels, client, core, host, http). The `tardie` package still exports `./deprecated/*` entry points, including `./deprecated/testing`. Source: [REPO/packages/tardie/package.json](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/packages/tardie/package.json)

**What changed since EventPulse's 2026-10-03 review at `b7755b404d5112afd2bf8e7050393c3a5fe9ea05` (release 0.41.1)**
That review ([effect-tardigrade-guidance.md](effect-tardigrade-guidance.md)) studied capabilities, scopes, Promise bridges, failure classification and workerd tests. It said "The actor framework, journal and supervision model do not justify another FSM or durable execution framework here". It did not discuss atoms, although `packages/core/src/atoms/{act,atom,durable,effect,graph,promise,store}.ts` already existed at that commit (`git ls-tree b7755b40`).

Since then there are 177 commits. The relevant ones:

- Effect bumped from `4.0.0-rc.115` to `4.1.2` (`8b643528`, 2026-11-05)
- durable log atoms (`7ac621b7`, 10-16)
- "refactor(core): unify durable state" (`e1a8ef11`, 10-16)
- expose atom schemas and inspect actor schemas (`ec75ff78`, `adbc0a92`, 10-20)
- durable atom families (`40e0d162`, 10-22)
- "refactor(core)!: retain only active work" (`7f5f6de0`, 10-22)
- "refactor!: drop grove storage" (`d572db4e`, 10-22)
- durable and typed logs (`c446564a`, `884797a9`, 10-23/24)
- unify atom checkpoints (`0c475490`, 10-31)
- docs site streamlined, with atoms/actors/verifying pages at their current paths (`c6eadaea`, 11-03)
- dynamic agent context (`a63d11c4`, 11-13)
- compose actor programs (`baee75ad`, 11-15)
- scheduler delegates timeouts to handlers (`593ca911`, 12-01)

Releases went from 0.41.1 to 0.59.0 (tag v0.59.0, 2026-11-15). Source: [commit history](https://github.com/clavia-labs/tardigrade/commits/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2)

### Inferences

- The pre-atom component (`initial` / `step` / `output` over the event log, with output proposing work) is very close to EventPulse's candidate A, a reducer (state, event) → (state, proposal). The move to atoms split that single reducer in two: durable atoms own the state folds, and effect atoms derive proposals from any atoms they read, with dependencies tracked automatically. What it removed was the explicit "reconciling the transitions enabled by each component" step, where several components' transitions had to be combined.
- The deprecated `Machine` already had a "potentially infinite state space". Tardigrade never relied on a finite, enumerable state set, so "abandoning state machines" in Tardigrade means abandoning explicit transition composition, not abandoning enumerable states.

### Gaps

- No design note, ADR or commit body explains the switch. The rationale available is the X posts and the docs.
- I could not read GitHub PR descriptions (#541, #589); the GitHub API was not reachable from this session.

## 4. How Tardigrade's atoms relate to Jotai, Recoil, Effect's Atom/Reactivity and signals

### Takeaway

Tardigrade's atoms descend from Jotai: same idea, same spreadsheet analogy, and Arjun credits Daishi Kato. They are built on Effect 4's own `effect/reactivity` module, not on the separate `@effect-atom/atom` package. What Tardigrade adds is event sourcing (durable atoms) and durable, deduplicated side effects (effect atoms plus acts). None of the general-purpose atom libraries provide those.

### Cited Findings

- **Jotai.** "Primitive and flexible state management for React". "Jotai takes an atomic approach to global React state management. Build state by combining atoms and renders are automatically optimized based on atom dependency." Source: [jotai.org](https://jotai.org/) (fetched 2026-12-01)
- **Jotai atom semantics.** An atom config is "just a definition and it doesn't yet hold a value"; values live in a store. Primitive atoms are writable. In a derived atom's read function, "read dependencies are tracked" and the read function is re-evaluated when a tracked atom changes. Source: [jotai.org/docs/core/atom](https://jotai.org/docs/core/atom)
- **Recoil.** "Atoms are units of state. They're updatable and subscribable". "A selector is a pure function that accepts atoms or other selectors as input". "Recoil lets you create a data-flow graph that flows from atoms (shared state) through selectors (pure functions)". Source: [recoiljs.org core concepts](https://recoiljs.org/docs/introduction/core-concepts/)
- **Recoil status.** The repository was archived by its owner on 2025-01-01. Source: [search summary of GitHub repository pages](https://github.com/facebookexperimental/Recoil/discussions/2171); [awesome.ecosyste.ms](https://awesome.ecosyste.ms/projects/github.com%2Ffacebookexperimental%2FRecoil). These are secondary; I could not confirm through the GitHub API.
- **Effect 4 built-in Atom.** From the module doc in EventPulse's installed `effect` 4.1.6: "Reactive state primitives for values managed by an `AtomRegistry`. An `Atom` describes how to produce or update one piece of reactive state. The registry runs atom reads, remembers current values, tracks dependencies between atoms, starts effects and streams, and cleans up atoms that are no longer used." It is marked `@stability unstable`, `@since 4.0.0`, and exports `readable`, `writable`, `make`, `family`, `keepAlive`, `fn`, `runtime` and `batch`. Source: `node_modules/effect/src/reactivity/Atom.ts` (local file, effect 4.1.6; EventPulse's `package.json` declares `"effect": "4.1.6"`)
- **Effect 4 Reactivity.** "Process-local invalidation for connecting writes to dependent reads. This module does not cache values itself. It lets callers register handlers for keys, invalidate those keys, wrap successful mutations so they invalidate keys, and expose effects as queues or streams that rerun when matching keys change." Also `@stability unstable`. Source: `node_modules/effect/src/reactivity/Reactivity.ts`
- **What Tardigrade imports.** It uses `import { AsyncResult, Atom as NativeAtom } from "effect/reactivity"` and `AtomRegistry`, on `effect` 4.1.2. It does not use `Reactivity`. Source: [atom.ts](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/packages/core/src/atoms/atom.ts); [store.ts](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/packages/core/src/atoms/store.ts); [REPO/packages/core/package.json](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/packages/core/package.json)
- **effect-atom (Tim Smart).** The separate library for Effect 3 describes itself as "A reactive state management library for Effect" (`@effect-atom/atom`, `@effect-atom/atom-react`). Its README mentions integration with `Reactivity` from `@effect/experimental`. Source: [github.com/tim-smart/effect-atom](https://github.com/tim-smart/effect-atom)

### Inferences

- Jotai and Recoil atoms are mutable cells, written by `set`, that live in a UI store. Recomputation is the only rule, and there is no notion of event order, durability or side-effect identity. Tardigrade keeps the derivation semantics and swaps the write path: the journal is the only writer of durable atoms, and effects leave as proposals that the runtime accepts durably. In that respect it sits closer to Redux reducers plus memoized selectors, or Elm's update/commands, than to Jotai, with Jotai's automatic dependency tracking added.
- Effect's `effect/reactivity` Atom is marked unstable in both Effect 4.1.2 (Tardigrade) and 4.1.6 (EventPulse). Building core runtime logic on it means depending on an API that may change.

### Gaps

- Signals (Solid, Preact, the TC39 proposal and others) were not researched. Treat any comparison to signals as unsourced.
- I did not verify whether `@effect-atom/atom` was formally merged into Effect 4 or simply superseded by `effect/reactivity`. Only the coexistence of the two is sourced.

## 5. What the atom approach would mean for EventPulse's runtime-led interviews

### Takeaway

This section is my own analysis. The facts it relies on are cited above. Tardigrade's atoms do not offer an alternative to candidate A. They are one way of writing candidate A: reducers over events plus pure derivation of proposals, split into composable pieces with automatic dependency tracking. Compared with a design reducer, they make it easier to compose cross-cutting rules, such as counters, timers, budgets and judge checks. Compared with candidate B, a declarative graph, they give up enumerable states and transitions, static inspection and exhaustive verification. Ordering and durability would still come from EventPulse's own single pass and durable write, not from atoms.

### Cited Findings

- Arjun places the boundary himself: "you can use state machine to describe a system's external contract to the world, you can model its inner workings using atoms." Source: [post A](https://api.fxtwitter.com/arjunkmrm/status/2127392818729558381)
- Tardigrade's ordering and durability come from the runtime: the serialized `admissions` queue, journal append at the expected position, and `EffectRequested` before execution. Source: [execution.ts](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/packages/core/src/runtime/execution.ts); [quint/README.md](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/packages/core/quint/README.md)
- The graph Tardigrade can inspect is the one "observed from initial state"; "conditional branches may be absent". Source: [definition.ts](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/packages/core/src/actor/definition.ts)
- Exhaustive state exploration is "not natively support[ed]". Verification samples trajectories with fast-check against event-log safety rules. Source: [verifying-actors.mdx](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/docs/concepts/verifying-actors.mdx)
- Projections must resolve synchronously. Source: [atom.ts](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/packages/core/src/atoms/atom.ts)
- EventPulse's earlier review chose not to adopt Tardigrade's actor, journal or supervision model, nor "another FSM or durable execution framework". Source: [effect-tardigrade-guidance.md](effect-tardigrade-guidance.md)

### Inferences (my observations, kept separate from the facts above)

**Fit with EventPulse's architecture**

- EventPulse already has Tardigrade's structure: event → pure reducers → one durable write → commands. Arjun's boundary also matches EventPulse's split: the Lifecycle state machine is the external contract, and the per-interview design is the inner workings. His argument does not challenge the Lifecycle machine. It applies only to how the design's live conversation logic is authored.

**How candidate A would look with atoms**

- Applied to candidate A, "atoms" would mean breaking the design reducer into small durable folds and derived proposal functions. Examples:
  - durable folds: questions asked, follow-ups per topic, elapsed time and turn count, consent captured;
  - derived proposals: a `nextMove` atom that reads those folds and proposes the next transition and the model request for words;
  - cross-cutting wrappers: an overall time budget, or a "must cover topic X before closing" check, wrapping `nextMove` the way `goal` wraps `infer`.

  This is a code organisation technique inside Translate/Design/Carry out. It needs no new runtime, no durable framework and no Tardigrade dependency. Plain functions with memoisation would get most of the benefit.

**Guarantees under an atom approach**

- _Ordering._ Kept only if EventPulse keeps its FIFO single pass. Atoms add nothing here. Their recompute is synchronous and order-free. Tardigrade gets total order from its admission queue and journal positions, which EventPulse already has.
- _Enumerable states and transitions._ Lost. Durable atom states are arbitrary schema values, and proposals come from arbitrary code. Tardigrade's `graph()` shows data dependencies, not transitions, and it misses branches not taken at the initial state. Tardigrade's own `infer` atom brought back an explicit `position` enumeration and reducer guards. That is a hint that the turn-level control flow, the part EventPulse's runtime-led interviews must decide on every participant turn, still benefits from named states. Candidate B (nodes, transitions, fixed rule kinds) is the only option of the three that lets an Organizer, a reviewer or a model checker list every transition the runtime may take.
- _Verifiability._
  - With atoms: sampled, property-based checking over event logs. This is Tardigrade's approach, and its checker currently lives in the deprecated package.
  - With candidate B: a finite node and transition set with a fixed rule vocabulary can be exhaustively enumerated, linted (unreachable nodes, dead ends, missing exits on timer expiry) and rendered for approval.
  - With candidate A, with or without atoms: tests and property checks only.
- _Durability._ Neutral. In Tardigrade, durability comes from event sourcing, checkpoints and accepting a proposal before running it. EventPulse's one durable write per pass already provides the equivalent. Tardigrade records a separate `EffectRequested` per act before execution. That pattern is worth comparing with how EventPulse records commands it intends to send to the provider, but it is not specific to atoms.
- _Latency and determinism._ Synchronous derivation suits a per-turn decision in a live voice loop. Determinism on replay depends on pure reducers and proposal identity tied to event positions (Tardigrade's `origin`). Those are the same disciplines EventPulse's pure reducers need anyway.

**Costs**

- Adopting Effect's `effect/reactivity` Atom inside the runtime would bring in an API marked unstable, a registry with microtask scheduling and node lifetimes, and reactive invalidation that a single-pass reducer pipeline does not need.

**Possible hybrid (worth weighing, not a recommendation)**

- Keep a declarative candidate B graph as the outward, inspectable contract for runtime-led interviews: nodes, transitions, rule kinds. Implement the rule kinds (counters, timers, budgets) and the transition guards as small derived functions over folded state, in the atom style, inside the one generic interpreter. That follows Arjun's own split, with the state machine at the contract and composable derivations inside.

### Gaps

- No public evidence shows Tardigrade atoms used for real-time voice or for turn-level dialogue control, or how its per-proposal journal appends perform at voice latency.
- No benchmark or case study backs the claim that state machines "explode" and atoms do not. The comparison is an argument, not a measurement.

## Appendix: the posts, verified through the X API

Read on 2026-12-01 through the X API (`x.posts.getPostsByIds`, via Executor), at the user's request. The text matches the public mirrors that the Tardigrade notes used. The author is @arjunkmrm, whose display name is "june".

## 2127392818729558381, 2026-11-30T13:22:27Z

It quotes post 2127115003962753108 by another author (2026-11-29T18:58:31Z):

> Agent state machines have never been more critical.
>
> So where does the state live?
>
> - implicitly in the LLM's context window
> - in the harness's memory and session history
> - in the sandbox's filesystem
> - in application-managed state objects
> - in persisted graph checkpoints
> - in the orchestrator's event history
>
> Often across several of these, with no single source of truth.

Arjun's post, full text:

> Agent state machines (or other complex workflows) don't have to be written as literal state machines. An alternative and powerful approach is to use an atom graph.
>
> Atoms hold state values, which other atoms can read to derive their own state. Data dependencies through reads create a reactive state graph from the bottom up. Spreadsheets are a simple example of this. Each cell acts like an atom that can reference other cells to create new derived values.
>
> This gives a simple way to understand and describe complex applications compared to raw state machines, which are prone to exploding complexity as states and transitions increase. So while you can use state machine to describe a system's external contract to the world, you can model its inner workings using atoms.
>
> You can read more about how tardigrade implements this over here https://tardigrade.sh/docs/atoms

## 2106049191957189030, 2026-10-02T15:50:30Z (first post of the launch thread)

> /1 Introducing Tardigrade Atoms! ⚛️
>
> Atomic state management for durable cloud agents, powered by @EffectTS_ v4 atoms and event sourcing
>
> If you've used @dai_shi's Jotai atoms, this will be a delightful way to manage agent's state and side effects.
>
> Everything is an atom!
> https://github.com/clavia-labs/tardigrade

The thread's later posts were not re-read through the API. They come from the mirrors, as recorded in tardigrade_atoms.md.
