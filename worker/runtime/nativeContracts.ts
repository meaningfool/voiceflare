/**
 * The Runtime's credentials as one set, by name, such as `OPENAI_API_KEY`: each provider
 * declares the credentials it needs and takes its own from the set. A credential is present when
 * it is set and not empty.
 */
export type ExecutionCredentials = Readonly<Record<string, string>>;
