/**
 * The usage declarations check: an execution's usage reports keep only the entries
 * its providers declare for the Run's combination, such as Cascade's decision model's tokens for
 * ordered steps alone (`ExecutionOffer.usage`), and a report that carried any other entry marks the
 * Run's usage as possibly incomplete. The core does not model provider declarations, so the host applies
 * the check to every usage event its execution's Translate reports, before the Record files it.
 * The checked execution is the same execution otherwise: its capabilities, and the reply mode a
 * new Run's Performer is created with, pass through unchanged.
 *
 * Piece: host
 * Implements: none
 */
import type { UsageDeclaration } from "../../shared/contracts/runtimeTerminalResult.ts";
import type { DriverEvent } from "../executions/contract/events.ts";
import type { Execution, Performer } from "../executions/contract/performer.ts";
import type { UsageEvidence } from "../executions/contract/usage.ts";

/** The execution, with each usage event it reports checked against `declarations`. */
export function withDeclaredUsage<Raw, Command>(
  execution: Execution<Raw, Command>,
  declarations: readonly UsageDeclaration[],
): Execution<Raw, Command> {
  const declared = new Set(declarations.map(declarationKey));

  const admit = (event: DriverEvent): DriverEvent =>
    event.kind === "usage_reported" ? { ...event, usage: admitted(event.usage, declared) } : event;

  const checked = (performer: Performer<Raw, Command>): Performer<Raw, Command> => ({
    playback: performer.playback,
    handle: performer.handle,
    translate(input) {
      const translation = performer.translate(input);

      return { performer: checked(translation.performer), events: translation.events.map(admit) };
    },
    track: (event) => checked(performer.track(event)),
    carryOut(input) {
      const work = performer.carryOut(input);

      return { ...work, performer: checked(work.performer) };
    },
  });

  return {
    ...execution,
    create: (replies) => checked(execution.create(replies)),
    fresh: (handle) => checked(execution.fresh(handle)),
  };
}

function admitted(
  usage: readonly UsageEvidence[],
  declared: ReadonlySet<string>,
): readonly UsageEvidence[] {
  let undeclared = false;

  const kept = usage.map((item): UsageEvidence => {
    if (item.status !== "satisfied") return item;
    const measurements = item.measurements.filter((entry) => declared.has(declarationKey(entry)));

    if (measurements.length === item.measurements.length) return item;
    undeclared = true;

    return { ...item, measurements };
  });

  return undeclared ? [...kept, { status: "uncertain" }] : usage;
}

function declarationKey(
  entry: Readonly<{ componentRole: string; provider: string; measure: string; unit: string }>,
): string {
  return JSON.stringify([entry.componentRole, entry.provider, entry.measure, entry.unit]);
}
