// Lab's D1 database, declared once for the stack (alchemy.run.ts) and for Lab's Effect Worker, which
// yields it as a binding (worker/lab.ts): a resource yielded twice is the same resource.
import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import { fileURLToPath } from "node:url";
import { inPlan } from "./inPlan.ts";
import { physicalName } from "./stages.ts";

/**
 * Lab's migrations folder. Only the plan reads it; a started Worker evaluates its bindings'
 * declarations too, where the bundle's module URL names no checkout.
 */
const labMigrations = () =>
  inPlan
    ? { migrations: fileURLToPath(new URL("../worker/migrations", import.meta.url).href) }
    : {};

/** Lab's database on the stage, which Lab's Worker yields (worker/lab.ts). */
export const LabDb = Effect.flatMap(Alchemy.Stage, (stage) =>
  Cloudflare.D1.Database("LabDb", { name: physicalName(stage, "lab"), ...labMigrations() }),
);
