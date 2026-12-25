# Verification

What checks voiceflare has, what each one covers, and when it runs. Setting up and running the
stack on your machine is in [local development](local-dev.md), and what to do when a test rule, a
ratchet or the property-based oracle fires is in the [testing policy](testing-policy.md).

| Check            | Command                 | Provider key     | Cost | On GitHub                             |
| ---------------- | ----------------------- | ---------------- | ---- | ------------------------------------- |
| Keyless checks   | `pnpm check`            | none             | free | every pull request into `main`        |
| Lab smoke test   | `pnpm test:lab-smoke`   | none             | free | every pull request into `main`        |
| Deep oracle      | `pnpm test:oracle:deep` | none             | free | on demand, when a change calls for it |
| Live voice suite | `pnpm test:voice`       | each execution's | paid | on demand, on a reviewed commit       |

## `pnpm check`

`pnpm check` needs no provider key and no Cloudflare account. It runs these steps in order and
stops at the first failure:

1. `pnpm lint`: oxfmt checks the formatting (files listed in `.formatignore` excepted), then oxlint
   runs with `.oxlintrc.json`, through `effect-tsgo` so that Effect's rules run too.
2. `pnpm architecture:check` (`tooling/check-typescript-foundation.ts`): no hand-written
   JavaScript, no type-checker evasion (explicit `any`, non-null and double assertions, definite
   assignments, suppressions), and Runtime and Lab on the same compatibility settings, which their
   shared `worker/generated/runtime.d.ts` needs. It also checks the configuration's paths:
   - every path a TypeScript project (`tsconfig*.json`) names without a wildcard, and every file
     the checks list (`expectErrorContractPaths` and the Effect check's `effectEdges` and
     `effectFreezes`), exists;
   - the projects of what ships, `tsconfig.browser.json`, `worker/tsconfig.runtime.json` and
     `worker/tsconfig.lab.json`, resolve no test code, neither as a file they include nor as one
     those files import. Test code is test and spec files, `*.testing.*` helpers, `testing/`
     folders and the test folders, such as `src/test/` and `tests/`. None is an exception:
     Runtime's project is the standalone Runtime a deploy builds (`worker/runtime.ts`), and its
     local entry (`worker/runtime.dev.ts`), the local build's configuration and the build-gated
     stand-ins it selects (described under `pnpm test:stack` below), with the test driver the
     Realtime one builds on, are its local project's, `worker/tsconfig.runtime.local.json`, which
     ships nothing.
3. `pnpm effect:check` (`scripts/check-effect-diagnostics.ts`): the lint policy names every rule
   `@effect/tsgo` ships and says why each one it turns off is off; Runtime and Lab Worker code
   (`worker/runtime-core/`, `worker/runtime/`, `worker/runtime*.ts`, `worker/media/`,
   `worker/providers/`, `worker/lab/` and `worker/lab*.ts`, as the lint policy's override for
   their Effect rules names them) reads the time only from Effect's Clock and crosses between
   promises and Effect only at its listed edges (`effectEdges`). Runtime's entry files and the Lab
   Worker's code were outside this check until
   [#34](https://github.com/meaningfool/voiceflare/issues/34). What it found then
   in the Lab Worker's code (a clock read and 13 crossings) was resolved in
   [#51](https://github.com/meaningfool/voiceflare/issues/51): the Lab Worker's code stays in
   Effect, and its native promises (the page's assets binding, the media upgrade forwarded to
   Runtime and the transcript digest) cross at listed edges. `effectFreezes` is empty; a new freeze
   needs the maintainer's review, and one listed is held to its exact count of each kind.
4. `pnpm knip:check` (`tooling/check-knip.ts`): [Knip](https://knip.dev), configured in
   `knip.jsonc`, looks for unused files, exports, types and dependencies twice: on the whole
   repository, and with `--production` on what ships alone (Runtime's and Lab's Workers, the Lab
   page, the stack, `pnpm dev` and `pnpm keys`, and the public client contract
   `src/browser/clientContract.ts`, whose named exports are library API for application clients:
   see the [testing policy](testing-policy.md#public-client-contracts-are-not-dead-code)). An
   export used only within its own module counts as unused. Its findings must be exactly those frozen in `tooling/knip-baseline.json`, each by
   category, Knip's issue type, file and symbol. The categories are `unused` (nothing uses it),
   `usedOnlyInOwnFile` (an export only its own module uses) and `usedOnlyByTests` (unused in what
   ships, used only by tests, their helpers or tooling). A new finding fails, and so does a frozen
   one that no longer holds, which then leaves the baseline. The baseline is empty since
   [#53](https://github.com/meaningfool/voiceflare/issues/53), so any finding fails; freezing one
   again needs the maintainer's review. Nothing may hide a finding instead:
   `knip.jsonc` sets only the entries, the project files, the plugins and the dependencies that
   only a tool runs, and no source carries a JSDoc tag Knip skips exports for (`@public`, `@beta`,
   `@alias`, `@internal`). `node tooling/check-knip.ts --print` prints the current findings in the
   baseline's form.
5. `pnpm worker:types:check`: `worker/generated/runtime.d.ts` is up to date
   ([how to regenerate it](../../worker/generated/README.md)).
6. `pnpm typecheck`: `tsc -b`.
7. `pnpm build`: the Lab page.
8. `pnpm test:run`: the unit and platform suites (Vitest), including the live voice suite's
   keyless self-tests of its judgments and report. They run as two Vitest projects
   (`vite.config.ts`): `dom`, the tests whose first line asks for happy-dom
   (`// @vitest-environment happy-dom`), with the DOM setup `src/test/domTestSetup.ts`, and
   `node`, every other test, in Node and without it; a test that names its environment any
   other way fails the configuration. Each test starts with the original of every
   method spied on with `vi.spyOn` and of every global stubbed with `vi.stubGlobal`
   (`restoreMocks`, `unstubGlobals`); neither undoes a global replaced in another way, such as
   with `Object.defineProperty`.

   The suites run in a random order, the files and the tests within them (`sequence.shuffle`),
   so that a test that depends on another's state fails. Each run prints its seed
   (`Running tests with seed "<n>"`); `pnpm test:run --sequence.seed=<n>` repeats that order.

   Among them, `stack/standalone.test.ts` plans the stack offline, five stages in one process,
   with no Cloudflare credential, as a deploy would: Runtime alone, from its standalone entry (`worker/runtime.ts`), with no Lab,
   no Lab database or assets and no build constant, binding as secret text the jurisdiction and
   the provider keys its environment sets, and refusing a jurisdiction Durable Objects do not
   have; and as `alchemy dev` does: Runtime's local entry with Lab and the stand-ins the stage
   selects. `worker/runtimeWorker.test.ts` checks that a deployed Runtime answers over HTTP only a
   Run's media upgrade, which it forwards unless its `Origin` is not one its application allows,
   which it refuses with 403, and `not_found` for a Run's state and diagnostics,
   which only the local entry serves, whatever run id they name, a blank or undecodable one
   included, that the local entry refuses with 403 a read whose `Host` is not loopback or which
   carries an `Origin`, and that a jurisdiction restricts every lookup of a Run's controller, its
   methods' and its media upgrade's alike.

   Among them, the property-based oracle (`worker/runtime-core/run/histories.test.ts`) runs at its
   committed depth: 300 generated histories per invariant and pairing, 1500 for Ending's cutoff, on
   the fixed seed 1087, so that it gives the same answer on every run. Each invariant every
   execution keeps is a test of its own on each pairing, and Ending's cutoff is five on each: each
   part generates the same 1500 histories, in the same order, and checks every fifth one from its
   own starting point, so that the parts together check each history once and each test stays well
   within Vitest's 5 s. The invariants every execution keeps run on Realtime, Gemini Live and
   Cascade alike, and the Gemini Live and Cascade worlds refuse, fail and answer late or in part in
   some histories
   ([testing policy](testing-policy.md#the-property-based-oracle)). Ordered steps, which runs on
   Cascade alone, runs in histories and tests of its own, with interruption allowed and not, so
   that provider-led's histories stay as they were and each test stays within Vitest's 5 s: its
   decision model answers, fails or never answers, and Cascade's own invariants hold there too,
   with one more, that speech that counts cancels the observation awaited; there, each reply's
   conversation agrees with the Record from the call's start, and each observation's is the
   active step's alone, as the Record held it by the pass that asked it. The
   [deep oracle](#deep-oracle) runs it deeper, outside `pnpm check`.

   Among them, `worker/runtime-core/host/host.platform.test.ts` holds a Run's Durable Object on
   workerd to what it stores and for how long: an object nothing was stored in has no table and no
   alarm; everything one stored is deleted 7 days after its Run's delivery settled, its Start was
   refused or its run id was fenced, whether it stayed in memory or not and even when its rows no
   longer decode, with no hang-up and no delivery; a fence holds for 7 days from its last answer,
   putting off a purge an earlier refusal scheduled; a Start refused while the storage is being
   deleted reads and schedules nothing of it, and what the object stores next has a purge of its
   own; while the storage refuses its deletion it answers no state, 503 to everything else, and is
   tried again every hour, and when the platform refuses the alarm for that attempt too, each call
   asks for it again, and one past its time deletes the storage itself; a call OpenAI names once its
   Start stopped waiting for it, after its object was purged and another Run took it, is hung up and
   stored nowhere; and a Run started on an object purged in memory reports its own saves, rows and
   alarm requests. `worker/runtime-core/host/purge.test.ts` and `overlappingStarts.test.ts` there
   check in Node what schedules, puts off and cancels that purge, and the same cases, with a
   deletion the test holds; `worker/runtimeHost.test.ts` runs a host on the Layers `runtimeEntry`
   makes, its `purgeTtlMs` in place of its layers' retention either way.

   It also holds a Run to its end when its stored rows no longer decode, as after a deploy that moved
   their version: a live Run whose Start does not decode has its call hung up and its `lost` result
   delivered, on the execution and to the application its envelope names, on each execution, and so
   does a live Realtime Run whose Start decodes but whose settings Realtime no longer reads; one
   whose call row does not decode is told as `lost` with no hang-up; one whose envelope does not, or
   names a delivery target with no integration, is reported by it, and named by its Start; and one
   whose result was already delivered sends no other and hangs up no call. A failed Run's result
   whose delivery fails with a defect goes again at each retry's wait, then expires and settles,
   leaving its object to its purge; and the pass that settles a Run's delivery stores its settled
   marker in the transaction that stores its Lifecycle.
   A live Run whose object wakes on the next release, each of its tables one version on, ends by its
   restart and delivers every word this one stored, its rows left as they were; back on this release
   from the next, it ends as undecodable and is still told of. The next release's codecs are made in
   `host.worker.testing.ts`. `worker/runtime-core/host/storedState.test.ts` pins in Node the JSON each
   table holds at its version, the settings each execution stores in its Start on each conversation
   it runs included, which that execution's own decoder reads, so that a stored shape that changes
   without moving it fails, there or in `pnpm typecheck`, and checks which versions a codec reads
   and that one past version 1 is never made without the version before it. `store.test.ts` there
   checks that a settling pass's marker commits with the rest of its write, or none of it does.

   `host.platform.test.ts` also holds what a Run records to where each kind's declaration sends it.
   The local log keeps each of the 31 kinds the host and the executions declare, and `/diagnostics`
   answers them. A Run hosted as a deployed Runtime hosts it emits the 21 `operational` ones alone,
   each a JSON line on the stream its severity names, with nothing that was said or prompted in it,
   even when it reports a stored row that no longer decodes, on the log stream once its Run's
   delivery had settled and on the error stream before, and under its run id, which its envelope
   still gives when its Start does not decode; it keeps no `diagnostic_log` table, answers 404 on
   `/diagnostics`, and its `run.summary` counts the rows the storage itself counted; a refused Start
   leaves one line, no table and no alarm, on the error stream when the refusal is the Runtime's own
   (5xx), such as an application unavailable for its authorization. No line carries text Runtime did
   not write ([#230](https://github.com/meaningfool/voiceflare/issues/230)): a tool the design never
   declared is named `undeclared`, whatever the model called it, and a write the storage refused
   by its SQLite code alone, which tells the log before the object resets. A long, busy call keeps
   its lines within a quarter of Cloudflare's 256 KB per request
   ([#220](https://github.com/meaningfool/voiceflare/issues/220)): 120 turns on Realtime and on
   Gemini Live, each answered by a call of a tool the design never declared, and ordered steps'
   turns on Cascade, each heard and judged by TypeSafe's Jev on both its questions, with each
   answer's probability, 30 of them played and the other 90 of a 120-turn call counted at the
   largest decision's line. A Start refused while the object's expired storage waits for its
   deletion leaves its line too, and nothing in the storage. Gemini Live's transcript fragments are
   counted by the message that closes them, or by the summary. In Node, `diagnosticLog.test.ts`
   there checks what a log an application hosts in production's place is handed and when it is told
   the Run settled, a record that follows the last settlement included, as a failed Start's after its
   Run settled and a settled Run's restart, that a failed Run nothing names keeps its records, a
   Start it refuses included, that a sink that throws changes nothing of the Run, the stream each
   failed Start's line goes to, by its status, and each undecodable row's, by whether its Run had
   settled, that no line repeats an authorization's, a defect's, a receiver's or a corrupted row's
   words, and, in a process of its own, the lines production writes to its real console;
   `delivery.test.ts` checks that a failed delivery is named by Runtime's codes alone; `purge.test.ts`
   checks that a Start refused while the storage cannot be deleted writes nothing and asks for no
   alarm; `store.test.ts` checks that the rows the summary reports are those of every statement the
   store writes; and `executions/geminiLive.test.ts` checks which message closes which fragments.

9. `pnpm test:stack`: the stack's harness tests (`stack/*.harness.test.ts`), which start Runtime
   and the Lab locally with Alchemy, with Runtime built on stand-ins for OpenAI Realtime, Gemini
   Live and Cascade, and Lab without its page's built files, so they need no `pnpm build` first
   (`labWithoutPage` in `stack/environment.ts`); `pnpm dev` and the Lab smoke test still build and
   serve the page. Its configuration (`stack/vitest.config.ts`) has two Vitest projects, run one
   after the other (`groupOrder`):
   - `steady`: Vitest's global setup (`stack/harness.globalSetup.ts`) starts the stack once, on the
     shared stage `harness-shared`, before any of these files, gives them its URLs, and destroys
     it after the last. Its four files run three at once, the fourth, ordered steps' on Cascade
     (`stack/orderedSteps.harness.test.ts`), once the first is done, on the same Workers, each on
     Runs of its own, by their run ids, and none starts a Worker, so none takes a local port another
     freed.
   - `restart`: the restart test stops and starts its own stage's Workers once the steady files are
     done, so that no other Worker takes a port its stopped Runtime freed (#1316).

   They check Lab-to-Runtime health, the prompt library, a Realtime Run going Start, Live and Stop
   with its result delivered to Lab, a refused Start recorded as `failed_to_start`, Lab's startup
   deadline ending a Run through its required stop, with Runtime's result, `failed_to_start`,
   stored in Lab, and a Gemini Live Run over `ws-media-v1`: the page's media WebSocket reaching
   the Run through Lab, the agent's audio as binary frames between its `output.*` control messages, the agent's `finish`, the farewell and `media.ending` before the
   attachment closes, and Lab's record of the agent's end; Gemini's session opened with the
   Start's execution settings (its voice, end-of-speech sensitivity and silence) and language
   (`FR` as `fr-FR`), and Lab's record of the model, `gemini-4-live`, with no output cap; and
   Runtime refusing, before any Run, a Gemini Live conversation that would outlast one Gemini
   session, settings Gemini Live does not take or a Start that leaves one out, a language it does
   not support and one that is no language tag; and a Cascade Run over `ws-media-v1`: Lab starts
   it with Cascade's settings, one group per part, the opening's speech reaches the page as 20 ms
   binary frames paced at real time between its control messages, the page's audio reaches the
   recognition, which hears the turn, the model answers it and calls `finish`, the farewell plays,
   `media.ending` comes before the attachment closes, and Lab records the three parts' models,
   `soniox/stt-rt-v6 · cerebras/qwen-3.8-27b · soniox/tts-rt-v2`, with no output cap; the same
   Run on each part's second provider, Gradium's speech and OpenAI Responses' model, which Lab
   records as `gradium/default · openai/gpt-5.4-mini-2026-03-17 · gradium/default`; ordered steps
   on Cascade, which Lab's catalog lists with a fourth part, its decision model: a Run on the
   stand-in's script of turns goes through its steps, its first moving on by its rule, its second
   staying on its decision model's first answer and moving on on its second, its last finishing
   with the farewell, no reply offered a tool, each turn's decision logged as
   `conversation.decision` and the decision model's tokens in Lab's result, whose usage is
   complete, which show each observation was sent its step's conversation alone; a Run whose
   participant asks to stop finishing on its decision model's answer, TypeSafe's Jev's at its
   threshold, with the farewell, its decision logged with each of Jev's probabilities of true, the
   false one's too, and Jev's tokens in Lab's result under `typesafe`; and a Run whose decision
   model never answers failing at the Run's own 3 s wait for the observation, which Runtime heard
   live as `observation_timeout`, the driver recording no failure of its own, and its usage
   incomplete;
   a Stop ending a live Cascade Run; Runtime refusing settings Cascade does not take before any Run, and a
   Gradium voice in a language it does not speak (`unsupported_voice:<voice>:<language>`); a
   Cascade Run whose page never attaches failing at Lab's startup deadline; a Run's media
   attaching only with its own token and the Lab's origin, through the Lab and at Runtime's own
   URL, a refused attachment leaving it free for the right page, and the local Runtime refusing a
   read whose `Host` is not loopback or which carries an `Origin`; and, in the restart
   test, a live Cascade Run whose Workers stop, its media WebSocket, its providers' streams and its
   Durable Object with them, ended on waking as `runtime_failed` and delivered to Lab as
   interrupted. The Cascade tests judge what the page and Lab see and how Runtime opened the
   providers, never the order of Runtime's internal passes. A restart on each execution, Realtime,
   Gemini Live and Cascade, is checked on workerd too
   (`worker/runtime-core/host/host.platform.test.ts`): the Run ends as `runtime_failed` and its
   interrupted result is delivered (invariant 4). Every Start names all of its execution's settings
   and its language, as Runtime requires. They read a Run's state strictly (`runState` in
   `stack/harness.ts`): only Runtime's `runtime_controller_not_started` reads as no Run, and any other answer, or a body that does not decode, fails the test.

   The stand-in sits at OpenAI's edge alone (`worker/providers/openaiRealtime/testing/standInDriver.ts`):
   it accepts a valid offer without a key and answers it with a stub, opens an in-memory side
   connection that acknowledges what Runtime sends, and answers the hang-up. For the offer the
   startup deadline's test sends, it opens that side connection a quarter of the startup budget
   before Runtime would stop waiting for it, so Lab's deadline passes well before Runtime's own.
   Everything above it, from the engine to Lab, runs as in a real Run. Only the harness selects
   it, through the build constant `LOCAL_REALTIME_STAND_IN` (`stack/harness.setup.ts`); `pnpm dev`,
   the Lab smoke test and the live voice suite never do.

   No stand-in reads a key, but Runtime has no exception for them: its catalog reports, and its
   input check and Start require, each provider's key as on the providers. A stage that selects a
   stand-in binds a non-empty placeholder for each key of that stand-in's execution
   (`stack/environment.ts`), and a real key the caller passes stays as it is: `OPENAI_API_KEY` for
   Realtime's, `GEMINI_API_KEY` for Gemini Live's, and `SONIOX_API_KEY`, `CEREBRAS_API_KEY`,
   `GRADIUM_API_KEY`, `OPENAI_API_KEY` and `TYPESAFE_API_KEY` for Cascade's, every provider of each
   of its parts. The
   harness selects all three, so Runtime reports every key held.

   The Gemini Live stand-in sits at Google's edge alone
   (`worker/providers/geminiLive/testing/standIn.ts`): it answers in Gemini's own frames, which
   the real reader reads, setting up the session, answering each user turn of text with a short
   quiet tone and its transcript, ahead of real time as Gemini sends it, speaking a farewell
   request's sentence, and, when the instructions hold `[stand-in:finish]`, hearing one answer and
   calling `finish` once Runtime has given it that tool, after the opening. It hears no other
   participant. The harness and the Lab smoke test select it, through the build
   constant `LOCAL_GEMINI_LIVE_STAND_IN`; `pnpm dev` and the live voice suite never do.

   The Cascade stand-in sits at its providers' edge alone, whichever provider each part's settings
   name (`worker/providers/cascade/testing/standIn.ts`): recognition hears one built-in turn, once per
   Run, after 400 ms of the page's audio, or, opt-in, when a reply's instructions hold
   `[stand-in:turns=<first>|<second>|…]`, those turns in order, one per stream, so that
   provider-led's tests keep their one turn; it answers a finalization at once; the model opens with
   a greeting and answers each turn, calling `finish` with any reply whose request offers it when
   the instructions hold `[stand-in:finish]`, so it would end the Run on its opening if Runtime
   offered the opening any tools; the decision model answers each observation from the
   participant's last turn alone, the step complete when it says "done" and wanting to stop when it
   says "stop", or never when it says "silent", with 10 input tokens for each turn it was sent and
   4 output tokens, and, on TypeSafe's Jev, each answer's probability of true, 0.875 or 0.125,
   true from the settings' threshold; speech says each word as 200 ms of a quiet
   tone,
   faster than real time as Soniox sends it, with each word's timestamps. Only the harness selects
   it, through the build constant `LOCAL_CASCADE_STAND_IN`; `pnpm dev`, the Lab smoke test and the
   live voice suite never do. Cascade's adapters themselves are checked against Soniox's,
   Gradium's, Cerebras's and OpenAI Responses' wires on workerd
   (`worker/providers/cascade/providerAdapters.*.platform.test.ts`), with a fake providers Worker in
   their place: among them, Gradium's speech-to-text opening at `ready`, each of the page's 20 ms
   frames in a message of its own, the turn ended at the flush Cascade's turn rule sent and a
   finalization's flush, Gradium's text-to-speech sent in whole words with each word it spoke timed
   from `start_s` and `stop_s`, and OpenAI's request with literal instructions, no tool on the
   opening, no output cap and nothing stored. The decision models, Cerebras's, OpenAI's and
   TypeSafe's Jev, are checked the same way, through the retry policy the driver asks with
   (`providerAdapters.decisionModel.platform.test.ts`): one request per attempt, not streamed; for
   Cerebras and OpenAI, the evaluation's framing, the step's instructions and the questions'
   descriptions first, the participant's consecutive turns joined, one of the three static strict
   JSON Schemas, the reasoning effort `none` and a cap of 128 tokens, no tool and nothing stored at
   OpenAI; for Jev, TypeSafe's System One request (OpenAPI `0.2.0`) with `jev-latest`, the step's
   instructions and the conversation, its participant's turns joined, as its structured state, and
   each question as a `noul` one with the caller's description and no framing; the answers with
   their tokens, Jev's each true from the threshold, at 0.25, 0.5 and 0.8, its probability of true
   kept whether true or false, under the name of the model that answered; one retry after a `429`
   or a `5xx`, none after a second; a cut, malformed, refused or rejected answer failing the
   observation for good, asked once, Jev's `400`, `422`, a question left out, a probability past 1
   or no tokens among them; and the policy's time, which it keeps no clock for, each provider
   alike: an answer after 2,800 ms read, past the 2,550 ms an observation once had, and a `503` or
   a `429` after 1,400 ms asked again 150 ms later and answered. The retry policy's timing, with no
   clock of its own and the Run's 3,000 ms wait for the observation its one bound: an answer read
   however late, 150 ms before the one retry however late the passing failure came, a final
   failure never asked again, and its abort mid-attempt or mid-wait, as the release after the Run's
   wait expired aborts it, are checked on the test clock (`decisionModel.test.ts`); and the
   driver's one observation in flight, its usage settled once, and aborted by a cancel, a
   replacement or the release, mid-request or in the wait before its retry, in memory
   (`executions/cascade/driver.test.ts`). Gemini Live's connection itself is checked the same
   way against Google's wire (`worker/providers/geminiLive/connection.platform.test.ts`), with a
   fake Google Worker in its place: the upgrade with `Upgrade: websocket` and the key in
   `x-goog-api-key`, never in the URL; Gemini's binary frames read as its JSON, which the socket's
   `ArrayBuffer` frames allow; an upgrade refused (`gemini_upgrade_rejected`), a request that fails
   (`gemini_upgrade_failed`) and one past its deadline (`gemini_upgrade_timed_out`); an upgrade that
   arrives once its opening has ended, closed; a frame that does not read, its audio included, and a
   close the owner did not ask for, each reported once; the owner's own close; and the model's
   resolved version, or none.

   The harness also builds Lab and Runtime with a startup budget of 2 s rather than 30 s
   (`applicationStartupBudgetMs`), through the build constant `LOCAL_STARTUP_BUDGET_MS`, so the
   startup deadline's test waits seconds for Lab's deadline: the real Durable Object alarm still
   fires and still sends the real required stop to Runtime. No other caller defines it, so
   `pnpm dev`, the Lab smoke test and the live voice suite keep the full 30 s.

Besides the TypeScript and Effect rules, the lint policy holds:

- the boundary rules (`tools/oxlint/boundary-aware/`): raw data, such as a request, a provider's
  message or a stored row, becomes a typed value once, through an Effect Schema decode;
- a fence around the runtime core in `worker/runtime-core/`: outside `host/` and the execution
  drivers (`executions/<execution>/driver*.ts`), a module reads no clock, timer, random source or
  I/O global, runs, forks or sleeps no Effect and turns no promise into one (`Effect.run*`,
  `Effect.fork*`, `Effect.sleep`, `Effect.promise`, `Effect.tryPromise`), and keeps no
  module-level `let` or `var` (`tools/oxlint/runtime-core/`). This enforces invariant 2 of the
  [runtime invariants](../invariants.md);
- the core's import rules, one `no-restricted-imports` override per folder, and one rule for what
  `host/` and the drivers import from outside the core:
  - a design imports only `designs/api/`, and only `catalog.ts` imports individual designs;
  - `lifecycle/` and `record/` import nothing from `executions/` or `designs/`;
  - an execution imports only its contract (`executions/contract/`), and only its driver reaches
    the provider connections;
  - outside `host/` and the drivers, the core imports no package but `effect`, neither `host/` nor
    a driver, and from outside the folder only types from `worker/shared/` and the lifecycle
    numbers (`worker/shared/contracts/runtimeLifecyclePolicy.ts`); `host/` and the drivers may
    also import the provider connections, the media session (`worker/media/`, never its test
    code) and Runtime's delivery code. That list is stated once, for `host/` and the drivers
    together, by the `runtime-core/edge-imports` rule (`tools/oxlint/runtime-core/`): it resolves
    each relative import from the importing file and allows, from outside the core, only what
    its `allow` list names from `worker/`, at any depth below the core. An import that climbs out
    of the core and back in counts as leaving it;
  - `host/` keeps generic hosting at its top level, and each execution's part of the host in
    `host/executions/`, such as Realtime's `realtime.ts`, Gemini Live's `geminiLive.ts` and
    Cascade's `cascade.ts`, under the same rules, in the same override. `host/` imports
    `executions/`, never the other way;
  - outside the folder, only tests and Runtime's entry files (`worker/runtime.ts`,
    `worker/runtime.*.ts`, `worker/runtimeWorker.ts`, `worker/runtimeHost.ts`) import it, and
    the entry files import only its `host/`;
  - the fence's and these rules' overrides, and the Effect rules' override, name the core, its
    folders and Runtime's vendored modules by a glob that matches under any folder
    (`**/worker/runtime-core/**`, `**/worker/runtimeHost.ts`), and the rules match relative
    imports, so they hold the same where an application mirrors voiceflare under a folder of its
    own ([vendoring](vendoring.md)). What no application vendors, Lab, the stand-ins' selection
    (`worker/runtimeLocalConfiguration.ts`) and test code such as the oracle's, keeps paths from
    the repository's root;
- no module imports test code (`*.test.*` files, `*.testing.*` helpers, `*.typecheck.ts`
  contracts, `testing/` folders and the test folders, such as `src/test/`), except test code
  itself and the stack harness's own modules (`stack/harness*.ts`). The one exception is the
  build-gated stand-ins, Realtime's, Gemini Live's and Cascade's, which
  `worker/runtimeLocalConfiguration.ts` alone imports.

  `scripts/runtime-core-lint.test.ts` lints fixture modules with the real policy to show which
  imports pass and which fail, and what the fence refuses in the core and allows outside it, then
  lints each module an application vendors again, mirrored under `vendor/voiceflare/`, where it
  must report exactly the same. `scripts/runtime-core-edge-imports.test.ts` runs
  `runtime-core/edge-imports` in oxlint's own rule tester, in process, on files named by a path
  relative to the folder linted, as a runner may name them, where the rule holds as it does on an
  absolute path. `scripts/vendoring-lock.test.ts` checks the
  [vendoring lock](vendoring.md): what it selects, and its verifier on a mirrored folder;

- `no-unused-vars` as an error;
- the test rules. Test code is the same as above: test and spec files, `*.testing.*` helpers,
  `testing/` folders, the test folders and the stack harness's own modules.
  - oxlint's Vitest plugin, on test files (`*.test.ts`, `*.test.tsx`): no focused or skipped
    test, no test whose body shows no assertion (`expect` or `assert`), no async assertion left
    unawaited, no commented-out or conditionally declared test, no repeated title, valid titles,
    none of which cites an identifier of the retired EventPulse target design (`valid-title`'s
    `mustNotMatch`, `/(?:^|·\s*)[DRXE]\d+\s*·/`; Cloudflare's `D1` and `R2`, the pass stages `S1`
    to `S5` and `Invariant 4` do not match it), valid `describe` callbacks, `expect.poll` awaited,
    and no `node:test`. Four of its default rules are off. Two are about conditional assertions
    and assertions outside a test: the plugin does not see a test written as an Effect, such as
    `@effect/vitest`'s `it.effect` or the stack's `test(…, Effect.gen(…))`, as a test, so it
    misreads both, and landmines' `no-conditional-expect` checks conditional assertions instead. The other two,
    `require-mock-type-parameters` and `require-to-throw-message`, are about style rather than
    false confidence.
  - [landmines](https://github.com/interfere-inc/landmines) (`@interfere/landmines`):
    `no-test-doubles` (module mocks, `vi.fn` implementations, stubbed globals, patched prototypes,
    fake responses) and `no-fixed-sleep` (a fixed real-time wait in a test or a hook, and
    Playwright's timed waits) everywhere, and `no-conditional-expect` (an assertion behind a
    branch, a fake's included) in every test. Unit tests, which are the test files other than
    the platform tests (`*.platform.test.ts`), the stack's harness tests and `tests/`, also get
    `no-unsignaled-poll` (polling a spy or a request recorder, or looping to a clock deadline) and
    `no-flake-masking` (retries and raised timeouts), and so does their configuration,
    `vite.config.ts`. The platform, harness and browser tests wait on real processes, so they may
    poll and take longer.
  - its own rules (`tools/oxlint/test-policy/`): no code inlined in esbuild's `stdin.contents`,
    which no checker reads (a platform test bundles a typed Worker module of its own,
    `*.worker.testing.ts`, which the checks read and Knip follows), and no module-relative file
    URL's `pathname` used as a path (use `fileURLToPath`), both everywhere; in test code, no
    hand-made object cast to a Durable Object's state or a D1 binding (`as DurableObjectState`,
    `as D1Database` and the like), and no negative assertion that a missing value also passes
    (`.not.toEqual([])`, `.not.toHaveLength(0)`, `expect(run?.phase).not.toBe("live")`,
    `expect(run?.phase !== "live")`); and no retried test in the test code and configurations
    that `no-flake-masking` does not cover, so that no test anywhere is retried;
  - a quarantine of two imports in test code (`no-restricted-imports`): `node:assert`, since
    tests assert with Vitest's `expect`, and Runtime's former HTTP routes
    (`worker/runtime/testing/runtimeRoutes.ts`) with the test bindings that spoke them
    (`localRuntime.ts`, `labRuntimeBinding.ts` and `runtimeWorkerBinding.ts` in the same folder).
    The routes and their bindings are retired and deleted
    ([#50](https://github.com/meaningfool/voiceflare/issues/50)). Both bans stay, with no module
    frozen for either: tests reach Runtime through its typed RPC methods, and the last modules that
    imported `node:assert` assert with `expect` since
    [#142](https://github.com/meaningfool/voiceflare/issues/142).
  - a fence around the property-based oracle (`no-restricted-imports`): its test code
    (`worker/runtime-core/run/histories*` and the `histories/` folder there) imports nothing from
    `executions/` but the execution contract (`executions/contract/`), an execution's raw and
    command messages (`messages.ts`), its performer (`performer.ts`) and test helpers
    (`*.testing.ts`). Its translation, Carry out, state, closing, procedures, handle and drivers
    stay out of reach, so the oracle judges the core by outside witnesses
    ([testing policy](testing-policy.md#the-property-based-oracle)). Its override keeps the
    quarantine above whole.

  `scripts/test-policy-lint.test.ts` lints fixture modules with the real policy to show what each
  of these rules reports, and that a ratchet burned to 0 leaves its former file no allowance.

Code that broke a rule when the rule became an error is frozen, untouched, until its triage
([#38](https://github.com/meaningfool/voiceflare/issues/38)), each file at its exact count, so
that the debt can only shrink:

- landmines' rules take the count in their `allow` setting, by file. The rule fails when the file
  breaks it more often than its count, and also when it breaks it less often: then the count is
  lowered, and the entry removed at 0. None is left: the last, of `no-conditional-expect` and
  `no-unsignaled-poll`, burned to 0 in [#49](https://github.com/meaningfool/voiceflare/issues/49)
  and [#51](https://github.com/meaningfool/voiceflare/issues/51), and a new one needs the
  maintainer's review;
- every other rule is turned off, or relaxed, in an override that names the frozen file alone.
  `scripts/lint-freezes.test.ts` lists each frozen file with its count, and counts its hits with
  the rule set as the policy sets it everywhere else. It fails when a file breaks the rule more or
  less often than its count, when a frozen file has no override of its own, and when the rule is
  set any other way than as an error outside the frozen files. None is left: the last of
  `no-weak-negative-assertion` burned to 0 in
  [#52](https://github.com/meaningfool/voiceflare/issues/52), and the last of `no-unused-vars`, in
  `worker/lab/labDeliveries.ts`, in [#53](https://github.com/meaningfool/voiceflare/issues/53);
- a quarantined import would be allowed in an override that lifts its ban for the frozen modules
  alone, and `scripts/lint-freezes.test.ts` would hold each of them to its number of quarantined
  imports in the same way. None is left: the 18 test modules of `worker/runtime-core/` that kept
  `node:assert` were converted to `expect` in
  [#142](https://github.com/meaningfool/voiceflare/issues/142), and their override removed. No
  override lifts either ban, and one that bans more for some test code, as the oracle's fence
  does, keeps both bans whole.

`scripts/lint-freezes.test.ts` also checks that every file an `allow` setting names exists.

`pnpm install` sets up a git pre-commit hook (husky and lint-staged) that formats and lints the
staged files. Do not bypass it.

## Lab smoke test

`pnpm test:lab-smoke` runs the Lab in Chromium with Playwright: the full browser, as the live voice
suite's testkit runs it, rather than Playwright's headless shell, so that the page loads as in a
browser, its favicon request included, with its fake microphone granted. It builds the Lab page,
starts Runtime and the Lab on a stage of their own as `pnpm dev` runs them, with no provider key,
Gemini Live on its stand-in at Google's edge, with the placeholder for `GEMINI_API_KEY` its stage
binds (`stack/environment.ts`), and Realtime and Cascade on their providers, which the missing keys
keep from starting, and checks that:

- the Lab page boots and reads Runtime's catalog through the Lab;
- the catalog lists Provider-led · Realtime, as `(missing OPENAI_API_KEY)` and still selectable,
  Provider-led · Cascade, as
  `(missing SONIOX_API_KEY or GRADIUM_API_KEY; CEREBRAS_API_KEY or OPENAI_API_KEY)`, one key for
  each part, and still selectable, Ordered steps · Cascade, named with the keys its parts lack,
  its decision model's among them, which the test does not spell out, so that a decision model's
  provider added later changes no test, and still selectable,
  and Provider-led · Gemini Live, which the page selects;
- Provider-led · Realtime, selected, shows its settings from Runtime's catalog, at the values it
  recommends, every reasoning effort its models take, `none` included, and the languages its
  provider supports, names the key its model lacks, and keeps Start disabled;
- Provider-led · Cascade, selected, shows its three parts' settings from Runtime's catalog, at the
  values each recommends: Soniox's speech-to-text model and turn detection, Cerebras's reasoning
  efforts and Soniox's voices, the recommended voice first and the others grouped by initial; the
  languages both Soniox parts support; the key each part lacks; and keeps Start disabled;
- Provider-led · Cascade switches each part to its second provider, still without its keys:
  Gradium's speech-to-text with its delay and Cascade's turn rule, OpenAI's every reasoning effort,
  and Gradium's voices, Everly alone in English and Manon alone in French, the voice switching
  with the language; the languages both Gradium parts support; the key each chosen provider lacks;
  and keeps Start disabled;
- Ordered steps · Cascade, selected, shows a fourth Cascade picker, its decision model's provider,
  Cerebras first, the key each of its four parts lacks, its ordered-step editor filled with Lab's
  starter, its four steps and its farewell, none of the saved prompts' controls, and keeps Start
  disabled; Provider-led · Cascade, selected next, shows its three pickers, its saved prompts and
  its blank farewell, and Ordered steps, selected again, its own farewell still;
- the page shows the provider-led setup form, its instructions editable and filled from the Lab's
  prompt library, its farewell optional and blank;
- Lab serves the page and its built files under `/assets/` only to a loopback `Host` on its port,
  and refuses another host name with 403, as it refuses one for its API;
- Gemini Live's settings panel replaces Realtime's: its model, voice, end-of-speech sensitivity
  and silence duration, from Runtime's catalog, at the values it recommends;
- a whole Gemini Live call over `ws-media-v1` with a voice, a silence duration and a language the
  page changed, which the Start carries with every other setting: the page attaches its media
  through the Lab with the Run's attachment token, offered as a subprotocol, the Run goes live, the opening
  reaches the page as 20 ms frames paced at real time though the stand-in sends it at once, the
  agent's audio plays in the page's playback element, End removes that playback at once, the Run ends, and Lab records it on
  `gemini-4-live` with no output cap;
- the same call from Lab's direct runner, `/?mode=direct` (`src/apps/lab/directRunner.ts`), which
  starts a `ws-media-v1` Run from a raw JSON Start, with no form editor, through Lab's own
  `ws-media-v1` client, and which the voice suite's helper `prepareDirectRun` (`tests/voice/lab.ts`)
  drives: the Start carries its input as it was built and no saved prompt's provenance, the Run
  goes live with its Conversation state shown, the opening plays paced at real time, End silences
  the page at once, and Lab stores Runtime's terminal result, completed on the participant's Stop;
- the page reports no error: no uncaught exception, no console error, no response with an error
  status and no failed request (`tests/pageErrors.ts`). A request the page cancels itself, such as
  an event stream it closes, is no error.

It starts no Realtime or Cascade Run: the stack tests run each end to end on its stand-in, and the
live voice suite on their providers. It reaches no provider and no Cloudflare account. Install the browser once with
`pnpm exec playwright install chromium`. Arguments go to Playwright, such as `--trace off`.

## Deep oracle

`pnpm test:oracle:deep` (`scripts/oracle-deep.ts`) runs the property-based oracle deeper than
`pnpm check` does: 2000 histories per invariant and pairing, five times as many for Ending's
cutoff, on a fresh seed each run, so that every run explores histories the committed seed never
reaches. It needs no key and no network, and takes a few minutes. It prints the seed before
anything runs, and again if it fails. `ORACLE_SEED=<seed>` repeats a seed, and `ORACLE_RUNS`
sets another depth; other arguments go to Vitest:

```bash
ORACLE_SEED=1015963248 pnpm test:oracle:deep
```

Its tests take as long as their depth asks, so it lifts Vitest's per-test timeout, which suits the
committed depth; nothing is retried. A failure it finds is handled as the
[testing policy](testing-policy.md#the-property-based-oracle) says: a failure the oracle or its
fake caused is fixed there; a defect in the runtime core is recorded with its seed and shrunk
counterexample and filed for a dedicated fix.

### When to run the deep oracle

Nothing runs the deep oracle on its own; the agent making a change decides. Run it when the change
can alter how a Run behaves in the runtime core, or what the oracle can see:

- code in `worker/runtime-core/`, other than comments, docs and test titles: the Lifecycle,
  Ending, the pass, the Designs, an execution's state, translation, carry-out or performer, and
  the host's handling of a Run;
- an execution's raw or command messages (`worker/runtime-core/executions/*/messages.ts`);
- the oracle and its fakes: `worker/runtime-core/run/histories*` and the `*.testing.ts` worlds
  and fake providers under `worker/runtime-core/run/`.

Skip it for a change that touches none of these:

- comments, docs and renames that change no behavior;
- the Lab and the browser client;
- the provider connections' wire code outside the core;
- tests outside the oracle.

Run it once on the pull request's final head. Run it again if a later commit touches its scope.
Run it in your own session: it needs no key and takes a few minutes. Start the Deep oracle workflow
on your branch only when your session cannot run it. The pull request says whether it ran, with
its seed and result, or why it was skipped.

## Checks on GitHub

The Checks workflow (`.github/workflows/checks.yml`) runs on every pull request into `main`, drafts
included, with two jobs in parallel on Node 24. Neither gets a secret.

- **pnpm check.** It first rejects tracked personal agent config: the job fails if git tracks a
  `.agents`, `.claude` or `.codex` folder or file in any folder, the top level included, or any
  `*.local.md` file. Then it runs `pnpm check`.
- **Lab smoke test.** It installs Chromium and runs `pnpm test:lab-smoke`.

Every workflow names each action by a full 40-character commit, with its release in a comment
(`# v5.1.0`), so that a moved tag cannot change what runs; a newer release is a change of its own.
`pnpm install --frozen-lockfile` checks every download against the lockfile's `integrity`, the
browser audio testkit's release archive included. The Voice workflow's paid job restores and saves
no pnpm cache, and both its jobs refuse a `sha` that is not a full 40-character commit, the job
that posts included. Before checking a named `sha` out, the paid job fetches the repository's
branches, commits only and with no credential, and refuses a commit none of them contains, such as
a fork's, which GitHub also serves through its pull request's refs. `scripts/github-workflows.test.ts`, in `pnpm check`, holds the workflows to
these rules, and runs the agent config step and the input checks on their own.

The Deep oracle workflow (`.github/workflows/oracle-deep.yml`) runs `pnpm test:oracle:deep` only
when started, on the branch it is started on. Its `seed` input repeats a seed. It gets no secret,
and its log prints the seed first. Start it only as
[When to run the deep oracle](#when-to-run-the-deep-oracle) says:

```bash
gh api -X POST repos/meaningfool/voiceflare/actions/workflows/oracle-deep.yml/dispatches \
  -f ref=<branch>
```

## Time budget

The checks that run on every pull request keep to a time budget, so that what they cost is
decided, not discovered afterwards. Each budget counts the Checks job's whole duration on GitHub's
runner, checkout and install included:

| Job            | Budget    | On GitHub (#93 to #150) |
| -------------- | --------- | ----------------------- |
| pnpm check     | 5 minutes | 123 to 241 s            |
| Lab smoke test | 2 minutes | 46 to 97 s              |

The same code can take twice as long from one run to the next, so no timer checks the budget. It
is a rule each pull request answers to, with these measurements as its reference.

### What `pnpm check` spends

Measured on 2026-12-25, in one 4-CPU cloud session, on `main` at `bef98e9`, with #228 and #229,
and with production's lines kept free of text Runtime did not write
([#230](https://github.com/meaningfool/voiceflare/issues/230)), each stage alone, with the
dependencies installed and nothing for `typecheck` to reuse, the two test stages twice. The times
leave out the checkout and the install, which the budget counts.

| Stage                | `bef98e9`       | With #230       |
| -------------------- | --------------- | --------------- |
| `lint`               | 10.0 s          | 7.3 s           |
| `architecture:check` | 12.2 s          | 9.2 s           |
| `effect:check`       | 1.6 s           | 1.2 s           |
| `knip:check`         | 3.2 s           | 2.6 s           |
| `worker:types:check` | 4.8 s           | 3.7 s           |
| `typecheck`          | 8.4 s           | 6.9 s           |
| `build`              | 1.6 s           | 1.3 s           |
| `test:run`           | 91.4 and 96.7 s | 81.2 and 65.2 s |
| `test:stack`         | 71.8 and 68.6 s | 62.9 and 59.9 s |
| **Total**            | **~206 s**      | **~167 s**      |

The session ran faster when #230 was measured, about a fifth faster at every stage #230 does not
change: see #230's note below for `test:run`, base and head taken in turn. On the same machine the
Lab smoke test took 35.8 and 32.2 s on `bef98e9`, and 28.8 and 31.1 s with #230, its page's build
and its stage included.
Its second Gemini Live call, through Lab's direct runner
([#204](https://github.com/meaningfool/voiceflare/issues/204)), costs about 3 s: in a 4-CPU cloud
session on 2026-12-22, the smoke test took 24.5 s on `248c9d8`, before it, and 28 to 29.4 s with
it. Ordered steps' editor and pickers ([#208](https://github.com/meaningfool/voiceflare/issues/208))
add one test of about 1.2 s, its page held without a call.
Earlier sessions measured `17bdc41` at about 130 s (46 s in `test:run`, 53 s in `test:stack`), and
`ecce9f6`, on 2026-12-16, at about 155 s (55 s and 63 s) on a slower machine: there, `ac3909e`,
before the standalone test planned its stages in one process, took 65 to 75 s in `test:run` over
three runs, and `ecce9f6` 55 to 65 s over four. The earliest, about 240 s on `7a783f6`, came from a
slower session still.

Notes on the largest stages:

- `test:run` includes the property-based oracle at its committed depth. On its own, that file took
  55 to 58 s in a 4-CPU session on 2026-12-24; it runs beside the other files. Each of its tests
  checks one invariant on one pairing, and Ending's cutoff in five parts, since that case, 1500
  histories on every pairing in one test, timed out on GitHub's runner at 5,096 ms on `736909d`
  ([#215](https://github.com/meaningfool/voiceflare/pull/215)): it had come within a few seconds of
  Vitest's 5 s whenever the files beside it loaded the processors. In that session, base `736909d`
  against the split, the cutoff's four tests took 2.2 to 4.0 s in `test:run` over two runs, and its
  slowest part 0.7 and 0.9 s; with the deep oracle running beside `pnpm check`, base timed out at
  5.6 s, its other executions taking 3.7 to 4.2 s, and the slowest part took 1.1 s. The file's
  slowest tests are now those that read every pairing at once: the coverage tests, whose check reads
  every pairing's histories together, so that splitting them would change it, 1.2 to 2.3 s, and
  Realtime's, Gemini Live's and Cascade's own invariants, up to 1.4 s, either up to 2.3 s under that
  load; on GitHub's runner, they took at most 1,548 ms in the run that timed out. Each part
  generates all 1500 histories to check its own, which costs that file about 2 s on its own, 55.2 s
  before and 57.1 s after on average over five rounds each, its tests in the order they are
  declared, and more beside the other files, whose load varies from run to run: 47.5 to 52.4 s
  before and 55.3 to 64.5 s after, over four runs of `test:run` each. `test:run`'s own time depends
  mostly on when its shuffled order starts that file: on the same order, it took 78.8 s before and
  80.3 s after when that file started at about 26 s, 96.8 and 110.0 s at about 50 s, and 108.7 and
  130.7 s at about 60 s, a run in which the file's unchanged tests also took 30% longer. Ordered
  steps' own Cascade pairings
  ([#205](https://github.com/meaningfool/voiceflare/issues/205)) took that file on its own from
  30 s to 43 s in one 4-CPU session, each of their tests a case of its own, the slowest, Ending's
  cutoff, at about 2 s; `test:run` showed no change beyond its noise, base and head run in turn:
  71.0 and 71.8 s against 72.8 and 66.7 s. The stage also holds the restart test of each
  execution on workerd (`worker/runtime-core/host/host.platform.test.ts`), and the standalone
  test's five plans of the stack, in one process (`describeStacks`, `stack/description.ts`): each
  plan in a process of its own cost about 15 CPU-seconds and timed out on GitHub's runner.
- The stack tests are about 40% of the total. The steady files share one stage, started once, and
  run three at once. The restart test, one Cascade case on a stage of its own, which it starts
  twice, takes about 23 s. Ordered steps on Cascade
  ([#206](https://github.com/meaningfool/voiceflare/issues/206)) adds two stack tests, about 10 s
  and 5 s, in a file of their own, which starts once another steady file is done and ends before
  Cascade's: in one 4-CPU session on 2026-12-22, `test:stack` took 60.0 and 67.9 s on the
  integration branch before it, `49fcee9`, and 66.6 and 64.3 s with it; inside Cascade's file, the
  same tests had taken it to 74.1 and 79.0 s. Its decision models' wire test on workerd adds about
  2 s to `test:run`, within that stage's noise (92.4 s before, 71.3 s with it, in the same session),
  and the Lab smoke test, which it does not change, took 34.3 s before and 31.5 s with it. Its case
  of the observation's 2,550 ms, three observations waiting on the fake providers' clock at once,
  takes about 2.6 s more in that file, which runs beside the others: in one 4-CPU session on
  2026-12-22, `test:run` took 58.6 s on `5cbf81d`, before it, and 59.1 and 60.5 s with it.
  TypeSafe's Jev as a third decision model
  ([#207](https://github.com/meaningfool/voiceflare/issues/207)) adds 33 fast tests to `test:run`,
  among them 11 cases of Jev's wire on workerd, whose three cases of the observation's budget wait
  beside the language models' three, so that file's slowest case takes no longer; and it adds no
  stack test, its early stop running the existing one on Jev. In one 4-CPU session on 2026-12-22,
  base `af5827f` against it: `test:run` 71.5 s and 69.5 s, `test:stack` 63.1 s and 65.1 and
  66.1 s, the Lab smoke test 33.6 s and 33.3 s.
  One clock for an observation and the decision model's step-only conversation (2026-12-24, the
  maintainer's decisions on [#132](https://github.com/meaningfool/voiceflare/issues/132)) replace
  the workerd case of the observation's 2,550 ms with one of the policy's time, six observations
  waiting at once, under 3 s as before, and add one stack test of about 5 s, a decision model that
  never answers, which waits out the Run's 3 s. In ordered steps' file, it makes that file end
  about 5 s after Cascade's, where both ended together before, and the restart test starts that
  much later: in one 4-CPU session on 2026-12-24, base `f233e31` against it, over two rounds,
  `test:stack` took 62.9 and 63.6 s before and 69.6 and 69.4 s with it, `test:run` 67.0 and
  73.2 s before and 78.4 and 72.0 s with it, within its noise, and the Lab smoke test, which it
  does not change, 33 and 31.9 s before and 39 and 35.0 s with it.

- The purge of a settled Run's Durable Object
  ([#219](https://github.com/meaningfool/voiceflare/issues/219)) adds 39 tests to `test:run`, net of
  the table renames' it removes. In one 4-CPU session on 2026-12-24, base `1a61e29` against it, the
  host's file on workerd took 15.2 and 15.7 s before and 16.0 and 16.2 s with it, and `test:run`
  77.9 s before and 78.3 s with it, within its noise.
- A Run's envelope, its settled marker and the rolling versions of its stored tables
  ([#222](https://github.com/meaningfool/voiceflare/issues/222)) add 37 tests to `test:run`. In one
  4-CPU session on 2026-12-24, base `058c320` against them, the host's file on workerd took 15.4 and
  15.0 s before and 16.4 and 17.8 s with them, and `test:run` 73.6 s before and 74.2 s with them,
  within its noise.
- Production's telemetry ([#221](https://github.com/meaningfool/voiceflare/issues/221)) adds 24 tests
  to `test:run`. In one 4-CPU session on 2026-12-24, each stage alone, `pnpm check`'s stages took
  about 129 s on `3d28c4b` and 133 s with it: `test:run` 47.4 and 51.2 s before and 53.4 and
  54.8 s with it, `test:stack` 54.1 and 52.4 s before and 54.4 and 52.5 s with it, and every other
  stage within 0.2 s of its time before; the Lab smoke test took 33.0 and 24.0 s before and 25.4
  and 23.9 s with it. In that session, alone, the host's file on workerd took 11.5 and 11.4 s on
  `3d28c4b` and 11.5 and 11.7 s with it, and the host's Node files that hold its other tests 1.0
  and 1.1 s before and 1.7 and 1.5 s with it.
- The purge's races, its retry alarm, a warm object's counts and a fence's TTL
  ([#228](https://github.com/meaningfool/voiceflare/issues/228)) add 23 tests to `test:run`, 5 of
  them on workerd. In one 4-CPU session on 2026-12-25, base `7009a65` against it, the host's file on
  workerd took 16.2 and 15.2 s before and 16.8 and 15.5 s with it, and the host's Node files that
  hold its other tests 3.0 and 2.7 s before and 3.1 and 3.0 s with it; `test:run` took 79.8, 80.0
  and 66.8 s before and 60.3, 63.1 and 78.2 s with it, within its noise, `pnpm check`'s stages one
  by one about 180 s before and 153 s with it, and the Lab smoke test, which it does not change,
  31.4 and 28.9 s before and 32.4 and 30.9 s with it.
- The hardening of a Run's restart ([#229](https://github.com/meaningfool/voiceflare/issues/229))
  adds 17 tests to `test:run`, five of them on workerd. In one 4-CPU session on 2026-12-25, each
  stage alone, `pnpm check`'s stages took about 198 s on `cbe8905` and 212 s with it, the
  difference `test:run`'s shuffled order: 74.7 and 87.0 s before and 96.1 and 92.9 s with it, and,
  on the same seed, `1798186123063`, 82.9 and 86.0 s before and 81.3 and 82.3 s with it; the Lab
  smoke test took 38.6 and 36.0 s before and 36.0 and 35.4 s with it. In that session, alone and in
  turn, the host's file on workerd took 21.6 and 21.5 s on `cbe8905` and 22.4 and 23.1 s with it:
  its new case of a delivery that fails with a defect moves the alarm four times. `test:stack` and the Lab smoke test, which it does not change, stayed within their noise.
  Before #228 merged, in another 4-CPU session on 2026-12-25, `pnpm check`'s stages took about
  183 s on `7009a65` and 179 s with it, the host's file on workerd 18.9 and 17.1 s before and 18.8
  and 20.3 s with it, and the Lab smoke test 32.0 and 29.1 s before and 33.6 and 32.6 s with it.
- Production's lines kept free of text Runtime did not write, their severity and flushes, and a
  long call's lines within a quarter of the 256 KB a request may log
  ([#230](https://github.com/meaningfool/voiceflare/issues/230)) add 41 tests to `test:run`, six of
  them on workerd, among them three long calls, whose times are in the table above. In that
  session, base and head taken in turn, `test:run` took 80.2 and 79.1 s on `bef98e9` and 78.6 and
  71.7 s with it, and the host's file on workerd alone 18.1 and 17.6 s before and 22.7 and 22.5 s
  with it: Realtime's and Gemini Live's 120 turns take about 1 s each, and ordered steps' 30 judged
  turns on Cascade about 4 s, each waiting on its stand-in's simulated providers once its question
  played. On GitHub's runner, 120 judged turns there had taken that file from about 13 to 19 s to
  55 s, past the oracle's file, and `test:run` from 57 to 84 s to 90 s; with 30, over two runs, the
  file took 28 and 36 s, beside the oracle's 42 and 36 s, `test:run` 100 and 80 s, and the
  `pnpm check` job 239 and 194 s, within its budget.

### The rules

- **State the cost.** A pull request that adds a check, or makes one measurably slower, states
  its cost in its description:
  - the stage;
  - its time before and after, measured on the same machine;
  - the job's total against its budget.

  It updates the table above.

- **Over budget is a decision.** A change that would take a job over its budget either pays the
  time back in the same pull request, by speeding up a check or removing a duplicate, or asks the
  maintainer to raise the budget. An agent never raises a budget itself.
- **Timeouts are ceilings, not budgets.**
  - Each job's `timeout-minutes` sits well above its budget: 8 minutes for pnpm check, 6 for the
    Lab smoke test, and 10 for the deep oracle.
  - A ceiling catches a check that hangs or explodes, not slow growth; the budget is for that.
  - Raising a ceiling needs the maintainer, as raising a budget does.
- **On-demand checks are outside the budget.** The deep oracle and the live voice suite run on
  demand, not on every pull request. The deep oracle takes 1.5 to 3.5 minutes on GitHub.

## Live voice suite

`pnpm test:voice` runs real conversations through the Lab page and Runtime, in the Chromium of
[@meaningfool/browser-audio-testkit](https://github.com/meaningfool/browser-audio-testkit),
which plays recorded answers into the page's microphone and measures what the page sends and
plays. **It is paid**: every test is a provider call on the key's account.

It runs on the executions `VOICE_EXECUTION` selects, from the suite's execution registry
(`tests/voice/scenarios.ts`): `realtime`, Provider-led · Realtime on OpenAI Realtime, the default
when `VOICE_EXECUTION` is unset or empty; `gemini-live`, Provider-led · Gemini Live on
`models/gemini-4-live`; `cascade`, Provider-led · Cascade on Soniox, Cerebras and Soniox, at the
settings its catalog entry recommends, and Ordered steps · Cascade on the same providers with
Cerebras's decision model; or `all`, the three. Any other name fails before anything starts. Every
shared scenario runs on each selected execution, ordered steps' on Cascade alone, and the run binds
only the provider keys the selected executions name.

Cascade stays on Soniox, Cerebras and Soniox by default, deciding on Cerebras, so that paid runs
do not multiply across its providers' combinations. For a manual spot-check, `CASCADE_STT`
(`soniox` or `gradium`), `CASCADE_LLM` (`cerebras` or `openai`), `CASCADE_DECISION_MODEL`
(`cerebras`, `openai` or `typesafe`) and `CASCADE_TTS` (`soniox` or `gradium`) each choose another
provider for its part, which the page's Cascade panel then chooses, or ordered steps' direct Start
names, at the settings it recommends, `CASCADE_REASONING_EFFORT` another reasoning effort for the
model, one the provider takes, and, with TypeSafe's Jev deciding, `CASCADE_DECISION_THRESHOLD`
another threshold for it, from 0 to 1, in place of its recommended 0.5; any other provider's name,
a threshold that is no number from 0 to 1, or one for another decision model fails before anything
starts. The report names the providers Cascade ran on, its decision model's included, such as
`cascade` (gradium/openai/gradium, decision model cerebras):

```bash
CASCADE_STT=gradium CASCADE_LLM=openai CASCADE_TTS=gradium VOICE_EXECUTION=cascade pnpm test:voice
CASCADE_LLM=cerebras CASCADE_DECISION_MODEL=openai VOICE_EXECUTION=cascade pnpm test:voice
CASCADE_DECISION_MODEL=typesafe CASCADE_DECISION_THRESHOLD=0.6 VOICE_EXECUTION=cascade pnpm test:voice
```

`realtime` needs `OPENAI_API_KEY`, `gemini-live` needs `GEMINI_API_KEY`, on Google AI Studio's
paid tier, and `cascade` the keys of its chosen providers, its decision model's included,
`SONIOX_API_KEY` and `CEREBRAS_API_KEY` by default, `GRADIUM_API_KEY` for Gradium,
`OPENAI_API_KEY` for OpenAI and `TYPESAFE_API_KEY` for TypeSafe's Jev, which a default run does not
need, each from the environment or else from `.dev.vars`; Realtime also needs outbound UDP for
WebRTC. Only the stack gets the keys; Playwright and the browser run without them.

Where a run happens depends on the execution's transport. An execution over `ws-media-v1`,
`gemini-live` and `cascade`, carries its audio over WebSockets, so it runs in the session itself, a
Claude Code cloud container included, with its keys in the session's environment:
`VOICE_EXECUTION=gemini-live pnpm test:voice` or `VOICE_EXECUTION=cascade pnpm test:voice`, still
paid and only with the maintainer's approval.
It never goes through GitHub Actions. Realtime alone cannot run in a cloud session without outbound
UDP: it goes through the [Voice workflow](#the-voice-workflow).

The runner builds the Lab page and runs the stack twice, one stage after the other: an ordinary
Runtime for the normal finish, which needs the model's `finish`, and for ordered steps, whose
replies no Gate needs to keep from a tool, then a Runtime built with the voice Gate's no-tools
option, so that no model decision ends the other scenarios. Six scenarios cover four behaviors, on
each selected execution, and two more a fifth, on Cascade alone:

1. Normal finish after one answer, with a farewell, which is spoken word for word.
2. The participant presses End:
   - in the middle of a long answer: the microphone goes off with the click, no agent audio plays
     after it, and the words said before End are kept;
   - while the agent reads a half-minute passage
     ([#65](https://github.com/meaningfool/voiceflare/issues/65)): the agent's audio was playing
     right before the click, the page plays none of it after the click returns and removes its
     playback, and the Run settles as the participant's Stop. The transcript of the passage is not
     judged: OpenAI streams a reply's text faster than the page plays it, so the transcript can
     hold words, up to the whole passage, that never played before End.
3. A one-minute time limit is reached while the agent reads a long passage: its words finish, then
   the farewell plays.
4. The participant answers over the agent. With interruption `allowed`, the answer cuts the agent
   and counts. With `not_allowed`, the test makes the microphone leak past the page's switch-off:
   the answer reaches the call and counts as no turn. On Realtime, OpenAI hears it and the
   transcript keeps its words marked ignored; if OpenAI cleared or truncated the agent's audio on
   hearing it, as Realtime WebRTC does even with `interrupt_response` off, the transcript marks the
   agent's reply cut; if it did not, the reply plays through, not cut
   ([#10](https://github.com/meaningfool/voiceflare/issues/10)). On Gemini Live, Gemini's
   `NO_INTERRUPTION` discards speech over its own reply, and Cascade closes its speech-to-text
   while its reply is in flight: on either, Runtime cuts nothing, the reply plays through, not cut,
   and the answer counts as no turn.

5. Ordered steps on Cascade, started from a raw JSON Start through Lab's direct runner
   (`prepareDirectRun`), with interruption not allowed, each step's instructions asking for one
   sentence word for word (`tests/voice/prompts.ts`). Neither scenario runs on Realtime or Gemini
   Live, nor counts in their report:
   - Ordered steps move on step by step, with no leaked words: the agent asks about the talks, a
     step the decision model judges for up to two turns, then about the venue, whose one turn
     finishes the conversation with the farewell; the participant answers each prompt with the
     normal answer. Each step's outputs say its sentence and no word only the other's says, the
     steps come in order, the decision model decided at least one turn and a step moved on,
     the last step finished the conversation, no reply was offered a tool, and Runtime's result
     counts the decision model's tokens on the provider chosen, its usage complete: its input
     tokens always, and its output tokens too except on TypeSafe's Jev, whose output tokens
     TypeSafe does not bill and may account as none.
   - Ordered steps stop early when the participant asks: asked about their day, in a step with no
     turn limit, the participant asks to stop (`early-stop`), the decision model answers that they
     want to, and the conversation finishes with the farewell before its next step speaks.

   Both check each turn's decision as Runtime logged it (`conversation.decision`), read strictly
   against its closed record, which has no place for a word, and, with TypeSafe's Jev deciding,
   that every value an observation decided on was logged with its probability of true. Both stop
   answering as soon as the
   page shows the closing, the end or the Run's failure, and then read the Run's record even when
   it failed, so that a Run Runtime failed mid-step is judged on what Runtime recorded rather than
   timing out while it waits for the agent.

On Gemini Live, Stop in the middle of a long answer never waits for Gemini to commit the turn: its
check is the microphone off with the click, no agent audio after it, and a truthful final input,
the transcript holding no more than was said and naming the words since the last committed turn
pending. On Cascade, Stop settles the answer with its speech-to-text, Soniox's `finalize` or
Gradium's `flush`, during the Run's ending, before the release closes the stream, so its check is
the same as Realtime's.

No scenario judges when the provider ends the participant's turn: under `provider-led-input/v1`
the provider decides it, from its own turn-detection settings, whose recommended values are a
starting point.

The suite leaves the rest to cheaper layers
([#97](https://github.com/meaningfool/voiceflare/issues/97)): closings without a farewell, at the
agent's finish or at the time limit, to the property-based oracle
(`worker/runtime-core/run/histories.test.ts`), and the page's microphone switch-off under
`not_allowed` to the unit and keyless tests.

Every Run must also settle cleanly: the Lab stores it as ended for the expected reason, Runtime's
result is completed with a complete transcript, and Runtime's completion carries no warning. When
a Run does not, its finding names each failure Runtime heard while it was live
(`runtime.live_degraded`), such as `observation_timeout` when a decision model did not answer
within the Run's 3 s wait for it. As in
the Lab smoke test, the page must report no error during a test, even when its Run still ends;
each error goes into the test's finding and its evidence with its source: the location of a
console error, and the method, URL and status of a response or failed request. The
agent's instructions are the suite's own (`tests/voice/prompts.ts`); the recorded answers
(`tests/voice/audio/`) are synthetic speech: macOS `say`'s Samantha for the normal and the long
answer, and Soniox's text-to-speech (`tts-rt-v2`, its voice Grace) for the participant's request to
stop the interview early (`early-stop`), each with its provenance in `manifest.json`.
`tests/voice/clips.test.ts`, in `pnpm check`, reads each WAV and checks its format, its duration
and its segments against the manifest. Besides Lab's form (`prepareRun`), a scenario can start any
Conversation over `ws-media-v1` from a raw JSON Start through Lab's direct runner
(`prepareDirectRun`), as the Lab smoke test does and ordered steps' scenarios do, with the settings
Lab's catalog recommends for the providers the run chose (`orderedStepsStart`).

Arguments go to Playwright, as in `pnpm test:voice --grep @stop-mid-speech`; each test is also
tagged with its execution, such as `@realtime`. The run writes `test-results/voice/report.md`,
each selected execution's scenarios with their result and finding, and keeps each test's
`evidence.json` and the page's recorded audio. It removes the keys from every text file it writes.
`pnpm check` and the Checks workflow run the suite's judgments, its execution selector and its
report without a key, never the suite itself.

### The Voice workflow

The Voice workflow is for `realtime` only, the one execution a cloud session cannot run. Every
execution over `ws-media-v1` runs in the session instead, as above: do not run one through the
workflow, and do not wire its keys into it.

The Voice workflow (`.github/workflows/voice.yml`) runs `pnpm test:voice` with the repository's
`OPENAI_API_KEY`. It has no `pull_request` trigger, so a pull request can neither start a paid run
nor read the key. It starts only on demand (`workflow_dispatch`), on a reviewed branch or naming a
reviewed commit: from the repository's Actions tab, or through GitHub's REST API. An agent, a
Claude Code cloud session included, starts it itself that way once the maintainer approved the run,
rather than handing it back to the maintainer:

```bash
gh api -X POST repos/meaningfool/voiceflare/actions/workflows/voice.yml/dispatches \
  -f ref=main -f 'inputs[sha]=<commit>' -f 'inputs[pr]=<pull request>' \
  -f 'inputs[execution]=realtime'
```

The dispatch answers with no run id: the run is the newest one that
`gh api 'repos/meaningfool/voiceflare/actions/workflows/voice.yml/runs?per_page=1'` lists just
after it, and with `pr` its report arrives as a comment on that pull request. Its inputs:

- `sha`: the full 40-character SHA of the reviewed commit to test; empty tests the branch the run
  starts on.
- `pr`: a pull request number; the run posts its result, commit, execution, run link and report
  table on that pull request.
- `execution`: the execution whose scenarios run, passed to the suite as `VOICE_EXECUTION`. Its
  only choice is `realtime`: the workflow offers no execution over `ws-media-v1` and binds no key
  but OpenAI's.
- `known_gaps`: also run the known gaps' tests (off by default).

The workflow file is read from the branch the run starts on, while `sha` only picks the commit it
checks out.

Only the suite's step sees the keys. The job that posts on the pull request checks nothing out,
never sees a key, and refuses to post anything key-shaped, OpenAI's or Google's. The suite's own
report and evidence also redact Soniox's, Cerebras's, Gradium's and TypeSafe's keys, by value and
by shape (`tests/voice/report.ts`). Runs go one at a time. Each keeps its
evidence as the `voice-evidence` artifact for 14 days.

Run it on `realtime` for a change that can affect a Realtime call, such as Runtime's behavior or
the Lab page's audio or its Realtime client, once the change is reviewed, and only with the
maintainer's approval.

### Known gaps

A known gap's test, tagged `@known-gap`, fails until its issue is fixed, so the default run leaves
it out and the report lists it apart, outside its count. `VOICE_KNOWN_GAPS=1` adds it to the run,
and so does the workflow's `known_gaps` input. To run the known gaps alone:
`VOICE_KNOWN_GAPS=1 pnpm test:voice --grep @known-gap`.

There is none today. The last one,
[#10](https://github.com/meaningfool/voiceflare/issues/10)'s leaked-speech test, "4. Interruption
not allowed ignores leaked speech", is in the default run since #10's fix, so the default run has
every scenario: the six every execution shares and, on Cascade, ordered steps' two.
