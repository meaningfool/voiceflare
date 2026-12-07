import { Predicate, Schema } from "effect";

type VitestAsymmetricMatcher = Readonly<{
  asymmetricMatch(value: unknown): boolean;
}>;

const vitestAsymmetricMatcherSchema = Schema.declare(
  (value): value is VitestAsymmetricMatcher =>
    Predicate.hasProperty(value, "asymmetricMatch") && Predicate.isFunction(value.asymmetricMatch),
);

/**
 * One of Vitest's asymmetric matchers, such as `expect.any(String)`, typed as a matcher rather than
 * as `any`, so that a test can place it in the value it expects. It needs no DOM.
 */
export function readVitestAsymmetricMatcher<Value>(value: Value): VitestAsymmetricMatcher {
  return Schema.decodeUnknownSync(vitestAsymmetricMatcherSchema)(value);
}
