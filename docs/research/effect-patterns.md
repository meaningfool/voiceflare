# Effect pattern reference

## Problem index

| Problem                                                               | Pattern                                                                                                     | Reference    |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------ |
| Pagination loops, skips sparse pages, or leaks state across runs      | [P01 Provider pagination](#p01-provider-pagination)                                                         | Distilled    |
| Several SDKs need the same payment or challenge protocol              | [P02 Transport policy beneath an SDK](#p02-transport-policy-beneath-an-sdk)                                 | Crosshatch   |
| Effect schemas must also drive a framework's validators               | [P03 Compile the encoded schema boundary](#p03-compile-the-encoded-schema-boundary)                         | Confect      |
| Explicit options and environment settings conflict                    | [P04 Select configuration before validating it](#p04-select-configuration-before-validating-it)             | Herdr        |
| Form validation needs application services and decoded values         | [P05 Form validation through the application runtime](#p05-form-validation-through-the-application-runtime) | Effect Form  |
| A SQL race test depends on timing or sleeps                           | [P06 Gate database operations at observable phases](#p06-gate-database-operations-at-observable-phases)     | effect-local |
| One malformed list item discards valid siblings                       | [P07 Partition collection decoding outcomes](#p07-partition-collection-decoding-outcomes)                   | Lucas Barake |
| Authorization rules are duplicated across handlers                    | [P08 Compose authorization before protected work](#p08-compose-authorization-before-protected-work)         | Lucas Barake |
| Persisted query data is stale or incompatible with the current schema | [P09 Recover a disposable cache through its codec](#p09-recover-a-disposable-cache-through-its-codec)       | Lucas Barake |
| Unit tests miss broken Layer wiring or changes to encoded results     | [P10 Pair composition checks with wire assertions](#p10-pair-composition-checks-with-wire-assertions)       | Beep         |

## P01 Provider pagination

- **Trigger:** Multiple provider pagination protocols, repeated cursors, sparse pages, or reusable Streams.
- **Observed:** Distilled separates page, cursor, token and Relay strategies. `paginateCursor` allocates cursor history inside `Stream.suspend`; `paginateRelay` follows `hasNextPage`. Tests cover cycles, advancing empty pages, replay and concurrent runs.
- **Apply:** Put continuation rules in the provider adapter. Allocate mutable traversal state per run. Keep dependent page requests sequential; bound independent item processing separately.
- **Boundary:** Distilled stops on a cursor cycle after emitting the current page. A completeness-sensitive export may need a typed failure instead. Empty items alone do not prove completion. A single endpoint may need only a local adapter.
- **Port:** Effect 4 source. Verify the provider's terminal signal and the chosen Stream APIs.

Adaptation — `walkPages` is application code implementing the protocol and cycle policy:

```ts
const pages = Stream.suspend(() => walkPages({ requestedCursors: new Set<string>() }));
```

**Evidence:** [strategies and `paginateCursor`](https://github.com/alchemy-run/distilled/blob/d6ae0c898a78c063fd4c99c62a6d7b594b8599c7/packages/core/src/pagination.ts) · [cursor scenarios and independent-run tests](https://github.com/alchemy-run/distilled/blob/d6ae0c898a78c063fd4c99c62a6d7b594b8599c7/packages/core/src/pagination.test.ts).

## P02 Transport policy beneath an SDK

- **Trigger:** An SDK accepts an injectable HTTP client, and several consumers need the same challenge-response behavior.
- **Observed:** Crosshatch supplies `ChxHttp.layerClient` beneath `OpenAiClient.layer`. `ChxHttp.layerFetch` decodes a 402 challenge, obtains a payload from `Payer`, retries with the encoded signature, and rejects a second challenged attempt. The model call remains `LanguageModel.generateText`.
- **Apply:** Implement the protocol once at the transport seam; compose existing provider and model services above it.
- **Boundary:** Preserve cancellation, replayable request bodies and attempt limits. Automatic replay needs the operation's idempotency contract. Crosshatch's x402 payment policy is specific to that protocol.
- **Port:** Effect 4 RC.115 source. Check current HTTP/provider imports and the Fetch-to-Effect execution boundary.

Composition extracted from the example:

```text
Payer + ordinary Fetch
  -> ChxHttp.layerClient
  -> OpenAiClient.layer
  -> OpenAiLanguageModel.layer
  -> LanguageModel.generateText
```

**Evidence:** [AI client composition](https://github.com/crosshatch/crosshatch/blob/bf65390a9ea4ab85657864b3eebf5960c429b0fe/examples/headless/ai.ts) · [`layerFetch` and `PaymentAlreadyAttemptedError`](https://github.com/crosshatch/crosshatch/blob/bf65390a9ea4ab85657864b3eebf5960c429b0fe/crosshatch/ChxHttp.ts) · [payer construction](https://github.com/crosshatch/crosshatch/blob/bf65390a9ea4ab85657864b3eebf5960c429b0fe/examples/headless/layerPrelude.ts). Implementation/example evidence; no focused integration test established for this flow.

## P03 Compile the encoded schema boundary

- **Trigger:** A host framework requires its own validators while the application already uses Effect Schema.
- **Observed:** Confect's `compileSchema` starts from `Schema.toEncoded(schema).ast`. `compileAst` translates supported forms into Convex validators and returns typed errors for unsupported forms. Tests compare translated nodes with host constructors.
- **Apply:** Define a supported subset; test each translation and rejection. Compile the representation the host receives. Keep full Effect decoding where transformations or refinements need enforcement.
- **Boundary:** Confect currently widens recursive forms to `v.any()`. Decide explicitly whether to permit that loss of validation or reject recursion. Host-validator acceptance does not prove equivalence with the full Effect schema.
- **Port:** Effect 4 source. Schema AST and host-validator compatibility are coupled; recheck both when upgrading.

Adaptation — `compileHostValidator` is the adapter you implement:

```ts
const hostValidator = compileHostValidator(Schema.toEncoded(Contract).ast);
```

**Evidence:** [`compileSchema`, `compileAst`, unsupported-shape errors](https://github.com/rjdellecese/confect/blob/e2fa584777fc7cad2d77563dec9b20751ba1d9c9/packages/core/src/SchemaToValidator.ts) · [translation and rejection tests](https://github.com/rjdellecese/confect/blob/e2fa584777fc7cad2d77563dec9b20751ba1d9c9/packages/server/test/SchemaToValidator.test.ts).

## P04 Select configuration before validating it

- **Trigger:** SDK or CLI options override environment settings; ignored ambient values may be malformed.
- **Observed:** Herdr validates mutually exclusive explicit socket/session choices, then resolves explicit → ambient → platform default. Tests prove explicit values survive malformed lower-priority settings; an invalid selected ambient value fails instead of falling through.
- **Apply:** Encode precedence as ordered selection. Validate the chosen branch. Reject conflicting explicit selectors before resolving. Test each precedence edge and invalid selected value.
- **Boundary:** “Explicit wins” is a product policy. Some settings require rejecting conflicts across sources. Preserve that decision per key; avoid truthiness-based fallback that silently ignores empty values.
- **Port:** Effect 4 beta.105 source. Recheck Config/Schema APIs; socket naming and platform defaults are Herdr-specific.

Adaptation — selection preserves an invalid empty string for validation:

```ts
const selected =
  explicit !== undefined ? explicit : ambient !== undefined ? ambient : platformDefault;

const configuration = decodeSelected(selected);
```

**Evidence:** [`resolveHerdrSocketSelection`, `resolveHerdrRequestTimeout`](https://github.com/dmmulroy/herdr-ts-sdk/blob/77abbf81ac35407bc5138a8f4fe19f0833af4402/src/herdr-config.ts) · [precedence, conflicts and deadline tests](https://github.com/dmmulroy/herdr-ts-sdk/blob/77abbf81ac35407bc5138a8f4fe19f0833af4402/src/herdr-config.test.ts).

## P05 Form validation through the application runtime

- **Trigger:** Encoded form fields need decoded submit values and asynchronous validation using application services.
- **Observed:** Effect Form's builder composes field codecs and `refineEffect`. `FormReact.make` receives an Atom runtime; its integration test supplies a `UsernameValidator` service and routes an asynchronous issue to the username field.
- **Apply:** Keep editable state in the encoded representation. Decode at the chosen validation/submit boundary. Run service-backed checks through the same application runtime and return field-addressable issues.
- **Boundary:** Validation timing, pending state and stale async results need explicit UI behavior. Remote validation does not replace server-side enforcement. Atom/React wiring is specific to this form architecture.
- **Port:** Effect/atom-react 4 source; form package APIs are independently versioned betas.

**Evidence:** [`FormBuilder.refineEffect` and `buildSchema`](https://github.com/lucas-barake/effect-form/blob/c10a53e041c9b0b338b26b2af66be5eb24f07d47/packages/form/src/FormBuilder.ts) · [`FormReact.make`](https://github.com/lucas-barake/effect-form/blob/c10a53e041c9b0b338b26b2af66be5eb24f07d47/packages/form-react/src/FormReact.tsx) · [runtime-service and decoded-submit tests](https://github.com/lucas-barake/effect-form/blob/c10a53e041c9b0b338b26b2af66be5eb24f07d47/packages/form-react/test/FormReact.test.tsx).

## P06 Gate database operations at observable phases

- **Trigger:** Correctness depends on a particular SQL interleaving or lock acquisition order.
- **Observed:** effect-local's `gateStatements` wraps selected SQL statements. A Queue exposes `Pause` values; a Deferred releases each pause. Tests observe PostgreSQL lock waiters before releasing a competing operation.
- **Apply:** Make the interleaving a controlled fixture. Wait for the actual phase or database state, release it, then assert the transactional invariant.
- **Boundary:** This is database integration-test infrastructure. Keep SQL interception and lock observers out of production services; match observers to the actual database engine.
- **Port:** Effect 4 source. Reuse the synchronization design; adapt SQL-client interception and lock queries.

Schedule extracted from the stable-head test:

```text
start gated pull -> await pause
start submit     -> await observed lock waiter
release pull    -> join both operations
assert pull saw one stable head; submit was accepted afterward
```

**Evidence:** [`Pause`, `gateStatements`, `awaitLockWaiters`](https://github.com/lucas-barake/effect-local/blob/4ad70672bb7e4d5199546b4f33845d3d5e8cca23/packages/local-sql/test/fixtures/SqlGate.ts) · [stable-head and snapshot concurrency tests](https://github.com/lucas-barake/effect-local/blob/4ad70672bb7e4d5199546b4f33845d3d5e8cca23/packages/local-sql/test/ServerConcurrency.test.ts).

## P07 Partition collection decoding outcomes

- **Trigger:** A third-party list permits useful partial success when individual rows are malformed.
- **Observed:** Lucas Barake presents both `ArrayFromFallible`, which filters invalid elements, and `decodeUnknownPartition`, which retains successes and parse errors.
- **Apply:** Choose the partition design when omissions must be explained. Retain source position or item identity with each rejection; expose counts and diagnostics at the ingestion boundary.
- **Boundary:** Use only when partial acceptance satisfies the contract. Atomic imports should fail as a whole. Transport or service outages are not malformed rows and should retain their own failure policy.
- **Port:** V3 Schema article. Rebuild against current decode/parse-error APIs; preserve the partial-success contract rather than copying AST/fallback machinery.

Adapted output contract:

```ts
type DecodedBatch<A, Issue> = {
  accepted: ReadonlyArray<{ index: number; value: A }>;
  rejected: ReadonlyArray<{ index: number; issue: Issue }>;
};
```

**Evidence:** [`ArrayFromFallible` and `decodeUnknownPartition`](https://lucas-barake.github.io/the-proper-way-to-decode-arrays/).

## P08 Compose authorization before protected work

- **Trigger:** Reusable domain authorization must compose across several handlers or transports.
- **Observed:** Lucas Barake models policies as Effects, composes sequential `all` and first-success `any`, and uses `withPolicy` to run the policy before the protected Effect. Tests replace `CurrentUser` and exercise allowed/denied branches.
- **Apply:** Make authorization an explicit precondition of the use case. Define short-circuit behavior for `all`/`any`, and distinguish denial from infrastructure failure before choosing combinators.
- **Boundary:** Generic first-success composition can continue after any expected failure. Do not accidentally treat a failed permission lookup as an ordinary denial eligible for another branch. Creating the protected operation must also avoid eager side effects.
- **Port:** V3 article. Port Context, Schema and transport APIs; keep application authorization rules explicit.

Adaptation — application helpers supply the actual policy and write:

```ts
const edit = Effect.fn("edit")(function* (input: EditInput) {
  yield* mayEdit(input);
  return yield* persistEdit(input);
});
```

**Evidence:** [`Policy`, `withPolicy`, `all`, `any` and policy tests](https://lucas-barake.github.io/building-a-composable-policy-system/).

## P09 Recover a disposable cache through its codec

- **Trigger:** Persisted query results can be re-fetched after expiry or schema incompatibility.
- **Observed:** Lucas Barake's `QueryPersister` stores encoded data with a timestamp, validates stored entries on reads, and removes invalid entries. Cache hits return immediately while refreshing; misses await the request.
- **Apply:** Make invalid/expired cache entries a miss. Encode writes with the same codec used to decode reads. Evaluate expiry against the current clock at read time and give background refresh an owner.
- **Boundary:** Restrict eviction-on-decode-failure to disposable cached data. Authoritative records and unsynchronized user edits need preservation/migration policy. Make storage failures observable when they affect promised offline behavior.
- **Port:** V3 Effect and older TanStack APIs. Recheck codec/service APIs, refresh ownership and current persister contracts.

**Evidence:** [`QueryPersister`, `StoredData`, `makeCachedRequest`](https://lucas-barake.github.io/persisting-tantsack-query-data-locally/).

## P10 Pair composition checks with wire assertions

- **Trigger:** A change crosses services and changes a schema-backed result or serialized contract.
- **Observed:** Beep's proof test runs through `ArchitectureLabServerLive`, checks domain outcomes and exact encoded JSON, then separately checks a schema-derived arbitrary encode/decode round trip.
- **Apply:** Keep the checks distinct: assembled graph behavior, expected wire shape, and round-trip equivalence. A round trip alone can pass while both encoder and decoder agree on the wrong public shape.
- **Boundary:** Choose domain equivalence intentionally; normalizing or lossy codecs may require a canonical expected value. Adopt the focused proof, not Beep's full package topology or repository policies.
- **Port:** Mixed v4 prerelease snapshot. Recheck Schema/Arbitrary and test-runner APIs against installed versions.

Adaptation — `equivalent` expresses the domain's equivalence rule:

```ts
const wire = yield * encode(result);
expect(wire).toEqual(expectedWire);
const restored = yield * decode(wire);
expect(equivalent(restored, result)).toBe(true);
```

**Evidence:** [composition, wire-shape and arbitrary round-trip test](https://github.com/beep-effect/beep-effect/blob/793b1efffb26a55f67bc64d49632a9089df4ab26/apps/architecture-lab-proof/test/ArchitectureLabProof.test.ts) · [proof operation](https://github.com/beep-effect/beep-effect/blob/793b1efffb26a55f67bc64d49632a9089df4ab26/apps/architecture-lab-proof/src/index.ts) · [server Layer](https://github.com/beep-effect/beep-effect/blob/793b1efffb26a55f67bc64d49632a9089df4ab26/packages/architecture-lab/server/src/Layer.ts).

## Reference rules

- **Observed** reports source behavior; **Apply** proposes its adaptation; **Boundary** limits applicability.
- Code labelled **Adaptation** is original structural guidance with application declarations omitted. Follow evidence links for complete implementations and tests.
- API authority: installed `effect/AGENTS.md`, package exports and declarations. Resolve differences through the [official migration index](https://github.com/Effect-TS/effect/blob/main/MIGRATION.md).
- V4 prerelease patterns remain eligible; verify changed APIs. V3 entries require a feature-specific port. Repository versions describe the source, not a dependency recommendation.
- Source snapshot: 6 October 2026. Repository evidence is commit-pinned. Source/test inspection only; snippets and upstream tests were not executed.
