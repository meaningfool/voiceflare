/**
 * The texts Lab offers in its editor and sends when they are left as they are: the `finish`
 * tool's description. This folder is voiceflare's own content: a refresh of the copied code keeps
 * it.
 */

/** The `finish` tool's description, for instructions that end with their own closing message. */
export const defaultFinishToolDescription = `Ends the interview. Call it once the interview is complete, or as soon as the participant asks to stop, even if questions remain.

In the same response, first say the closing message from your instructions, word for word and with nothing added, then call this tool.

Do not ask another question or ask the participant to confirm.`;

/** The `finish` tool's description when the run speaks its own farewell after the call. */
export const defaultFarewellFinishToolDescription = `Ends the interview. Call it once the interview is complete, or as soon as the participant asks to stop, even if questions remain.

Do not say a closing message or goodbye in the response that calls this tool. The farewell is spoken separately, after the call.

Do not ask another question or ask the participant to confirm.`;
