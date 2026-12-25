# Vendoring

How an application, EventPulse first, mirrors voiceflare's Runtime into its own repository,
read-only, and how its CI checks that the mirror stays as voiceflare made it. The direction behind
it is in the [operating model note](../plans/operating-model-and-evals-direction.md) (Level 2):
a read-only vendored folder, pinned by `voiceflare.lock.json`, with a CI check that fails on any
local edit. There is no npm package, no command-line binary and no toolchain of its own: the
folder shares the application's Node, TypeScript and Effect.

## What is vendored

`vendoredPaths` in `scripts/vendoring-lock.ts` lists it, from the root of a voiceflare checkout:

- Runtime's production modules: the core (`worker/runtime-core/`), the media session
  (`worker/media/`), the providers' clients (`worker/providers/`), Runtime's own modules
  (`worker/runtime/`), the shared contracts (`worker/shared/`), and the standalone host,
  controller and Worker modules (`worker/runtime.ts`, `worker/runtimeHost.ts`,
  `worker/runtimeWorker.ts`, `worker/runtimeController.ts`, `worker/runtimeRunMethods.ts`,
  `worker/runtimeApplicationDelivery.ts`, `worker/runtimeHostDelivery.ts`);
- the public browser client (`src/browser/`);
- the core's lint plugin (`tools/oxlint/runtime-core/`).

No test code is vendored: no test or spec file, `*.testing.*` helper, `*.typecheck.ts` contract,
`testing/` folder or test folder (`test/`, `tests/`), nor the Node stand-in for `cloudflare:workers` that only tests use
(`worker/runtime/cloudflareWorkersTestShim.ts`). Neither are Lab (`worker/lab/`, `src/apps/lab/`),
the stack, the tests, the documentation, or Runtime's local entry and configuration
(`worker/runtime.dev.ts`, `worker/runtimeLocalConfiguration.ts`), which select the test
stand-ins. `scripts/vendoring-lock.test.ts` holds the vendored Worker modules to exactly the
modules Runtime's production project (`worker/tsconfig.runtime.json`) includes, its generated
Worker types and compile contract aside, and every relative import of a vendored file to a
vendored file.

## The mirror

The application copies the lock's files, at the same paths, into a folder of its own, such as
`vendor/voiceflare/`, with the lock at its root. Its own wiring stays outside that folder: the
entry file that builds its Runtime with `runtimeEntry` and `runtimeWorkerProps`
(`worker/runtimeHost.ts`), its stack and its Worker. So do the Workers runtime's types the
folder's code compiles against: voiceflare generates its own (`worker/generated/runtime.d.ts`,
`pnpm worker:types:generate`), which are not vendored, and the application generates its own. Nothing inside the folder is edited: a fix
lands in voiceflare first, then the folder is mirrored again from voiceflare with a new lock.

The application's lint policy carries the runtime core's overrides from voiceflare's
`.oxlintrc.json`, with the `runtime-core` plugin loaded from the mirror
(`./vendor/voiceflare/tools/oxlint/runtime-core/index.ts`). Their globs match the core and
Runtime's entry files under any folder (`**/worker/runtime-core/**`), and their rules match
relative imports, so the fence and the import rules hold in the mirror as they do here
([verification](verification.md#pnpm-check)).

## Upgrading a deployed Runtime

A Run in progress when the application deploys another Runtime ends, as any restart ends one
([invariant 4](../invariants.md)). Its result still goes out, with its transcript, as long as the new
Runtime reads the rows the old one stored. Each stored table has a version of its own
(`worker/runtime-core/host/storedState.ts`), and a release reads the version it writes and the one
right before it, nothing older and nothing newer. So:

- deploy every release that moves a table's version, one at a time, each once the Runs started two
  releases before have ended;
- go back to an earlier release only once the Runs of the later one have ended, when that one moved a
  table's version.

A Run whose rows the new Runtime does not read ends as `runtime_failed`
([invariant 5](../invariants.md)), the settings its Start stored for its execution included. Its
application is still told so, by one result with no transcript, `lost` or `failed_to_start`, sent
again until its delivery settles: whom to tell is in a row whose version never moves. A Run whose
result had already been delivered is told of no more, and its provider call is not hung up again.

A Run counts as ended for these rules once its result's delivery settled, not once the Run ended:
its result is retried, from the rows it stored, for up to 30 s after it froze (`deliveryLimitMs` in
`worker/runtime-core/lifecycle/lifecycle.ts`). So, before a deploy that the Runs of the release two
before would not survive, or before going back a release:

- let the delivery retries drain: wait until 30 s have passed since the last of those Runs ended.
  A Run still retrying when its object wakes on a release that does not read its rows sends that
  `lost` result in place of the one it was retrying;
- have the application keep the first result it stored for a run id: it answers a later result
  for the same run id that holds anything else as a conflict, as Lab's receiver does with
  `terminal_result_conflict` (`worker/lab/labDeliveries.ts`), and Runtime records it as blocked and
  sends it no more. A result the application stored, but whose answer never reached Runtime, is
  retried, and after such a deploy that retry can be the `lost` one: the first result wins.

## `voiceflare.lock.json`

```json
{
  "format": "voiceflare-lock/1",
  "commit": "<the voiceflare commit, 40 hexadecimal characters>",
  "paths": ["src/browser/", "tools/oxlint/runtime-core/", "worker/media/", "…"],
  "treeHash": "<64 hexadecimal characters>",
  "files": {
    "src/browser/browserClock.ts": "<the SHA-256 of its bytes>",
    "…": "…"
  }
}
```

- `commit` is the voiceflare commit the files come from, and `paths` the vendored paths at that
  commit, a folder ending in `/`.
- `files` maps each vendored file, by its `/`-separated path from the folder's root, to the
  SHA-256 of its exact bytes, sorted by path.
- `treeHash` is the SHA-256 of one line per file, sorted by path: its SHA-256, two spaces, its
  path and a newline. It is what `sha256sum` prints, sorted, hashed once more, so a shell can
  check it:

  ```bash
  cd vendor/voiceflare
  find . -type f ! -name voiceflare.lock.json | sed 's|^\./||' | LC_ALL=C sort \
    | xargs sha256sum | sha256sum
  ```

The same checkout always gives the same lock, written as two-space JSON ending in a newline.

## Generating a lock

From a voiceflare checkout:

```bash
pnpm vendor:lock --out ../app/vendor/voiceflare/voiceflare.lock.json
```

That is `node scripts/vendoring-lock.ts generate`. It reads the commit with git and refuses a
checkout whose vendored files differ from it, changed or untracked. `--source <checkout>` names
another checkout than the current folder, `--commit <sha>` names the commit instead of reading it,
and without `--out` the lock goes to standard output.

## Verifying a vendored folder

The application's CI runs, on every change:

```bash
node scripts/vendoring-lock.ts verify vendor/voiceflare
```

It passes when the folder holds exactly the lock's files, byte for byte, apart from the lock
itself, and the lock's files give its tree hash. Otherwise it exits with 1 and lists each file
`edited`, `added` or `removed`; a test file added to the folder fails it too, and so do a lock
that does not read and a symbolic link in the folder. `--lock <file>` reads a lock kept outside
the folder. A command line it does not take exits with 2. The script needs Node 24 and the `effect` package, which
the folder's code needs anyway: the application runs it from a voiceflare checkout at the lock's
commit, or keeps a copy of this one file in its own tooling, outside the locked folder.
