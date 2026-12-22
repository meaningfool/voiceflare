import { createLabConversationStore } from "./data/conversationCatalog";
import "./styles.css";

import { createOpenAiLabRealtimeClient } from "./realtimeClient/openAiLabRealtimeClient";
import { createLabWsMediaClient } from "./wsMediaClient/labWsMediaClient";
import { readBrowserConfig } from "./data/browserConfig";
import { createWorkerLabRunStore } from "./data/labRunStore";
import { mountDirectRunner } from "./directRunner";
import { mountInterviewLab } from "./InterviewLab";
import { createLabPromptStore } from "./labPrompts";

export function mountConfiguredInterviewLab(appRoot: HTMLElement): void {
  const browserConfig = readBrowserConfig();

  const labRunStore =
    browserConfig.labWorkerUrl === null
      ? null
      : createWorkerLabRunStore(browserConfig.labWorkerUrl);

  const labRealtimeClient =
    labRunStore === null || browserConfig.labWorkerUrl === null
      ? null
      : createOpenAiLabRealtimeClient({
          labWorkerUrl: browserConfig.labWorkerUrl,
        });

  mountInterviewLab({
    appRoot,
    labRunStore,
    labRealtimeClient,
    labWsMediaClient:
      labRunStore === null || browserConfig.labWorkerUrl === null
        ? null
        : createLabWsMediaClient({ labWorkerUrl: browserConfig.labWorkerUrl }),
    labConversationStore:
      browserConfig.labWorkerUrl === null
        ? null
        : createLabConversationStore(browserConfig.labWorkerUrl),
    labPromptStore:
      browserConfig.labWorkerUrl === null ? null : createLabPromptStore(browserConfig.labWorkerUrl),
  });
}

/**
 * Mounts Lab's direct runner, which starts a `ws-media-v1` Run from a raw JSON Start through
 * Lab's own `ws-media-v1` client (`directRunner.ts`).
 */
export function mountConfiguredDirectRunner(appRoot: HTMLElement): void {
  const { labWorkerUrl } = readBrowserConfig();

  mountDirectRunner({
    appRoot,
    labRunStore: labWorkerUrl === null ? null : createWorkerLabRunStore(labWorkerUrl),
    labWsMediaClient: labWorkerUrl === null ? null : createLabWsMediaClient({ labWorkerUrl }),
  });
}
