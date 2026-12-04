import { Schema } from "effect";
import { read } from "../../../shared/testing/schemaReads.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect } from "vitest";
import { build } from "esbuild";
import { createInterviewConversationInput } from "../../../runtime/testing/interviewConversationPreset.ts";
import { cascadeMediaOutputFormat } from "../../../shared/contracts/cascadeMedia.ts";
import { startPlatform, type Platform } from "../../../shared/testing/localPlatform.ts";
import { platformBuildOptions } from "../../../shared/testing/platformBuild.ts";
import type {
  ExecutionSettings,
  RuntimeLanguage,
  RuntimeReasoningEffort,
} from "../../../shared/contracts/runtimeStart.ts";
import { cascadeRunClient, type CascadeReceived } from "./cascadeRunClient.ts";

/**
 * The platform of the provider adapter tests (`providerAdapters.*.platform.test.ts`): the Gradium
 * STT, Gradium TTS and Cerebras adapters' protocols, and the Run's language on Soniox, on the real
 * adapters, through the Runtime's interview host on workerd: a Cascade Original Run whose Start
 * chooses them. The host selects the adapters from its own credentials and calls the platform's
 * own fetch; only the network is controlled: the Runtime worker's outbound service answers as the
 * providers' endpoints, scripted by the scenario named in the caller's prompt, and records what
 * they received. These ran through package 7's host until the switch-over (#1080). Each test file
 * starts its own platform, so the files run in parallel.
 */
export const originalCascadeSelection = {
  conversation: { id: "original-interview", version: 1 },
  execution: { id: "cascade", version: 1 },
};

const fakeEndpoints = `
  const evidence = {};
  const record = (scenario) => (evidence[scenario] ??= { openai: [], soniox: [] });
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const sse = (type, data = {}) => "event: " + type + "\\ndata: " + JSON.stringify({ type, ...data }) + "\\n\\n";
  // 100 ms of 24 kHz mono 16-bit PCM.
  const frame = () => btoa(String.fromCharCode(...new Uint8Array(4800).map((_, i) => (i * 7) % 256)));
  // The next Soniox upgrade is refused once a test asks for it.
  let refuseNextSoniox = false;
  // The next Soniox TTS or STT upgrade answers only after 30 seconds, or never once its caller
  // abandons it, once a test asks for it.
  let stallNextSoniox = false;
  let stallNextSonioxStt = false;
  // The URLs of held connections their caller abandoned.
  const abandoned = [];
  const stall = (request) =>
    new Promise((resolve) => {
      const timer = setTimeout(() => resolve(true), 30_000);
      request.signal.addEventListener("abort", () => {
        clearTimeout(timer);
        abandoned.push(request.url);
        resolve(false);
      });
    });

  function fakeOpenAi(request, body) {
    const prompt = body.input?.[0]?.content ?? "";
    const scenario = /scenario:([a-z-]+)/.exec(prompt)?.[1] ?? "unknown";
    const seen = record(scenario);
    seen.openai.push({ authorization: request.headers.get("Authorization"), body, at: Date.now() });
    const encoder = new TextEncoder();
    let cancelled = false;
    // The caller abandoning the response aborts its request or cancels its body.
    request.signal.addEventListener("abort", () => { cancelled = true; seen.openaiCancelledAt ??= Date.now(); });
    const stream = new ReadableStream({
      async start(controller) {
        const send = (text) => { if (!cancelled) controller.enqueue(encoder.encode(text)); };
        send(sse("response.created", { response: { id: "resp_fake" } }));
        if (scenario === "openai-http") return;
        // The model never starts to answer: the response stays in progress until abandoned.
        if (scenario === "model-stall") {
          while (!cancelled) {
            await delay(1_000);
            try { controller.enqueue(encoder.encode(sse("response.in_progress"))); }
            catch { cancelled = true; seen.openaiCancelledAt ??= Date.now(); }
          }
          return;
        }
        // After a participant turn, these speak their closing and finish in one response.
        const closes = [
          "natural-finish", "stop-finishing", "stop-finishing-detached", "closing-media-lost", "finishing-failure",
        ].includes(scenario);
        if (closes && body.input.some((item) => item.role === "user")) {
          const closing = ["Thank you. [" + scenario + "] ", "Goodbye."];
          for (const delta of closing) {
            await delay(80);
            send(sse("response.output_text.delta", { item_id: "msg_closing", delta }));
          }
          send(sse("response.output_item.done", {
            item: { id: "msg_closing", type: "message", content: [{ type: "output_text", text: closing.join("") }] },
          }));
          send(sse("response.output_item.done", {
            item: { id: "fc_closing", type: "function_call", status: "completed", call_id: "call_closing", name: "finish_interview", arguments: "{}" },
          }));
          send(sse("response.completed", {
            response: { id: "resp_closing", status: "completed", model: "gpt-fake-closing", usage: { input_tokens: 61, output_tokens: 9 } },
          }));
          controller.close();
          return;
        }
        // An opening in three message items, the second without text.
        if (scenario === "text-items") {
          const items = [["msg_a", ["Welcome. [text-items]"]], ["msg_empty", []], ["msg_b", ["What worked ", "well at the event?"]]];
          for (const [id, deltas] of items) {
            for (const delta of deltas) {
              await delay(80);
              send(sse("response.output_text.delta", { item_id: id, delta }));
            }
            send(sse("response.output_item.done", {
              item: { id, type: "message", content: [{ type: "output_text", text: deltas.join("") }] },
            }));
          }
          send(sse("response.completed", {
            response: { id: "resp_fake", status: "completed", model: "gpt-fake", usage: { input_tokens: 40, output_tokens: 12 } },
          }));
          controller.close();
          return;
        }
        // The first piece names the scenario, so the fake Soniox endpoint can script it too.
        // Gradium scenarios receive deltas split inside words, as a model can produce them.
        const pieces = scenario.startsWith("gradium-")
          ? ["Welcome. [" + scenario + "] Wh", "at wor", "ked well at the eve", "nt?"]
          : ["Welcome. [" + scenario + "] ", "What worked ", "well at ", "the event?"];
        for (const [index, delta] of pieces.entries()) {
          await delay(80);
          send(sse("response.output_text.delta", { item_id: "msg_fake", delta }));
          if (index === 0 && scenario === "stop-generation") {
            // The model keeps generating until the caller abandons the response.
            while (!cancelled) {
              await delay(100);
              try { controller.enqueue(encoder.encode(sse("response.in_progress"))); }
              catch { cancelled = true; seen.openaiCancelledAt ??= Date.now(); }
            }
            return;
          }
        }
        // Partial function-call arguments carry no authority; only the completed call counts.
        send(sse("response.function_call_arguments.delta", { item_id: "fc_fake", delta: "{" }));
        if (scenario === "openai-error" || scenario === "model-failure") {
          send(sse("response.failed", { response: { id: "resp_fake", error: { code: "server_error", message: "fake" } } }));
          controller.close();
          return;
        }
        if (scenario === "openai-dropped") { controller.close(); return; }
        send(sse("response.output_item.done", {
          item: { id: "msg_fake", type: "message", content: [{ type: "output_text", text: pieces.join("") }] },
        }));
        if (scenario === "finish")
          send(sse("response.output_item.done", {
            item: { id: "fc_fake", type: "function_call", status: "completed", call_id: "call_fake", name: "finish_interview", arguments: "{}" },
          }));
        // The bare completion of "finish" carries no usage account; the others carry one.
        send(sse("response.completed", {
          response: scenario === "finish"
            ? { id: "resp_fake", status: "completed" }
            : { id: "resp_fake", status: "completed", model: "gpt-fake", usage: { input_tokens: 40, output_tokens: 12 } },
        }));
        controller.close();
      },
      cancel() { cancelled = true; seen.openaiCancelledAt ??= Date.now(); },
    });
    if (scenario === "openai-http")
      return new Response(JSON.stringify({ error: { code: "server_error" } }), { status: 500 });
    return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
  }

  async function fakeSoniox(request) {
    if (refuseNextSoniox) {
      refuseNextSoniox = false;
      return Response.json({ error_type: "unauthenticated" }, { status: 401 });
    }
    if (stallNextSoniox) {
      stallNextSoniox = false;
      if (!(await stall(request))) return new Response(null, { status: 499 });
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.accept();
    let seen = null;
    let name = "unknown";
    const pending = [];
    let config = null;
    let audioSent = 0;
    let cancelled = false;
    const send = (message) => {
      try { server.send(JSON.stringify(message)); } catch {}
    };
    const audio = (end) => { audioSent += 1; send({ stream_id: config.stream_id, audio: frame(), audio_end: end }); };
    server.addEventListener("message", async (event) => {
      const message = JSON.parse(event.data);
      if (message.model !== undefined) { config = message; return pending.push(message); }
      const scenario = /\\[([a-z-]+)\\]/.exec(message.text ?? "")?.[1];
      if (seen === null && scenario !== undefined) {
        name = scenario;
        seen = record(scenario);
        seen.soniox.push({ authorization: request.headers.get("Authorization"), at: Date.now() });
        seen.soniox.push(...pending);
      }
      (seen?.soniox ?? pending).push(message);
      if (message.cancel === true) {
        cancelled = true;
        if (seen !== null) seen.sonioxCancelledAt = Date.now();
        // A provider can still have audio in flight after a cancellation.
        audio(false);
        await delay(50);
        audio(false);
        send({ stream_id: config.stream_id, terminated: true });
        return;
      }
      // "tts-silent" receives its text and never produces audio until it is cancelled.
      if (name === "tts-silent") return;
      if (message.text_end !== true) { audio(false); return; }
      if (name === "soniox-error") {
        send({ stream_id: config.stream_id, error_code: 500, error_type: "internal_error", error_message: "fake" });
        send({ stream_id: config.stream_id, terminated: true });
        return;
      }
      // A closing takes longer to deliver than its finish takes to be admitted; these take six
      // seconds, as long as Runtime's cleanup inside Live waits.
      const closing = (seen?.soniox ?? []).some((sent) => sent.text?.startsWith("Thank you."));
      const longClosing = closing && ["stop-finishing", "stop-finishing-detached", "closing-media-lost"].includes(name);
      const frames = name === "stop-synthesis" || longClosing ? 40 : closing ? 10 : 4;
      for (let index = 0; index < frames && !cancelled; index += 1) {
        await delay(name === "stop-synthesis" || closing ? 150 : 60);
        if (cancelled) break;
        if (name === "soniox-dropped" && index === 1) { server.close(1011, "fake_drop"); return; }
        if (closing && name === "finishing-failure" && index === 2) {
          send({ stream_id: config.stream_id, error_code: 500, error_type: "internal_error", error_message: "fake" });
          return;
        }
        audio(index === frames - 1);
      }
      if (cancelled) return;
      await delay(30);
      if (seen !== null) seen.sonioxTerminatedAt = Date.now();
      send({ stream_id: config.stream_id, terminated: true });
    });
    return new Response(null, { status: 101, webSocket: client });
  }

  // Soniox STT. A test scripts each recognition stream through the audio it forwards: a chunk
  // whose bytes spell "cmd:<verb>:<scenario>[:<text>]" is a command; every other chunk is
  // ordinary audio, such as silence. "hear" makes "<final>|<settled>" final up to the bar,
  // without an end of turn; a finalization request then settles the rest and acknowledges.
  const recognition = [];
  async function fakeSonioxStt(request) {
    if (stallNextSonioxStt) {
      stallNextSonioxStt = false;
      if (!(await stall(request))) return new Response(null, { status: 499 });
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.accept();
    const stream = { scenario: null, authorization: request.headers.get("Authorization"), config: null, keepalives: 0, audioChunks: 0, finalizations: 0, ended: false, closed: false };
    let settled = "";
    recognition.push(stream);
    const send = (tokens) => { try { server.send(JSON.stringify({ tokens, final_audio_proc_ms: 0, total_audio_proc_ms: 0 })); } catch {} };
    const final = (text) => ({ text, is_final: true });
    server.addEventListener("close", () => { stream.closed = true; });
    server.addEventListener("message", async (event) => {
      if (typeof event.data === "string") {
        if (event.data === "") { stream.ended = true; return; }
        const message = JSON.parse(event.data);
        if (message.type === "keepalive") stream.keepalives += 1;
        else if (message.type === "finalize") {
          stream.finalizations += 1;
          await delay(40);
          if (stream.scenario === "settle-failure") {
            try { server.send(JSON.stringify({ tokens: [], error_code: 500, error_type: "internal_error", error_message: "fake" })); } catch {}
            server.close(1011, "fake_error");
            return;
          }
          const words = settled.length === 0 ? [] : settled.split(" ").map((word, index) => (index === 0 ? word : " " + word));
          send([...words.map(final), final("<fin>")]);
          settled = "";
        } else if (message.type === undefined) stream.config = message;
        return;
      }
      const text = new TextDecoder().decode(event.data instanceof ArrayBuffer ? event.data : await event.data.arrayBuffer());
      const command = /^cmd:([a-z-]+):([a-z-]+)(?::(.*))?$/.exec(text);
      if (command === null) { stream.audioChunks += 1; return; }
      const [, verb, scenario, said] = command;
      stream.scenario = scenario;
      const words = (said ?? "").split(" ").map((word, index) => (index === 0 ? word : " " + word));
      if (verb === "say" || verb === "say-twice") {
        // Provisional text first, then the same words final, then the end of the turn.
        send(words.slice(0, 2).map((text) => ({ text, is_final: false })));
        await delay(30);
        send(words.map(final));
        await delay(30);
        send([final("<end>")]);
        if (verb === "say-twice") { await delay(30); send([final("<end>")]); }
      }
      if (verb === "end") send([final("<end>")]);
      if (verb === "hear") {
        const [heard, rest] = (said ?? "").split("|");
        if (heard.length > 0) send(heard.split(" ").map((word, index) => final(index === 0 ? word : " " + word)));
        else send([{ text: rest.split(" ")[0], is_final: false }]);
        settled = heard.length > 0 && rest.length > 0 ? " " + rest : rest;
      }
      if (verb === "fail") {
        try { server.send(JSON.stringify({ tokens: [], error_code: 500, error_type: "internal_error", error_message: "fake" })); } catch {}
        server.close(1011, "fake_error");
      }
    });
    return new Response(null, { status: 101, webSocket: client });
  }

  // Gradium TTS. Each connection is recorded with what it received; the scenario is named by
  // the first text it received. Audio chunks have odd lengths, so samples straddle chunks.
  const gradium = [];
  let stallNextGradium = false;
  let holdNextGradiumReady = false;
  async function fakeGradium(request) {
    if (stallNextGradium) {
      stallNextGradium = false;
      if (!(await stall(request))) return new Response(null, { status: 499 });
    }
    const holdReady = holdNextGradiumReady;
    holdNextGradiumReady = false;
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.accept();
    const connection = { scenario: null, apiKey: request.headers.get("x-api-key"), received: [], audio: [], endSentAt: null, closedAt: null };
    gradium.push(connection);
    const send = (message) => {
      if (connection.closedAt !== null) return false;
      try { server.send(JSON.stringify(message)); return true; } catch { return false; }
    };
    const audio = (bytes) => {
      const seed = connection.audio.length;
      const chunk = btoa(String.fromCharCode(...new Uint8Array(bytes).map((_, i) => (seed * 31 + i * 7) % 256)));
      if (send({ type: "audio", audio: chunk })) connection.audio.push(chunk);
    };
    const pairOfChunks = () => { audio(4801); audio(4799); };
    server.addEventListener("close", () => { connection.closedAt = Date.now(); });
    server.addEventListener("message", async (event) => {
      const message = JSON.parse(event.data);
      connection.received.push(message);
      if (message.type === "setup") {
        if (holdReady) return;
        await delay(20);
        send({ type: "ready", request_id: "fake", model_name: "c2752f2b@10", sample_rate: 24000, frame_size: 1920 });
        return;
      }
      if (message.type === "text") {
        connection.scenario ??= /\\[([a-z-]+)\\]/.exec(message.text)?.[1] ?? null;
        const name = connection.scenario;
        if (name === "gradium-silent") return;
        if (name === "gradium-stop") {
          if (connection.received.filter(({ type }) => type === "text").length > 1) return;
          // Synthesis keeps streaming until the connection closes.
          while (connection.closedAt === null) { audio(4800); await delay(150); }
          return;
        }
        pairOfChunks();
        // What was spoken, with timestamps: a message type the adapter ignores.
        send({ type: "text", text: message.text, start_s: 0, stop_s: 0.1 });
        return;
      }
      if (message.type === "end_of_stream") {
        const name = connection.scenario;
        if (name === "gradium-silent" || name === "gradium-stop") return;
        if (name === "gradium-error") {
          send({ type: "error", client_req_id: null, message: "fake", code: 1011 });
          server.close(1011, "fake");
          return;
        }
        await delay(40);
        pairOfChunks();
        await delay(40);
        connection.endSentAt = Date.now();
        send({ type: "end_of_stream" });
      }
    });
    return new Response(null, { status: 101, webSocket: client });
  }

  // Gradium STT. A test scripts each recognition connection through the audio it forwards, as
  // for Soniox STT: a chunk whose bytes spell "cmd:<verb>:<scenario>[:<argument>]" is a command,
  // every other chunk ordinary audio. "words" sends each word as its own text message, as
  // Gradium does, with no leading space; "steps" sends a step every 80 ms for each listed
  // inactivity probability at the 2 s horizon, the other horizons reporting its complement;
  // "tail" names the words the next flush settles before its flushed; "fail" sends an error and
  // closes; "drop" closes; "short-step" sends a step without the 2 s horizon. Messages are
  // handled in their order of arrival. The next connection never answers its setup once a test
  // asks for it.
  const gradiumRecognition = [];
  let holdNextGradiumSttReady = false;
  async function fakeGradiumStt(request) {
    const holdReady = holdNextGradiumSttReady;
    holdNextGradiumSttReady = false;
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.accept();
    const connection = { scenario: null, apiKey: request.headers.get("x-api-key"), heldReady: holdReady, received: [], audioBytes: 0, stepsSent: 0, flushes: [], closed: false };
    gradiumRecognition.push(connection);
    let tail = [];
    let chain = Promise.resolve();
    const send = (message) => {
      if (connection.closed) return;
      try { server.send(JSON.stringify(message)); } catch {}
    };
    const step = (probability) => {
      connection.stepsSent += 1;
      const other = Number((1 - probability).toFixed(3));
      send({
        type: "step",
        vad: [0.5, 1, 2, 3].map((horizon_s) => ({ horizon_s, inactivity_prob: horizon_s === 2 ? probability : other })),
        step_idx: connection.stepsSent, step_duration_s: 0.08, total_duration_s: connection.stepsSent * 0.08,
      });
    };
    const handle = async (message) => {
      if (message.type === "setup") {
        if (holdReady) return;
        await delay(20);
        send({ type: "ready", request_id: "fake", model_name: "3c7a64f3@450", sample_rate: 24000, frame_size: 1920, delay_in_frames: message.json_config?.delay_in_frames, text_stream_names: ["asr_0"] });
        return;
      }
      if (message.type === "flush") {
        await delay(40);
        for (const text of tail.splice(0)) { send({ type: "text", text, start_s: 0 }); await delay(20); }
        await delay(40);
        send({ type: "flushed", flush_id: message.flush_id, client_req_id: null });
        return;
      }
      if (message.type !== "audio") return;
      const bytes = Uint8Array.from(atob(message.audio), (char) => char.charCodeAt(0));
      connection.audioBytes += bytes.length;
      const command = /^cmd:([a-z-]+):([a-z-]+)(?::(.*))?$/.exec(new TextDecoder().decode(bytes));
      if (command === null) return;
      const [, verb, scenario, argument] = command;
      connection.scenario = scenario;
      if (verb === "words")
        for (const text of argument.split(" ")) {
          send({ type: "text", text, start_s: 0 });
          send({ type: "end_text", stop_s: 0 });
          await delay(20);
        }
      if (verb === "tail") tail = argument.split(" ");
      if (verb === "steps")
        for (const probability of argument.split(",").map(Number)) { step(probability); await delay(80); }
      if (verb === "fail") {
        send({ type: "error", client_req_id: null, message: "fake", code: 1011 });
        server.close(1011, "fake");
      }
      if (verb === "drop") server.close(1011, "fake_drop");
      // A step without the 2 s horizon, as a changed Gradium could send it.
      if (verb === "short-step") send({ type: "step", vad: [{ horizon_s: 0.5, inactivity_prob: 0.9 }], step_idx: 0, step_duration_s: 0.08, total_duration_s: 0 });
    };
    server.addEventListener("close", () => { connection.closed = true; });
    server.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.type !== "audio") connection.received.push(message);
      // A flush is recorded as it arrives, with the steps sent before it.
      if (message.type === "flush") connection.flushes.push({ flushId: message.flush_id, stepsBefore: connection.stepsSent });
      chain = chain.then(() => handle(message));
    });
    return new Response(null, { status: 101, webSocket: client });
  }

  // Cerebras Chat Completions. Each request is recorded with its body and arrival time under the
  // scenario its system message names, which scripts the answer. Text after reasoning starts
  // with blank lines, as qwen's does.
  const cerebras = {};
  async function fakeCerebras(request, body) {
    const scenario = /scenario:([a-z-]+)/.exec(body.messages?.[0]?.content ?? "")?.[1] ?? "unknown";
    const seen = (cerebras[scenario] ??= { requests: [], cancelledAt: null });
    seen.requests.push({ authorization: request.headers.get("Authorization"), body, at: Date.now() });
    let cancelled = false;
    // The caller abandoning the request aborts it or cancels its body.
    request.signal.addEventListener("abort", () => { cancelled = true; seen.cancelledAt ??= Date.now(); });
    const refuse = async (code, ms = 0) => {
      await delay(ms);
      const param = code === "queue_exceeded" ? "queue" : "quota";
      return Response.json({ message: "fake", type: "too_many_requests_error", param, code }, { status: 429 });
    };
    if (scenario === "cerebras-quota") return refuse("token_quota_exceeded");
    if (scenario === "cerebras-queue-always") return refuse("queue_exceeded");
    if (scenario === "cerebras-queue-once" && seen.requests.length === 1) return refuse("queue_exceeded");
    if (scenario === "cerebras-queue-slow") return refuse("queue_exceeded", 3_000);
    const encoder = new TextEncoder();
    const data = (value) => "data: " + (typeof value === "string" ? value : JSON.stringify(value)) + "\\n\\n";
    const chunk = (delta, finish_reason, usage) => data({
      id: "chatcmpl-fake", object: "chat.completion.chunk", created: 0, model: "qwen-fake", system_fingerprint: "fp",
      choices: [{ index: 0, delta, ...(finish_reason === undefined ? {} : { finish_reason }) }],
      ...(usage === undefined ? {} : { usage, time_info: { queue_time: 0.001 } }),
    });
    const answered = body.messages.some((message) => message.role === "user" && message.content !== "");
    const stream = new ReadableStream({
      async start(controller) {
        const send = (text) => { if (!cancelled) controller.enqueue(encoder.encode(text)); };
        send(chunk({ role: "assistant" }));
        // The model never starts to answer: the response stays open until abandoned.
        if (scenario === "cerebras-stall") {
          while (!cancelled) {
            await delay(1_000);
            try { controller.enqueue(encoder.encode(": keep-alive\\n\\n")); }
            catch { cancelled = true; seen.cancelledAt ??= Date.now(); }
          }
          return;
        }
        if (body.reasoning_effort !== "none")
          for (const reasoning of ["The participant ", "is here."]) {
            await delay(30);
            send(chunk({ reasoning }));
          }
        const closing = scenario === "cerebras-speaks" && answered;
        const pieces = closing
          ? ["\\n\\n", "Thank you. [" + scenario + "] ", "Goodbye."]
          : ["\\n\\n", "Welcome. [" + scenario + "] ", "What worked ", "well at ", "the event?"];
        for (const content of pieces) {
          await delay(60);
          send(chunk({ content }));
        }
        if (scenario === "cerebras-dropped") { controller.close(); return; }
        if (closing) {
          send(chunk({ tool_calls: [{ index: 0, id: "call_closing", type: "function", function: { name: "finish_interview", arguments: "{}" } }] }));
          send(chunk({}, "tool_calls", { prompt_tokens: 61, completion_tokens: 9 }));
        } else
          send(chunk({}, scenario === "cerebras-length" ? "length" : "stop", { prompt_tokens: 40, completion_tokens: 12 }));
        send(data("[DONE]"));
        controller.close();
      },
      cancel() { cancelled = true; seen.cancelledAt ??= Date.now(); },
    });
    return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
  }

  export default { async fetch(request) {
    if (request.url === "https://api.cerebras.ai/v1/chat/completions")
      return fakeCerebras(request, await request.json());
    if (request.url === "https://fakes.test/cerebras") return Response.json(cerebras);
    if (request.url === "https://api.gradium.ai/api/speech/tts") return fakeGradium(request);
    if (request.url === "https://api.gradium.ai/api/speech/asr") return fakeGradiumStt(request);
    if (request.url === "https://fakes.test/gradium-stt") return Response.json(gradiumRecognition);
    if (request.url === "https://fakes.test/fakes/hold-next-gradium-stt-ready") {
      holdNextGradiumSttReady = true;
      return new Response(null, { status: 204 });
    }
    if (request.url === "https://fakes.test/gradium") return Response.json(gradium);
    if (request.url === "https://fakes.test/fakes/stall-next-gradium") {
      stallNextGradium = true;
      return new Response(null, { status: 204 });
    }
    if (request.url === "https://fakes.test/fakes/hold-next-gradium-ready") {
      holdNextGradiumReady = true;
      return new Response(null, { status: 204 });
    }
    const url = new URL(request.url);
    if (url.href === "https://stt-rt.soniox.com/transcribe-websocket") return fakeSonioxStt(request);
    if (url.href === "https://fakes.test/recognition") return Response.json(recognition);
    if (url.href === "https://api.openai.com/v1/responses")
      return fakeOpenAi(request, await request.json());
    if (url.href === "https://tts-rt.soniox.com/tts-websocket") return fakeSoniox(request);
    if (url.href === "https://fakes.test/fakes") return Response.json(evidence);
    if (url.href === "https://fakes.test/fakes/refuse-next-soniox") {
      refuseNextSoniox = true;
      return new Response(null, { status: 204 });
    }
    if (url.href === "https://fakes.test/fakes/stall-next-soniox") {
      stallNextSoniox = true;
      return new Response(null, { status: 204 });
    }
    if (url.href === "https://fakes.test/fakes/stall-next-soniox-stt") {
      stallNextSonioxStt = true;
      return new Response(null, { status: 204 });
    }
    if (url.href === "https://fakes.test/fakes/abandoned") return Response.json(abandoned);
    return new Response("unexpected outbound request", { status: 599 });
  }};
`;

let bundled: Promise<string> | undefined;

/** The Runtime worker under test, bundled once per test file. */
function runtimeScript() {
  bundled ??= build({
    ...platformBuildOptions,
    stdin: {
      contents: `
        import { Layer } from "effect";
        import { InterviewHost } from "./worker/runtime/testing/platformHost.ts";
        import { hostLayer, localHostLayers } from "./worker/interview/host/hostLayer.ts";
        import { HostDelivery } from "./worker/interview/host/services.ts";
        import { fullRuntime } from "./worker/runtime.local.ts";
        import { localRuntime } from "./worker/runtime/testing/localRuntime.ts";
        import { storingDelivery } from "./worker/runtime/testing/storingDelivery.ts";
        // The results each Run delivered: its frozen transcript and its terminal result.
        const delivered = new Map();
        export class Controller extends InterviewHost {
          constructor(ctx, env) {
            super(ctx, env);
            this.name = ctx.id.name;
          }
          // No stand-ins: the host selects the real adapters from its credentials. The receiver
          // stores what it gets.
          layer(ctx, env) {
            const name = ctx.id.name;
            const delivery = Layer.succeed(HostDelivery, storingDelivery((callback, body) => {
              const kept = delivered.get(name) ?? {};
              if (callback === "recordTranscript") delivered.set(name, { ...kept, turns: body.snapshot.transcript.turns });
              if (callback === "completeRun") delivered.set(name, { ...kept, result: body });
            }));
            // The local Runtime's host, whose /diagnostics route reads the Run's log.
            return hostLayer(ctx, env, fullRuntime, { ...localHostLayers, delivery });
          }
          // The Run's delivered transcript and terminal result.
          async fetch(request) {
            // The Run's alarm, as the platform would invoke it.
            if (new URL(request.url).pathname === "/run-alarm") {
              await this.alarm();
              return Response.json({ ok: true });
            }
            if (new URL(request.url).pathname !== "/result") return super.fetch(request);
            const { turns = [], result = null } = delivered.get(this.name) ?? {};
            return Response.json({ turns, result });
          }
        }
        export default { fetch(request, env) {
          const url = new URL(request.url);
          // The test reaches the fake endpoints through the Runtime worker's outbound service.
          if (url.pathname.startsWith("/fakes") || url.pathname === "/recognition" || url.pathname === "/gradium" || url.pathname === "/gradium-stt" || url.pathname === "/cerebras")
            return fetch("https://fakes.test" + url.pathname);
          const runId = url.searchParams.get("controller");
          // The Run's own probes: its alarm, and what it delivered.
          if (url.pathname === "/run-alarm" || url.pathname === "/result")
            return env.CONTROLLER.getByName(runId).fetch(request);
          // Any other request is Runtime's operation on the Run, as Lab asks it, over Runtime's
          // former routes: its state, or the operation the path names.
          url.searchParams.delete("controller");
          const operation = url.pathname === "/state" ? "" : url.pathname;
          const routed = new Request("https://runtime.test/_runtime/controllers/" + encodeURIComponent(runId) + operation + url.search, request);
          if (operation === "/connection") routed.headers.set("X-Runtime-Application", "lab");
          return localRuntime(fullRuntime, { ...env, INTERVIEW_RUNTIME_CONTROLLER: env.CONTROLLER }).fetch(routed);
        }};`,
      resolveDir: process.cwd(),
    },
  }).then((bundle) => bundle.outputFiles[0]?.text ?? "");

  return bundled;
}

/** The provider keys a Runtime may hold. */
type ProviderKeys = Readonly<
  Partial<
    Record<"OPENAI_API_KEY" | "SONIOX_API_KEY" | "GRADIUM_API_KEY" | "CEREBRAS_API_KEY", string>
  >
>;

/** Runtime's keys: every registered provider's, unless a scenario gives Runtime fewer. */
const everyProviderKey: ProviderKeys = {
  OPENAI_API_KEY: "sk-fake-openai",
  SONIOX_API_KEY: "fake-soniox",
  GRADIUM_API_KEY: "fake-gradium",
  CEREBRAS_API_KEY: "fake-cerebras",
};

/**
 * A platform whose Runtime holds the given keys. Durable Object storage outlives a platform in
 * `persist`, so a new platform on the same directory is a Runtime restart.
 */
export async function createPlatform(keys: ProviderKeys, persist: string) {
  const script = await runtimeScript();

  return startPlatform({
    persist,
    workers: [
      {
        name: "runtime",
        modules: [{ name: "runtime.js", type: "ESModule", content: script }],
        compatibilityDate: "2026-06-05",
        compatibilityFlags: ["nodejs_compat", "enable_request_signal"],
        durableObjects: { CONTROLLER: "Controller" },
        bindings: keys,
        outboundService: "providers",
      },
      {
        name: "providers",
        modules: [{ name: "providers.js", type: "ESModule", content: fakeEndpoints }],
        compatibilityDate: "2026-06-05",
        compatibilityFlags: ["enable_request_signal"],
      },
    ],
  });
}

export const finishDescription = "Call this tool once the participant answered the question.";

export const promptFor = (scenario: string) =>
  `Say Welcome. Then ask what worked well at the event. scenario:${scenario}`;

export const fakesSchema = Schema.Record(
  Schema.String,
  Schema.Struct({
    openai: Schema.Array(
      Schema.Struct({
        authorization: Schema.String.pipe(Schema.NullOr),
        body: Schema.Json,
        at: Schema.Number,
      }),
    ),
    soniox: Schema.Array(Schema.Json),
    openaiCancelledAt: Schema.Number.pipe(Schema.optional),
    sonioxCancelledAt: Schema.Number.pipe(Schema.optional),
    sonioxTerminatedAt: Schema.Number.pipe(Schema.optional),
  }),
);

type Received = CascadeReceived;

/** Some of a Cascade Start's groups, by component. */
type CascadeGroups = Readonly<
  Partial<Record<"speechInput" | "languageModel" | "speechOutput", ExecutionSettings>>
>;

/**
 * A Start's settings naming Soniox, OpenAI Responses and Soniox, whose fakes most scenarios
 * script, with the given groups in their place.
 */
export function namedProviders(groups: CascadeGroups = {}) {
  return {
    speechInput: { provider: "soniox" },
    languageModel: { provider: "openai" },
    speechOutput: { provider: "soniox" },
    ...groups,
  };
}

export const kinds = (received: readonly Received[]) => received.map(({ message }) => message.type);

/** Sends participant audio as the Lab page does, for the listening opportunity it names. */
export function sendAudio(
  socket: { send(data: string): void },
  opportunityId: string,
  audio: Uint8Array | string,
) {
  const bytes = typeof audio === "string" ? new TextEncoder().encode(audio) : audio;
  socket.send(
    JSON.stringify({
      type: "input.audio",
      opportunityId,
      audio: btoa(String.fromCharCode(...bytes)),
    }),
  );
}

/** 100 ms of input silence. */
export const silence = new Uint8Array(3_200);

/** The listening opportunities the browser was offered, in order. */
export function opportunities(received: readonly Received[]) {
  return received.flatMap(({ message }) => (message.type === "input.listening" ? [message] : []));
}

export function outputIds(received: readonly Received[]) {
  return received.flatMap(({ message }) =>
    message.type === "output.started" ? [message.outputId] : [],
  );
}

/** A page of the Run's log, as the local Runtime's `/diagnostics` route answers it. */
const diagnosticsSchema = Schema.Struct({
  records: Schema.Array(Schema.Struct({ kind: Schema.String, payload: Schema.String })),
  cursor: Schema.Number,
  hasMore: Schema.Boolean,
});

/** The Run's completion warnings, in its state as Runtime's read answers it. */
const transcriptStateSchema = Schema.Struct({
  completion: Schema.Struct({ warnings: Schema.Array(Schema.String) }).pipe(
    Schema.NullOr,
    Schema.optional,
  ),
});

const resultSchema = Schema.Struct({
  turns: Schema.Array(Schema.Struct({ role: Schema.String, text: Schema.String })),
  result: Schema.Struct({
    outcome: Schema.String,
    reason: Schema.String.pipe(Schema.optional),
    transcriptCompleteness: Schema.String,
    transcriptIncompleteReasons: Schema.Array(Schema.Json),
    runtimeUsage: Schema.Struct({
      completeness: Schema.String,
      observations: Schema.Array(Schema.Json),
    }),
  }),
});

/** Waits for the opportunity after the opening and returns it, once the page may take it. */
export async function firstOpportunity(received: readonly Received[]) {
  return opportunity(received, 1);
}

/**
 * Waits for listening opportunity number `ordinal` and returns it once the page would take it:
 * as the Lab page does, once the output it follows has played locally, each audio chunk from
 * when it arrived.
 */
export async function opportunity(received: readonly Received[], ordinal: number) {
  await expect.poll(() => opportunities(received).length, { timeout: 15_000 }).toBe(ordinal);
  const offered = opportunities(received)[ordinal - 1];

  if (offered === undefined) throw new Error("Missing the listening opportunity");
  const after = offered.afterOutputId;

  if (after === null) return offered;
  await expect
    .poll(
      () =>
        received.some(
          ({ message }) => message.type === "output.ended" && message.outputId === after,
        ),
      {
        timeout: 15_000,
      },
    )
    .toBe(true);

  const playedAt = received.reduce((end, { at, message }) => {
    if (message.type !== "output.audio" || message.outputId !== after) return end;
    const samples = atob(message.audio).length / 2 / cascadeMediaOutputFormat.channels;

    return Math.max(end, at) + (samples / cascadeMediaOutputFormat.sampleRate) * 1_000;
  }, 0);

  await new Promise((resolve) => setTimeout(resolve, Math.max(0, playedAt - Date.now())));

  return offered;
}

export const settle = () => new Promise((resolve) => setTimeout(resolve, 600));

/**
 * Starts the test file's platform, with every provider's key, before its tests and disposes of
 * it after them, and returns the helpers that reach it.
 */
export function providerAdaptersPlatform() {
  let started: Platform | undefined;

  /** Durable Object storage outlives a platform, so a new platform is a Runtime restart. */
  let persistence = "";

  beforeAll(async () => {
    persistence = await mkdtemp(join(tmpdir(), "cascade-endings-"));
    started = await createPlatform(everyProviderKey, persistence);
  }, 30_000);

  afterAll(async () => {
    await started?.dispose();

    if (persistence !== "") await rm(persistence, { recursive: true, force: true });
  });

  const current = () => {
    if (started === undefined) throw new Error("The platform did not start");

    return started;
  };

  const platform: Pick<Platform, "dispatchFetch"> = {
    dispatchFetch: (input, init) => current().dispatchFetch(input, init),
  };

  const client = cascadeRunClient(() => platform);
  const { request, post, state: readState } = client;

  async function fakes(scenario: string) {
    const all = fakesSchema.pipe(read)(
      await (await platform.dispatchFetch("https://probe.test/fakes")).json(),
    );

    const seen = all[scenario];

    if (seen === undefined) throw new Error(`The fake endpoints saw no ${scenario} request`);

    return seen;
  }

  /**
   * Starts a Run on Soniox, OpenAI Responses and Soniox, unless its settings name other
   * providers.
   */
  async function attachLive(
    scenario: string,
    options: Readonly<{
      interviewingDurationMs?: number;
      executionSettings?: CascadeGroups;
      reasoningEffort?: RuntimeReasoningEffort;
      language?: RuntimeLanguage | undefined;
    }> = {},
  ) {
    const run = {
      selection: originalCascadeSelection,
      agentInput: createInterviewConversationInput(
        promptFor(scenario),
        finishDescription,
        options.interviewingDurationMs,
      ),
      executionSettings: namedProviders(options.executionSettings),
      reasoningEffort: options.reasoningEffort,
      language: options.language,
    };

    return client.goLive(scenario, run);
  }

  /** The Run's records of one kind in its log, with their payloads. */
  async function records(runId: string, type: string) {
    const rows: (typeof diagnosticsSchema)["Type"]["records"][number][] = [];

    for (let cursor = 0; ;) {
      const page = diagnosticsSchema.pipe(read)(
        await (await request(runId, `/diagnostics?runId=${runId}&cursor=${String(cursor)}`)).json(),
      );

      rows.push(...page.records);

      if (!page.hasMore) break;
      cursor = page.cursor;
    }

    return rows.flatMap((row) =>
      row.kind === type
        ? [Schema.Record(Schema.String, Schema.Json).pipe(read)(JSON.parse(row.payload))]
        : [],
    );
  }

  /** The Run's published transcript turns, its canonical result and its completion warnings. */
  async function readResult(runId: string) {
    const published = resultSchema.pipe(read)(await (await request(runId, "/result")).json());

    const state = transcriptStateSchema.pipe(read)(await (await request(runId, "/state")).json());

    return { ...published, warnings: state.completion?.warnings };
  }

  async function stop(runId: string) {
    expect((await post(runId, "/complete", { endReason: "participant_stopped" })).ok).toBe(true);
    await expect
      .poll(async () => readState(runId), { timeout: 20_000 })
      .toMatchObject({ phase: "ended", completion: { endReason: "participant_stopped" } });
  }

  /** Waits while the page reports its presence, as the Lab page does every few seconds. */
  async function waitPresent(runId: string, ms: number) {
    const until = Date.now() + ms;

    while (Date.now() < until) {
      expect((await post(runId, "/presence", { mediaPresent: true })).ok).toBe(true);
      await new Promise((resolve) =>
        setTimeout(resolve, Math.max(0, Math.min(4_000, until - Date.now()))),
      );
    }
  }

  return {
    platform,
    client,
    readState,
    fakes,
    attachLive,
    records,
    readResult,
    stop,
    waitPresent,
  };
}
