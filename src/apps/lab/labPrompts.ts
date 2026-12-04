import { requestLab, type LabFetch } from "./data/labApiClient";
import {
  createInterviewPromptProvenance,
  type InterviewPromptProvenance,
} from "./data/interviewPrompt";

export type LabPromptOption = {
  id: string;
  fileName: string;
  content: string;
  provenance: InterviewPromptProvenance;
};

type LabPrompt = Readonly<{ id: string; fileName: string; content: string }>;

const toOption = ({ id, fileName, content }: LabPrompt): LabPromptOption => ({
  id,
  fileName,
  content,
  provenance: createInterviewPromptProvenance({ promptId: id, content }),
});

export function createLabPromptStore(baseUrl: string, fetchImpl?: LabFetch) {
  const options = { fetchImpl };

  return {
    listLabPrompts: () =>
      requestLab(baseUrl, "GET /_api/prompts", (lab) => lab.storage.listPrompts(), options).then(
        (prompts) => prompts.map(toOption),
      ),
    createLabPrompt: (name: string, content: string) =>
      requestLab(
        baseUrl,
        "POST /_api/prompts",
        (lab) => lab.storage.createPrompt({ payload: { name, content } }),
        options,
      ).then(toOption),
    updateLabPrompt: (id: string, content: string) =>
      requestLab(
        baseUrl,
        "PATCH /_api/prompts/:promptId",
        (lab) => lab.storage.updatePrompt({ params: { promptId: id }, payload: { content } }),
        options,
      ).then(toOption),
  };
}

export type LabPromptStore = ReturnType<typeof createLabPromptStore>;
