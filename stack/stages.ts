// VoiceFlare's stages. Every stage VoiceFlare's commands run is local: `pnpm dev` runs the stack
// under `alchemy dev` on the `local` stage, the steady harness tests on one shared stage and the
// restart test on a stage of its own (stack/harness.ts). None deploys: outside Alchemy's local mode
// the stack declares the standalone Runtime alone (alchemy.run.ts), which only the stack's tests
// plan, offline.

/** The stack's name (alchemy.run.ts), under which `.alchemy/state` keeps each stage's state. */
export const stackName = "VoiceFlare";

/** The stage `pnpm dev` runs, whose Workers take the project's own names. */
export const devStage = "local";

/**
 * A Worker's, database's or secret's local name: `voiceflare-<resource>` on `pnpm dev`'s stage,
 * and `voiceflare-<stage>-<resource>` on any other, so two stages never share a local Worker's
 * name.
 */
export const physicalName = (stage: string, resource: string) =>
  stage === devStage ? `voiceflare-${resource}` : `voiceflare-${stage}-${resource}`;

/** The Secrets Store secret's name for OpenAI's API key, which Runtime reads (stack/runtime.ts). */
export const openAiApiKeyName = (stage: string) => physicalName(stage, "openai-api-key");
