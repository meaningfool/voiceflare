import type { LabRealtimeSettings } from "./labRealtimeSettings";
import type {
  LabInterviewClient,
  LabInterviewConfig,
  LabInterviewStartRequest,
} from "../interviewClient";

/** The Realtime client's interview: the shared config and Realtime's settings, every one. */
type LabRealtimeClientConfig = LabInterviewConfig & {
  realtimeSettings: LabRealtimeSettings;
};

export type LabRealtimeClientStartRequest = LabInterviewStartRequest<LabRealtimeClientConfig>;

export type LabRealtimeClient = LabInterviewClient<LabRealtimeClientConfig>;
