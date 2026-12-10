# Local development

How to run voiceflare's stack on your machine: the setup, the provider keys, the local Alchemy
stages and their state. What each check covers is in [verification](verification.md).

## Setup

The README's [What you need](../../README.md#what-you-need) lists the prerequisites: Node 24,
pnpm 10, a browser with a microphone and an OpenAI key. Two more points:

- **Node 24 for every command.** CI runs on Node 24 too. With an older default `node`, put Node 24
  first on your `PATH` for every `pnpm` command, the commit hook included.
- **Chromium for Playwright**, for the Lab smoke test and the live voice suite:
  `pnpm exec playwright install chromium`, once.

`pnpm install` installs the dependencies and sets up the git pre-commit hook. pnpm says that it
ignored the build scripts of esbuild and workerd; voiceflare runs without them, so there is nothing
to approve.

## Provider keys: `.dev.vars` and `pnpm keys`

Real interviews need OpenAI's key, `OPENAI_API_KEY`, the only provider key Runtime reads: it reads
the keys its declared executions name, which `runtimeSecretNames` in `stack/environment.ts` lists.

`pnpm dev` first asks for `OPENAI_API_KEY` if it has not saved it yet. Type or paste it, or press
Enter to skip it; input is hidden. It is saved in `.dev.vars`, which git ignores; never commit it.
A skipped key is not asked for again. Runtime reads its key only from `.dev.vars`, not from your
shell's environment.

`pnpm keys` changes the saved key; `pnpm keys OPENAI_API_KEY` does the same. Press Enter to keep
it as it is, or type `-` to remove it. Restart `pnpm dev` to use the change.

Cascade, the execution that also read `SONIOX_API_KEY`, `GRADIUM_API_KEY` and `CEREBRAS_API_KEY`,
is retired. Those keys stay in `.dev.vars` as they are, untouched on disk: neither `pnpm dev` nor
`pnpm keys` asks for, binds or removes them. Delete their lines yourself if you no longer want
them.

The live voice suite is the one exception: `pnpm test:voice` takes `OPENAI_API_KEY` from the
environment first, and from `.dev.vars` otherwise.

## Running the stack: `pnpm dev`

`pnpm dev` builds the Lab page and starts Runtime and the Lab together with
[Alchemy](https://alchemy.run)'s `alchemy dev`, on the stage `local`, in Cloudflare's Workers
runtime on your machine. The Workers are named `voiceflare-runtime` and `voiceflare-lab`, and the
Lab's database `voiceflare-lab`. When it prints `Lab: http://localhost:8795`, open that address.
Ctrl-C stops both Workers. `pnpm dev --port <port>` gives the Lab another port.

Alchemy runs only locally here:

- Every stage is local. The stack refuses to plan outside Alchemy's local mode, so nothing can be
  deployed, and no Cloudflare account is needed.
- The stage's environment holds no Cloudflare credential and none of your shell's provider keys:
  the stack strips them before starting Alchemy (`stack/environment.ts`).
- Besides `local`, the Lab smoke test runs on the stage `lab-smoke`, the live voice suite on
  `voice-tools` and `voice-gate`, and each harness test file of `pnpm test:stack` on a stage of its
  own.

A Realtime interview sends audio directly between your browser and OpenAI over WebRTC, which needs
outbound UDP. A cloud session without it, such as a Claude Code cloud container, cannot make a
Realtime call, neither in the Lab nor in the live voice suite; run the suite through the
[Voice workflow](verification.md#the-voice-workflow) instead. The keyless checks run there as
anywhere else.

## Local state and resetting `.alchemy/`

The Lab's database, Runtime's state and Alchemy's records for every stage live in `.alchemy/`, the
built page in `dist/`, and the test reports in `test-results/`; git ignores all three.

To start again with an empty Lab, stop `pnpm dev` and delete `.alchemy/`. The keys in `.dev.vars`
stay. On its next start, the Lab fills its empty prompt library from `src/apps/lab/content/`.
