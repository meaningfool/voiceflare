// A Stop's answer, as the Run's controller answers its `stopRun` method
// (`worker/runtime-core/host/operations.ts`) and as Lab relays it to the page over
// Runtime's RPC method (`./runtime.ts`): one rule for its status.

/**
 * Runtime's answer to a Stop: whether Runtime accepted it, whether the Run is ending, and the
 * Run's state and completion as Runtime reports them.
 */
export type RunStopAnswer = Readonly<{
  accepted: boolean;
  ending: boolean;
  idempotent: boolean;
  conflict: boolean;
  state: unknown;
  completion?: unknown;
}>;

/** A Stop's status as the page reads it: 202 while the Run is still ending, otherwise 200. */
export function runStopStatus(answer: RunStopAnswer): 200 | 202 {
  return answer.accepted || (answer.completion === undefined && answer.ending) ? 202 : 200;
}
