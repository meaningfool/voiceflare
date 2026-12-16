// `pnpm test:oracle:deep`: the property-based oracle (worker/runtime-core/run/histories.test.ts)
// run deep, outside `pnpm check`: 2000 histories per invariant and pairing, five times as many
// for Ending's cutoff, on a fresh seed each run, so that every run explores histories the
// committed seed never reaches. It needs no key and no network. `ORACLE_RUNS` sets another depth,
// and `ORACLE_SEED` repeats a seed. It prints the seed before anything runs, so a failure
// reproduces: `ORACLE_SEED=<seed> pnpm test:oracle:deep`.
//
// Its tests take as long as their depth asks, so the run lifts Vitest's per-test timeout, which
// suits the committed depth; nothing is retried. Arguments go to Vitest.
import { spawnSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { fileURLToPath } from "node:url";
import { bin } from "./dev/processes.ts";

const root = fileURLToPath(new URL("../", import.meta.url));

const runs = process.env["ORACLE_RUNS"] ?? "2000";
const seed = process.env["ORACLE_SEED"] ?? String(randomInt(1, 2 ** 31));

console.log(`Deep oracle: ${runs} runs per invariant and pairing, seed ${seed}.`);
console.log(`Repeat it with: ORACLE_RUNS=${runs} ORACLE_SEED=${seed} pnpm test:oracle:deep`);

const vitest = spawnSync(
  bin(root, "vitest"),
  ["run", "worker/runtime-core/run/histories.test.ts", "--testTimeout=0", ...process.argv.slice(2)],
  {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, ORACLE_RUNS: runs, ORACLE_SEED: seed },
  },
);

if (vitest.status !== 0)
  console.log(`The deep oracle failed on seed ${seed}: ORACLE_SEED=${seed} repeats it.`);

process.exit(vitest.status ?? 1);
