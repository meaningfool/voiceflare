// Lab's Worker and its startup-deadline object as Alchemy's classes (#1328): what the stack
// declares on a local stage, what Runtime's local entry binds, and what Lab's entry makes
// (`worker/lab.ts`). This module holds no Lab code, so Runtime and the stack's own project read the
// classes alone.
//
// The startup-deadline object keeps its namespace: the logical id `LAB_STARTUP_DEADLINE` and the
// class name `LabStartupDeadline` stay.
import * as Cloudflare from "@alchemy.run/cloudflare";
import type * as Alchemy from "alchemy";
import * as Data from "effect/Data";
import type * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import type { LabMethods } from "./shared/contracts/lab.ts";

/** A Run's startup deadline is already armed with another Run or another expiry. */
export class StartupDeadlineMismatch extends Data.TaggedError("StartupDeadlineMismatch") {}

/** The startup-deadline object's methods, which Lab's Worker calls for one Run. */
export type LabStartupDeadlineMethods = {
  /**
   * Arms the Run's startup deadline, at its absolute expiry. Arming it again with the same Run
   * and expiry changes nothing; arming it with another refuses, so a deadline is never renewed.
   */
  arm: (runId: string, expiresAt: number) => Effect.Effect<void, StartupDeadlineMismatch>;
  /** Settles the Run's start now, as far as it can, rather than at its next scheduled time. */
  wake: (runId: string) => Effect.Effect<void, StartupDeadlineMismatch>;
  /** The object's own alarm, after Alchemy's due callbacks: it picks up the earlier code's work. */
  alarm: () => Effect.Effect<void>;
};

/**
 * Lab's startup deadline, one instance per Lab Run, addressed by run id: it decides a start that
 * did not become live in time, and stops a failed start's Run, on Alchemy's durable callbacks
 * (`worker/lab/labStartupDeadline.ts`).
 */
export class LabStartupDeadline extends Cloudflare.DurableObject<
  LabStartupDeadline,
  LabStartupDeadlineMethods
>()("LAB_STARTUP_DEADLINE", { className: "LabStartupDeadline" }) {}

/**
 * Lab, as a local stage of the stack declares it and Runtime's entry binds it: it serves `/_api`
 * and its page, and receives Runtime's deliveries for its Runs over RPC
 * (worker/shared/contracts/lab.ts).
 */
export class Lab extends Cloudflare.Worker<Lab, LabMethods>()("Lab") {}

/** The Layer Lab's entry makes: Lab's Worker, which the stack provides on a local stage. */
export type LabLayer = Layer.Layer<Lab, never, Cloudflare.Providers | Alchemy.Stage>;
