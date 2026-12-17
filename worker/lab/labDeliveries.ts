// Lab's RPC methods for Runtime (#1328): the methods any application Runtime binds serves
// (worker/shared/contracts/application.ts), here Runtime's deliveries for a Lab Run, which Lab
// decodes with the callbacks' contracts where it stores them. Each refusal names the status
// Runtime's delivery classifies it by, as Lab's callback entrypoint answered before; a database Lab
// cannot reach refuses with 503, which Runtime retries.
import { Clock, Effect, Match } from "effect";
import { SqlClient } from "effect/sql";
import { decodeRuntimeReadinessCallback } from "../shared/contracts/applicationStartup.ts";
import {
  ApplicationRefused,
  type ApplicationMethods,
  type ApplicationReceipt,
} from "../shared/contracts/application.ts";
import { parseRuntimeTerminalResult } from "../shared/contracts/runtimeTerminalResult.ts";
import { decodeRuntimeTranscriptUpdatedCallback } from "../shared/runtimeControllerCallback.ts";
import {
  getLabTranscriptSnapshotRow,
  labRunExists,
  persistLabRunTranscriptSnapshot,
} from "./persistence/labD1.ts";
import {
  decideLabStartup,
  resolveOverdueLabStartup,
  toLabStartupDisposition,
} from "./persistence/labStartup.ts";
import { persistLabTerminalResult } from "./persistence/labTerminalResults.ts";
import { labTranscriptSnapshot } from "./persistence/labTranscriptDigest.ts";

/** What Lab's deliveries run with: its database, and the wake of a Run's startup deadline. */
export type LabDeliveryServices = Readonly<{
  sql: SqlClient.SqlClient;
  wake: (runId: string) => Effect.Effect<void>;
}>;

const refused = (status: number, error: string) =>
  Effect.fail(new ApplicationRefused({ status, error }));

const notHeld = () => refused(404, "lab_run_not_found");

/** A database Lab cannot reach refuses the delivery for now; Runtime retries it. */
const databaseUnavailable = () => refused(503, "lab_database_unavailable");

/**
 * A delivery decoded with its callback's contract where it is stored, or the refusal of one that
 * breaks the contract: Runtime's types do not cross the call.
 */
const decoded = <A>(delivered: unknown, decode: (body: unknown) => A, error: string) =>
  Effect.try({
    try: () => decode(delivered),
    catch: () => new ApplicationRefused({ status: 400, error }),
  });

/** Lab's deliveries over its database. */
export function labDeliveries({ sql, wake }: LabDeliveryServices): ApplicationMethods {
  const statements = <A, E>(program: Effect.Effect<A, E, SqlClient.SqlClient>) =>
    Effect.provideService(program, SqlClient.SqlClient, sql);

  return {
    confirmRun: (runId) =>
      statements(labRunExists(runId)).pipe(
        Effect.catchTag("LabDatabaseUnavailable", databaseUnavailable),
        Effect.flatMap((held) =>
          held
            ? Effect.succeed({ runId, authorized: true as const })
            : refused(403, "lab_run_not_held"),
        ),
      ),
    reportReadiness: (body) =>
      Effect.gen(function* () {
        const callback = yield* decoded(
          body,
          decodeRuntimeReadinessCallback,
          "invalid_runtime_readiness_callback",
        );

        let state = yield* statements(
          resolveOverdueLabStartup(callback.runId, yield* Clock.currentTimeMillis),
        );

        if (state?.status === "pending")
          state = yield* statements(
            decideLabStartup({
              runId: callback.runId,
              decision: "succeeded",
              reason: "readiness_confirmed",
              now: yield* Clock.currentTimeMillis,
            }),
          );

        if (state === null) return yield* notHeld();
        yield* wake(callback.runId);

        return toLabStartupDisposition(state);
      }).pipe(Effect.catchTag("LabDatabaseUnavailable", databaseUnavailable)),
    recordTranscript: (body) =>
      Effect.gen(function* () {
        const callback = yield* decoded(
          body,
          decodeRuntimeTranscriptUpdatedCallback,
          "invalid_runtime_transcript_callback",
        );

        const expectedSnapshot = yield* labTranscriptSnapshot(
          callback.snapshot.revision,
          callback.snapshot.transcript,
        );

        if (
          expectedSnapshot.digest !== callback.snapshot.digest ||
          expectedSnapshot.turnCount !== callback.snapshot.turnCount
        )
          return yield* refused(400, "invalid_runtime_transcript_callback");

        const receipt = yield* statements(
          persistLabRunTranscriptSnapshot({ runId: callback.runId, snapshot: callback.snapshot }),
        );

        if (receipt === null) return yield* notHeld();

        // A conflicting or sealed snapshot is refused with the receipt Lab holds.
        return receipt.status === "conflict" || receipt.status === "sealed"
          ? yield* new ApplicationRefused({ status: 409, receipt })
          : receipt;
      }).pipe(Effect.catchTag("LabDatabaseUnavailable", databaseUnavailable)),
    completeRun: (body) =>
      Effect.gen(function* () {
        const terminal = yield* decoded(
          body,
          parseRuntimeTerminalResult,
          "invalid_runtime_completion_callback",
        );

        if (terminal === null) return yield* refused(400, "invalid_runtime_completion_callback");
        const status = yield* statements(persistLabTerminalResult(terminal));

        if (status === null) return yield* notHeld();
        yield* wake(terminal.runId);
        const accepted = status === "completed" || status === "idempotent";

        // A result that cannot vouch the Run went live is acknowledged plainly, with no receipt.
        if (terminal.outcome === "failed_to_start" || terminal.outcome === "lost")
          return accepted ? { ok: true as const } : yield* refused(409, "terminal_result_conflict");

        const snapshot = yield* statements(getLabTranscriptSnapshotRow(terminal.runId));

        const receipt: ApplicationReceipt = {
          version: 2,
          status,
          storedSnapshot: snapshot?.storedSnapshot ?? null,
          requestedMatches: accepted,
        };

        return yield* Match.value(status).pipe(
          Match.when("snapshot_mismatch", () =>
            Effect.fail(new ApplicationRefused({ status: 503, receipt })),
          ),
          Match.when("completion_conflict", () =>
            Effect.fail(new ApplicationRefused({ status: 409, receipt })),
          ),
          Match.orElse(() => Effect.succeed(receipt)),
        );
      }).pipe(Effect.catchTag("LabDatabaseUnavailable", databaseUnavailable)),
  };
}
