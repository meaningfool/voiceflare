// Lab's fixed local port, when `pnpm dev` gives one: the page's origin is then known before the
// stack starts (stack/environment.ts, `labPort`), and Lab answers only on that port
// (worker/lab/labAccess.ts). Read by Lab's props (stack/lab.ts); a started Worker reads nothing
// here.
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { stageVariables } from "./stageVariables.ts";

/** Lab's `dev` props: its fixed port, or none, when Alchemy picks a free one. */
export type LabDevPort = { dev?: { port: number; strictPort: true } };

/** The `dev` props that fix Lab's local port, or none. */
export const labDevPort = Effect.gen(function* () {
  const port = yield* Config.option(Config.Port(stageVariables.labPort)).pipe(Effect.orDie);

  return Option.match(port, {
    onNone: (): LabDevPort => ({}),
    onSome: (value): LabDevPort => ({ dev: { port: value, strictPort: true } }),
  });
});

/**
 * Lab's access settings on the stage (worker/lab/labAccess.ts), as its bindings: its fixed port,
 * when `pnpm dev` gives one, and the extra local origin the developer allows, when configured.
 */
export const labAccessBindings = Effect.gen(function* () {
  const port = yield* Config.option(Config.Port(stageVariables.labPort)).pipe(Effect.orDie);

  const origin = yield* Config.option(Config.String(stageVariables.labAllowedOrigin)).pipe(
    Effect.orDie,
  );

  return {
    ...Option.match(port, { onNone: () => ({}), onSome: (value) => ({ LAB_PORT: String(value) }) }),
    ...Option.match(origin, { onNone: () => ({}), onSome: (value) => ({ ALLOWED_ORIGIN: value }) }),
  };
});
