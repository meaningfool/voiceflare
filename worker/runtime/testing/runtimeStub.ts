// Runtime's methods as a caller reaches them over RPC, for the tests that call Runtime as Lab does:
// Alchemy's typed stub of a binding whose methods answer as Alchemy's bridge does (./rpcBridge.ts),
// reviving Runtime's refusals, and each call's answer read as a value.
import { makeRpcStub, type RpcCallError } from "@alchemy.run/cloudflare/Bridge";
import { Effect } from "effect";
import type { RpcBinding } from "../../shared/contracts/rpcBinding.ts";
import { RuntimeRefused, type RpcClient } from "../../shared/contracts/runtime.ts";

/**
 * Methods as RPC carries them: each answer as the caller's typed stub reads it, and each argument
 * as the caller wrote it, since Runtime decodes what it is given, and a test also sends what an
 * application never would.
 */
export type AsSent<Methods> = {
  readonly [Name in keyof RpcClient<Methods>]: RpcClient<Methods>[Name] extends (
    ...args: infer Args
  ) => infer Answered
    ? (...args: { readonly [Index in keyof Args]: unknown }) => Answered
    : never;
};

/** Alchemy's typed stub of `binding`, whose methods answer as Alchemy's bridge does. */
export const runtimeStub = <Methods>(binding: RpcBinding<Methods>): AsSent<Methods> =>
  makeRpcStub<AsSent<Methods>>(binding, { errors: [RuntimeRefused] });

/** A call's answer: its value, or the fields of its refusal, which a test reads as a value. */
export type Answer<Value> =
  | Readonly<{ value: Value }>
  | Readonly<{ refused: Readonly<Record<string, unknown>> }>;

/** The fields a refusal names; a call Runtime did not answer names its method. */
function refusalOf(failure: RuntimeRefused | RpcCallError): Readonly<Record<string, unknown>> {
  if (failure._tag === "RpcCallError") return { unanswered: failure.method };
  const { status, error, detail, acceptance, runId, exchangeId } = failure;

  return Object.fromEntries(
    Object.entries({ status, error, detail, acceptance, runId, exchangeId }).filter(
      ([, value]) => value !== undefined,
    ),
  );
}

/** A call to Runtime, answered: its value, or its refusal. */
export function answer<Value>(
  call: Effect.Effect<Value, RuntimeRefused | RpcCallError>,
): Promise<Answer<Value>> {
  return Effect.runPromise(
    call.pipe(
      Effect.map((value): Answer<Value> => ({ value })),
      Effect.catch((failure) => Effect.succeed({ refused: refusalOf(failure) })),
    ),
  );
}
