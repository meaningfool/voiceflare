import type { ReactNode } from "react";

import { Field, FieldLabel } from "@/apps/lab/components/ui/field";
import { providerLedInputBuilder, type LabInterviewInputBuilder } from "./data/conversationPresets";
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

/** The Conversation fields the Lab page keeps; the selected Conversation's editor shows them. */
export type LabConversationFields = Readonly<{
  livePrompt: LiveInterviewPromptState;
  finishToolDescription: string;
  /** The closing's farewell; blank means none. */
  farewell: string;
  maximumClosingDurationMs: number;
}>;

/** What the selected Conversation's fields give the Lab client's config. */
export type LabConversationConfig = Pick<
  LabInterviewConfig,
  "instructions" | "finishToolDescription" | "farewell" | "maximumClosingDurationMs"
>;

export type LabConversationEditorProps = Readonly<{
  fields: LabConversationFields;
  onFieldsChange: (change: Partial<LabConversationFields>) => void;
  /** Locks the fields: while a run is starting, live or ending, and while a prompt is saved. */
  disabled: boolean;
  /** Locks the instructions, which the page may keep editable while a run is live. */
  instructionsDisabled: boolean;
  /** Lab's saved prompts, offered above the instructions when the page has them. */
  savedPrompts?: ReactNode;
}>;

/**
 * One Conversation's Lab editor: its fields, shown on the page of either execution, and its
 * completeness check, which is the Conversation's input builder's check.
 */
export type LabConversationEditor = Readonly<{
  builder: LabInterviewInputBuilder;
  config(fields: LabConversationFields): LabConversationConfig;
  /** The Conversation's fields in the page's Settings, beside the duration. */
  Settings: ((props: LabConversationEditorProps) => ReactNode) | null;
  /** The Conversation's fields in the page's Prompt section. */
  Prompt: (props: LabConversationEditorProps) => ReactNode;
}>;

function readyPrompt(fields: LabConversationFields): string {
  return fields.livePrompt.status === "ready" ? fields.livePrompt.prompt : "";
}

/**
 * The provider-led setup: the instructions from Lab's saved prompts, the `finish` tool's
 * description, an optional farewell and the closing's maximum duration.
 */
const providerLedEditor: LabConversationEditor = {
  builder: providerLedInputBuilder,
  config: (fields) => ({
    instructions: readyPrompt(fields),
    finishToolDescription: fields.finishToolDescription,
    farewell: fields.farewell,
    maximumClosingDurationMs: fields.maximumClosingDurationMs,
  }),
  Settings: ClosingDurationField,
  Prompt: (props) => (
    <>
      <InstructionsField label="Working prompt" {...props} />
      <FinishDescriptionField {...props} />
      <FarewellField {...props} />
    </>
  ),
};

/** Lab's editors by the input format each makes; Lab offers exactly the entries they accept. */
const labConversationEditors: ReadonlyMap<string, LabConversationEditor> = new Map(
  [providerLedEditor].map((editor) => [editor.builder.inputContract, editor]),
);

/** The page shows the provider-led fields until the catalog is loaded and an entry selected. */
export const defaultLabConversationEditor: LabConversationEditor = providerLedEditor;

/** The editor of a catalog entry's input format, or `undefined` when Lab has none. */
export function findLabConversationEditor(
  entry: Readonly<{ inputContract: string }> | undefined,
): LabConversationEditor | undefined {
  return entry === undefined ? undefined : labConversationEditors.get(entry.inputContract);
}

/** Whether the editor's fields make a complete input for a conversation of this duration. */
export function isLabConversationComplete(
  editor: LabConversationEditor,
  fields: LabConversationFields,
  maxDurationMs: number,
): boolean {
  try {
    editor.builder.build({ ...editor.config(fields), maxDurationMs });

    return true;
  } catch {
    return false;
  }
}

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

function FinishDescriptionField({ fields, onFieldsChange, disabled }: LabConversationEditorProps) {
  return (
    <Field className="run-setting-field live-prompt-editor-field">
      <FieldLabel htmlFor="live-finish-description">Finish tool description</FieldLabel>
      <textarea
        id="live-finish-description"
        className="live-prompt-editor"
        value={fields.finishToolDescription}
        onChange={(event) => onFieldsChange({ finishToolDescription: event.currentTarget.value })}
        disabled={disabled}
      />
    </Field>
  );
}

/** The sentence the closing says, exactly: no model generates it. Blank means no farewell. */
function FarewellField({ fields, onFieldsChange, disabled }: LabConversationEditorProps) {
  return (
    <Field className="run-setting-field">
      <FieldLabel htmlFor="live-farewell">Farewell (optional)</FieldLabel>
      <input
        id="live-farewell"
        type="text"
        value={fields.farewell}
        placeholder="No farewell"
        aria-describedby="live-farewell-help"
        onChange={(event) => onFieldsChange({ farewell: event.currentTarget.value })}
        disabled={disabled}
      />
      <p id="live-farewell-help">
        Spoken word for word once the conversation ends. Leave it blank for no farewell.
      </p>
    </Field>
  );
}

/** The closing's own maximum duration, which follows the conversation's duration. */
function ClosingDurationField({ fields, onFieldsChange, disabled }: LabConversationEditorProps) {
  return (
    <Field>
      <FieldLabel htmlFor="maximum-closing-duration">Maximum closing duration (seconds)</FieldLabel>
      <input
        id="maximum-closing-duration"
        data-testid="maximum-closing-duration"
        type="number"
        min={1}
        max={3600}
        step={1}
        value={fields.maximumClosingDurationMs / 1000}
        disabled={disabled}
        onChange={(event) => {
          const value = Number(event.currentTarget.value);

          if (Number.isSafeInteger(value) && value > 0 && value <= 3600)
            onFieldsChange({ maximumClosingDurationMs: value * 1000 });
        }}
      />
    </Field>
  );
}
