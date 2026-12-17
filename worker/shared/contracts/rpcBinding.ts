// An owned Worker's typed RPC methods as a service binding carries them, before the caller's
// Alchemy RPC stub (`RpcClient`, ./runtime.ts) reads its answers. An application holds Runtime's
// binding so (`RuntimeBinding`); the platform tests hold the application's.
import type { RpcErrorEnvelope } from "alchemy/Rpc";
import type * as Effect from "effect/Effect";

/**
 * Methods as a service binding carries them: each call answers a promise of what the callee's
 * bridge sent, its value or its typed failure's error envelope, which only the caller's RPC stub
 * decodes.
 */
export type RpcBinding<Methods> = {
  readonly [Name in keyof Methods]: Methods[Name] extends (
    ...args: infer Args
  ) => Effect.Effect<infer Value, unknown>
    ? (...args: Args) => Promise<Value | RpcErrorEnvelope>
    : never;
};
