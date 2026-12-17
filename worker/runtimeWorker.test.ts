import { Effect } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { expect, it } from "vitest";
import { localRuntimeHttp, runControllersIn, runtimeMediaHttp } from "./runtimeWorker.ts";

/** A Run controller's stub: the namespace it was looked up in, and its media upgrade's answer. */
type NamedStub = Readonly<{
  namespace: string;
  fetch: () => Effect.Effect<HttpServerResponse.HttpServerResponse>;
}>;

/** A Run controllers' namespace, as Alchemy's reaches a Run's controller. */
type NamedNamespace = Readonly<{
  getByName: (runId: string) => NamedStub;
  jurisdiction: (jurisdiction: string) => NamedNamespace;
}>;

/**
 * A Run controllers' namespace named `name`, which records each lookup by name in `lookups`, and
 * whose jurisdiction is a namespace of its own, named after it.
 */
const namespaceNamed = (name: string, lookups: string[]): NamedNamespace => ({
  getByName: (runId) => {
    lookups.push(`${name}:${runId}`);

    return {
      namespace: name,
      fetch: () => Effect.succeed(HttpServerResponse.text(`attached in ${name}`)),
    };
  },
  jurisdiction: (jurisdiction) => namespaceNamed(`${name}/${jurisdiction}`, lookups),
});

const attachment = (runId: string) =>
  new Request(`https://runtime.test/_runtime/controllers/${runId}/attachment`);

it("looks up every Run's controller in the jurisdiction the entry names, its methods and its media upgrade alike", async () => {
  const lookups: string[] = [];

  const { controllers, forward } = runControllersIn(
    namespaceNamed("unrestricted", lookups),
    "eu",
    (stub) => stub.namespace,
  );

  expect(controllers("run_a")).toBe("unrestricted/eu");

  const upgraded = await Effect.runPromise(forward("run_a", attachment("run_a")));

  expect(await upgraded.text()).toBe("attached in unrestricted/eu");
  expect(lookups).toEqual(["unrestricted/eu:run_a", "unrestricted/eu:run_a"]);
});

it("looks up every Run's controller in the whole namespace where the entry names no jurisdiction", async () => {
  const lookups: string[] = [];

  const { controllers, forward } = runControllersIn(
    namespaceNamed("unrestricted", lookups),
    undefined,
    (stub) => stub.namespace,
  );

  expect(controllers("run_a")).toBe("unrestricted");

  const upgraded = await Effect.runPromise(forward("run_a", attachment("run_a")));

  expect(await upgraded.text()).toBe("attached in unrestricted");
  expect(lookups).toEqual(["unrestricted:run_a", "unrestricted:run_a"]);
});

it("answers a deployed Runtime's HTTP only for a Run's media upgrade, which it forwards, and 404 for a Run's state and diagnostics", async () => {
  const forwarded: string[] = [];

  const http = runtimeMediaHttp((runId) => {
    forwarded.push(runId);

    return Effect.succeed(new Response(null, { status: 204 }));
  });

  for (const path of [
    "/_runtime/controllers/run_a",
    "/_runtime/controllers/run_a/diagnostics",
    "/_runtime/controllers/run_a/diagnostics?cursor=0",
    "/_runtime/unknown-route",
  ]) {
    // `runSync` throws for an Effect that awaits anything: the route answers with no I/O.
    const response = Effect.runSync(http(new Request(`https://runtime.test${path}`)));

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found" });
  }

  const upgraded = Effect.runSync(http(attachment("run_a")));

  expect(upgraded.status).toBe(204);
  expect(forwarded).toEqual(["run_a"]);

  // An upgrade that names no Run is refused before any controller.
  const blank = Effect.runSync(http(attachment("%20")));

  expect(blank.status).toBe(400);
  expect(await blank.json()).toEqual({ error: "missing_run_id" });
  expect(forwarded).toEqual(["run_a"]);
});

it("answers a deployed Runtime's HTTP 404 for a Run's state and diagnostics whose run id is blank or does not decode, and refuses only such an upgrade", async () => {
  const http = runtimeMediaHttp(() => Effect.die(new Error("no Run controller is reached")));

  const answers = [];

  for (const path of [
    "/_runtime/controllers/%20",
    "/_runtime/controllers/%20/diagnostics",
    "/_runtime/controllers/%E0%A4%A",
    "/_runtime/controllers/%E0%A4%A/diagnostics",
    "/_runtime/controllers/%E0%A4%A/attachment",
  ]) {
    // `runSync` throws for an Effect that awaits anything: the route answers with no I/O.
    const response = Effect.runSync(http(new Request(`https://runtime.test${path}`)));

    answers.push({ path, status: response.status, body: await response.json() });
  }

  expect(answers).toEqual([
    { path: "/_runtime/controllers/%20", status: 404, body: { error: "not_found" } },
    { path: "/_runtime/controllers/%20/diagnostics", status: 404, body: { error: "not_found" } },
    { path: "/_runtime/controllers/%E0%A4%A", status: 404, body: { error: "not_found" } },
    {
      path: "/_runtime/controllers/%E0%A4%A/diagnostics",
      status: 404,
      body: { error: "not_found" },
    },
    {
      path: "/_runtime/controllers/%E0%A4%A/attachment",
      status: 400,
      body: { error: "invalid_runtime_controller_request" },
    },
  ]);
});

it("returns 404 on unknown local Runtime routes at once, with no I/O and no Run controller reached", async () => {
  const localReads = localRuntimeHttp(
    () => {
      throw new Error("no Run controller is reached");
    },
    () => Effect.die(new Error("no Run controller is reached")),
  );

  // `runSync` throws for an Effect that awaits anything: the route answers with no I/O.
  const response = Effect.runSync(
    localReads(new Request("https://runtime.test/_runtime/unknown-route")),
  );

  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ error: "not_found" });
});

it("refuses with 403, before any Run, a media upgrade whose Origin its application does not allow, on a deployed and a local Runtime alike", async () => {
  const forwarded: string[] = [];

  const forward = (runId: string) => {
    forwarded.push(runId);

    return Effect.succeed(new Response(null, { status: 204 }));
  };

  const neverRead = () => {
    throw new Error("no Run controller is read");
  };

  const upgrade = (origin?: string) =>
    new Request(
      "http://localhost/_runtime/controllers/run_a/attachment",
      origin === undefined ? {} : { headers: { Origin: origin } },
    );

  for (const http of [
    runtimeMediaHttp(forward, ["https://app.example"]),
    localRuntimeHttp(neverRead, forward, ["https://app.example"]),
  ]) {
    const refused = Effect.runSync(http(upgrade("https://page.example")));

    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: "media_attachment_forbidden" });
    expect(Effect.runSync(http(upgrade("https://app.example"))).status).toBe(204);
    // An upgrade from no page, such as the application's own forward, still needs its token.
    expect(Effect.runSync(http(upgrade())).status).toBe(204);
  }

  // Without any allowed origin, every page's upgrade is refused.
  expect(Effect.runSync(runtimeMediaHttp(forward)(upgrade("http://localhost:8795"))).status).toBe(
    403,
  );
  expect(forwarded).toEqual(["run_a", "run_a", "run_a", "run_a"]);
});

it("refuses with 403 a local read whose Host is not loopback, or which carries an Origin, before any Run controller", async () => {
  const localReads = localRuntimeHttp(
    () => {
      throw new Error("no Run controller is reached");
    },
    () => Effect.die(new Error("no Run controller is reached")),
  );

  const answers = [];

  for (const [url, origin] of [
    ["http://runtime.example/_runtime/controllers/run_a", null],
    ["http://runtime.example:1337/_runtime/controllers/run_a/diagnostics", null],
    ["http://localhost:1337/_runtime/controllers/run_a", "http://localhost:8795"],
    ["http://127.0.0.1:1337/_runtime/controllers/run_a/diagnostics", "https://page.example"],
  ] as const) {
    const response = Effect.runSync(
      localReads(new Request(url, origin === null ? {} : { headers: { Origin: origin } })),
    );

    answers.push({ status: response.status, body: await response.json() });
  }

  expect(answers).toEqual(
    Array.from({ length: 4 }, () => ({ status: 403, body: { error: "runtime_read_forbidden" } })),
  );
});
