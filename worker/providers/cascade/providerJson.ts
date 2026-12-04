import { Option } from "effect";

/**
 * What one provider message decodes to: the adapter's own value, or the code a message it cannot
 * read fails its operation with. Provider messages evolve independently of Runtime, so each
 * decoder accepts a finite list of message shapes, ignores the fields it does not read, and
 * refuses anything else with its provider's code.
 */
export type ProviderDecoded<Value> =
  | Readonly<{ ok: true; value: Value }>
  | Readonly<{ ok: false; error: Readonly<{ code: string }> }>;

/** A decoded provider message, or the provider's code for one its decoder refused. */
export function providerDecoded<Value>(
  decoded: Option.Option<Value>,
  code: string,
): ProviderDecoded<Value> {
  return Option.match(decoded, {
    onNone: () => ({ ok: false, error: { code } }),
    onSome: (value) => ({ ok: true, value }),
  });
}
