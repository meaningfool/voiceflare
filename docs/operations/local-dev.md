# Local development

How to run voiceflare's stack on your machine: the setup, the provider keys, the local Alchemy
stages and their state. What each check covers is in [verification](verification.md).

## Setup

The README's [What you need](../../README.md#what-you-need) lists the prerequisites: Node 24,
pnpm 10, a browser with a microphone and a provider key. Two more points:

- **Node 24 for every command.** CI runs on Node 24 too. With an older default `node`, put Node 24
  first on your `PATH` for every `pnpm` command, the commit hook included.
- **Chromium for Playwright**, for the Lab smoke test and the live voice suite:
  `pnpm exec playwright install chromium`, once.

`pnpm install` installs the dependencies and sets up the git pre-commit hook. It runs the build
scripts of the packages `pnpm-workspace.yaml` allows (`allowBuilds`) and of no other, so there is
nothing to approve. It checks every download against the lockfile's `integrity`.

## Provider keys: `.dev.vars` and `pnpm keys`

Real interviews need a provider's key: OpenAI's, `OPENAI_API_KEY`, for Realtime, Google AI
Studio's, `GEMINI_API_KEY`, for Gemini Live, on its paid tier, since the free tier may use the input
it receives, and, for Cascade, the key of each of its parts' chosen providers: its speech input and
output run on Soniox, `SONIOX_API_KEY`, or Gradium, `GRADIUM_API_KEY`, and its language model, and
for ordered steps its decision model, each on Cerebras, `CEREBRAS_API_KEY`, or OpenAI,
`OPENAI_API_KEY`; the decision model may also run on TypeSafe's Jev, `TYPESAFE_API_KEY`, which no
other part takes, so ordered steps still starts without it on Cerebras or OpenAI. These are the
provider keys Runtime reads: it reads the keys its declared executions name, which
`runtimeSecretNames` in `stack/environment.ts` lists.

`pnpm dev` first asks for each key it has not saved yet. Type or paste it, or press Enter to skip
it; input is hidden. It is saved in `.dev.vars`, which git ignores; never commit it. A skipped key
is not asked for again. Runtime reads its keys only from `.dev.vars`, not from your shell's
environment.

`pnpm keys` changes the saved keys; `pnpm keys OPENAI_API_KEY` changes that one. Press Enter to
keep a key as it is, or type `-` to remove it. Restart `pnpm dev` to use the change.

A key Runtime does not read, such as one of a provider voiceflare has no execution for, stays in
`.dev.vars` as it is, untouched on disk: neither `pnpm dev` nor `pnpm keys` asks for, binds or
removes it. Delete its line yourself if you no longer want it.

The live voice suite is the one exception: `pnpm test:voice` takes the keys of the executions it
runs from the environment first, and from `.dev.vars` otherwise.

## Running the stack: `pnpm dev`

`pnpm dev` builds the Lab page and starts Runtime and the Lab together with
[Alchemy](https://alchemy.run)'s `alchemy dev`, on the stage `local`, in Cloudflare's Workers
runtime on your machine. The Workers are named `voiceflare-runtime` and `voiceflare-lab`, and the
Lab's database `voiceflare-lab`. When it prints `Lab: http://localhost:8795`, open that address.
Ctrl-C stops both Workers. `pnpm dev --port <port>` gives the Lab another port.

The Lab answers only its own page, on this machine (`worker/lab/labAccess.ts`):

- It refuses with 403 a request, for its page's built files as for its API, whose `Host` is not
  loopback (`localhost`, `127.0.0.1` or `[::1]`) on the Lab's port, and one whose `Origin` is
  present and is not the Lab's own, the origin its `Host` names. Open the Lab at the address
  `pnpm dev` prints: its page calls that origin.
- `pnpm dev --allow-origin <origin>` allows one more local origin, such as another local server's
  page at `http://localhost:5173`; it takes a loopback origin only. Its answers to that origin
  carry `Access-Control-Allow-Origin` for it; no answer ever carries `*`, and without that option
  none carries the header.
- Its writes need a JSON body: a body whose `Content-Type` is not `application/json` is refused.
- It forwards a Run's media WebSocket to Runtime without the page's `Origin`, and the Run accepts
  it only with its attachment token, which the page offers as a WebSocket subprotocol
  ([`ws-media-v1`](../plans/ws-media-v1.md#the-attachment-token-and-its-checks)).

Runtime's local URL answers the stack's test tools' reads of a Run's state and diagnostics only on
loopback and without an `Origin`: it refuses any other `Host`, and any request with an `Origin`,
with 403. A Run's media attachment at that URL needs the Run's token too, and an `Origin` there is
refused: the local Runtime allows no page's origin, since its page attaches through the Lab.

The local Runtime keeps every diagnostic a Run records in the Run's own storage, and answers them
page by page at that URL (`/_runtime/controllers/<run id>/diagnostics`). A deployed Runtime does
neither: it writes the `operational` kinds alone to Workers Logs, one JSON line each
(`worker/runtime-core/host/diagnosticLog.ts`). Each kind says which it is where it is declared
(`worker/runtime-core/host/diagnosticCatalog.ts`).

Alchemy runs only locally here:

- Every stage these commands run is local, and no Cloudflare account is needed. Outside Alchemy's
  local mode the stack declares the standalone Runtime alone (`worker/runtime.ts`), with no Lab and
  no stand-in, its Run controllers restricted to the jurisdiction `VOICEFLARE_RUNTIME_JURISDICTION`
  names, such as `eu`; no voiceflare command deploys it, and the stack's tests only plan it,
  offline (`stack/standalone.test.ts`).
- The stage's environment holds no Cloudflare credential and none of your shell's provider keys:
  the stack strips them before starting Alchemy (`stack/environment.ts`). Runtime's local entry
  (`worker/runtime.dev.ts`) binds the Lab and the build-gated stand-ins. A test stage that builds
  Runtime on a provider's stand-in binds a placeholder for that execution's keys instead, since
  Runtime starts an execution only with its keys held; `pnpm dev` selects no stand-in.
- Besides `local`, the Lab smoke test runs on the stage `lab-smoke`, the live voice suite on
  `voice-tools` and `voice-gate`, the steady harness tests of `pnpm test:stack` on the shared stage
  `harness-shared`, and its restart test on `harness-restart`. The harness's stages start Lab
  without its page's built files, so `pnpm test:stack` needs no `pnpm build` first; `pnpm dev` and
  the Lab smoke test build the page and serve it.

A Realtime interview sends audio directly between your browser and OpenAI over WebRTC, which needs
outbound UDP. A cloud session without it, such as a Claude Code cloud container, cannot make a
Realtime call, neither in the Lab nor in the live voice suite; run the suite through the
[Voice workflow](verification.md#the-voice-workflow) instead, which such a session starts itself
through GitHub's REST API. A Gemini Live or Cascade interview carries its audio over a WebSocket
through Runtime, which paces the agent's audio to the page at real time and needs no UDP, so such a
session can make one, and can run the live voice suite on `gemini-live` with `GEMINI_API_KEY`, or on
`cascade` with `SONIOX_API_KEY` and `CEREBRAS_API_KEY`, or the keys of the providers a manual
spot-check chooses (`CASCADE_STT`, `CASCADE_LLM`, `CASCADE_DECISION_MODEL`, `CASCADE_TTS`), such
as `TYPESAFE_API_KEY` for `CASCADE_DECISION_MODEL=typesafe`, in its environment: it is still paid,
and runs only with the maintainer's approval. The keyless checks run
there as anywhere else.

## Local state and resetting `.alchemy/`

The Lab's database, Runtime's state and Alchemy's records for every stage live in `.alchemy/`, the
built page in `dist/`, and the test reports in `test-results/`; git ignores all three. The local
Runtime keeps every Run it held until you delete `.alchemy/`; a deployed one deletes what a Run
stored 7 days after it settled, unless its entry sets another `purgeTtlMs` (`worker/runtimeHost.ts`).

To start again with an empty Lab, stop `pnpm dev` and delete `.alchemy/`. The keys in `.dev.vars`
stay. On its next start, the Lab fills its empty prompt library from `src/apps/lab/content/`.
