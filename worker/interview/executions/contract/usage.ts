/**
 * Usage as an execution reports it (D29): whenever a provider reports consumption, Translate
 * reports a usage event, in package 7's terms (`ConversationUsageEvidence` in
 * `worker/runtime/runtimeUsage.ts`, which this folder may not import):
 *
 * - `expected`: an operation started that will report usage, under its key;
 * - `satisfied`: the operation settled with these entries, possibly none; a `pendingKey` names
 *   the expected operation it settles when its own key differs;
 * - `unavailable`: the operation settled, but its usage is unknown;
 * - `uncertain`: usage may have gone unreported, outside any one operation.
 *
 * The Record keeps it; the Design, the Lifecycle and Carry out ignore it. The entries are
 * package 7's usage entries (`RuntimeUsageObservation`), each naming its component, provider,
 * model, measure and unit.
 *
 * Piece: executions/contract
 * Implements: D29
 * Plan: ../../../../docs/plans/runtime-target-design.md#decisions
 */
import type { RuntimeUsageObservation } from "../../../shared/contracts/runtimeTerminalResult.ts";

export type { RuntimeUsageObservation };

export type UsageEvidence =
  | Readonly<{ status: "expected"; componentRole: string; key: string }>
  | Readonly<{
      status: "satisfied";
      componentRole: string;
      key: string;
      pendingKey: string | null;
      measurements: readonly RuntimeUsageObservation[];
    }>
  | Readonly<{
      status: "unavailable";
      componentRole: string;
      key: string;
      pendingKey: string | null;
    }>
  | Readonly<{ status: "uncertain" }>;

/**
 * The output tokens of one interviewer output's reply, as its provider accounted for them: on
 * Realtime, OpenAI's output tokens of the reply's response; on Cascade, the model's. Null when
 * the provider gave no account, or one its decoder does not accept (#1273).
 */
export type OutputUsage = Readonly<{ outputId: string; outputTokens: number | null }>;

/**
 * What a driver read of a provider's account of one operation, through package 7's decoder of
 * that provider's usage: its entries, or `invalid` when the account was missing or not one the
 * decoder accepts (package 7's `RuntimeUsageNormalization`).
 */
export type UsageReading =
  | Readonly<{ status: "valid"; observations: readonly RuntimeUsageObservation[] }>
  | Readonly<{ status: "invalid" }>;

/** An operation's usage settled from a reading: its entries, or unknown when it is invalid. */
export function settledFrom(
  identity: Readonly<{ componentRole: string; key: string; pendingKey: string | null }>,
  reading: UsageReading,
): UsageEvidence {
  return reading.status === "valid"
    ? { ...identity, status: "satisfied", measurements: reading.observations }
    : { ...identity, status: "unavailable" };
}
