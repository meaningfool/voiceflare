# voiceflare

voiceflare runs short voice interviews on Cloudflare Workers. An AI interviewer talks with one
participant, follows an interview design within a time limit, ends the interview, and delivers a
transcript and a result. voiceflare has two parts: Runtime, the voice engine that carries out each
interview, and the Lab, a local page where you set up an interview, run it with your microphone and
read what it delivered.

voiceflare is a reference implementation, taken from [EventPulse](https://eventpulse.cc), which
runs the same engine. It deploys nothing, and has no login and no product around it: everything
runs on your machine, and you are the participant. Outside `alchemy dev`, its stack declares
Runtime alone, as a standalone Worker, and an application's own stack builds its Runtime the same
way, next to its own Worker, optionally keeping its Runs' state in the EU
([How it is built](#how-it-is-built)).

This is version 1.0.0, its first release. [What v1 ships](#what-v1-ships) says what it does and
where it stops; the [roadmap](docs/plans/v1-and-next-roadmap.md) says what comes after.

## What v1 ships

voiceflare 1.0.0 ships:

- provider-led conversations on OpenAI Realtime, Gemini 4 Live and Cascade, whose parts run on
  Soniox or Gradium for speech and Cerebras or OpenAI for the model, and one minimal runtime-led
  mode, ordered steps, on Cascade alone, decided by Cerebras, OpenAI or TypeSafe's Jev
  ([A first interview](#a-first-interview));
- Runtime as a standalone Worker, which an application deploys next to its own Worker from its own
  stack, with its Runs' Durable Objects optionally kept in the EU; voiceflare itself deploys
  nothing ([How it is built](#how-it-is-built));
- `finish` as the only tool: a provider-led interviewer calls it to end the interview, and ordered
  steps offers the model no tool;
- production diagnostics as `operational` JSON lines on Cloudflare's Workers Logs, keyed by the
  Run's `runId`, with none of the participant's words and no prompt text, while the local Runtime
  keeps every diagnostic in the Run's SQLite;
- the purge of a Run's Durable Object: everything it stored is deleted once `purgeTtlMs` has passed
  since its Run settled, its Start was refused or its fence was stored, 7 days by default in a
  deployed Runtime and never in the local one;
- forward rolling upgrades across one release, `[N - 1, N]`: each stored table has a version of its
  own, and a release reads the version it writes and the one before
  ([Upgrading a deployed Runtime](docs/operations/vendoring.md#upgrading-a-deployed-runtime)).
  Nothing migrates state stored before v1.

Its limits:

- A Gemini Live conversation and its closing last under 10 minutes together: Runtime refuses a
  longer one before it starts, and never moves a call on to a new Gemini session. A single answer
  that Gradium hears lasts at most 300 seconds.
- Upgrades go forward one release at a time. Going back from a release that moved a table's
  version ends that release's live Runs as `runtime_failed`, each told by one result with no
  transcript. When the table it moved is the call's, Runtime cannot read the Realtime call's id,
  and does not hang that call up.
- Once a Run's object is purged, Runtime answers for its run id as for one no Start named: only the
  application's `confirmRun` refuses a late Start for it.
- A Workers Logs line becomes queryable 7 to 26 seconds after it is written, inside an open
  Durable Object WebSocket as after it closes
  ([#140](https://github.com/meaningfool/voiceflare/issues/140)). Cloudflare keeps 256 KB of log
  lines per request; a long, busy test call writes under 45 KB of them.
- Effect's own error logs, a defect's message and stack included, still reach the Worker's console,
  and so Workers Logs, outside the `operational` lines.
- A Start refused while an object waits to retry a failed deletion is recorded but never flushed:
  an application's own log that ships only on `flush()` may never send it.

## What you need

- Node 24 or later. The local commands run TypeScript files with Node directly.
- pnpm 10. `package.json` names the version; `corepack enable` provides it.
- A browser with a microphone, for interviews.
- A provider key for real interviews: OpenAI's, `OPENAI_API_KEY`, for OpenAI Realtime, a Google
  AI Studio key on its paid tier, `GEMINI_API_KEY`, for Gemini Live, or, for Cascade, one key for
  each of its parts' chosen providers: Soniox's, `SONIOX_API_KEY`, or Gradium's, `GRADIUM_API_KEY`,
  for its speech, and Cerebras's, `CEREBRAS_API_KEY`, or OpenAI's for its model, and, for ordered
  steps' decision model, Cerebras's, OpenAI's or TypeSafe's, `TYPESAFE_API_KEY`. Without them, the
  Lab runs, but it cannot start an interview on that provider.

Every interview calls its provider with your key, at your account's prices. Google AI Studio's free
tier may use the input it receives: real participants' interviews on Gemini Live need its paid
tier. No Cloudflare account is needed.

## Run the Lab

```bash
git clone https://github.com/meaningfool/voiceflare.git
cd voiceflare
pnpm install
pnpm dev
```

`pnpm dev` first asks for `OPENAI_API_KEY`, `GEMINI_API_KEY`, `SONIOX_API_KEY`, `CEREBRAS_API_KEY`,
`GRADIUM_API_KEY` and `TYPESAFE_API_KEY` if it has not saved them yet; press Enter to skip one.
Then it starts Runtime and the Lab on your machine with [Alchemy](https://alchemy.run). Nothing is
deployed and nothing reaches a Cloudflare account. When it prints `Lab: http://localhost:8795`,
open that address. Ctrl-C stops it.

[Local development](docs/operations/local-dev.md) covers the keys in `.dev.vars` and `pnpm keys`,
the local stages, and starting again with an empty Lab.

## A first interview

The Lab's "Conversation and execution" list has four combinations: Provider-led on each
execution, and Ordered steps on Cascade.

- **Provider-led · Realtime**: the interviewer, OpenAI Realtime's one speech-to-speech model, leads
  the interview from its instructions, with audio going directly between your browser and OpenAI.
  Its settings panel chooses the model, its reasoning effort (`none` included), the voice and
  speed, the noise reduction, the turn detection's eagerness and the output limit.
- **Provider-led · Gemini Live**: the interviewer is Google's Gemini 4 Live (`gemini-4-live`), with
  minimal thinking, and audio going between your browser and Runtime over one WebSocket
  (`ws-media-v1`), which Runtime relays to Gemini. Its settings panel chooses the model, its one,
  the voice (Kore recommended) and when Gemini takes the participant's turn as ended: its
  end-of-speech sensitivity and the silence it waits for (low and 2000 ms recommended). A
  conversation and its closing last under 10 minutes together: Runtime refuses a longer one
  before it starts.
- **Provider-led · Cascade**: three providers in a row, with audio going between your browser and
  Runtime over the same WebSocket (`ws-media-v1`): a speech-to-text hears the participant, a
  language model writes the interviewer's reply, and a text-to-speech speaks it, with each word's
  timing, so that a reply cut by the participant keeps only the words they heard. Its settings
  panel chooses each part's provider, and that provider's settings:
  - speech-to-text, on Soniox's real-time model (recommended), with when Soniox takes the
    participant's turn as ended (its endpoint sensitivity, longest delay and latency adjustment),
    or on Gradium's, with its delay and the turn rule Runtime applies to the probabilities Gradium
    reports that the participant stopped (its horizon, threshold and steps in a row). Each turn is
    heard on a fresh Gradium session, which lasts at most 300 seconds: a single answer longer than
    that is lost;
  - the model, Cerebras's `qwen-3.8-27b` (recommended) or OpenAI's `gpt-5.4-mini` over its
    Responses API, and its reasoning effort (`none` recommended for each);
  - text-to-speech, on Soniox's real-time voices (Adrian recommended, then the others by initial)
    or Gradium's, each of which speaks one language: Everly English and Manon French.

  Each part starts on its first provider whose key Runtime holds.

**Ordered steps · Cascade** (`ordered-steps-input/v1`) runs on Cascade alone: Runtime
leads the conversation through the Start's steps in order, deciding itself when each is done, and
the model only speaks when Runtime asks, each reply offered no tool, so no word written for one step
reaches the participant once the conversation moved on. When a turn needs judgment, a fourth part,
the decision model, answers silently whether the step is complete and, when the Start allows it,
whether the participant wants to stop, from the active step's conversation alone, from its prompt
on, within the 3 s Runtime waits for it: Cerebras's `qwen-3.8-27b` (recommended) or OpenAI's
`gpt-5.4-mini`, each at the reasoning effort `none`, or TypeSafe's Jev (`jev-latest`), a classifier
that gives each answer's probability of being true, which counts as true from its `threshold`
(0.5 recommended), each with settings of their own and the key of the provider chosen, which may
differ from the model's. Its decision model's tokens count in the result's usage, and each turn's
decision is logged without the participant's words. Its Cascade panel adds a fourth picker, the
decision model's provider, with Jev's threshold when Jev is chosen; Provider-led · Cascade keeps its
three parts, and refuses a decision model. Lab's direct runner (`/?mode=direct`) also starts it from
a raw JSON Start, as the live voice suite does.

Each panel offers what Runtime's catalog says its execution takes, and starts from the settings it
recommends; the Language list offers the languages its providers support, English and French for
each, and Cascade's voice list the voices that speak the language chosen. Every Start names all of
the execution's settings and its language: Runtime picks none on its own, and refuses a Start that
leaves one out.

A provider-led interviewer ends the interview by calling its `finish` tool. Its form sets the
interview up:

- the instructions, from the Lab's prompt library;
- the `finish` tool's description;
- an optional farewell: left blank, the interview closes with no farewell; set, that exact sentence
  is spoken once the interview ends;
- the duration, and the closing's maximum duration.

Ordered steps' form starts from Lab's starter, the everyday tool interview step by step, and sets:

- optional instructions shared by every step;
- when a step is complete and, optionally, when the participant wants to stop, which the decision
  model judges;
- an optional farewell, the starter's closing message to begin with;
- the steps, in order, which you can add, remove and move: each with its ID, its instructions, the
  participant turns it takes at most (a whole number, or unbounded) and, optionally, its own
  descriptions in place of the flow's;
- the duration, and an optional maximum closing duration (45 s when left blank).

Start stays disabled, and the form says why, while Runtime would refuse its input, such as a step
ID used twice or named `closing`, no step, or a step of more than one turn with no step complete
description. Its instructions are its own: Lab's saved prompts serve provider-led alone. Each
combination keeps its own form and Cascade settings, so that switching never carries one's farewell
or decision model into another's Start.

Without its key, a combination names it, as "Provider-led · Realtime (missing OPENAI_API_KEY)":
you can still select it to see its settings and which key each of its parts lacks, but not start
it. Cascade names the key of each part's chosen provider. With the key set:

1. Fill in the form, starting from the texts it shows, which you can change.
2. Press Start Interview and allow the microphone.
3. Talk with the interviewer. The interview ends when the interviewer finishes, when its time limit
   is reached, or when you press End Interview.
4. Open Transcripts to read the transcript, each turn's step, the Runtime outcome, the ending reason
   and Runtime's usage, by component, provider and model.

Every text the Lab offers, from the prompts to the tool descriptions, is in
`src/apps/lab/content/`.

## Checks

- `pnpm check` runs every keyless check: the format, lint, structure, dead-code and type checks,
  the Lab build, the unit tests and the stack tests. It needs no provider key and no Cloudflare
  account.
- `pnpm test:lab-smoke` boots the Lab in Chromium with no provider key, checks that it lists
  Realtime and Cascade as missing their keys, with their settings still shown and Start disabled,
  shows ordered steps' editor and its decision model's picker, and holds a whole Gemini Live call
  on a stand-in for Google, through the Lab's form and through its direct runner.
- `pnpm test:voice` runs the live voice suite: real interviews on OpenAI Realtime, Gemini Live,
  Cascade or all three, Cascade's with ordered steps' too. It is paid.

On GitHub, the Checks workflow runs the first two on every pull request into `main`. The third
runs only with the maintainer's approval: in the session itself for Gemini Live and Cascade, which
carry their audio over WebSockets, and through the Voice workflow, which an agent or the maintainer
starts on a reviewed commit, only for Realtime, which needs outbound UDP.
[Verification](docs/operations/verification.md) says what each check covers and when the paid
suite runs.

## How it is built

- `alchemy.run.ts` and `stack/`: the stack. Under `alchemy dev`, Runtime and the Lab with their
  bindings, the Lab's database and the local stages; outside it, the standalone Runtime alone,
  with no Lab and no stand-in, its Runs' Durable Objects restricted to the jurisdiction that
  `VOICEFLARE_RUNTIME_JURISDICTION` names, such as `eu`. No voiceflare command deploys it.
- `worker/runtimeHost.ts` and `worker/runtimeWorker.ts`: Runtime's Worker, which serves one
  bound application (1:1) over neutral contracts: the methods the application calls, in
  `worker/shared/contracts/runtime.ts`, and the deliveries Runtime makes to it, in
  `worker/shared/contracts/application.ts`. An application's own stack makes its Runtime with
  `runtimeEntry` and `runtimeWorkerProps` (`worker/runtimeHost.ts`), its own declaration, its
  Worker and, for EU residency, `jurisdiction: "eu"`. Each Run's Durable Object deletes everything
  it stored, the transcript included, 7 days after its Run settled; `purgeTtlMs` sets another time,
  or `null` for never. What each Run did goes to Cloudflare's Workers Logs, one JSON line per
  operational diagnostic, keyed by its `runId`, with none of the participant's words and no prompt
  text, failures on the error stream; none of it is stored with the Run, and an entry may send it
  elsewhere (`diagnosticLog` in its `layers`). `worker/runtime.ts` is voiceflare's
  standalone entry, which answers over HTTP only a Run's media upgrade, and `worker/runtime.dev.ts`
  the local one, which binds the Lab, selects the build-gated stand-ins and answers the test tools'
  reads of a Run. Each Run is carried out by the runtime core in `worker/runtime-core/`, with the
  providers' clients in `worker/providers/`, the `ws-media-v1` wire in
  `worker/shared/contracts/wsMedia.ts` and the Run's side of it, its media session, in
  `worker/media/`.
- `worker/labWorker.ts` and `worker/lab/`: the Lab's Worker, an ordinary application of Runtime,
  which starts Runs on Runtime and stores what they deliver. Its database schema is in
  `worker/migrations/`.
- `src/browser/`: the public browser client, which an application's page builds on, named in
  `src/browser/clientContract.ts`: the media sessions, `BrowserConversationSession` for Realtime
  (`realtime-v1`) and `WsMediaSession` for Gemini Live and Cascade (`ws-media-v1`), whose timers
  run on a clock the page can give it.
- `src/apps/lab/`: the Lab page, whose Realtime and `ws-media-v1` clients share one loop
  (`src/apps/lab/labParticipation.ts`) for the Run's start, events, presence, Ending and outcome,
  and its direct runner at `/?mode=direct` (`src/apps/lab/directRunner.ts`), which starts a
  `ws-media-v1` Run from a raw JSON Start, with no form, for automated voice tests.

## Documentation

- [Runtime invariants](docs/invariants.md): the nine rules every Run keeps.
- [Plans](docs/plans/): the active [v1 and post-v1 roadmap](docs/plans/v1-and-next-roadmap.md);
  the completed plans behind v1, the [provider-led core](docs/plans/m1-m2-provider-led-core.md)
  (M0 to M2), [ordered steps on Cascade](docs/plans/v1-runtime-led-cascade.md) and
  [production readiness](docs/plans/v1-production-readiness.md); the approved
  [`ws-media-v1` design note](docs/plans/ws-media-v1.md) for WebSocket voice; and the
  [runtime-led direction](docs/plans/runtime-led-direction.md).
- [Operations](docs/operations/): [local development](docs/operations/local-dev.md),
  [verification](docs/operations/verification.md), the
  [testing policy](docs/operations/testing-policy.md) and
  [vendoring](docs/operations/vendoring.md), how an application mirrors Runtime read-only.
- [Research](docs/research/README.md): dated, read-only notes carried over from EventPulse.
- [AGENTS.md](AGENTS.md): instructions for coding agents working in this repository.

## License

MIT. See [LICENSE](LICENSE).
