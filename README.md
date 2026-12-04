# voiceflare

voiceflare runs short voice interviews on Cloudflare Workers. An AI interviewer talks with one
participant, follows an interview design within a time limit, ends the interview, and delivers a
transcript and a result. voiceflare has two parts: Runtime, the voice engine that carries out each
interview, and the Lab, a local page where you set up an interview, run it with your microphone and
read what it delivered.

voiceflare is a reference implementation, taken from [EventPulse](https://eventpulse.cc), which
runs the same engine. It has no deployment, no login and no product around it: everything runs on
your machine, and you are the participant.

This is a first version. The engine's core will be replaced in a later version.

## What you need

- Node 24 or later. The local commands run TypeScript files with Node directly.
- pnpm 10. `package.json` names the version; `corepack enable` provides it.
- A browser with a microphone, for interviews.
- Provider keys, for real interviews. Without them the Lab runs, but it cannot start an interview.

| Key                | Provider | Used by                                                                 |
| ------------------ | -------- | ----------------------------------------------------------------------- |
| `OPENAI_API_KEY`   | OpenAI   | Realtime. Cascade too, when a Run chooses OpenAI as its language model. |
| `SONIOX_API_KEY`   | Soniox   | Cascade's default speech input and speech output.                       |
| `GRADIUM_API_KEY`  | Gradium  | Cascade, when a Run chooses Gradium for speech input or output.         |
| `CEREBRAS_API_KEY` | Cerebras | Cascade's default language model.                                       |

A Realtime interview needs `OPENAI_API_KEY`. A Cascade interview always needs `SONIOX_API_KEY` and
`CEREBRAS_API_KEY`, plus the key of any other provider the Run chooses. Each interview calls the
providers with your keys, at your accounts' prices. No Cloudflare account is needed.

## Run the Lab

```bash
git clone https://github.com/meaningfool/voiceflare.git
cd voiceflare
pnpm install
pnpm dev
```

pnpm says that it ignored the build scripts of esbuild and workerd. voiceflare runs without them,
so there is nothing to approve.

`pnpm dev` first asks for each provider key it has not saved yet, in the order of the table above.
Type or paste a key, or press Enter to skip it; input is hidden. The keys are saved in `.dev.vars`,
which git ignores, and a skipped key is not asked for again. Runtime reads its keys only from
`.dev.vars`, not from your shell's environment.

Then `pnpm dev` builds the Lab page and starts Runtime and the Lab together with
[Alchemy](https://alchemy.run)'s `alchemy dev`, on the stage `local`, in Cloudflare's Workers
runtime on your machine. The Workers are named `voiceflare-runtime` and `voiceflare-lab`, and the
Lab's database `voiceflare-lab`. Nothing is deployed and nothing reaches a Cloudflare account: the
stack runs only locally and refuses a deployment. When `pnpm dev` prints `Lab: http://localhost:8795`,
open that address. Ctrl-C in the terminal stops both Workers. `pnpm dev --port <port>` uses
another port.

`pnpm keys` changes the saved keys, and `pnpm keys SONIOX_API_KEY` changes only that one. Press
Enter to keep a key as it is, or type `-` to remove it. Restart `pnpm dev` to use the change.

The Lab's database, Runtime's state and Alchemy's records live in `.alchemy/`, and the built page
in `dist/`; git ignores both. To start again with an empty Lab, stop `pnpm dev` and delete
`.alchemy/`. The keys in `.dev.vars` stay.

## A first interview

The Lab's "Conversation and execution" list has six combinations: three interview designs, called
Conversations, each on two executions. The Conversations:

- **Original interview.** The interviewer follows a prompt from the Lab's prompt library, says its
  closing message and ends the interview.
- **Dedicated Goodbye.** The interviewer follows its instructions and ends the interview. A fixed
  closing sentence is then spoken.
- **Questions.** The interviewer asks one question at a time from a list, moves to the next when
  the participant has answered, and ends with the same fixed closing.

The executions:

- **Realtime.** OpenAI Realtime, one speech-to-speech model. Audio goes directly between your
  browser and OpenAI.
- **Cascade.** Speech-to-text, a text language model and text-to-speech, run by Runtime. Your
  browser streams audio to Runtime, and you and the interviewer take turns.

A combination whose keys are missing is disabled and names them, for example "Questions · Cascade
(missing SONIOX_API_KEY, CEREBRAS_API_KEY)". With the keys set:

1. Choose a combination. Its editor shows the texts the interview starts from, which you can
   change.
2. Press Start Interview and allow the microphone.
3. Talk with the interviewer. The interview ends when the interviewer finishes, when its time limit
   is reached, or when you press End Interview.
4. Open Transcripts to read the transcript, the Runtime outcome and the ending reason.

Every text the Lab offers, from the prompts to the tool descriptions, is in
`src/apps/lab/content/`.

## Checks

`pnpm check` runs the format, lint, structure and type checks, builds the Lab page and runs the
tests: the unit tests, then the stack tests, which start Runtime and the Lab locally with Alchemy
and run interviews through them with Runtime's stand-ins for the Cascade providers. It needs no
provider key and no Cloudflare account.

`pnpm lint` checks the formatting with oxfmt, then runs oxlint with `.oxlintrc.json`, through
`effect-tsgo` so that Effect's rules run too. Besides the TypeScript and Effect rules, the policy
holds:

- the boundary rules (`tools/oxlint/boundary-aware/`): raw data, such as a request, a provider's
  message or a stored row, becomes a typed value once, through an Effect Schema decode;
- a fence around the interview engine's pure core in `worker/interview/`: outside `host/` and the
  execution drivers, a module reads no clock, timer, random source or I/O global and keeps no
  module-level `let` or `var` (`tools/oxlint/runtime-core/`);
- the engine's import rules, from the
  [runtime target design](docs/plans/runtime-target-design.md#code-structure): which of its
  folders may import which, what it imports from outside, and that outside it only Runtime's entry
  files and tests import it, and only its `host/`.

`pnpm install` also sets up a git pre-commit hook that formats and lints the staged files.

`pnpm test:lab-smoke` runs the Lab in Chromium with Playwright. It builds the Lab page, starts
Runtime and the Lab on a stage of their own with the Cascade stand-ins and no provider key, and
checks that the Lab page loads Runtime's combinations, shows Realtime as missing its key, and runs a
Cascade interview on the stand-ins, with Chromium's fake microphone, to its result in Transcripts.
It reaches no provider. Install the browser once with `pnpm exec playwright install chromium`.

`pnpm test:voice` runs the live voice suite (`tests/voice/`), which is paid: real interviews on
OpenAI Realtime through the Lab page and Runtime, in the Chromium of
[@meaningfool/browser-audio-testkit](https://github.com/meaningfool/browser-audio-testkit), which
plays recorded answers into the page's microphone and measures what the page sends and plays. It
needs `OPENAI_API_KEY`, from the environment or else from `.dev.vars`, and outbound UDP for
WebRTC. It builds the Lab page and runs the stack twice, one stage after the other: an ordinary
Runtime for the normal finishes, which need the model's `finish_interview`, then a Runtime built
with the voice Gate's no-tools option, so that no model decision ends the other scenarios. Seven
tests cover four scenarios:

1. Normal finish after one answer: Original without a farewell, Goodbye with Lab's closing sentence
   as its farewell.
2. The participant presses End in the middle of a long answer: the microphone goes off with the
   click, no interviewer audio plays after it, and the words said before End are kept.
3. A one-minute time limit is reached while the interviewer reads a long passage: its words finish,
   then Goodbye's farewell plays; Original has none.
4. The participant answers over the interviewer. With interruption `allowed`, the answer cuts the
   interviewer and counts. With `not_allowed`, the page switches its microphone off while the
   interviewer speaks: the answer never reaches the call (OpenAI hears no speech, and the
   transcript holds none), and the interviewer's reply plays in full, its audio uninterrupted and
   its turn not cut.

Every Run must also settle cleanly: Lab stores it as ended for the expected reason, Runtime's
result is completed with a complete transcript, and Runtime's completion carries no warning. The
interviewer's instructions are the suite's own (`tests/voice/prompts.ts`); the recorded answers
(`tests/voice/audio/`) are synthetic speech. Arguments go to Playwright, as in
`pnpm test:voice --grep @stop-mid-speech`. The run writes `test-results/voice/report.md`, each
scenario's result and finding, and keeps each test's `evidence.json` and the page's recorded
audio; it removes the key from every text file it writes. `pnpm check` and the Checks workflow
run the suite's judgments and report without a key, never the suite itself.

A known gap's test, tagged `@known-gap`, fails until its issue is fixed, so the default run leaves
it out and the report lists it apart, outside its count. `VOICE_KNOWN_GAPS=1` includes it, as in
`VOICE_KNOWN_GAPS=1 pnpm test:voice --grep @known-gap`, which runs the known gaps alone. The one
known gap is [#10](https://github.com/meaningfool/voiceflare/issues/10): with `not_allowed`,
speech that leaks past the page's switch-off (the test makes the microphone leak) should be
ignored without cutting the interviewer, but OpenAI clears the interviewer's audio when it hears
the speech, and the transcript misses the cut.

On GitHub, the Checks workflow runs `pnpm check` and `pnpm test:lab-smoke` on every pull request
into `main`. The Voice workflow runs `pnpm test:voice` with the repository's `OPENAI_API_KEY`. It
never runs for a pull request: a maintainer starts it by hand on a reviewed branch, or names a
reviewed commit as `sha`. Naming a pull request as `pr` posts the report on it, and `known_gaps`
adds the known gaps' tests. The run keeps the evidence as its `voice-evidence` artifact for 14
days.

## How it is built

- `alchemy.run.ts` and `stack/`: the stack, Runtime and the Lab with their bindings, the Lab's
  database and the local stages.
- `worker/runtimeWorker.ts`: Runtime's Worker. Each Run is carried out by the interview engine in
  `worker/interview/`, with the providers' clients in `worker/providers/`.
- `worker/labWorker.ts` and `worker/lab/`: the Lab's Worker, which starts Runs on Runtime and
  stores what they deliver. Its database schema is in `worker/migrations/`.
- `src/apps/lab/`: the Lab page.
- [Runtime target design](docs/plans/runtime-target-design.md): the design of the interview
  engine, inherited from EventPulse.

## License

MIT. See [LICENSE](LICENSE).
