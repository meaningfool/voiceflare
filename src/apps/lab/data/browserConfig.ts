import { Schema } from "effect";

export type BrowserConfig = {
  labWorkerUrl: string | null;
};

/** Vite's environment as the Lab reads it: its Worker's URL, when one is set. */
const BrowserEnvironment = Schema.Struct({
  VITE_LAB_WORKER_URL: Schema.optionalKey(Schema.String),
});

const readBrowserEnvironment = Schema.decodeUnknownSync(BrowserEnvironment);

export function readBrowserConfig(): BrowserConfig {
  const environment = readBrowserEnvironment(import.meta.env);
  const labWorkerUrl = environment.VITE_LAB_WORKER_URL?.trim();

  return { labWorkerUrl: labWorkerUrl || null };
}
