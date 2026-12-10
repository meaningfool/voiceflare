# Agent instructions

voiceflare is the voice Runtime and its Lab, run locally with Alchemy. [README.md](README.md)
describes the project; this file holds what a coding agent needs on top.

## Checks

Use Node 24 or later and pnpm. `pnpm check` and `pnpm test:lab-smoke` need no provider key and no
Cloudflare account.

- `pnpm check` runs every keyless check: format, lint, the TypeScript and Effect checks, the
  generated Worker types, `tsc -b`, the Lab build, the unit and platform tests, and the stack's
  harness tests. It must pass before you push.
- `pnpm test:lab-smoke` runs the keyless Lab smoke test in Chromium. Run it when you change the
  Lab page, a Worker or the stack.
- The commit hook formats and lints the staged files. Do not bypass it.
- `pnpm test:voice`, the live voice suite, is **paid**: each test is a real OpenAI Realtime or
  Gemini Live call.
  Do not run it, locally or on GitHub, without the maintainer's approval. It is for changes that
  can affect a live call, once reviewed. It runs through the Voice workflow (`voice.yml`), which
  a maintainer starts by hand on a reviewed commit (`sha`) and an execution (`execution`:
  `realtime`, the default, `gemini-live` or `all`), optionally posting the report on a pull request (`pr`), with
  `known_gaps` adding the known gaps' tests. `realtime` cannot run locally without outbound UDP,
  which WebRTC needs. `gemini-live` runs over WebSockets, so
  `VOICE_EXECUTION=gemini-live pnpm test:voice` also runs in a cloud session with
  `GEMINI_API_KEY` in its environment: still paid, and still only with the maintainer's approval.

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

- `docs/plans/`: the active plan, [m1-m2-provider-led-core.md](docs/plans/m1-m2-provider-led-core.md),
  the approved [`ws-media-v1` design note](docs/plans/ws-media-v1.md), and the unshaped
  [runtime-led direction](docs/plans/runtime-led-direction.md).
- `docs/research/`: dated, read-only research history, never a specification
  ([index](docs/research/README.md)).
- `docs/operations/`: the procedural guides.
- Issues and decisions: GitHub issues on `meaningfool/voiceflare`.
