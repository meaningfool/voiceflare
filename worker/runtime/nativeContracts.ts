import type * as Redacted from "effect/Redacted";

/**
 * The Runtime's credentials as one set, by name, such as `OPENAI_API_KEY`: each provider
 * declares the credentials it needs and takes its own from the set. A credential is present when
 * it is set and not empty. Each is `Redacted`, so that logging, printing or serializing the set
 * shows `<redacted>`: only a driver reads a key's value, where it builds a request.
 */
export type ExecutionCredentials = Readonly<Record<string, Redacted.Redacted<string>>>;
