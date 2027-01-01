# Agent instructions

voiceflare is the voice Runtime and its Lab, run locally with Alchemy. [README.md](README.md)
describes the project; this file holds what a coding agent needs on top.

## What v1 ships

This is voiceflare 1.0.0. [What v1 ships](README.md#what-v1-ships), in the README, lists what the
release does and its limits: provider-led conversations on OpenAI Realtime, Gemini 4 Live and
Cascade, ordered steps on Cascade alone, `finish` as the only tool, the standalone Runtime Worker an
application deploys with optional EU residency, `operational` diagnostics on Workers Logs, the
purge of a settled Run's Durable Object after `purgeTtlMs`, and `[N - 1, N]` rolling upgrades. Keep
the README and this file to what `main` does: a pull request that changes one of these updates
them, and neither claims what has not shipped.

- A change to a stored row's shape moves its table's version in
  `worker/runtime-core/host/storedState.ts` and reads the version before it through `rollingCodec`,
  so that a release reads `[N - 1, N]`. `storedState.test.ts` pins every stored shape.
- Each diagnostic kind declares its visibility and severity where it is declared. An `operational`
  record goes to Workers Logs in production, so its payload carries Runtime's own codes and
  identifiers, never a participant's words, prompt text, or the free text of a provider's or an
  application's error.

## Checks

Use Node 24 or later and pnpm. `pnpm check` and `pnpm test:lab-smoke` need no provider key and no
Cloudflare account.

- `pnpm check` runs every keyless check: format, lint, the TypeScript and Effect checks, the
  generated Worker types, `tsc -b`, the Lab build, the unit and platform tests, and the stack's
  harness tests. It must pass before you push.
- `pnpm test:lab-smoke` runs the keyless Lab smoke test in Chromium. Run it when you change the
  Lab page, a Worker or the stack.
- `pnpm test:oracle:deep` runs the property-based oracle deep, on a fresh seed. It is keyless and
  takes a few minutes, but nothing runs it on its own: decide from your change. Run it in your
  session when the change can alter what the oracle judges, and say in the pull request whether it
  ran, with its seed, or why not.
  [When to run the deep oracle](docs/operations/verification.md#when-to-run-the-deep-oracle)
  says which changes call for it.
- `pnpm check` and the smoke test keep to a
  [time budget](docs/operations/verification.md#time-budget). A pull request that adds a check,
  or makes one slower, states the measured cost. Going over the budget, or raising a job's
  timeout, needs the maintainer's decision.
- The commit hook formats and lints the staged files. Do not bypass it.
- `pnpm test:voice`, the live voice suite, is **paid**: each test is a real provider call.
  Do not run it, locally or on GitHub, without the maintainer's approval. It is for changes that
  can affect a live call, once reviewed. Where it runs depends on the execution's transport:
  - An execution over `ws-media-v1` (`gemini-live` and `cascade`) carries its
    audio over WebSockets, so it runs in the session itself, cloud sessions included, with its
    provider keys in the session's environment: `VOICE_EXECUTION=<execution> pnpm test:voice`.
    Never send it to GitHub Actions.
  - `realtime` alone cannot run in a cloud session, because WebRTC needs outbound UDP. It runs
    through the Voice workflow (`voice.yml`), on a reviewed commit (`sha`) with
    `execution: realtime`, optionally posting the report on a pull request (`pr`), with
    `known_gaps` adding the known gaps' tests. Once the maintainer approves the run, start it
    yourself, from a cloud session too: do not hand it back to the maintainer.

    ```bash
    gh api -X POST repos/meaningfool/voiceflare/actions/workflows/voice.yml/dispatches \
      -f ref=main -f 'inputs[sha]=<commit>' -f 'inputs[pr]=<pull request>' \
      -f 'inputs[execution]=realtime'
    ```

    The Voice workflow is for `realtime` only: do not run another execution there, and do not
    wire another execution's keys into it.

The Checks workflow (`checks.yml`) runs `pnpm check` and the smoke test on every pull request into
`main`. [Verification](docs/operations/verification.md) says what each check covers;
[local development](docs/operations/local-dev.md) covers `pnpm dev`, the keys and the local state.

## Rules

- The [runtime invariants](docs/invariants.md) are non-negotiable. A change that would break one
  needs the maintainer's decision first.
- When a test rule, a ratchet or the property-based oracle fires, follow the
  [testing policy](docs/operations/testing-policy.md): diagnose the production code's design first,
  and never silence the finding or raise a ratchet.
- This repository is public. Never commit secrets, `.dev.vars`, `.env` files, local state
  (`.alchemy/`, `dist/`, `test-results/`) or personal agent config (`.agents/`, `.claude/`,
  `.codex/`, `*.local.md`); Checks fails when git tracks personal agent config. Personal
  instructions go in `AGENTS.local.md` or `CLAUDE.local.md`, which git ignores.
- No ALL-CAPS file names except `README.md`, `LICENSE` and `AGENTS.md`. Do not add
  `docs/architecture.md`: it would duplicate the code and go stale.

## Where things live

- `docs/plans/`: the active [v1 and post-v1 roadmap](docs/plans/v1-and-next-roadmap.md), the
  completed [M0 to M2 provider-led core plan](docs/plans/m1-m2-provider-led-core.md),
  [v1 runtime-led Cascade plan](docs/plans/v1-runtime-led-cascade.md) and
  [v1 production readiness plan](docs/plans/v1-production-readiness.md), the approved
  [`ws-media-v1` design note](docs/plans/ws-media-v1.md), the
  [operating model and evals direction](docs/plans/operating-model-and-evals-direction.md), the
  [runtime-led direction](docs/plans/runtime-led-direction.md), and the
  [observability and call artifacts direction](docs/plans/observability-and-call-artifacts.md).
- `docs/research/`: dated, read-only research history, never a specification
  ([index](docs/research/README.md)).
- `docs/operations/`: the procedural guides.
- Issues and decisions: GitHub issues on `meaningfool/voiceflare`.
