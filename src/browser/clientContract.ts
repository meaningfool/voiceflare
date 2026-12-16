// voiceflare's public client contract: what an application client builds on besides the Lab page,
// EventPulse first. Knip reads this module as an entry of what ships (knip.jsonc), so each name
// exported here is public library API, kept even where the Lab page does not use it, while every
// other export of these modules stays under Knip's check. Add a name only for a contract an
// application client uses; the testing policy says why such a contract is not deleted because the
// Lab does not need it.
export { BrowserConversationSession, type BrowserEndingStrategy } from "./conversationSession.ts";
export { WsMediaSession, type WsMediaAudio, type WsMediaPorts } from "./wsMediaSession.ts";
export type { BrowserClock } from "./browserClock.ts";
export {
  decodeRuntimeEnding,
  RuntimeEnding,
  type RuntimeEndingStrategy,
} from "../../worker/shared/contracts/runtimeEnding.ts";
