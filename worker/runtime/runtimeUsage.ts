import type { RuntimeUsageObservation } from "../shared/contracts/runtimeTerminalResult.ts";

type UsageOperationIdentity = Readonly<{
  componentRole: string;
  key: string;
  pendingKey?: string;
}>;

/**
 * What an execution reports of its usage, attached to its observations:
 *
 * - `expected`: an operation started that will report usage, under its key;
 * - `satisfied`: the operation settled with these entries, possibly none; a `pendingKey`
 *   names the expected operation it settles when its own key differs;
 * - `unavailable`: the operation settled, but its usage is unknown;
 * - `uncertain`: usage may have gone unreported, outside any one operation.
 *
 * An operation still expected when the usage is sealed, and any unavailable or uncertain
 * report, make the published usage incomplete.
 */
export type ConversationUsageEvidence =
  | Readonly<{ status: "expected"; componentRole: string; key: string }>
  | (UsageOperationIdentity &
      Readonly<{ status: "satisfied"; measurements: readonly RuntimeUsageObservation[] }>)
  | (UsageOperationIdentity & Readonly<{ status: "unavailable" }>)
  | Readonly<{ status: "uncertain" }>;

/** An operation an execution says will report usage, before it does. */
export type ExpectedUsageEvidence = Extract<ConversationUsageEvidence, { status: "expected" }>;

export type RuntimeUsageNormalization =
  | Readonly<{ status: "valid"; observations: readonly RuntimeUsageObservation[] }>
  | Readonly<{ status: "invalid" }>;
