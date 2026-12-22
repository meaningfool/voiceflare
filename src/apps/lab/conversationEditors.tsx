import type { ReactNode } from "react";

import { Button } from "@/apps/lab/components/ui/button";
import { Field, FieldLabel } from "@/apps/lab/components/ui/field";
import {
  defaultFarewellFinishToolDescription,
  defaultFinishToolDescription,
} from "./content/presets";
import {
  blankOrderedStep,
  buildOrderedStepsInput,
  orderedStepsProblem,
  orderedStepsStarterDraft,
  providerLedInputBuilder,
  type LabInterviewInput,
  type LabOrderedStepDraft,
  type LabOrderedStepsDraft,
  type OrderedStepsProblem,
} from "./data/conversationPresets";
import type { LabInterviewConfig } from "./interviewClient";

export type LiveInterviewPromptState =
  | {
      status: "ready";
      prompt: string;
    }
  | {
      status: "unavailable";
      message: string;
    };

/** Provider-led's own fields: the `finish` tool's description, the farewell and the closing's cap. */
type ProviderLedDraft = Readonly<{
  contract: "provider-led-input/v1";
  finishToolDescription: string;
  /** The closing's farewell; blank means none. */
  farewell: string;
  maximumClosingDurationMs: number;
}>;

/** Ordered steps' own fields: the whole ordered-steps form. */
type OrderedStepsDraft = Readonly<{ contract: "ordered-steps-input/v1" }> & LabOrderedStepsDraft;

/**
 * A combination's own Conversation fields, which its editor shows and keeps: each combination has
 * its own, so that one's farewell or steps never reach another's Start.
 */
export type LabConversationDraft = ProviderLedDraft | OrderedStepsDraft;

/**
 * The Conversation fields the selected combination's editor shows: the instructions of Lab's
 * saved prompts, which the page keeps, and the combination's own fields.
 */
export type LabConversationFields = Readonly<{
  livePrompt: LiveInterviewPromptState;
  draft: LabConversationDraft;
}>;

/** One edit of the Conversation fields: the saved prompt's instructions, or the combination's own. */
export type LabConversationFieldsChange = Readonly<{
  livePrompt?: LiveInterviewPromptState;
  draft?: LabConversationDraft;
}>;

/** What the selected Conversation's fields give a client that builds its Start's input itself. */
type LabConversationConfig = Pick<
  LabInterviewConfig,
  "instructions" | "finishToolDescription" | "farewell" | "maximumClosingDurationMs"
>;

export type LabConversationEditorProps = Readonly<{
  fields: LabConversationFields;
  onFieldsChange: (change: LabConversationFieldsChange) => void;
  /** Locks the fields: while a run is starting, live or ending, and while a prompt is saved. */
  disabled: boolean;
  /** Locks the instructions, which the page may keep editable while a run is live. */
  instructionsDisabled: boolean;
  /** Lab's saved prompts, offered above the instructions when the page has them. */
  savedPrompts?: ReactNode;
}>;

/**
 * One Conversation's Lab editor: its fields, shown on the page of either execution, and the input
 * they make, whose check is the Conversation's input check.
 */
export type LabConversationEditor = Readonly<{
  /** The input format the editor makes, which the catalog entries it serves accept. */
  inputContract: LabInterviewInput["contract"];
  /**
   * Whether its instructions come from Lab's saved prompts, which the page then offers, and
   * whose provenance its Starts carry.
   */
  savedPrompts: boolean;
  /** A combination's own fields before any edit. */
  initialDraft: LabConversationDraft;
  /** The input its fields make for a conversation of this duration; incomplete fields throw. */
  build(fields: LabConversationFields, maxDurationMs: number): LabInterviewInput;
  /**
   * What its fields give a client that builds the input from its config, Realtime's, which runs
   * provider-led alone; none for a Conversation no such client runs.
   */
  clientConfig: ((fields: LabConversationFields) => LabConversationConfig) | null;
  /** The Conversation's fields in the page's Settings, beside the duration. */
  Settings: ((props: LabConversationEditorProps) => ReactNode) | null;
  /** The Conversation's fields in the page's Prompt section. */
  Prompt: (props: LabConversationEditorProps) => ReactNode;
}>;

function readyPrompt(fields: LabConversationFields): string {
  return fields.livePrompt.status === "ready" ? fields.livePrompt.prompt : "";
}

// ---------------------------------------------------------------------------------------------
// Provider-led

const providerLedInitialDraft: ProviderLedDraft = {
  contract: "provider-led-input/v1",
  finishToolDescription: defaultFinishToolDescription,
  farewell: "",
  maximumClosingDurationMs: 45_000,
};

/** The combination's provider-led fields; its starting ones should it hold another editor's. */
function providerLedDraft(fields: LabConversationFields): ProviderLedDraft {
  return fields.draft.contract === "provider-led-input/v1" ? fields.draft : providerLedInitialDraft;
}

function providerLedConfig(fields: LabConversationFields): LabConversationConfig {
  const draft = providerLedDraft(fields);

  return {
    instructions: readyPrompt(fields),
    finishToolDescription: draft.finishToolDescription,
    farewell: draft.farewell,
    maximumClosingDurationMs: draft.maximumClosingDurationMs,
  };
}

/**
 * The fields with another farewell. The `finish` tool's description follows it while it is one
 * of Lab's two defaults: with a farewell, the one that leaves the goodbye to it; without, the one
 * that says the instructions' closing message. An edited description stays.
 */
function withProviderLedFarewell(draft: ProviderLedDraft, farewell: string): ProviderLedDraft {
  const hasFarewell = farewell.trim().length > 0;
  const { finishToolDescription } = draft;

  if (hasFarewell && finishToolDescription === defaultFinishToolDescription)
    return { ...draft, farewell, finishToolDescription: defaultFarewellFinishToolDescription };

  if (!hasFarewell && finishToolDescription === defaultFarewellFinishToolDescription)
    return { ...draft, farewell, finishToolDescription: defaultFinishToolDescription };

  return { ...draft, farewell };
}

/**
 * The provider-led setup: the instructions from Lab's saved prompts, the `finish` tool's
 * description, an optional farewell and the closing's maximum duration.
 */
const providerLedEditor: LabConversationEditor = {
  inputContract: "provider-led-input/v1",
  savedPrompts: true,
  initialDraft: providerLedInitialDraft,
  build: (fields, maxDurationMs) =>
    providerLedInputBuilder.build({ ...providerLedConfig(fields), maxDurationMs }),
  clientConfig: providerLedConfig,
  Settings: (props) => {
    const draft = providerLedDraft(props.fields);

    return (
      <ClosingDurationField
        seconds={String(draft.maximumClosingDurationMs / 1000)}
        disabled={props.disabled}
        onChange={(seconds) => {
          const value = Number(seconds);

          if (Number.isSafeInteger(value) && value > 0 && value <= 3600)
            props.onFieldsChange({ draft: { ...draft, maximumClosingDurationMs: value * 1000 } });
        }}
      />
    );
  },
  Prompt: (props) => {
    const { fields, onFieldsChange, disabled } = props;
    const draft = providerLedDraft(fields);

    return (
      <>
        <InstructionsField label="Working prompt" {...props} />
        <FinishDescriptionField
          value={draft.finishToolDescription}
          disabled={disabled}
          onChange={(finishToolDescription) =>
            onFieldsChange({ draft: { ...draft, finishToolDescription } })
          }
        />
        <FarewellField
          value={draft.farewell}
          disabled={disabled}
          onChange={(farewell) =>
            onFieldsChange({ draft: withProviderLedFarewell(draft, farewell) })
          }
        />
      </>
    );
  },
};

// ---------------------------------------------------------------------------------------------
// Ordered steps

const orderedStepsInitialDraft: OrderedStepsDraft = {
  contract: "ordered-steps-input/v1",
  ...orderedStepsStarterDraft,
};

/** The combination's ordered-steps form; the starter should it hold another editor's. */
function orderedStepsDraft(fields: LabConversationFields): OrderedStepsDraft {
  return fields.draft.contract === "ordered-steps-input/v1"
    ? fields.draft
    : orderedStepsInitialDraft;
}

/** How the form names each problem that keeps its input from Runtime's check. */
function describeProblem({ code, step }: OrderedStepsProblem): string {
  const name = `Step ${step ?? ""}`;

  switch (code) {
    case "invalid_duration":
      return "Choose the interview's duration.";
    case "invalid_closing_duration":
      return "Enter the maximum closing duration as a whole number of seconds from 1 to 3600, or leave it blank.";
    case "no_steps":
      return "Add at least one step.";
    case "blank_step_id":
      return `${name} needs an ID.`;
    case "untrimmed_step_id":
      return `${name}'s ID cannot start or end with a space.`;
    case "reserved_step_id":
      return `${name} cannot take the ID closing, which names the closing.`;
    case "duplicate_step_id":
      return `${name}'s ID is already another step's: each step needs its own.`;
    case "blank_step_instructions":
      return `${name} needs instructions.`;
    case "invalid_max_turns":
      return `${name}'s max turns must be a whole number of 1 or more, or unbounded.`;
    case "step_complete_description_required":
      return `${name} may take more than one turn: it needs a step complete description, its own or the flow's.`;
  }
}

/**
 * The ordered-steps setup: instructions shared by every step, when a step is complete and when the
 * participant wants to stop, an optional farewell, and the steps in order, which can be added,
 * removed and moved, each with its ID, instructions, turns and own descriptions. It starts from
 * Lab's starter, and keeps no saved prompt.
 */
const orderedStepsEditor: LabConversationEditor = {
  inputContract: "ordered-steps-input/v1",
  savedPrompts: false,
  initialDraft: orderedStepsInitialDraft,
  build: (fields, maxDurationMs) =>
    buildOrderedStepsInput(orderedStepsDraft(fields), maxDurationMs),
  clientConfig: null,
  Settings: (props) => {
    const draft = orderedStepsDraft(props.fields);

    return (
      <ClosingDurationField
        seconds={draft.maximumClosingDuration}
        optional
        disabled={props.disabled}
        onChange={(maximumClosingDuration) =>
          props.onFieldsChange({ draft: { ...draft, maximumClosingDuration } })
        }
      />
    );
  },
  Prompt: OrderedStepsForm,
};

function OrderedStepsForm({ fields, onFieldsChange, disabled }: LabConversationEditorProps) {
  const draft = orderedStepsDraft(fields);
  const change = (next: Partial<LabOrderedStepsDraft>) =>
    onFieldsChange({ draft: { ...draft, ...next } });
  const changeStep = (key: number, next: Partial<LabOrderedStepDraft>) =>
    change({ steps: draft.steps.map((step) => (step.key === key ? { ...step, ...next } : step)) });
  const move = (from: number, to: number) => {
    const steps = [...draft.steps];
    const [moved] = steps.splice(from, 1);

    if (moved !== undefined) steps.splice(to, 0, moved);
    change({ steps });
  };
  const problem = orderedStepsProblem(draft);

  return (
    <>
      <TextField
        id="ordered-steps-instructions"
        label="Shared instructions (optional)"
        help="Put ahead of each step's instructions."
        large
        value={draft.instructions}
        disabled={disabled}
        onChange={(instructions) => change({ instructions })}
      />
      <TextField
        id="ordered-steps-step-complete"
        label="Step complete description"
        help="What the decision model judges after each turn of a step that may take more than one. A step's own replaces it."
        value={draft.stepCompleteDescription}
        disabled={disabled}
        onChange={(stepCompleteDescription) => change({ stepCompleteDescription })}
      />
      <TextField
        id="ordered-steps-wants-to-stop"
        label="Wants to stop description (optional)"
        help="When the participant wants to stop, which ends the conversation early. Blank, they cannot stop it early."
        value={draft.wantsToStopDescription}
        disabled={disabled}
        onChange={(wantsToStopDescription) => change({ wantsToStopDescription })}
      />
      <FarewellField
        value={draft.farewell}
        disabled={disabled}
        onChange={(farewell) => change({ farewell })}
      />
      <section className="ordered-steps" aria-labelledby="ordered-steps-heading">
        <h3 id="ordered-steps-heading">Steps</h3>
        <ol className="ordered-steps-list">
          {draft.steps.map((step, index) => (
            <OrderedStepFields
              key={step.key}
              step={step}
              number={index + 1}
              isFirst={index === 0}
              isLast={index === draft.steps.length - 1}
              disabled={disabled}
              onChange={(next) => changeStep(step.key, next)}
              onMoveUp={() => move(index, index - 1)}
              onMoveDown={() => move(index, index + 1)}
              onRemove={() => change({ steps: draft.steps.filter(({ key }) => key !== step.key) })}
            />
          ))}
        </ol>
        <Button
          type="button"
          variant="outline"
          disabled={disabled}
          onClick={() => change({ steps: [...draft.steps, blankOrderedStep(draft.steps)] })}
        >
          Add step
        </Button>
        {problem === null ? null : (
          <p data-testid="ordered-steps-problem" role="alert">
            {describeProblem(problem)}
          </p>
        )}
      </section>
    </>
  );
}

function OrderedStepFields({
  step,
  number,
  isFirst,
  isLast,
  disabled,
  onChange,
  onMoveUp,
  onMoveDown,
  onRemove,
}: Readonly<{
  step: LabOrderedStepDraft;
  number: number;
  isFirst: boolean;
  isLast: boolean;
  disabled: boolean;
  onChange: (next: Partial<LabOrderedStepDraft>) => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onRemove: () => void;
}>) {
  const id = `ordered-step-${step.key}`;

  return (
    <li className="ordered-step" data-step-id={step.id}>
      <fieldset className="ordered-step-fields">
        <legend>Step {number}</legend>
        <Field className="run-setting-field">
          <FieldLabel htmlFor={`${id}-id`}>ID</FieldLabel>
          <input
            id={`${id}-id`}
            className="live-number-input"
            type="text"
            value={step.id}
            disabled={disabled}
            onChange={(event) => onChange({ id: event.currentTarget.value })}
          />
        </Field>
        <TextField
          id={`${id}-instructions`}
          label="Instructions"
          value={step.instructions}
          disabled={disabled}
          onChange={(instructions) => onChange({ instructions })}
        />
        <div className="ordered-step-turns">
          <Field className="run-setting-field">
            <FieldLabel htmlFor={`${id}-max-turns`}>Max turns</FieldLabel>
            <input
              id={`${id}-max-turns`}
              className="live-number-input"
              type="number"
              min={1}
              step={1}
              value={step.maxTurns}
              disabled={disabled || step.unbounded}
              onChange={(event) => onChange({ maxTurns: event.currentTarget.value })}
            />
          </Field>
          <label className="ordered-step-unbounded" htmlFor={`${id}-unbounded`}>
            <input
              id={`${id}-unbounded`}
              type="checkbox"
              checked={step.unbounded}
              disabled={disabled}
              onChange={(event) => onChange({ unbounded: event.currentTarget.checked })}
            />
            Unbounded
          </label>
        </div>
        <details className="ordered-step-overrides">
          <summary>Step&apos;s own descriptions (optional)</summary>
          <TextField
            id={`${id}-step-complete`}
            label="Step complete description"
            help="Blank, the flow's applies."
            value={step.stepCompleteDescription}
            disabled={disabled}
            onChange={(stepCompleteDescription) => onChange({ stepCompleteDescription })}
          />
          <TextField
            id={`${id}-wants-to-stop`}
            label="Wants to stop description"
            help="Blank, the flow's applies."
            value={step.wantsToStopDescription}
            disabled={disabled}
            onChange={(wantsToStopDescription) => onChange({ wantsToStopDescription })}
          />
        </details>
        <div className="ordered-step-actions">
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label={`Move step ${number} up`}
            disabled={disabled || isFirst}
            onClick={onMoveUp}
          >
            Move up
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label={`Move step ${number} down`}
            disabled={disabled || isLast}
            onClick={onMoveDown}
          >
            Move down
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label={`Remove step ${number}`}
            disabled={disabled}
            onClick={onRemove}
          >
            Remove
          </Button>
        </div>
      </fieldset>
    </li>
  );
}

// ---------------------------------------------------------------------------------------------
// Editors

/** Lab's editors by the input format each makes; Lab offers exactly the entries they accept. */
const labConversationEditors: ReadonlyMap<string, LabConversationEditor> = new Map(
  [providerLedEditor, orderedStepsEditor].map((editor) => [editor.inputContract, editor]),
);

/** The page shows the provider-led fields until the catalog is loaded and an entry selected. */
export const defaultLabConversationEditor: LabConversationEditor = providerLedEditor;

/** The editor of a catalog entry's input format, or `undefined` when Lab has none. */
export function findLabConversationEditor(
  entry: Readonly<{ inputContract: string }> | undefined,
): LabConversationEditor | undefined {
  return entry === undefined ? undefined : labConversationEditors.get(entry.inputContract);
}

// ---------------------------------------------------------------------------------------------
// Fields

function InstructionsField({
  label,
  fields,
  onFieldsChange,
  instructionsDisabled,
  savedPrompts,
}: LabConversationEditorProps & { label: string }) {
  const { livePrompt } = fields;
  // The saved prompts explain why no prompt is loaded.
  const showsUnavailable = savedPrompts !== undefined && livePrompt.status === "unavailable";

  return (
    <>
      {savedPrompts}
      <Field className="run-setting-field live-prompt-editor-field">
        <FieldLabel htmlFor="live-prompt-editor">{label}</FieldLabel>
        <textarea
          id="live-prompt-editor"
          className="live-prompt-editor"
          value={livePrompt.status === "ready" ? livePrompt.prompt : ""}
          onChange={(event) =>
            onFieldsChange({ livePrompt: { status: "ready", prompt: event.currentTarget.value } })
          }
          disabled={livePrompt.status !== "ready" || instructionsDisabled}
          aria-describedby={showsUnavailable ? "live-prompt-message" : undefined}
        />
        {showsUnavailable ? (
          <p id="live-prompt-message" role="alert">
            {livePrompt.message}
          </p>
        ) : null}
      </Field>
    </>
  );
}

type TextProps = Readonly<{
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}>;

/** A text the Conversation takes, with what it is for below it. */
function TextField({
  id,
  label,
  help,
  large = false,
  value,
  disabled,
  onChange,
}: TextProps & Readonly<{ id: string; label: string; help?: string; large?: boolean }>) {
  return (
    <Field className="run-setting-field">
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <textarea
        id={id}
        className={large ? "ordered-steps-text ordered-steps-text-large" : "ordered-steps-text"}
        value={value}
        aria-describedby={help === undefined ? undefined : `${id}-help`}
        onChange={(event) => onChange(event.currentTarget.value)}
        disabled={disabled}
      />
      {help === undefined ? null : <p id={`${id}-help`}>{help}</p>}
    </Field>
  );
}

function FinishDescriptionField({ value, disabled, onChange }: TextProps) {
  return (
    <Field className="run-setting-field live-prompt-editor-field">
      <FieldLabel htmlFor="live-finish-description">Finish tool description</FieldLabel>
      <textarea
        id="live-finish-description"
        className="live-prompt-editor"
        value={value}
        onChange={(event) => onChange(event.currentTarget.value)}
        disabled={disabled}
      />
    </Field>
  );
}

/** The sentence the closing says, exactly: no model generates it. Blank means no farewell. */
function FarewellField({ value, disabled, onChange }: TextProps) {
  return (
    <Field className="run-setting-field">
      <FieldLabel htmlFor="live-farewell">Farewell (optional)</FieldLabel>
      <input
        id="live-farewell"
        type="text"
        value={value}
        placeholder="No farewell"
        aria-describedby="live-farewell-help"
        onChange={(event) => onChange(event.currentTarget.value)}
        disabled={disabled}
      />
      <p id="live-farewell-help">
        Spoken word for word once the conversation ends. Leave it blank for no farewell.
      </p>
    </Field>
  );
}

/**
 * The closing's own maximum duration, in seconds, which follows the conversation's duration; an
 * optional one may be left blank for Runtime's 45 s.
 */
function ClosingDurationField({
  seconds,
  optional = false,
  disabled,
  onChange,
}: Readonly<{
  seconds: string;
  optional?: boolean;
  disabled: boolean;
  onChange: (seconds: string) => void;
}>) {
  return (
    <Field>
      <FieldLabel htmlFor="maximum-closing-duration">
        {optional
          ? "Maximum closing duration (seconds, optional)"
          : "Maximum closing duration (seconds)"}
      </FieldLabel>
      <input
        id="maximum-closing-duration"
        data-testid="maximum-closing-duration"
        type="number"
        min={1}
        max={3600}
        step={1}
        value={seconds}
        placeholder={optional ? "45" : undefined}
        disabled={disabled}
        onChange={(event) => onChange(event.currentTarget.value)}
      />
    </Field>
  );
}
