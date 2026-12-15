// Soniox's and Cerebras's endpoints on workerd, as their wires answer, for Cascade's provider
// adapter tests (`providerAdapters.*.platform.test.ts`). Each request names its scenario in its
// key (`Authorization: Bearer probe-key-<scenario>`); what each endpoint received is kept under it
// and read back at `/evidence?scenario=<scenario>`:
//
// - `/transcribe-websocket`, Soniox's speech-to-text: it reads the configuration, then the audio
//   frames, hears what Soniox would hear so far after the first and the turn's end after the
//   second, settles a `finalize` with `<fin>`, and finishes on the empty frame that ends the
//   stream.
// - `/tts-websocket`, Soniox's text-to-speech: it reads the configuration and the text, then
//   speaks it in two messages of audio with character timestamps, a sample split between them,
//   and terminates the stream; a cancel terminates it at once.
// - `/v1/chat/completions`, Cerebras's Chat Completions: it streams a reply as server-sent events,
//   or refuses it, as the scenario says.
/** What an endpoint received: a request, a message, a frame of audio, or a stream's end. */
type Received =
  | Readonly<{
      path: string;
      method: string;
      authorization: string | null;
      upgrade: string | null;
      accept: string | null;
      body: Message | null;
    }>
  | Readonly<{ message: Message | null }>
  | Readonly<{ audioBytes: number }>
  | Readonly<{ ended: true }>;

type Message = Readonly<Record<string, unknown>>;

type Evidence = { received: Received[] };

const evidence = new Map<string, Evidence>();

const kept = (scenario: string) => {
  const found = evidence.get(scenario) ?? { received: [] };
  evidence.set(scenario, found);

  return found;
};

const note = (scenario: string, entry: Received) => kept(scenario).received.push(entry);

/** A token of what Soniox heard. */
type Token = Readonly<{ text: string; is_final: boolean; start_ms?: number; end_ms?: number }>;

/** Character timestamps of a stretch of speech, as Soniox sends them. */
type Timestamps = Readonly<{
  characters: readonly string[];
  character_start_times_seconds: readonly number[];
  character_end_times_seconds: readonly number[];
}>;

/** What Soniox sends on its sockets, as the fake sends it. */
type SonioxReply =
  | Readonly<{ tokens: readonly Token[]; final_audio_proc_ms?: number; finished?: boolean }>
  | Readonly<{ stream_id: string; audio: string; audio_end: boolean; timestamps: Timestamps }>
  | Readonly<{ stream_id: string; terminated: true }>;

/** A JSON message on a socket. */
const sendJson = (socket: WebSocket, message: SonioxReply) => socket.send(JSON.stringify(message));

/** A message's text, parsed, or null for one that is not JSON. */
function parsed(text: string): Message | null {
  try {
    const value: unknown = JSON.parse(text);

    return typeof value === "object" && value !== null ? { ...value } : null;
  } catch {
    return null;
  }
}

function recognition(scenario: string): Response {
  const [client, server] = Object.values(new WebSocketPair());

  if (client === undefined || server === undefined) throw new Error("no socket pair");
  // The audio's frames as bytes, as Soniox reads them.
  server.binaryType = "arraybuffer";
  server.accept();
  let frames = 0;

  server.addEventListener("message", (event) => {
    if (typeof event.data !== "string") {
      frames += 1;
      note(scenario, {
        audioBytes: event.data instanceof ArrayBuffer ? event.data.byteLength : -1,
      });

      if (frames === 1) sendJson(server, { tokens: [{ text: "Bon", is_final: false }] });

      if (frames === 2)
        sendJson(server, {
          tokens: [
            { text: "Bonjour", is_final: true, start_ms: 0, end_ms: 400 },
            { text: ".", is_final: true, start_ms: 400, end_ms: 420 },
            { text: "<end>", is_final: true },
          ],
          final_audio_proc_ms: 420,
        });

      return;
    }

    if (event.data === "") {
      note(scenario, { ended: true });
      sendJson(server, { tokens: [], finished: true });
      server.close(1000, "finished");

      return;
    }

    const message = parsed(event.data);
    note(scenario, { message });

    if (message?.type === "finalize")
      sendJson(server, {
        tokens: [
          { text: " Oui", is_final: true },
          { text: "<fin>", is_final: true },
        ],
      });
  });

  return new Response(null, { status: 101, webSocket: client });
}

/** `bytes` of PCM, as base64. */
const audio = (bytes: number) => btoa(String.fromCharCode(...new Uint8Array(bytes).fill(1)));

/** Character timestamps for `text` from `fromSeconds`, 0.05 s a character. */
function timestamps(text: string, fromSeconds: number): Timestamps {
  const characters = text.split("");

  return {
    characters,
    character_start_times_seconds: characters.map((_, index) => fromSeconds + index * 0.05),
    character_end_times_seconds: characters.map((_, index) => fromSeconds + (index + 1) * 0.05),
  };
}

function synthesis(scenario: string): Response {
  const [client, server] = Object.values(new WebSocketPair());

  if (client === undefined || server === undefined) throw new Error("no socket pair");
  server.accept();
  let text = "";

  server.addEventListener("message", (event) => {
    if (typeof event.data !== "string") return;
    const message = parsed(event.data);
    note(scenario, { message });
    const streamId = typeof message?.stream_id === "string" ? message.stream_id : "";

    if (message?.cancel === true) {
      sendJson(server, { terminated: true, stream_id: streamId });

      return;
    }

    if (typeof message?.text === "string") text += message.text;

    if (message?.text_end !== true) return;
    const split = Math.ceil(text.length / 2);
    // A sample split between the two messages: 3 bytes, then 5.
    sendJson(server, {
      stream_id: streamId,
      audio: audio(3),
      audio_end: false,
      timestamps: timestamps(text.slice(0, split), 0),
    });
    sendJson(server, {
      stream_id: streamId,
      audio: audio(5),
      audio_end: true,
      timestamps: timestamps(text.slice(split), split * 0.05),
    });
    sendJson(server, { terminated: true, stream_id: streamId });
  });

  return new Response(null, { status: 101, webSocket: client });
}

type Delta = Readonly<{
  content?: string;
  tool_calls?: readonly Readonly<{
    id: string;
    function: Readonly<{ name: string; arguments: string }>;
  }>[];
}>;

/** A `chat.completion.chunk`, as Cerebras streams it. */
type CompletionChunk = Readonly<{
  model: string;
  choices: readonly Readonly<{ delta: Delta; finish_reason?: string }>[];
  usage?: Readonly<{ prompt_tokens: number; completion_tokens: number }>;
}>;

/** A server-sent event of a chunk, or the end marker. */
const event = (data: CompletionChunk | "[DONE]") =>
  `data: ${data === "[DONE]" ? data : JSON.stringify(data)}\n\n`;

const chunk = (delta: Delta, finishReason?: string) =>
  event({
    model: "qwen-3.8-27b",
    choices: [{ delta, ...(finishReason === undefined ? {} : { finish_reason: finishReason }) }],
  });

/** How many requests each scenario received, so that a retry can be answered otherwise. */
const attempts = new Map<string, number>();

function completion(scenario: string): Response {
  const attempt = (attempts.get(scenario) ?? 0) + 1;
  attempts.set(scenario, attempt);

  if (scenario === "cerebras-quota")
    return Response.json({ code: "token_quota_exceeded" }, { status: 429 });

  if (scenario === "cerebras-queue" && attempt === 1)
    return Response.json({ code: "queue_exceeded" }, { status: 429 });

  const events =
    scenario === "cerebras-length"
      ? [chunk({ content: "Bonjour" }), chunk({}, "length")]
      : scenario === "cerebras-cut"
        ? [chunk({ content: "Bonjour" })]
        : [
            // Reasoning leaves blank lines before the text.
            chunk({ content: "\n\n" }),
            chunk({ content: "Bonjour, " }),
            chunk({ content: "au revoir." }),
            chunk({
              tool_calls: [{ id: "call-1", function: { name: "finish", arguments: "{}" } }],
            }),
            event({
              model: "qwen-3.8-27b",
              choices: [{ delta: {}, finish_reason: "tool_calls" }],
              usage: { prompt_tokens: 120, completion_tokens: 9 },
            }),
            event("[DONE]"),
          ];

  return new Response(events.join(""), {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/evidence")
      return Response.json(kept(url.searchParams.get("scenario") ?? ""));
    const scenario = (request.headers.get("Authorization") ?? "").replace("Bearer probe-key-", "");
    const body = request.method === "POST" ? await request.text() : null;

    note(scenario, {
      path: url.pathname,
      method: request.method,
      authorization: request.headers.get("Authorization"),
      upgrade: request.headers.get("Upgrade"),
      accept: request.headers.get("Accept"),
      body: body === null ? null : parsed(body),
    });

    if (url.pathname === "/transcribe-websocket") return recognition(scenario);

    if (url.pathname === "/tts-websocket") return synthesis(scenario);

    if (url.pathname === "/v1/chat/completions") return completion(scenario);

    return new Response("not found", { status: 404 });
  },
} satisfies ExportedHandler;
