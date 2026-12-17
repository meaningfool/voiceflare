// Google's Gemini Live endpoints on workerd, as their wire answers, for the Gemini Live connection
// test (`connection.platform.test.ts`). Each request names its scenario in its key
// (`x-goog-api-key: probe-key-<scenario>`); what each endpoint received is kept under it and read
// back at `/evidence?scenario=<scenario>`:
//
// - `BidiGenerateContent`, the Live session's WebSocket. It upgrades, keeps the top-level kinds of
//   each client message, and answers the setup with `setupComplete` as Gemini does, in a binary frame; `unreadable`
//   answers it with a frame that is not Gemini's JSON, `unreadable_audio` with a reply's frame
//   whose audio is not base64, then `setupComplete`, and `closed` closes the session with 1011
//   after `setupComplete`. It keeps the close the client sends. `rejected` refuses the upgrade
//   with 403, `broken` fails the request itself, and `slow` answers it only after 2 s.
// - `models/gemini-4-live`, the model's metadata: its resolved `version`; `unversioned` answers
//   metadata with none, and `garbled` a body that is not JSON.

/** What an endpoint received: a request, a client message, or the client's close. */
type Received =
  | Readonly<{
      path: string;
      method: string;
      apiKey: string | null;
      upgrade: string | null;
      /** Whether the key appears in the request's URL, where Google must never receive it. */
      keyInUrl: boolean;
    }>
  | Readonly<{ message: readonly string[] }>
  | Readonly<{ closed: Readonly<{ code: number; reason: string }> }>;

type Evidence = { received: Received[] };

const evidence = new Map<string, Evidence>();

const kept = (scenario: string) => {
  const found = evidence.get(scenario) ?? { received: [] };
  evidence.set(scenario, found);

  return found;
};

const note = (scenario: string, entry: Received) => kept(scenario).received.push(entry);

/** The top-level kinds of a client message, as Gemini reads them; none for one that is not JSON. */
function kindsOf(text: string): readonly string[] {
  try {
    const value: unknown = JSON.parse(text);

    return typeof value === "object" && value !== null ? Object.keys(value) : [];
  } catch {
    return [];
  }
}

/** Gemini's answer to the setup, as it sends every server message: JSON, in a binary frame. */
const setupComplete = new TextEncoder().encode(JSON.stringify({ setupComplete: {} }));

/** A reply's frame, whole but for its audio: the second part is not base64. */
const unreadableAudio = new TextEncoder().encode(
  JSON.stringify({
    serverContent: {
      outputTranscription: { text: "Hello" },
      modelTurn: {
        parts: [
          { inlineData: { mimeType: "audio/pcm;rate=24000", data: "AAAA" } },
          { inlineData: { mimeType: "audio/pcm;rate=24000", data: "!!!" } },
        ],
      },
      turnComplete: true,
    },
  }),
);

function session(scenario: string): Response {
  const [client, server] = Object.values(new WebSocketPair());

  if (client === undefined || server === undefined) throw new Error("no socket pair");
  server.accept();

  server.addEventListener("message", (event) => {
    const data: unknown = event.data;
    const text =
      typeof data === "string"
        ? data
        : data instanceof ArrayBuffer
          ? new TextDecoder().decode(data)
          : "";
    const kinds = kindsOf(text);
    note(scenario, { message: kinds });

    if (!kinds.includes("setup")) return;

    if (scenario === "unreadable") {
      server.send("not Gemini's JSON");

      return;
    }

    if (scenario === "unreadable_audio") server.send(unreadableAudio);

    server.send(setupComplete);

    if (scenario === "closed") server.close(1011, "Internal error encountered.");
  });
  server.addEventListener("close", (event) => {
    note(scenario, { closed: { code: event.code, reason: event.reason } });
  });

  return new Response(null, { status: 101, webSocket: client });
}

function metadata(scenario: string): Response {
  if (scenario === "garbled") return new Response("<html>", { status: 200 });

  return Response.json(
    scenario === "unversioned"
      ? { name: "models/gemini-4-live" }
      : { name: "models/gemini-4-live", version: "gemini-4-live-001" },
  );
}

export default {
  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === "/evidence")
      return Response.json(kept(url.searchParams.get("scenario") ?? ""));
    const apiKey = request.headers.get("x-goog-api-key");
    const scenario = (apiKey ?? "").replace(/^probe-key-/u, "");

    note(scenario, {
      path: url.pathname,
      method: request.method,
      apiKey,
      upgrade: request.headers.get("Upgrade"),
      keyInUrl: apiKey !== null && request.url.includes(apiKey),
    });

    if (url.pathname.endsWith(".BidiGenerateContent")) {
      if (scenario === "broken") throw new Error("the connection broke");

      if (scenario === "rejected") return new Response("forbidden", { status: 403 });

      if (scenario === "slow") await scheduler.wait(2_000);

      return session(scenario);
    }

    if (url.pathname === "/v1beta/models/gemini-4-live") return metadata(scenario);

    return new Response("not found", { status: 404 });
  },
} satisfies ExportedHandler;
