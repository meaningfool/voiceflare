import type { ProviderLedInput } from "../../../../worker/shared/contracts/providerLedInput.ts";
import { defaultFinishToolDescription } from "../content/presets.ts";

/** A field the Conversation's input requires: present and not blank. */
function complete(text: string | undefined): text is string {
  return text !== undefined && text.trim().length > 0;
}

/**
 * The provider-led input, `provider-led-input/v1`: the instructions, the `finish` tool's
 * description, the duration and the closing's cap, and the farewell when it is not blank. A blank
 * farewell means none: the closing then speaks nothing of its own.
 */
export function createProviderLedInput(
  instructions: string | undefined,
  finishToolDescription: string | undefined = defaultFinishToolDescription,
  durationMs = 300_000,
  maximumClosingDurationMs = 45_000,
  farewell?: string,
): ProviderLedInput {
  if (!complete(instructions)) throw new Error("blank_raw_instructions");

  if (!complete(finishToolDescription)) throw new Error("blank_finish_tool_description");
  const input: ProviderLedInput = {
    contract: "provider-led-input/v1",
    instructions,
    finishToolDescription,
    durationMs,
    maximumClosingDurationMs,
  };

  return complete(farewell) ? { ...input, farewell } : input;
}

/** The Lab settings a Conversation's input is built from. */
export type LabInterviewInputFields = Readonly<{
  instructions?: string | undefined;
  finishToolDescription?: string | undefined;
  /** The closing's farewell; blank or absent, the closing speaks none. */
  farewell?: string | undefined;
  maximumClosingDurationMs?: number | undefined;
  /** The conversation's duration, before its closing. */
  maxDurationMs: number;
}>;

export type LabInterviewInput = ProviderLedInput;

/** One Conversation's input builder, which the Lab client and its Lab editor use. */
export type LabInterviewInputBuilder = Readonly<{
  /** The input format the builder makes, which the Conversation's catalog entries accept. */
  inputContract: LabInterviewInput["contract"];
  /** The Conversation's input; incomplete fields are refused with a clear error, never filled. */
  build(fields: LabInterviewInputFields): LabInterviewInput;
}>;

export const providerLedInputBuilder: LabInterviewInputBuilder = {
  inputContract: "provider-led-input/v1",
  build: (fields) =>
    createProviderLedInput(
      fields.instructions,
      fields.finishToolDescription,
      fields.maxDurationMs,
      fields.maximumClosingDurationMs,
      fields.farewell,
    ),
};

const labInterviewInputBuilders: ReadonlyMap<string, LabInterviewInputBuilder> = new Map([
  ["provider-led", providerLedInputBuilder],
]);

/** The selected Conversation's builder, or `undefined` when Lab has none for it. */
export function findLabInterviewInputBuilder(
  selection: { conversation: { id: string } } | undefined,
): LabInterviewInputBuilder | undefined {
  return selection === undefined
    ? undefined
    : labInterviewInputBuilders.get(selection.conversation.id);
}
