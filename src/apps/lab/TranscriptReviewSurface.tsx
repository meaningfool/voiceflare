import {
  CircleAlertIcon,
  FileTextIcon,
  InboxIcon,
  LoaderCircleIcon,
  RefreshCwIcon,
} from "lucide-react";
import { useId } from "react";

import { Message, MessageContent } from "@/apps/lab/components/ai-elements/message";
import { Alert, AlertDescription, AlertTitle } from "@/apps/lab/components/ui/alert";
import { Avatar, AvatarFallback } from "@/apps/lab/components/ui/avatar";
import { Badge } from "@/apps/lab/components/ui/badge";
import { Button } from "@/apps/lab/components/ui/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/apps/lab/components/ui/empty";
import { Separator } from "@/apps/lab/components/ui/separator";
import { cn } from "@/apps/lab/lib/utils";
import { formatOutputUsage, getOutputUsageSummary, getTurnOutputTokens } from "./lib/outputUsage";
import type { LabRunDetail, LabRunEndReason, LabRunListItem } from "./data/labRunStore";
import type {
  RuntimeTerminalResult,
  RuntimeUsageAggregate,
  RuntimeUsageObservation,
} from "../../browser/runtimeTerminalResult";
import {
  getInterviewTiming,
  getOrderedTranscriptTurns,
  type TranscriptRoleLabels,
  type TranscriptTurn as TranscriptTurnWords,
} from "../../shared/browser/transcript";

/** How transcript review names each outcome a Runtime result can deliver. */
const runtimeOutcomeLabels: Readonly<Record<RuntimeTerminalResult["outcome"], string>> = {
  failed_to_start: "Failed to start",
  lost: "Lost by Runtime",
  interrupted: "Interrupted",
  completed: "Completed",
};

const transcriptRoleLabels: TranscriptRoleLabels = {
  participant: "Participant",
  conversationAgent: "Interview Agent",
};

type TranscriptReviewSurfaceProps = {
  errorText: string | null;
  interviews: readonly LabRunListItem[];
  isLoadingInterview: boolean;
  isLoadingList: boolean;
  onRefresh: () => void;
  onSelectInterview: (runId: string) => void;
  selectedInterview: LabRunDetail | null;
  selectedInterviewId: string | null;
};

export function TranscriptReviewSurface({
  errorText,
  interviews,
  isLoadingInterview,
  isLoadingList,
  onRefresh,
  onSelectInterview,
  selectedInterview,
  selectedInterviewId,
}: TranscriptReviewSurfaceProps) {
  const titleId = useId();
  const runListHeadingId = useId();
  const detailHeadingId = useId();

  return (
    <section aria-labelledby={titleId} className="transcript-surface">
      <div className="transcript-toolbar">
        <div className="transcript-toolbar-copy">
          <h2 id={titleId}>Transcripts</h2>
          <p className="muted">Saved Lab runs.</p>
        </div>

        <div className="transcript-controls">
          <Button
            className="secondary-button transcript-refresh-button"
            data-testid="lab-transcript-refresh"
            disabled={isLoadingList}
            onClick={onRefresh}
            type="button"
            variant="outline"
          >
            {isLoadingList ? (
              <LoaderCircleIcon aria-hidden="true" data-icon="inline-start" />
            ) : (
              <RefreshCwIcon aria-hidden="true" data-icon="inline-start" />
            )}
            {isLoadingList ? "Loading" : "Refresh"}
          </Button>
        </div>
      </div>

      {errorText === null ? null : (
        <Alert className="error-banner" variant="destructive">
          <CircleAlertIcon aria-hidden="true" />
          <AlertTitle>Could not load Transcripts</AlertTitle>
          <AlertDescription>{errorText}</AlertDescription>
        </Alert>
      )}

      <div className="transcript-layout">
        <div
          className="interview-list-scroll"
          role="region"
          aria-labelledby={runListHeadingId}
          tabIndex={0}
        >
          <aside aria-labelledby={runListHeadingId} className="interview-list">
            <h3 className="sr-only" id={runListHeadingId}>
              Saved Lab runs
            </h3>
            <TranscriptRunRail
              interviews={interviews}
              isLoading={isLoadingList}
              onSelectInterview={onSelectInterview}
              selectedInterviewId={selectedInterviewId}
            />
          </aside>
        </div>

        <TranscriptDetail
          detailHeadingId={detailHeadingId}
          isLoading={isLoadingInterview}
          selectedInterview={selectedInterview}
        />
      </div>
    </section>
  );
}

function TranscriptRunRail({
  interviews,
  isLoading,
  onSelectInterview,
  selectedInterviewId,
}: {
  interviews: readonly LabRunListItem[];
  isLoading: boolean;
  onSelectInterview: (runId: string) => void;
  selectedInterviewId: string | null;
}) {
  if (isLoading) {
    return (
      <div aria-live="polite" className="transcript-rail-state">
        <LoaderCircleIcon aria-hidden="true" className="transcript-loading-icon" />
        <p className="muted">Loading Transcripts...</p>
      </div>
    );
  }

  if (interviews.length === 0) {
    return (
      <Empty className="transcript-empty transcript-empty-rail">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <InboxIcon aria-hidden="true" />
          </EmptyMedia>
          <EmptyTitle>No Lab Runs found</EmptyTitle>
          <EmptyDescription>Start a live Interview to create local Lab data.</EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }

  return interviews.map((interview) => (
    <RunListItem
      interview={interview}
      isSelected={interview.runId === selectedInterviewId}
      key={interview.runId}
      onSelect={() => onSelectInterview(interview.runId)}
    />
  ));
}

function RunListItem({
  interview,
  isSelected,
  onSelect,
}: {
  interview: LabRunListItem;
  isSelected: boolean;
  onSelect: () => void;
}) {
  const timing = getInterviewTiming(interview);
  const reviewStatus = getLabRunReviewStatusLabel(interview);
  const turnCount = formatTurnCount(interview.transcriptTurnCount);
  const reviewSummary = `${reviewStatus} · ${turnCount}`;

  return (
    <Button
      aria-current={isSelected ? "true" : undefined}
      aria-label={`${isSelected ? "Selected transcript run" : "Open transcript run"}: ${interview.runId}, ${reviewSummary}`}
      aria-pressed={isSelected}
      className={cn("interview-row", isSelected && "interview-row-selected")}
      data-run-id={interview.runId}
      onClick={onSelect}
      type="button"
      variant={isSelected ? "secondary" : "outline"}
    >
      <span className="interview-row-title" dir="auto" title={timing.startedLabel}>
        {timing.startedLabel}
      </span>
      <span className="interview-row-id" dir="auto" title={interview.runId}>
        {interview.runId}
      </span>
      <span className="interview-row-meta" dir="auto" title={reviewSummary}>
        {reviewSummary}
      </span>
    </Button>
  );
}

function TranscriptDetail({
  detailHeadingId,
  isLoading,
  selectedInterview,
}: {
  detailHeadingId: string;
  isLoading: boolean;
  selectedInterview: LabRunDetail | null;
}) {
  if (isLoading) {
    return (
      <article aria-live="polite" className="transcript-detail transcript-detail-state">
        <LoaderCircleIcon aria-hidden="true" className="transcript-loading-icon" />
        <p className="muted">Opening Transcript...</p>
      </article>
    );
  }

  if (selectedInterview === null) {
    return (
      <article className="transcript-detail">
        <Empty className="transcript-empty transcript-empty-detail">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <FileTextIcon aria-hidden="true" />
            </EmptyMedia>
            <EmptyTitle>Select a Lab Run.</EmptyTitle>
            <EmptyDescription>
              Choose a recorded run from the rail to read its Transcript.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      </article>
    );
  }

  const timing = getInterviewTiming(selectedInterview);
  const turns = getOrderedTranscriptTurns(selectedInterview.transcript, transcriptRoleLabels);
  const usageSummary = getOutputUsageSummary(selectedInterview);
  const turnOutputTokens = getTurnOutputTokens(selectedInterview);

  return (
    <article
      key={selectedInterview.runId}
      aria-labelledby={detailHeadingId}
      className="transcript-detail"
      tabIndex={0}
    >
      <div className="transcript-heading">
        <div className="transcript-heading-copy">
          <h3 id={detailHeadingId}>Transcript</h3>
          <p className="transcript-run-id" dir="auto" title={selectedInterview.runId}>
            {selectedInterview.runId}
          </p>
        </div>
        <div className="transcript-heading-badges">
          <Badge variant={getRunBadgeVariant(selectedInterview)}>
            {getLabRunStatusLabel(selectedInterview)}
          </Badge>
          <Badge variant="outline">{formatTurnCount(selectedInterview.transcriptTurnCount)}</Badge>
        </div>
      </div>

      <dl className="timing-list">
        <TimingItem label="Started" value={timing.startedLabel} />
        <TimingItem label="Ended" value={timing.endedLabel} />
        <TimingItem label="Duration" value={timing.durationLabel} />
        {selectedInterview.terminalResult === undefined ? null : (
          <div>
            <dt>Runtime outcome</dt>
            <dd
              data-testid="lab-terminal-outcome"
              data-runtime-outcome={selectedInterview.terminalResult.outcome}
            >
              {runtimeOutcomeLabels[selectedInterview.terminalResult.outcome]}
            </dd>
          </div>
        )}
        {hasLabRunEndState(selectedInterview) ? (
          <TimingItem
            label="Ending reason"
            value={getLabRunEndReasonLabel(selectedInterview.endReason)}
          />
        ) : null}
      </dl>

      {selectedInterview.terminalResult?.outcome === "lost" ? (
        <Alert>
          <CircleAlertIcon aria-hidden="true" />
          <AlertTitle>Runtime lost this Run's state</AlertTitle>
          <AlertDescription>
            Runtime lost the Run's stored state after the Run got its call. Whether it went live is
            unknown, and so is what was said: the transcript holds only the turns Lab received
            before.
          </AlertDescription>
        </Alert>
      ) : null}

      <section className="output-usage-summary" aria-label="Response output usage">
        <h4>Response output usage</h4>
        {usageSummary.peak === null ? (
          <p>No response output usage reported.</p>
        ) : (
          <dl className="timing-list">
            <TimingItem
              label="Peak usage"
              value={formatOutputUsage(usageSummary.peak, selectedInterview.maxOutputTokens)}
            />
            {typeof selectedInterview.maxOutputTokens === "number" ? (
              <TimingItem
                label="Near limit (80% or more)"
                value={`${usageSummary.nearLimitCount} of ${usageSummary.responseCount} responses`}
              />
            ) : (
              <TimingItem label="Reported responses" value={String(usageSummary.responseCount)} />
            )}
          </dl>
        )}
      </section>

      {selectedInterview.terminalResult === undefined ? null : (
        <RuntimeUsageSummary usage={selectedInterview.terminalResult.runtimeUsage} />
      )}

      <Separator className="transcript-detail-separator" />

      {turns.length === 0 ? (
        <Empty className="transcript-empty transcript-empty-detail">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <FileTextIcon aria-hidden="true" />
            </EmptyMedia>
            <EmptyTitle>No Transcript turns recorded for this Lab Run.</EmptyTitle>
            <EmptyDescription>
              The run exists, but no participant or Interview Agent turns were persisted.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <ol className="turn-list">
          {turns.map((turn) => (
            <TranscriptTurn
              key={`${turn.turnNumber}-${turn.role}-${turn.text}`}
              label={`${turn.turnNumber}. ${turn.roleLabel}`}
              turn={turn}
              outputTokens={turnOutputTokens.get(turn.turnNumber)}
              outputCap={selectedInterview.maxOutputTokens}
            />
          ))}
        </ol>
      )}
    </article>
  );
}

/** How the usage section names each unit a quantity counts in. */
const usageUnitLabels: Readonly<Record<RuntimeUsageObservation["unit"], string>> = {
  token: "tokens",
  character: "characters",
  audio_millisecond: "ms of audio",
};

/** One component's usage on one provider's model: what it was used for, and its quantities. */
type UsageGroup = Readonly<{
  componentRole: string;
  provider: string;
  model: string;
  quantities: readonly Readonly<{ measure: string; unit: string; quantity: number }>[];
}>;

/**
 * Runtime's usage, by component, provider and model, in the order Runtime delivers it: each
 * measure's quantity, which Runtime already summed over the Run.
 */
function groupRuntimeUsage(
  observations: readonly RuntimeUsageObservation[],
): readonly UsageGroup[] {
  const groups = new Map<string, UsageGroup>();

  for (const { componentRole, provider, model, measure, unit, quantity } of observations) {
    const key = [componentRole, provider, model].join(":");
    const group = groups.get(key) ?? { componentRole, provider, model, quantities: [] };
    groups.set(key, {
      ...group,
      quantities: [...group.quantities, { measure, unit: usageUnitLabels[unit], quantity }],
    });
  }

  return [...groups.values()];
}

/**
 * The Run's usage as Runtime reported it in its result: whether it is complete, and each
 * component's provider, model and quantities, the decision model's among them.
 */
function RuntimeUsageSummary({ usage }: { usage: RuntimeUsageAggregate }) {
  const groups = groupRuntimeUsage(usage.observations);

  return (
    <section className="runtime-usage-summary" aria-label="Runtime usage">
      <h4>Runtime usage</h4>
      <p data-testid="runtime-usage-completeness">
        {usage.completeness === "complete"
          ? "Complete: Runtime counted every provider call."
          : "Incomplete: Runtime could not count every provider call."}
      </p>
      {groups.length === 0 ? (
        <p>No usage reported.</p>
      ) : (
        <ul className="runtime-usage-list">
          {groups.map(({ componentRole, provider, model, quantities }) => (
            <li key={`${componentRole}:${provider}:${model}`}>
              <span className="runtime-usage-component">{componentRole}</span>{" "}
              <span className="runtime-usage-model">
                {provider}/{model}
              </span>
              :{" "}
              {quantities
                .map(
                  ({ measure, unit, quantity }) =>
                    `${measure} ${quantity.toLocaleString("en")} ${unit}`,
                )
                .join(", ")}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function TimingItem({ label, value }: { label: string; value: string }) {
  return (
    <>
      <dt>{label}</dt>
      <dd dir="auto" title={value}>
        {value}
      </dd>
    </>
  );
}

/**
 * What a turn's flag tells the reviewer: participant words heard while they could not count as an
 * answer were ignored, and are no answer; an interviewer reply cut before it finished holds the
 * words it produced by then.
 */
const turnFlags = {
  ignored: {
    label: "Ignored",
    description: "Heard while it could not count as an answer: not counted as a turn.",
  },
  cut: {
    label: "Cut",
    description: "Cut before it finished: these are the words it produced by then.",
  },
} as const;

function getTurnFlag(turn: TranscriptTurnWords): keyof typeof turnFlags | null {
  if (turn.role === "participant") return turn.ignored === true ? "ignored" : null;

  return turn.cut === true ? "cut" : null;
}

function TranscriptTurn({
  label,
  turn,
  outputTokens,
  outputCap,
}: {
  label: string;
  turn: TranscriptTurnWords;
  outputTokens: number | undefined;
  outputCap: number | "inf" | undefined;
}) {
  const { role, text, step } = turn;
  const isParticipant = role === "participant";
  const flag = getTurnFlag(turn);
  const labelTitle = step === undefined ? label : `${label} · step ${step}`;

  return (
    <li className={cn("turn", `turn-${role}`, flag !== null && `turn-${flag}`)}>
      <div className={cn("turn-message", isParticipant && "turn-message-participant")}>
        <Avatar aria-hidden="true" size="default">
          <AvatarFallback>{isParticipant ? "PA" : "IA"}</AvatarFallback>
        </Avatar>
        <Message from={isParticipant ? "user" : "assistant"} className="turn-message-frame">
          <MessageContent className="turn-message-content" dir="auto">
            <span className="turn-heading">
              <span className="turn-label" dir="auto" title={labelTitle}>
                {label}
              </span>
              {step === undefined ? null : (
                <Badge className="turn-step" title={`Step ${step}`} variant="secondary">
                  {step}
                </Badge>
              )}
              {flag === null ? null : (
                <Badge className="turn-flag" title={turnFlags[flag].description} variant="outline">
                  {turnFlags[flag].label}
                </Badge>
              )}
            </span>
            <p className="turn-text">{text}</p>
            {outputTokens === undefined ? null : (
              <p className="turn-usage">{formatOutputUsage(outputTokens, outputCap)}</p>
            )}
          </MessageContent>
        </Message>
      </div>
    </li>
  );
}

function getLabRunReviewStatusLabel(run: LabRunListItem | LabRunDetail): string {
  const statusLabel = getLabRunStatusLabel(run);

  if (!hasLabRunEndState(run)) {
    return statusLabel;
  }

  return `${statusLabel} · ${getLabRunEndReasonLabel(run.endReason)}`;
}

function getLabRunStatusLabel(run: LabRunListItem | LabRunDetail): string {
  if (run.outcome === "failed") {
    return "Failed";
  }

  if (run.endedAt === undefined) {
    return "In Progress";
  }

  return "Ended";
}

function hasLabRunEndState(run: LabRunListItem | LabRunDetail): boolean {
  return run.endedAt !== undefined || run.outcome !== undefined;
}

function getLabRunEndReasonLabel(reason: LabRunEndReason | undefined): string {
  switch (reason) {
    case "participant_stopped":
      return "Manual finish";
    case "timebox_reached":
      return "Timebox reached";
    case "agent_requested_end":
      return "Agent requested end";
    case "participant_disconnected":
      return "Participant disconnected";
    case "participant_silent":
      return "Participant never spoke";
    case "runtime_failed":
      return "Runtime failed";
    case undefined:
      return "Not recorded";
  }
}

function getRunBadgeVariant(
  run: LabRunListItem | LabRunDetail,
): "default" | "secondary" | "destructive" | "outline" {
  if (run.outcome === "failed") {
    return "destructive";
  }

  if (run.endedAt === undefined) {
    return "default";
  }

  return "secondary";
}

function formatTurnCount(turnCount: number): string {
  return `${turnCount} turns`;
}
