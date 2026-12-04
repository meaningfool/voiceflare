// A Worker's secret on a local stage, held in workerd's Secrets Store simulator: the Worker binds it
// in its `env` props under the name its code reads, and reads it with the binding's `get()`.
//
// Alchemy evaluates a Worker's props when it plans and again when the Worker starts; a started
// Worker reads none of them, so each read here is harmless there.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

/** A secret a Worker binds: its logical id, the binding's name, and its name in the store. */
export type StoreSecret = Readonly<{ id: string; binding: string; name: string }>;

/**
 * The Secrets Store secret that holds `secret`, or nothing: declared with the value the
 * environment sets under the binding's name, which Alchemy seeds into workerd's Secrets Store
 * simulator. Without one, it binds nothing.
 */
export const storeSecret = (secret: StoreSecret) =>
  Effect.gen(function* () {
    // In the started Worker this name holds the binding itself, which is no string: nothing.
    const value = yield* Config.option(Config.Redacted(secret.binding)).pipe(
      Effect.orElseSucceed(() => Option.none()),
    );

    if (Option.isNone(value)) return Option.none();
    // A local store of its own: workerd's simulator keeps each store in one SQLite file, which
    // refuses a write while another process writes it, as two secrets created or deleted together
    // would (SQLITE_BUSY).
    const store = yield* Cloudflare.SecretsStore.Store(`${secret.id}Store`);

    return Option.some(
      yield* Cloudflare.SecretsStore.Secret(secret.id, {
        store,
        name: secret.name,
        value: value.value,
      }),
    );
  });
