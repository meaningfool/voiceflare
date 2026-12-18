// A test composition of Workers on Alchemy's local runtime (#1380): every Worker of one
// composition in one workerd process, as `@alchemy.run/cloudflare-runtime` runs a Worker for a
// local stage, with the bindings tests need between them. The first Worker is the one the runtime
// starts, which `dispatchFetch` reaches through the runtime's entry, and every other Worker is a
// service of the same process with its own loopback socket. Durable Objects and D1 databases
// persist in the platform's storage directory, so a new platform on the same directory is a
// restart. A Node function stands in for a Worker or a Worker's outbound fetches through a
// loopback HTTP server the platform owns.
import type * as Plugin from "@alchemy.run/cloudflare-runtime/core/Plugin";
import { Service as pluginService } from "@alchemy.run/cloudflare-runtime/core/Plugin";
import type { BindingHook } from "@alchemy.run/cloudflare-runtime/core/PluginContext";
import { Runtime } from "@alchemy.run/cloudflare-runtime/core/Runtime";
import { layerRuntime } from "@alchemy.run/cloudflare-runtime/core/RuntimeServices";
import type { Module } from "@alchemy.run/cloudflare-runtime/core/RuntimeWorker";
import { Assets, D1, Json, RateLimit, Text } from "@alchemy.run/cloudflare-runtime/core/bindings";
import {
  defaultDurableObjectUniqueKey,
  SERVICE_USER_WORKER,
  withDefaultFlags,
} from "@alchemy.run/cloudflare-runtime/core/internal/constants";
import type * as WorkerdConfig from "@alchemy.run/cloudflare-runtime/core/workerd/Config";
import { Credentials } from "@alchemy.run/cloudflare/Credentials";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ConfigProvider, Effect, Exit, Layer, Schema, Scope } from "effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";

/** A Worker's module: its path in the bundle, its kind and its source. */
type PlatformModule = Module;

/** A Node function answering a Worker's requests, as a Worker's `fetch` would. */
type FetchHandler = (request: Request) => Response | Promise<Response>;

/** Another Worker of the platform, by name and entrypoint, or a Node function in its place. */
type ServiceTarget = string | Readonly<{ name: string; entrypoint?: string }> | FetchHandler;

export type PlatformWorker = Readonly<{
  name: string;
  /** The Worker's modules, its entry module first. */
  modules: readonly PlatformModule[];
  compatibilityDate: string;
  compatibilityFlags?: readonly string[];
  /** Plain variables: a string as text, any other value as JSON. */
  bindings?: Readonly<Record<string, unknown>>;
  serviceBindings?: Readonly<Record<string, ServiceTarget>>;
  /** Where the Worker's own `fetch` calls go: another Worker, or a Node function. */
  outboundService?: ServiceTarget;
  /** Its Durable Object namespaces, by binding: each a SQLite-backed class it exports. */
  durableObjects?: Readonly<Record<string, string>>;
  /** Its D1 databases, by binding: Workers binding the same database id share it. */
  d1Databases?: Readonly<Record<string, string>>;
  /** Its rate limiters, by binding. */
  rateLimits?: Readonly<Record<string, Readonly<{ limit: number; period: number }>>>;
  /** Static assets, for the first Worker only: the directory and the binding that serves it. */
  assets?: Readonly<{ directory: string; binding: string }>;
  /** A fixed loopback port that serves this Worker directly, besides its own socket. */
  port?: number;
}>;

export type PlatformOptions = Readonly<{
  workers: readonly [PlatformWorker, ...PlatformWorker[]];
  /** Where Durable Objects and D1 databases persist; a temporary directory by default. */
  persist?: string;
}>;

/** A Response, with the WebSocket a successful upgrade answered. */
type PlatformResponse = Response & { readonly webSocket: PlatformSocket | null };

/** The D1 surface test support reads and writes through (worker/shared/persistence). */
type PlatformD1 = Readonly<{
  prepare(sql: string): PlatformStatement;
}>;

type PlatformStatement = Readonly<{
  bind(...values: unknown[]): PlatformStatement;
  run(): Promise<Readonly<{ success: boolean; meta: Readonly<Record<string, unknown>> }>>;
  all(): Promise<
    Readonly<{
      results: readonly Readonly<Record<string, unknown>>[];
      success: boolean;
      meta: Readonly<Record<string, unknown>>;
    }>
  >;
  first(): Promise<Readonly<Record<string, unknown>> | null>;
}>;

export type Platform = Readonly<{
  /**
   * A request to the first Worker through the runtime's entry, which keeps the request's URL, as
   * a client reaches a Worker. A request asking for a WebSocket answers its socket.
   */
  dispatchFetch(input: string | URL, init?: RequestInit): Promise<PlatformResponse>;
  /** The loopback URL that serves a Worker directly, the first Worker by default. */
  url(worker?: string): URL;
  /** A D1 database of the platform, by id, as a Worker binding it reads it. */
  d1(id: string): PlatformD1;
  dispose(): Promise<void>;
}>;

/** A binding as the runtime resolves it, with the runtime's binding plugins. */
type Hook = BindingHook<D1.D1 | RateLimit.RateLimit | Assets.Assets>;

/** The service and the loopback socket each Worker after the first has in the process. */
const serviceOf = (name: string) => `platform:${name}`;
const socketOf = (name: string) => `platform-socket:${name}`;
const directSocket = socketOf(SERVICE_USER_WORKER);
const d1Service = "platform:d1";
const d1Socket = socketOf(d1Service);

/** The platform's extra services and sockets, which the first Worker's start resolves. */
class PlatformServices extends pluginService<PlatformServices>()(
  "cloudflare-runtime/plugin/VoiceFlarePlatform",
) {}

/** Answers the platform's D1 reads and writes: `{ database, sql, params, method }`. */
const d1Worker = `
export default { async fetch(request, env) {
  const { database, sql, params, method } = await request.json();
  const statement = env[database].prepare(sql).bind(...params);
  try {
    if (method === "first") return Response.json({ row: await statement.first() });
    const result = await (method === "all" ? statement.all() : statement.run());
    return Response.json({ results: result.results ?? [], success: result.success, meta: result.meta });
  } catch (error) {
    return Response.json({ error: String(error?.message ?? error) }, { status: 500 });
  }
} };`;

/** Forwards a Worker's outbound fetches to its target binding, as `outboundService` does. */
const outboundWorker = `export default { fetch(request, env) { return env.TARGET.fetch(request); } };`;

const d1Answer = Schema.Union([
  Schema.Struct({ error: Schema.String }),
  Schema.Struct({ row: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)) }),
  Schema.Struct({
    results: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
    success: Schema.Boolean,
    meta: Schema.Record(Schema.String, Schema.Unknown),
  }),
]);

const decodeD1Answer = Schema.decodeUnknownSync(d1Answer);

const workerdModule = (module: PlatformModule): WorkerdConfig.Worker_Module => {
  switch (module.type) {
    case "ESModule":
      return { name: module.name, esModule: module.content };
    case "CommonJsModule":
      return { name: module.name, commonJsModule: module.content };
    case "Text":
      return { name: module.name, text: module.content };
    case "Json":
      return { name: module.name, json: module.content };
    case "PythonModule":
      return { name: module.name, pythonModule: module.content };
    case "Data":
      return { name: module.name, data: module.content };
    case "Wasm":
      return { name: module.name, wasm: module.content };
  }
};

/** Names the Node function a request is for, which the handler service sets from its props. */
const handlerHeader = "x-platform-handler";

/** Passes a request to the platform's Node functions, naming the function its binding is for. */
const handlerWorker = `export default { fetch(request, env, ctx) {
  const forwarded = new Request(request);
  forwarded.headers.set("${handlerHeader}", String(ctx.props));
  return env.HANDLERS.fetch(forwarded);
} };`;

/** A Node HTTP server for the platform's Node functions, each named by the request's header. */
async function startHandlers(handlers: readonly FetchHandler[]) {
  const answer = async (request: IncomingMessage, body: Buffer) => {
    const handler = handlers[Number(request.headers[handlerHeader])];
    const protocol = request.headers["x-forwarded-proto"] === "https" ? "https" : "http";
    const url = `${protocol}://${request.headers.host ?? "localhost"}${request.url ?? "/"}`;

    if (handler === undefined) return new Response("No such handler", { status: 404 });

    const init: RequestInit = {
      method: request.method ?? "GET",
      headers: requestHeaders(request.headers),
    };

    if (request.method !== "GET" && request.method !== "HEAD") init.body = body;

    try {
      return await handler(new Request(url, init));
    } catch (error) {
      return new Response(String(error), { status: 500 });
    }
  };

  // A request whose connection drops mid-answer ends there, as a Worker's request would.
  const server: Server = createServer((request, response) => {
    void readBody(request)
      .then(async (body) => {
        await writeResponse(response, await answer(request, body));
      })
      .catch(() => response.destroy());
  });

  // A Node function answers an upgrade with a plain Response: it never accepts a WebSocket.
  server.on("upgrade", (request: IncomingMessage, socket: Socket) => {
    void answer(request, Buffer.alloc(0)).then(async (response) => {
      const body = Buffer.from(await response.arrayBuffer());
      const head = [`HTTP/1.1 ${String(response.status)} ${response.statusText || "Refused"}`];
      response.headers.forEach((value, name) => head.push(`${name}: ${value}`));
      head.push(`content-length: ${String(body.length)}`, "connection: close", "", "");
      socket.end(Buffer.concat([Buffer.from(head.join("\r\n")), body]));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SAFETY: a server listening on a TCP host and port reports an AddressInfo.
  const { port } = server.address() as AddressInfo;

  return {
    address: `127.0.0.1:${String(port)}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function requestHeaders(headers: IncomingHttpHeaders) {
  const result = new Headers();

  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || name === "x-forwarded-proto" || name === handlerHeader) continue;

    for (const item of Array.isArray(value) ? value : [value]) result.append(name, item);
  }

  return result;
}

const readBody = (request: IncomingMessage) =>
  new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });

async function writeResponse(target: ServerResponse, response: Response) {
  const headers: Record<string, string[]> = {};
  response.headers.forEach((value, name) => {
    headers[name] = [...(headers[name] ?? []), value];
  });
  target.writeHead(response.status, headers);

  if (response.body === null) {
    target.end();

    return;
  }

  for await (const chunk of response.body) target.write(chunk);
  target.end();
}

/**
 * Starts the platform's Workers in one workerd process on Alchemy's local runtime. The first
 * Worker is the one the runtime starts; every other Worker is a service of the same process.
 */
export async function startPlatform(options: PlatformOptions): Promise<Platform> {
  const [first, ...others] = options.workers;
  const names = new Set(options.workers.map(({ name }) => name));
  const handlers: FetchHandler[] = [];
  const temporary = await mkdtemp(join(tmpdir(), "local-platform-"));
  const persist = options.persist ?? join(temporary, "storage");
  const secret = randomUUID();

  const databases = new Set(
    options.workers.flatMap(({ d1Databases = {} }) => Object.values(d1Databases)),
  );

  /** A binding to another Worker, by its name in the process, or to a Node function. */
  const designator = (target: ServiceTarget): WorkerdConfig.ServiceDesignator => {
    if (typeof target === "function") {
      handlers.push(target);

      return { name: "platform:handler", props: { json: JSON.stringify(handlers.length - 1) } };
    }

    const { name, entrypoint } = typeof target === "string" ? { name: target } : target;

    if (!names.has(name)) throw new Error(`The platform has no Worker ${name}`);

    const service: WorkerdConfig.ServiceDesignator = {
      name: name === first.name ? SERVICE_USER_WORKER : serviceOf(name),
    };

    if (entrypoint !== undefined) service.entrypoint = entrypoint;

    return service;
  };

  /** Each Worker's bindings as the runtime's binding hooks, which resolve in its start. */
  const bindingsOf = (worker: PlatformWorker): Hook[] => [
    ...Object.entries(worker.bindings ?? {}).map(([name, value]) =>
      typeof value === "string" ? Text.local(name, value) : Json.local(name, value),
    ),
    ...Object.entries(worker.serviceBindings ?? {}).map(([name, target]) =>
      Effect.succeed<WorkerdConfig.Worker_Binding>({ name, service: designator(target) }),
    ),
    ...Object.entries(worker.durableObjects ?? {}).map(([name, className]) =>
      Effect.succeed<WorkerdConfig.Worker_Binding>({ name, durableObjectNamespace: { className } }),
    ),
    ...Object.entries(worker.d1Databases ?? {}).map(([binding, id]) => D1.local({ binding, id })),
    ...Object.entries(worker.rateLimits ?? {}).map(([binding, simple]) =>
      RateLimit.local({ binding, namespaceId: binding, simple }),
    ),
  ];

  const durableObjectNamespaces = (worker: PlatformWorker) =>
    Object.values(worker.durableObjects ?? {}).map((className) => ({
      className,
      enableSql: true,
      uniqueKey: defaultDurableObjectUniqueKey(worker.name, className),
    }));

  const outbound = (worker: PlatformWorker, services: WorkerdConfig.Service[]) => {
    if (worker.outboundService === undefined) return {};
    const name = `platform-outbound:${worker.name}`;
    services.push({
      name,
      worker: {
        compatibilityDate: worker.compatibilityDate,
        modules: [{ name: "outbound.js", esModule: outboundWorker }],
        bindings: [{ name: "TARGET", service: designator(worker.outboundService) }],
      },
    });

    return { globalOutbound: { name } };
  };

  const flags = (worker: PlatformWorker) =>
    withDefaultFlags([...(worker.compatibilityFlags ?? [])], { date: worker.compatibilityDate });

  // The services and sockets the plugin adds, filled while the first Worker's bindings resolve.
  const services: WorkerdConfig.Service[] = [];

  const sockets: WorkerdConfig.Socket[] = [
    { name: directSocket, address: "127.0.0.1:0", service: { name: SERVICE_USER_WORKER } },
    ...others.map((worker) => ({
      name: socketOf(worker.name),
      address: "127.0.0.1:0",
      service: { name: serviceOf(worker.name) },
    })),
    ...options.workers.flatMap((worker) =>
      worker.port === undefined
        ? []
        : [
            {
              name: socketOf(`${worker.name}:fixed`),
              address: `127.0.0.1:${String(worker.port)}`,
              service: {
                name: worker.name === first.name ? SERVICE_USER_WORKER : serviceOf(worker.name),
              },
            },
          ],
    ),
    ...(databases.size === 0
      ? []
      : [{ name: d1Socket, address: "127.0.0.1:0", service: { name: d1Service } }]),
  ];

  let ports: Readonly<Record<string, number>> = {};

  /** The other Workers' services, resolved with the first Worker's binding hooks. */
  const others$ = Effect.gen(function* () {
    for (const worker of others) {
      const bindings = yield* Effect.all(bindingsOf(worker), { concurrency: "unbounded" });
      services.push({
        name: serviceOf(worker.name),
        worker: {
          compatibilityDate: worker.compatibilityDate,
          compatibilityFlags: flags(worker),
          modules: worker.modules.map(workerdModule),
          bindings,
          durableObjectNamespaces: durableObjectNamespaces(worker),
          durableObjectStorage: { localDisk: "storage" },
          ...outbound(worker, services),
        },
      });
    }

    if (databases.size > 0) {
      const bindings = yield* Effect.forEach(databases, (id) => D1.local({ binding: id, id }));
      services.push({
        name: d1Service,
        worker: {
          compatibilityDate: first.compatibilityDate,
          modules: [{ name: "d1.js", esModule: d1Worker }],
          bindings,
        },
      });
    }
  });

  const plugin: Plugin.Plugin = {
    defer: Effect.sync(() => ({ services, sockets })),
    start: (started) =>
      Effect.sync(() => {
        ports = started;
      }),
  };

  const runtime = layerRuntime({
    api: { accountId: Effect.die(new Error("A local platform has no Cloudflare account")) },
    storage: { directory: persist },
  }).pipe(
    Layer.provide(
      Layer.succeed(
        Credentials,
        Effect.die(new Error("A local platform holds no Cloudflare credential")),
      ),
    ),
    Layer.provideMerge(Layer.succeed(PlatformServices, plugin)),
    Layer.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)),
    // Alchemy's dev registry, which a started Worker joins, lives in the platform's own folder.
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnv({
          env: {
            ...Object.fromEntries(
              Object.entries(process.env).flatMap(([name, value]) =>
                value === undefined ? [] : [[name, value]],
              ),
            ),
            XDG_STATE_HOME: join(temporary, "state"),
          },
        }),
      ),
    ),
  );

  const scope = Scope.makeUnsafe();
  const handlerServer = await startHandlers(handlers);
  services.push(
    {
      name: "platform:handlers",
      external: {
        address: handlerServer.address,
        http: { forwardedProtoHeader: "X-Forwarded-Proto" },
      },
    },
    {
      name: "platform:handler",
      worker: {
        compatibilityDate: first.compatibilityDate,
        modules: [{ name: "handler.js", esModule: handlerWorker }],
        bindings: [{ name: "HANDLERS", service: { name: "platform:handlers" } }],
      },
    },
  );

  const [entryHook, ...entryHooks] = bindingsOf(first);
  const resolveOthers = others$.pipe(Effect.as({ name: "PLATFORM", json: "null" }));

  let entry: URL;

  try {
    entry = await Effect.runPromise(
      Effect.gen(function* () {
        const started = yield* Runtime;

        const worker = {
          name: first.name,
          proxySharedSecret: secret,
          compatibilityDate: first.compatibilityDate,
          compatibilityFlags: [...(first.compatibilityFlags ?? [])],
          modules: first.modules,
          bindings: [
            entryHook === undefined ? resolveOthers : Effect.andThen(others$, entryHook),
            ...entryHooks,
            ...(first.assets === undefined ? [] : [Assets.local(first.assets.binding)]),
          ],
          durableObjectNamespaces: Object.values(first.durableObjects ?? {}).map((className) => ({
            className,
            sql: true,
          })),
          unsafe: outbound(first, services),
        };

        return yield* started.start(
          first.assets === undefined
            ? worker
            : { ...worker, assets: { directory: first.assets.directory, runWorkerFirst: true } },
        );
      }).pipe(Effect.provide(runtime), Scope.provide(scope)),
    );
  } catch (error) {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await handlerServer.close();
    await rm(temporary, { recursive: true, force: true });
    throw error;
  }

  const url = (worker = first.name) => {
    const port = ports[worker === first.name ? directSocket : socketOf(worker)];

    if (port === undefined) throw new Error(`The platform serves no Worker ${worker}`);

    return new URL(`http://127.0.0.1:${String(port)}`);
  };

  const d1 = (id: string): PlatformD1 => {
    if (!databases.has(id)) throw new Error(`The platform has no D1 database ${id}`);
    const port = ports[d1Socket];

    const query = async (sql: string, params: unknown[], method: "run" | "all" | "first") => {
      const response = await fetch(`http://127.0.0.1:${String(port)}/`, {
        method: "POST",
        body: JSON.stringify({ database: id, sql, params, method }),
      });

      const answer = decodeD1Answer(await response.json());

      if ("error" in answer) throw new Error(answer.error);

      return answer;
    };

    const statement = (sql: string, params: unknown[]): PlatformStatement => ({
      bind: (...values) => statement(sql, values),
      run: async () => {
        const answer = await query(sql, params, "run");

        return "meta" in answer ? answer : { success: true, meta: {} };
      },
      all: async () => {
        const answer = await query(sql, params, "all");

        return "results" in answer ? answer : { results: [], success: true, meta: {} };
      },
      first: async () => {
        const answer = await query(sql, params, "first");

        return "row" in answer ? answer.row : null;
      },
    });

    return { prepare: (sql) => statement(sql, []) };
  };

  let disposed: Promise<void> | undefined;

  return {
    dispatchFetch: (input, init) => dispatch(entry, secret, input, init),
    url,
    d1,
    dispose: () =>
      (disposed ??= (async () => {
        await Effect.runPromise(Scope.close(scope, Exit.void));
        await handlerServer.close();
        await rm(temporary, { recursive: true, force: true });
      })()),
  };
}

/** Headers that carry the request's URL to the runtime's entry, which restores it. */
const entryHeaders = (secret: string, url: URL) => ({
  "Alchemy-Runtime-Original-URL": url.href,
  "Alchemy-Runtime-Proxy-Shared-Secret": secret,
});

async function dispatch(
  entry: URL,
  secret: string,
  input: string | URL,
  init?: RequestInit,
): Promise<PlatformResponse> {
  const request = new Request(input, init);
  const url = new URL(request.url);
  const target = new URL(`${url.pathname}${url.search}`, entry);

  if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
    const headers: Record<string, string> = entryHeaders(secret, url);
    request.headers.forEach((value, name) => {
      if (!["upgrade", "connection"].includes(name) && !name.startsWith("sec-websocket"))
        headers[name] = value;
    });
    target.protocol = "ws:";

    // The subprotocols the upgrade offers, which the WebSocket client offers as a browser does.
    const protocols = (request.headers.get("Sec-WebSocket-Protocol") ?? "")
      .split(",")
      .map((protocol) => protocol.trim())
      .filter((protocol) => protocol !== "");

    return upgrade(target, headers, protocols);
  }

  for (const [name, value] of Object.entries(entryHeaders(secret, url)))
    request.headers.set(name, value);
  const response = await fetch(new Request(target, request));

  return Object.assign(response, { webSocket: null });
}

/** A WebSocket upgrade: its socket once accepted, or the Response that refused it. */
function upgrade(target: URL, headers: Record<string, string>, protocols: readonly string[]) {
  return new Promise<PlatformResponse>((resolve, reject) => {
    const socket = new WebSocket(target.href, [...protocols], { headers });
    const platformSocket = new PlatformSocket(socket);
    socket.once("error", reject);
    socket.once("upgrade", (accepted) => {
      const response = new Response(null, {
        status: 200,
        headers: requestHeaders(accepted.headers),
      });
      Object.defineProperty(response, "status", { value: 101 });
      resolve(Object.assign(response, { webSocket: platformSocket }));
    });
    socket.once("unexpected-response", (_request, refused) => {
      void readBody(refused).then((body) => {
        resolve(
          Object.assign(
            new Response(refused.statusCode === 204 ? null : body, {
              status: refused.statusCode ?? 500,
              headers: requestHeaders(refused.headers),
            }),
            { webSocket: null },
          ),
        );
      }, reject);
    });
  });
}

type SocketEvent =
  | Readonly<{ type: "message"; data: string | ArrayBuffer }>
  | Readonly<{ type: "close"; code: number; reason: string; wasClean: boolean }>
  | Readonly<{ type: "error"; error: unknown }>;

type Listener = (event: SocketEvent & Record<string, unknown>) => void;

/**
 * A WebSocket a test holds, as a Worker holds one: events wait until `accept`, then reach each
 * listener in order.
 */
export class PlatformSocket {
  static readonly READY_STATE_CONNECTING = 0;
  static readonly READY_STATE_OPEN = 1;
  static readonly READY_STATE_CLOSING = 2;
  static readonly READY_STATE_CLOSED = 3;
  readonly #socket: WebSocket;
  readonly #listeners = new Map<string, Listener[]>();
  readonly #queued: SocketEvent[] = [];
  #accepted = false;

  constructor(socket: WebSocket) {
    this.#socket = socket;
    socket.on("message", (data, isBinary) => {
      const chunks = Array.isArray(data)
        ? data
        : [Buffer.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data)];

      const bytes = Buffer.concat(chunks);
      this.#emit({
        type: "message",
        data: isBinary
          ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
          : bytes.toString("utf8"),
      });
    });
    socket.on("close", (code, reason) => {
      this.#emit({ type: "close", code, reason: reason.toString("utf8"), wasClean: true });
    });
    socket.on("error", (error) => this.#emit({ type: "error", error }));
  }

  get readyState(): number {
    return this.#socket.readyState;
  }

  accept() {
    this.#accepted = true;

    for (const event of this.#queued.splice(0)) this.#deliver(event);
  }

  addEventListener(type: SocketEvent["type"], listener: Listener) {
    this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), listener]);
  }

  send(data: string | ArrayBuffer | ArrayBufferView) {
    this.#socket.send(data);
  }

  close(code?: number, reason?: string) {
    this.#socket.close(code, reason);
  }

  #emit(event: SocketEvent) {
    if (this.#accepted) this.#deliver(event);
    else this.#queued.push(event);
  }

  #deliver(event: SocketEvent) {
    for (const listener of this.#listeners.get(event.type) ?? []) listener({ ...event });
  }
}
