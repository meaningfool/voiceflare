// The test process's caller of Runtime on workerd (host.platform.test.ts): it calls Runtime's
// methods for its application over Runtime's service binding, a real RPC call as Lab's binding makes, for the
// test process, which holds no binding. `POST /rpc/<method>` calls the method with the JSON array
// of arguments the test sent, and answers what the call answered as Alchemy's bridge sent it: the
// value, or the refusal's error envelope, as JSON, and a stream as the body itself. A call Runtime
// did not answer is a 502 with its error. Any other request reaches Runtime's own `fetch`: its
// reads of a Run, and the composition's probes.

/** Runtime's binding: its `fetch`, and each of its RPC methods by name. */
type RuntimeBinding = Readonly<{ fetch(request: Request): Promise<Response> }> &
  Readonly<Record<string, unknown>>;

type CallerEnvironment = Readonly<{ RUNTIME: RuntimeBinding }>;

/** The header that marks an answer whose body is the stream the method answered. */
const streamed = "X-Runtime-Stream";

const methodPath = /^\/rpc\/([A-Za-z]+)$/;

async function call(runtime: RuntimeBinding, method: string, request: Request) {
  const target = runtime[method];

  if (typeof target !== "function")
    return Response.json({ unknownMethod: method }, { status: 404 });
  const args: unknown = await request.json();

  if (!Array.isArray(args)) return Response.json({ invalidArguments: method }, { status: 400 });

  try {
    const answer: unknown = await Reflect.apply(target, runtime, args);

    return answer instanceof ReadableStream
      ? new Response(answer, { headers: { [streamed]: "1" } })
      : Response.json(answer ?? null);
  } catch (error) {
    return Response.json(
      { unanswered: error instanceof Error ? error.message : String(error) },
      { status: 502 },
    );
  }
}

export default {
  fetch(request, env) {
    const method = methodPath.exec(new URL(request.url).pathname)?.[1];

    return request.method === "POST" && method !== undefined
      ? call(env.RUNTIME, method, request)
      : env.RUNTIME.fetch(request);
  },
} satisfies ExportedHandler<CallerEnvironment>;
