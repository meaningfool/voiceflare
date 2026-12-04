import type { LabRunDetail } from "../data/labRunStore";

type OutputUsageSummary = {
  peak: number | null;
  nearLimitCount: number | null;
  responseCount: number;
};

/**
 * Each interviewer reply's output tokens, by turn number, from its own turn (#1273): only the
 * replies whose tokens the Runtime reported.
 */
export function getTurnOutputTokens(run: LabRunDetail): ReadonlyMap<number, number> {
  return new Map(
    run.transcript.turns.flatMap((turn, index) =>
      turn.role === "conversationAgent" && typeof turn.outputTokens === "number"
        ? [[index + 1, turn.outputTokens] as const]
        : [],
    ),
  );
}

export function getOutputUsageSummary(run: LabRunDetail): OutputUsageSummary {
  const usage = [...getTurnOutputTokens(run).values()];
  const peak = usage.length === 0 ? null : Math.max(...usage);
  const cap = run.maxOutputTokens;

  return {
    peak,
    responseCount: usage.length,
    nearLimitCount:
      typeof cap === "number"
        ? usage.filter((outputTokens) => outputTokens / cap >= 0.8).length
        : null,
  };
}

export function formatOutputUsage(outputTokens: number, cap: number | "inf" | undefined): string {
  if (typeof cap !== "number") return `${outputTokens} output tokens`;

  return `${outputTokens} / ${cap} output tokens (${Math.round((outputTokens / cap) * 100)}%)`;
}
