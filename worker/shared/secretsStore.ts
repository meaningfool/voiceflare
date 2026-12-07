// How Runtime reads a Secrets Store secret the stack binds it under its own name
// (stack/secrets.ts), when an operation needs it.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { consoleLog, type StructuredLogSink } from "./structuredLog.ts";

/** A Secrets Store binding: `get()` reads the secret's value. */
export type SecretsStoreBinding = Readonly<{ get(): Promise<string> }>;

/**
 * What a Worker logs, as one structured line (`worker/shared/structuredLog.ts`), when the store
 * does not answer for a secret.
 */
export type SecretUnavailable = Readonly<Record<string, string>>;

/**
 * A secret's value from its binding: none when the stage binds none, or when the store does not
 * answer, which `unavailable` logs on `log`, the console's error stream unless a caller gives
 * another. `get` is called with no argument: an abort signal would not cross to the store.
 */
export const readStoredSecret = (
  binding: SecretsStoreBinding | undefined,
  unavailable: SecretUnavailable,
  log: StructuredLogSink = consoleLog,
): Effect.Effect<Option.Option<Redacted.Redacted<string>>> =>
  binding === undefined
    ? Effect.succeedNone
    : Effect.tryPromise(() => binding.get()).pipe(
        Effect.map((value) => Option.some(Redacted.make(value))),
        Effect.catch(() =>
          Effect.sync(() => {
            log.error(unavailable);

            return Option.none<Redacted.Redacted<string>>();
          }),
        ),
      );

/** A secret's value as text, as the Worker's operations read it; missing when it has none. */
export const storedSecretText = (secret: Option.Option<Redacted.Redacted<string>>) =>
  Option.getOrUndefined(Option.map(secret, Redacted.value));
