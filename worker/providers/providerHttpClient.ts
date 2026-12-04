// How Runtime's providers send their HTTP requests (#1379): through Effect's HttpClient, which
// sends each request with the platform's fetch and aborts it when the Effect that sent it ends.
// A WebSocket upgrade cannot go through it: Effect's fetch client refuses a request with an
// `Upgrade` header, so a provider's WebSocket still opens with the platform's fetch.
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";

/**
 * Effect's fetch client over `transport`, the platform's fetch or one a caller injects, which
 * it calls as a plain function.
 */
export const providerHttpClientOver = (
  transport: typeof fetch,
): Layer.Layer<HttpClient.HttpClient> =>
  FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, transport)));

/**
 * The client a provider sends its requests with. It adds no trace headers, so a provider
 * receives only the headers its request names.
 */
export const providerHttpClient: Effect.Effect<
  HttpClient.HttpClient,
  never,
  HttpClient.HttpClient
> = Effect.map(
  HttpClient.HttpClient,
  HttpClient.transformResponse(Effect.provideService(HttpClient.TracerPropagationEnabled, false)),
);
