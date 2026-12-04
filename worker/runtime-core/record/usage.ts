/**
 * The Record's usage account (D29): what each execution reported of its providers' consumption,
 * kept as package 7's Runtime keeps it (`worker/runtime/runtimeUsage.ts`, which this folder may
 * not import): the operations expected to report usage, the ones settled, the entries summed
 * per component, provider, model, measure and unit, and whether usage may be missing. Sealed,
 * it is package 7's `runtimeUsage`: incomplete when an expected operation never settled, when a
 * settled one had unknown usage, or when usage may have gone unreported.
 *
 * The Record declares its own input: the evidence below mirrors the execution contract's, and
 * run/ hands one to the other, so the compiler checks that they agree.
 *
 * Piece: record
 * Implements: D29
 * Plan: ../../../docs/plans/runtime-target-design.md#decisions
 */
import type {
  RuntimeUsageAggregate,
  RuntimeUsageObservation,
} from "../../shared/contracts/runtimeTerminalResult.ts";

export type { RuntimeUsageAggregate, RuntimeUsageObservation };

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

export type UsageAccount = Readonly<{
  pending: readonly Readonly<{ componentRole: string; key: string }>[];
  processedKeys: readonly string[];
  observations: readonly RuntimeUsageObservation[];
  incomplete: boolean;
}>;

export const emptyUsage: UsageAccount = {
  pending: [],
  processedKeys: [],
  observations: [],
  incomplete: false,
};

export function addUsage(account: UsageAccount, evidence: readonly UsageEvidence[]): UsageAccount {
  return evidence.reduce(applyOne, account);
}

/** The usage as the result carries it: package 7's `runtimeUsage` (`sealRuntimeUsage`). */
export function sealUsage(account: UsageAccount): RuntimeUsageAggregate {
  return {
    completeness: account.incomplete || account.pending.length > 0 ? "incomplete" : "complete",
    observations: [...account.observations].sort(compareObservations),
  };
}

function applyOne(account: UsageAccount, item: UsageEvidence): UsageAccount {
  switch (item.status) {
    case "expected":
      return account.processedKeys.includes(item.key) ||
        account.pending.some(({ key }) => key === item.key)
        ? account
        : {
            ...account,
            pending: [...account.pending, { componentRole: item.componentRole, key: item.key }],
          };
    case "satisfied":
      return settle(account, item.key, item.pendingKey, item.measurements);
    case "unavailable":
      return settle(account, item.key, item.pendingKey, null);
    case "uncertain":
      return account.incomplete ? account : { ...account, incomplete: true };
  }
}

/** An operation settled once: with its entries, or with unknown usage (null). */
function settle(
  account: UsageAccount,
  key: string,
  pendingKey: string | null,
  measurements: readonly RuntimeUsageObservation[] | null,
): UsageAccount {
  if (account.processedKeys.includes(key)) return account;
  const settles = pendingKey ?? key;

  const observations =
    measurements === null ? account.observations : summed(account.observations, measurements);

  return {
    pending: account.pending.filter((operation) => operation.key !== settles),
    processedKeys: [...new Set([...account.processedKeys, settles, key])],
    observations: observations ?? account.observations,
    incomplete: account.incomplete || measurements === null || observations === null,
  };
}

/** Entries added to the sums; null when a sum would no longer be a safe integer. */
function summed(
  current: readonly RuntimeUsageObservation[],
  added: readonly RuntimeUsageObservation[],
): readonly RuntimeUsageObservation[] | null {
  const sums = new Map(current.map((item) => [observationKey(item), item]));

  for (const item of added) {
    const key = observationKey(item);
    const existing = sums.get(key);
    const quantity = (existing?.quantity ?? 0) + item.quantity;

    if (!Number.isSafeInteger(quantity)) return null;
    sums.set(key, existing === undefined ? item : { ...existing, quantity });
  }

  return [...sums.values()].sort(compareObservations);
}

function observationKey(item: RuntimeUsageObservation): string {
  return [item.componentRole, item.provider, item.model, item.measure, item.unit].join(":");
}

function compareObservations(
  left: RuntimeUsageObservation,
  right: RuntimeUsageObservation,
): number {
  const leftKey = observationKey(left);
  const rightKey = observationKey(right);

  return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
}
