/**
 * Throwaway probe for #136 (Realtime SFU Buffer Mode barge-in latency). Never deployed: it runs
 * under `wrangler dev` on a GitHub-hosted runner, reached through a named Cloudflare Tunnel.
 *
 * One Durable Object plays the agent. Its audio goes through voiceflare's real media session
 * (`worker/media/mediaSession.ts`), so it is paced at 1x real time in 20 ms frames with the 60 ms
 * cushion, and a cancel clears what is still queued, exactly as on `ws-media-v1`. Two transports
 * sit under it:
 *
 * - `ws`: the page's `ws-media-v1` WebSocket itself (the baseline).
 * - `sfu`: a stand-in `cf-realtime-sfu` adapter. The SFU's ingest adapter dials `/ingest`; each
 *   24 kHz mono frame the media session sends is resampled to 48 kHz stereo and wrapped in the
 *   adapter's protobuf `Packet`. The session's text controls (`output.*`) go out of band to the
 *   page over the `/control` WebSocket. The adapter feeds the SFU one of three ways (`feed`):
 *   - `stop`: each frame as the media session sends it, and nothing between outputs.
 *   - `silence`: the same, plus a 20 ms zero frame on a 20 ms timer whenever no output is sending.
 *   - `clocked`: the adapter owns the clock. It sends exactly one 20 ms frame per 20 ms of wall
 *     clock, the next frame of agent audio when it holds one and silence otherwise, so the SFU's
 *     buffer neither grows nor runs dry. The media session's frames wait in the adapter's own short
 *     queue, which `output.cancelled` empties.
 *
 * The page drives it over `/control` (start, cancel, configure) and gets marks back with the
 * object's clock, `Date.now()`, which is the runner's wall clock.
 */
import { DurableObject } from "cloudflare:workers";
import { Option, Schema } from "effect";
import { mediaSession, type AttachmentSocket } from "../../worker/media/mediaSession.ts";
import type { NextOutput } from "./probeApi.ts";

type Env = Readonly<{ PROBE: DurableObjectNamespace<ProbeAgent>; PROBE_TOKEN: string }>;

type Session = ReturnType<typeof mediaSession>;

type Feed = "stop" | "silence" | "clocked";

/** What the object tells the page over `/control`, besides the media session's `output.*`. */
type ProbeMark = Readonly<{
  type: string;
  outputId?: string;
  at?: number;
  state?: string;
  code?: number;
  playedMs?: number;
  opened?: boolean;
  written?: boolean;
  feed?: Feed;
  transport?: string;
  reason?: string;
}>;

const NextSchema = Schema.Struct({
  outputId: Schema.String,
  freq: Schema.Finite,
  durationMs: Schema.Finite,
  gapMs: Schema.Finite,
});
const CommandSchema = Schema.Union([
  Schema.Struct({
    cmd: Schema.Literal("configure"),
    transport: Schema.Literal("sfu"),
    feed: Schema.Literals(["stop", "silence", "clocked"]),
  }),
  Schema.Struct({
    cmd: Schema.Literal("start"),
    outputId: Schema.String,
    freq: Schema.Finite,
    durationMs: Schema.Finite,
  }),
  Schema.Struct({
    cmd: Schema.Literal("cancel"),
    outputId: Schema.String,
    next: Schema.NullOr(NextSchema),
  }),
]);
const decodeCommand = Schema.decodeUnknownOption(Schema.fromJsonString(CommandSchema));

const routePattern = /^\/run\/([a-z0-9-]{1,64})\/(control|clock|ingest|media)$/;

/** The agent's audio: 24 kHz PCM16 LE mono, the `ws-media-v1` output format. */
const agentRateHz = 24_000;
/** 20 ms of the adapter's format: 48 kHz, stereo, PCM16 LE. */
const sfuFrameBytes = 48 * 20 * 2 * 2;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/health") return new Response("ok");

    if (url.searchParams.get("k") !== env.PROBE_TOKEN)
      return new Response("forbidden", { status: 403 });
    const match = routePattern.exec(url.pathname);

    if (match === null) return new Response("not found", { status: 404 });

    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
      return new Response("expected a WebSocket upgrade", { status: 426 });
    const runId = match[1] ?? "";

    return await env.PROBE.get(env.PROBE.idFromName(runId)).fetch(request);
  },
};

/** A 5 ms fade-in, then a steady tone at 0.3 of full scale, cut hard at its end. */
function tone(freq: number, durationMs: number): Uint8Array {
  const samples = Math.round((agentRateHz / 1000) * durationMs);
  const bytes = new Uint8Array(samples * 2);
  const view = new DataView(bytes.buffer);
  const fade = (agentRateHz / 1000) * 5;

  for (let index = 0; index < samples; index += 1) {
    const gain = 0.3 * Math.min(1, index / fade);
    const value = gain * Math.sin((2 * Math.PI * freq * index) / agentRateHz);
    view.setInt16(index * 2, Math.round(value * 32_767), true);
  }

  return bytes;
}

function varint(value: number): number[] {
  const out: number[] = [];
  let rest = value >>> 0;

  while (rest > 0x7f) {
    out.push((rest & 0x7f) | 0x80);
    rest >>>= 7;
  }
  out.push(rest);

  return out;
}

/** The adapter's `Packet { uint32 sequenceNumber = 1; uint32 timestamp = 2; bytes payload = 5; }`. */
function packet(sequenceNumber: number, timestamp: number, payload: Uint8Array): ArrayBuffer {
  const head = [0x08, ...varint(sequenceNumber), 0x10, ...varint(timestamp), 0x2a];
  const length = varint(payload.byteLength);
  const out = new Uint8Array(head.length + length.length + payload.byteLength);
  out.set(head, 0);
  out.set(length, head.length);
  out.set(payload, head.length + length.length);

  return out.buffer;
}

export class ProbeAgent extends DurableObject<Env> {
  private control: WebSocket | null = null;
  private sfu: WebSocket | null = null;
  private session: Session | null = null;
  private lastAudioAt = 0;
  private sequenceNumber = 0;
  private timestamp = 0;
  /** The last 24 kHz sample resampled, for linear interpolation across frames. */
  private previousSample = 0;
  private filler: ReturnType<typeof setInterval> | null = null;
  /** `clocked`: agent frames waiting for their 20 ms slot, already resampled. */
  private pending: Uint8Array[] = [];

  override async fetch(request: Request): Promise<Response> {
    const kind = routePattern.exec(new URL(request.url).pathname)?.[2];
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    if (kind === undefined) return new Response("not found", { status: 404 });

    switch (kind) {
      case "control":
        server.accept();
        this.control = server;
        server.addEventListener("message", (event) => {
          if (typeof event.data === "string") this.command(event.data);
        });
        server.addEventListener("close", () => {
          if (this.control === server) this.control = null;
        });
        break;
      case "clock":
        server.accept();
        server.addEventListener("message", (event) => {
          const t = typeof event.data === "string" ? Number(event.data) : Number.NaN;
          server.send(JSON.stringify({ t, at: Date.now() }));
        });
        break;
      case "ingest":
        server.accept();
        this.sfu = server;
        this.mark({ type: "probe.ingest", state: "open" });
        server.addEventListener("close", (event) => {
          if (this.sfu === server) this.sfu = null;
          this.mark({ type: "probe.ingest", state: "closed", code: event.code });
        });
        server.addEventListener("error", () => this.mark({ type: "probe.ingest", state: "error" }));
        this.prime();
        break;
      case "media":
        this.replaceSession(null);
        this.session = this.newSession();
        this.session.attach(server);
        this.session.markLive();
        this.mark({ type: "probe.media", state: "open" });
        break;
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  private mark(body: ProbeMark): void {
    this.sendText(JSON.stringify(body));
  }

  private sendText(text: string): void {
    try {
      this.control?.send(text);
    } catch {
      // The page went; nothing to report to.
    }
  }

  private newSession(): Session {
    return mediaSession({
      now: () => Date.now(),
      after: (delayMs, tick) => {
        setTimeout(tick, delayMs);
      },
      input: () => undefined,
      played: () => undefined,
    });
  }

  private replaceSession(next: Session | null): void {
    this.session?.close();
    this.session = next;
  }

  private command(text: string): void {
    const command = Option.getOrNull(decodeCommand(text));

    if (command === null) return this.mark({ type: "probe.error", reason: "bad_command" });

    switch (command.cmd) {
      case "configure":
        return this.configureSfu(command.feed);
      case "start":
        return this.start(command.outputId, command.freq, command.durationMs);
      case "cancel":
        return this.cancel(command.outputId, command.next);
    }
  }

  private configureSfu(feed: Feed): void {
    const session = this.newSession();
    const attachment: AttachmentSocket = {
      binaryType: "arraybuffer",
      accept: () => undefined,
      send: (data) => {
        if (typeof data === "string") {
          // A real adapter drops its own queue on a cut, as the media session drops its own.
          if (feed === "clocked" && data.includes('"type":"output.cancelled"')) this.pending = [];
          // The media session's `output.*` controls go to the page out of band.
          this.sendText(data);
          return;
        }
        this.lastAudioAt = Date.now();
        const frame = this.resample(new Uint8Array(data));

        if (feed === "clocked") this.pending.push(frame);
        else this.sendToSfu(frame);
      },
      close: () => undefined,
      addEventListener: () => undefined,
    };
    this.replaceSession(session);
    session.attach(attachment);
    session.markLive();

    if (this.filler !== null) clearInterval(this.filler);
    this.filler = null;
    this.pending = [];

    if (feed === "silence")
      this.filler = setInterval(() => {
        if (Date.now() - this.lastAudioAt >= 30) this.sendSilence();
      }, 20);

    if (feed === "clocked") {
      const startedAt = Date.now();
      let slots = 0;
      // Catches up on the wall clock, so a late timer sends two frames, not fewer frames.
      this.filler = setInterval(() => {
        const due = Math.floor((Date.now() - startedAt) / 20);

        for (; slots < due; slots += 1) {
          const frame = this.pending.shift();

          if (frame === undefined) this.sendSilence();
          else this.sendToSfu(frame);
        }
      }, 5);
    }
    this.mark({ type: "probe.configured", transport: "sfu", feed });
  }

  /** A few frames of silence once the adapter connects, so its publication carries media. */
  private prime(): void {
    let left = 15;
    const tick = () => {
      if (left <= 0 || this.sfu === null) return;
      left -= 1;
      this.sendSilence();
      setTimeout(tick, 20);
    };
    tick();
  }

  private sendSilence(): void {
    this.sendToSfu(new Uint8Array(sfuFrameBytes));
  }

  private sendToSfu(payload: Uint8Array): void {
    const socket = this.sfu;

    if (socket === null) return;

    try {
      socket.send(packet(this.sequenceNumber, this.timestamp, payload));
    } catch {
      return;
    }
    this.sequenceNumber = (this.sequenceNumber + 1) >>> 0;
    this.timestamp = (this.timestamp + payload.byteLength / 4) >>> 0;
  }

  /** 24 kHz mono PCM16 to 48 kHz stereo PCM16, by linear interpolation. Out of the verdict. */
  private resample(pcm: Uint8Array): Uint8Array {
    const input = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    const count = Math.floor(pcm.byteLength / 2);
    const out = new Uint8Array(count * 2 * 2 * 2);
    const output = new DataView(out.buffer);
    let previous = this.previousSample;

    for (let index = 0; index < count; index += 1) {
      const sample = input.getInt16(index * 2, true);
      const middle = Math.round((previous + sample) / 2);
      const at = index * 8;
      output.setInt16(at, middle, true);
      output.setInt16(at + 2, middle, true);
      output.setInt16(at + 4, sample, true);
      output.setInt16(at + 6, sample, true);
      previous = sample;
    }
    this.previousSample = previous;

    return out;
  }

  private start(outputId: string, freq: number, durationMs: number): void {
    const session = this.session;

    if (session === null) {
      this.mark({ type: "probe.error", reason: "no_session" });
      return;
    }
    const opened = session.openOutput(outputId);
    const written = session.sendAudio(outputId, tone(freq, durationMs));
    session.endOutput(outputId);
    this.mark({
      type: "probe.started",
      outputId,
      at: Date.now(),
      opened,
      written: written !== null,
    });
  }

  private cancel(outputId: string, next: NextOutput | null): void {
    const session = this.session;

    if (session === null) return;
    const playedMs = session.cancelOutput(outputId);
    // `output.cancelled` has now left the object.
    const at = Date.now();
    this.mark({ type: "probe.cancelled", outputId, at, playedMs });

    if (next === null) return;

    if (next.gapMs <= 0) this.start(next.outputId, next.freq, next.durationMs);
    else setTimeout(() => this.start(next.outputId, next.freq, next.durationMs), next.gapMs);
  }
}
