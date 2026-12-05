/**
 * A substitute for Lab's presets (`src/apps/lab/content/presets.ts`): the same exports with other
 * texts, so a test can run Lab on content that is not its own.
 */

/** The `finish` tool's description. */
export const defaultFinishToolDescription = `End the interview when the participant asks to stop, even if questions
remain, or after the final question and any needed follow-ups have
been answered.

IMPORTANT: Utter the closing message provided in the prompt verbatim (no addition or rephrasing), then call this
tool in the same response.

Do not ask another question or request confirmation.`;
