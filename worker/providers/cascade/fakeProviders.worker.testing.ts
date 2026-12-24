// Soniox's, Gradium's, Cerebras's, OpenAI's and TypeSafe's endpoints on workerd, as their wires
// answer, for Cascade's provider adapter tests (`providerAdapters.*.platform.test.ts`). Each
// request names its scenario in its key (`Authorization: Bearer probe-key-<scenario>`, or
// Gradium's `x-api-key: probe-key-<scenario>`); what each endpoint received is kept under it and
// read back at `/evidence?scenario=<scenario>`:
//
// - `/transcribe-websocket`, Soniox's speech-to-text: it reads the configuration, then the audio
//   frames, hears what Soniox would hear so far after the first and the turn's end after the
//   second, settles a `finalize` with `<fin>`, and finishes on the empty frame that ends the
//   stream.
// - `/tts-websocket`, Soniox's text-to-speech: it reads the configuration and the text, then
//   speaks it in two messages of audio with character timestamps, a sample split between them,
//   and terminates the stream; a cancel terminates it at once. For `tts-closed`, it closes the
//   socket at the text's end instead, with a reason in its own words that repeats the key.
// - `/v1/chat/completions`, Cerebras's Chat Completions: it streams a reply as server-sent events,
//   or refuses it, as the scenario says; for an `observe-cerebras` scenario, it answers an
//   observation as one JSON completion, cut, malformed, busy once or twice, busy once late, or
//   refused, as the scenario says.
// - `/api/speech/asr`, Gradium's speech-to-text: it reads the setup and answers `ready`, then the
//   audio, each frame in a message of its own; after the first it sends final words and a step
//   that says the speaker goes on, after the second three steps that say they stopped; it answers
//   each `flush` with the words it settled, if any, and `flushed`, and Cascade's end with its own.
// - `/api/speech/tts`, Gradium's text-to-speech: it reads the setup and answers `ready`, then the
//   text, and at its end speaks it in two messages of audio, a sample split between them, with
//   each word timed, then ends the stream.
// - `/v1/responses`, OpenAI Responses: it streams a response as server-sent events, or refuses it,
//   as the scenario says; for an `observe-openai` scenario, it answers an observation as one JSON
//   response, incomplete, refused in its output, rate-limited once, rate-limited once late, or
//   refused, as the scenario says.
// - `/v1/systemone`, TypeSafe's System One: for an `observe-typesafe` scenario, it answers an
//   observation as one System One response, each question's probability of true as a `noul`
//   under a resolved model's name, or leaves a question out, gives a probability past 1, accounts
//   no tokens, is busy once or twice, busy once late, rate-limited once, or refuses it with a `400`
//   or a `422`, as the scenario says.
//
// An observation's scenario may also take its time to answer each request, which the retry policy
// sets no clock against (`decisionModel.ts`): `-slow` answers after 2,800 ms, past the 2,550 ms an
// observation once had, inside the 3,000 ms the Run waits for it; `-late` after 1,400 ms, which once
// left a second attempt too little time.
/** What an endpoint received: a request, a message, a frame of audio, or a stream's end. */
type Received =
  | Readonly<{
      path: string;
      method: string;
      authorization: string | null;
      apiKey: string | null;
      upgrade: string | null;
      accept: string | null;
      body: Message | null;
    }>
  | Readonly<{ message: Message | null }>
  | Readonly<{ audioBytes: number }>
  | Readonly<{ ended: true }>
  | Readonly<{ closed: true }>;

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

    if (scenario === "tts-closed") {
      server.close(1011, `Invalid API key provided: probe-key-${scenario}`);

      return;
    }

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

/** How long an observation's scenario waits before it answers, by the ending of its name. */
const observationDelays: readonly (readonly [string, number])[] = [
  ["-slow", 2_800],
  ["-late", 1_400],
];

const observationDelayMs = (scenario: string) =>
  scenario.startsWith("observe-")
    ? (observationDelays.find(([ending]) => scenario.endsWith(ending))?.[1] ?? 0)
    : 0;

/** The answer an observation's scenarios give: the step is complete, and nobody wants to stop. */
const observed = '{"stepComplete":true,"wantsToStop":false}';

/** A `noul` answer: the probability that the question is true. */
const noul = (probability: number) => ({ type: "noul", noul: probability });

/** TypeSafe's answer to an observation, as one System One response. */
function systemOne(scenario: string): Response {
  const attempt = (attempts.get(scenario) ?? 0) + 1;
  attempts.set(scenario, attempt);

  if (scenario === "observe-typesafe-refused")
    return Response.json({ detail: "Unknown model: jev-latest" }, { status: 400 });

  if (scenario === "observe-typesafe-invalid")
    return Response.json(
      { detail: [{ loc: ["body", "questions"], msg: "Field required", type: "missing" }] },
      { status: 422 },
    );

  if (scenario === "observe-typesafe-limited" && attempt === 1)
    return Response.json({ detail: "Too many requests" }, { status: 429 });

  if (
    scenario === "observe-typesafe-busy-twice" ||
    ((scenario === "observe-typesafe-busy" || scenario === "observe-typesafe-busy-late") &&
      attempt === 1)
  )
    return Response.json({ detail: "Service unavailable" }, { status: 503 });

  const answers =
    scenario === "observe-typesafe-unanswered"
      ? { stepComplete: noul(0.75) }
      : scenario === "observe-typesafe-improbable"
        ? { stepComplete: noul(1.5), wantsToStop: noul(0.25) }
        : { stepComplete: noul(0.75), wantsToStop: noul(0.25) };

  return Response.json({
    // The model that answered, by its own name rather than the alias asked.
    model: "jev-2026-12-01",
    answers,
    ...(scenario === "observe-typesafe-unaccounted"
      ? {}
      : { usage: { input_tokens: 140, output_tokens: 2 } }),
  });
}

/** Cerebras's answer to an observation, as one JSON completion. */
function cerebrasObservation(scenario: string, attempt: number): Response {
  if (scenario === "observe-cerebras-refused")
    return Response.json({ code: "wrong_api_format" }, { status: 400 });

  if (
    scenario === "observe-cerebras-busy-twice" ||
    ((scenario === "observe-cerebras-busy" || scenario === "observe-cerebras-busy-late") &&
      attempt === 1)
  )
    return Response.json({ code: "service_unavailable" }, { status: 503 });

  const content = scenario === "observe-cerebras-malformed" ? "The step is complete." : observed;

  return Response.json({
    id: "chatcmpl-1",
    object: "chat.completion",
    model: "qwen-3.8-27b",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content },
        finish_reason: scenario === "observe-cerebras-length" ? "length" : "stop",
      },
    ],
    usage: { prompt_tokens: 210, completion_tokens: 11, total_tokens: 221 },
  });
}

function completion(scenario: string): Response {
  const attempt = (attempts.get(scenario) ?? 0) + 1;
  attempts.set(scenario, attempt);

  if (scenario.startsWith("observe-cerebras")) return cerebrasObservation(scenario, attempt);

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

/** A step: the probability at each of Gradium's horizons that the speaker stopped. */
const step = (probability: number) => ({
  type: "step" as const,
  vad: [0.5, 1, 2, 3].map((horizon) => ({ horizon_s: horizon, inactivity_prob: probability })),
  step_idx: 0,
  step_duration_s: 0.08,
  total_duration_s: 0.08,
});

/** What Gradium sends on its sockets, as the fake sends it. */
type GradiumReply =
  | Readonly<{ type: "ready"; request_id: string; sample_rate: number }>
  | Readonly<{ type: "text"; text: string; start_s: number; stop_s?: number; stream_id?: number }>
  | Readonly<{ type: "end_text"; stop_s: number; stream_id: number }>
  | ReturnType<typeof step>
  | Readonly<{ type: "flushed"; flush_id: unknown }>
  | Readonly<{ type: "audio"; audio: string; start_s: number; stop_s: number }>
  | Readonly<{ type: "end_of_stream" }>
  | Readonly<{ type: "error"; message: string; code: number }>;

/** A JSON message on one of Gradium's sockets. */
const sendGradium = (socket: WebSocket, message: GradiumReply) =>
  socket.send(JSON.stringify(message));

/** The bytes of a base64 text. */
const bytesOf = (base64: string) => Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));

function gradiumRecognition(scenario: string): Response {
  const [client, server] = Object.values(new WebSocketPair());

  if (client === undefined || server === undefined) throw new Error("no socket pair");
  server.accept();
  let frames = 0;
  let flushes = 0;

  server.addEventListener("message", (event) => {
    const message = typeof event.data === "string" ? parsed(event.data) : null;

    if (message?.type === "audio" && typeof message.audio === "string") {
      frames += 1;
      note(scenario, { audioBytes: bytesOf(message.audio).byteLength });

      if (frames === 1) {
        sendGradium(server, { type: "text", text: "Bonjour.", start_s: 0.1, stream_id: 0 });
        sendGradium(server, step(0.1));
        // A message of a type Cascade does not read.
        sendGradium(server, { type: "end_text", stop_s: 0.6, stream_id: 0 });
      }

      if (frames === 2) for (let count = 0; count < 3; count += 1) sendGradium(server, step(0.9));

      return;
    }

    note(scenario, { message });

    if (message?.type === "setup") {
      if (scenario === "gradium-stt-refused") {
        sendGradium(server, { type: "error", message: "Invalid API key", code: 1008 });
        server.close(1008, "policy");

        return;
      }

      if (scenario !== "gradium-stt-silent")
        sendGradium(server, { type: "ready", request_id: "req-1", sample_rate: 16_000 });

      return;
    }

    if (message?.type === "flush") {
      flushes += 1;

      // The second flush, a finalization, settles words the first did not.
      if (flushes === 2) sendGradium(server, { type: "text", text: " Oui ", start_s: 1.2 });
      sendGradium(server, { type: "flushed", flush_id: message.flush_id });

      return;
    }

    if (message?.type === "end_of_stream") {
      sendGradium(server, { type: "end_of_stream" });
      server.close(1000, "finished");
    }
  });

  return new Response(null, { status: 101, webSocket: client });
}

function gradiumSynthesis(scenario: string): Response {
  const [client, server] = Object.values(new WebSocketPair());

  if (client === undefined || server === undefined) throw new Error("no socket pair");
  server.accept();
  const texts: string[] = [];

  server.addEventListener("message", (event) => {
    if (typeof event.data !== "string") return;
    const message = parsed(event.data);
    note(scenario, { message });

    if (message?.type === "setup") {
      sendGradium(server, { type: "ready", request_id: "req-2", sample_rate: 24_000 });

      return;
    }

    if (message?.type === "text" && typeof message.text === "string") {
      texts.push(message.text);

      if (scenario === "gradium-tts-error") {
        sendGradium(server, { type: "error", message: "Internal error", code: 1011 });
        server.close(1011, "internal");
      }

      return;
    }

    if (message?.type !== "end_of_stream") return;
    // Gradium joins its text messages with a space; each word is timed as it speaks it.
    const words = texts.join(" ").split(" ");
    // A sample split between the two messages: 3 bytes, then 5.
    sendGradium(server, { type: "audio", audio: audio(3), start_s: 0, stop_s: 0.04 });
    words.forEach((text, index) =>
      sendGradium(server, {
        type: "text",
        text,
        start_s: index * 0.4,
        stop_s: index * 0.4 + 0.3,
      }),
    );
    sendGradium(server, { type: "audio", audio: audio(5), start_s: 0.04, stop_s: 0.12 });
    sendGradium(server, { type: "end_of_stream" });
    server.close(1000, "finished");
  });
  server.addEventListener("close", () => note(scenario, { closed: true }));

  return new Response(null, { status: 101, webSocket: client });
}

/** What OpenAI streams of a response, as the fake streams it. */
type ResponseStreamEvent =
  | Readonly<{ type: "response.created"; response: Readonly<{ id: string }> }>
  | Readonly<{ type: "response.output_text.delta"; delta: string }>
  | Readonly<{
      type: "response.output_item.done";
      item:
        | Readonly<{
            type: "message";
            content: readonly Readonly<{ type: string; text: string }>[];
          }>
        | Readonly<{ type: "function_call"; call_id: string; name: string; arguments: string }>;
    }>
  | Readonly<{
      type: "response.completed";
      response: Readonly<{
        model: string;
        usage: Readonly<{ input_tokens: number; output_tokens: number }>;
      }>;
    }>
  | Readonly<{ type: "response.failed"; response: Readonly<{ error: Readonly<{ code: string }> }> }>
  | Readonly<{
      type: "response.incomplete";
      response: Readonly<{ incomplete_details: Readonly<{ reason: string }> }>;
    }>
  | Readonly<{ type: "error"; error: Readonly<{ code: string }> }>;

/** A server-sent event of OpenAI's response stream. */
const responseEvent = (data: ResponseStreamEvent) =>
  `event: ${String(data.type)}\ndata: ${JSON.stringify(data)}\n\n`;

/** OpenAI's answer to an observation, as one JSON response. */
function openaiObservation(scenario: string, attempt: number): Response {
  if (scenario === "observe-openai-refused")
    return Response.json({ error: { code: "invalid_json_schema" } }, { status: 422 });

  if (
    (scenario === "observe-openai-limited" || scenario === "observe-openai-limited-late") &&
    attempt === 1
  )
    return Response.json({ error: { code: "rate_limit_exceeded" } }, { status: 429 });

  const content =
    scenario === "observe-openai-refusal"
      ? [{ type: "refusal", refusal: "I can't help with that." }]
      : [{ type: "output_text", text: observed, annotations: [] }];

  return Response.json({
    id: "resp_1",
    object: "response",
    status: scenario === "observe-openai-incomplete" ? "incomplete" : "completed",
    ...(scenario === "observe-openai-incomplete"
      ? { incomplete_details: { reason: "max_output_tokens" } }
      : {}),
    model: "gpt-5.4-mini-2026-03-17",
    output: [
      { type: "reasoning", id: "rs_1", summary: [] },
      { type: "message", id: "msg_1", role: "assistant", status: "completed", content },
    ],
    usage: { input_tokens: 230, output_tokens: 12, total_tokens: 242 },
  });
}

function response(scenario: string): Response {
  const attempt = (attempts.get(scenario) ?? 0) + 1;
  attempts.set(scenario, attempt);

  if (scenario.startsWith("observe-openai")) return openaiObservation(scenario, attempt);

  if (scenario === "openai-refused")
    return Response.json({ error: { code: "rate_limit_exceeded" } }, { status: 429 });

  const opening = [
    responseEvent({ type: "response.created", response: { id: "resp_1" } }),
    responseEvent({ type: "response.output_text.delta", delta: "Bonjour, " }),
  ];

  const events =
    scenario === "openai-failed"
      ? [
          ...opening,
          responseEvent({ type: "response.failed", response: { error: { code: "server_error" } } }),
        ]
      : scenario === "openai-incomplete"
        ? [
            ...opening,
            responseEvent({
              type: "response.incomplete",
              response: { incomplete_details: { reason: "content_filter" } },
            }),
          ]
        : scenario === "openai-error"
          ? [...opening, responseEvent({ type: "error", error: { code: "insufficient_quota" } })]
          : scenario === "openai-cut"
            ? opening
            : [
                ...opening,
                responseEvent({ type: "response.output_text.delta", delta: "au revoir." }),
                responseEvent({
                  type: "response.output_item.done",
                  item: {
                    type: "message",
                    content: [{ type: "output_text", text: "Bonjour, au revoir." }],
                  },
                }),
                responseEvent({
                  type: "response.output_item.done",
                  item: {
                    type: "function_call",
                    call_id: "call_1",
                    name: "finish",
                    arguments: "{}",
                  },
                }),
                responseEvent({
                  type: "response.completed",
                  response: {
                    model: "gpt-5.4-mini-2026-03-17",
                    usage: { input_tokens: 150, output_tokens: 12 },
                  },
                }),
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
    const scenario = (
      request.headers.get("x-api-key") ??
      request.headers.get("Authorization") ??
      ""
    ).replace(/^(?:Bearer )?probe-key-/u, "");
    const body = request.method === "POST" ? await request.text() : null;

    note(scenario, {
      path: url.pathname,
      method: request.method,
      authorization: request.headers.get("Authorization"),
      apiKey: request.headers.get("x-api-key"),
      upgrade: request.headers.get("Upgrade"),
      accept: request.headers.get("Accept"),
      body: body === null ? null : parsed(body),
    });

    const delayMs = observationDelayMs(scenario);

    if (delayMs > 0) await scheduler.wait(delayMs);

    if (url.pathname === "/transcribe-websocket") return recognition(scenario);

    if (url.pathname === "/tts-websocket") return synthesis(scenario);

    if (url.pathname === "/v1/chat/completions") return completion(scenario);

    if (url.pathname === "/api/speech/asr") return gradiumRecognition(scenario);

    if (url.pathname === "/api/speech/tts") return gradiumSynthesis(scenario);

    if (url.pathname === "/v1/responses") return response(scenario);

    if (url.pathname === "/v1/systemone") return systemOne(scenario);

    return new Response("not found", { status: 404 });
  },
} satisfies ExportedHandler;
