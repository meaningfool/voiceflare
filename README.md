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

`pnpm dev` first asks for each provider key it has not saved yet; press Enter to skip one. Then it
starts Runtime and the Lab on your machine with [Alchemy](https://alchemy.run). Nothing is deployed
and nothing reaches a Cloudflare account. When it prints `Lab: http://localhost:8795`, open that
address. Ctrl-C stops it.

[Local development](docs/operations/local-dev.md) covers the keys in `.dev.vars` and `pnpm keys`,
the local stages, and starting again with an empty Lab.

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

- `pnpm check` runs every keyless check: the format, lint, structure and type checks, the Lab
  build, the unit tests and the stack tests. It needs no provider key and no Cloudflare account.
- `pnpm test:lab-smoke` runs the Lab in Chromium on Runtime's stand-ins, with no provider key.
- `pnpm test:voice` runs the live voice suite: real interviews on OpenAI Realtime. It is paid.

On GitHub, the Checks workflow runs the first two on every pull request into `main`. A maintainer
starts the Voice workflow by hand, on a reviewed commit, to run the third.
[Verification](docs/operations/verification.md) says what each check covers and when the paid
suite runs.

## How it is built

- `alchemy.run.ts` and `stack/`: the stack, Runtime and the Lab with their bindings, the Lab's
  database and the local stages.
- `worker/runtimeWorker.ts`: Runtime's Worker. Each Run is carried out by the interview engine in
  `worker/interview/`, with the providers' clients in `worker/providers/`.
- `worker/labWorker.ts` and `worker/lab/`: the Lab's Worker, which starts Runs on Runtime and
  stores what they deliver. Its database schema is in `worker/migrations/`.
- `src/apps/lab/`: the Lab page.

## Documentation

- [Runtime invariants](docs/invariants.md): the nine rules every Run keeps.
- [Plans](docs/plans/): the active [provider-led core plan](docs/plans/m1-m2-provider-led-core.md)
  (M1 and M2), the unshaped [runtime-led direction](docs/plans/runtime-led-direction.md), and the
  [runtime target design](docs/plans/runtime-target-design.md), the design of the interview engine
  inherited from EventPulse, kept until M1.
- [Operations](docs/operations/): [local development](docs/operations/local-dev.md) and
  [verification](docs/operations/verification.md).
- [Research](docs/research/README.md): dated, read-only notes carried over from EventPulse.
- [AGENTS.md](AGENTS.md): instructions for coding agents working in this repository.

## License

MIT. See [LICENSE](LICENSE).
