// Shared probe harness: WebSocket session with a paced mic pump, sanitized trace, audio ledger, WAV output.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Everything the probe writes goes under PROBE_OUT (default ./out next to this file). Never commit it.
export const SCRATCH = process.env.PROBE_OUT ?? fileURLToPath(new URL("./out", import.meta.url));
export const AUDIO = path.join(SCRATCH, "audio");
export const TRACES = path.join(SCRATCH, "traces");
export const OUTWAV = path.join(SCRATCH, "replies");
for (const d of [TRACES, OUTWAV]) fs.mkdirSync(d, { recursive: true });
fs.mkdirSync(AUDIO, { recursive: true });

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const loadPcm = (name) => fs.readFileSync(path.join(AUDIO, `${name}.16k.pcm`));

export function wav(pcm, rate) {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write("WAVE", 8);
  h.write("fmt ", 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

// Ledger of audio seconds per provider, persisted across runs.
const LEDGER = path.join(SCRATCH, "ledger.json");
export function ledger(provider, sentS, recvS, label, durS = 0) {
  const l = fs.existsSync(LEDGER) ? JSON.parse(fs.readFileSync(LEDGER, "utf8")) : {};
  const p = (l[provider] ??= { sent: 0, recv: 0, runs: [] });
  p.sent += sentS;
  p.recv += recvS;
  p.dur = (p.dur ?? 0) + durS;
  p.minutesRoundedUp = (p.minutesRoundedUp ?? 0) + (durS ? Math.ceil(durS / 60) : 0);
  p.runs.push({
    label,
    sentS: +sentS.toFixed(2),
    recvS: +recvS.toFixed(2),
    durS: +durS.toFixed(1),
  });
  fs.writeFileSync(LEDGER, JSON.stringify(l, null, 2));
  return p;
}

// Replace long base64 audio blobs and anything secret-looking in a JSON value.
export function sanitize(v, key = "") {
  if (typeof v === "string") {
    if (/key|token|authorization/i.test(key)) return "<redacted>";
    if (v.length > 200 && /^[A-Za-z0-9+/=]+$/.test(v))
      return `<base64 ${Math.round(v.length * 0.75)} bytes>`;
    return v;
  }
  if (Array.isArray(v)) return v.map((x) => sanitize(x, key));
  if (v && typeof v === "object")
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, sanitize(x, k)]));
  return v;
}

/**
 * A traced session. `encodeAudio(chunk)` turns a PCM16 16k Buffer into the provider's JSON message.
 * Mic modes: 'stream' (queued speech, else silence), 'drop' (send nothing unless speech queued),
 * 'off' (send nothing at all).
 */
export class Session {
  constructor({
    name,
    provider,
    url,
    headers,
    encodeAudio,
    outRate = 24000,
    extractAudio,
    chunkMs = 40,
  }) {
    Object.assign(this, {
      name,
      provider,
      url,
      headers,
      encodeAudio,
      outRate,
      extractAudio,
      chunkMs,
    });
    this.trace = [];
    this.t0 = 0;
    this.queue = [];
    this.mic = "stream";
    this.sentBytes = 0;
    this.recvBytes = 0;
    this.out = [];
    this.waiters = [];
    this.closed = null;
    this.binaryFrames = 0;
    this.textFrames = 0;
  }
  now() {
    return Date.now() - this.t0;
  }
  log(dir, msg, extra) {
    this.trace.push({ t: this.now(), dir, ...(extra ?? {}), msg: sanitize(msg) });
  }
  note(text) {
    this.trace.push({ t: this.now(), dir: "note", msg: text });
    console.log(`[${this.now()}] NOTE ${text}`);
  }
  async open() {
    this.t0 = Date.now();
    this.ws = new WebSocket(this.url, { headers: this.headers });
    this.ws.binaryType = "arraybuffer";
    this.ws.onmessage = (e) => this.onFrame(e.data);
    this.ws.onclose = (e) => {
      this.closed = { code: e.code, reason: e.reason };
      this.log("close", { code: e.code, reason: e.reason });
      this.stopPump();
      this.fire({ __close: true });
    };
    this.ws.onerror = (e) => this.log("error", { message: e.message ?? e.type });
    await new Promise((res, rej) => {
      this.ws.onopen = res;
      setTimeout(() => rej(new Error("open timeout")), 15000);
    });
    this.log("open", {});
  }
  onFrame(data) {
    let text;
    if (data instanceof ArrayBuffer) {
      this.binaryFrames++;
      text = new TextDecoder().decode(data);
    } else {
      this.textFrames++;
      text = data;
    }
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      msg = { __raw: text.slice(0, 300) };
    }
    const pcm = this.extractAudio?.(msg);
    if (pcm) {
      this.recvBytes += pcm.length;
      this.out.push({ t: this.now(), pcm });
    }
    this.log("in", msg, { frame: data instanceof ArrayBuffer ? "binary" : "text" });
    this.fire(msg);
  }
  fire(msg) {
    for (const w of [...this.waiters])
      if (w.pred(msg)) {
        this.waiters.splice(this.waiters.indexOf(w), 1);
        w.res(msg);
      }
  }
  waitFor(pred, ms = 30000, label = "") {
    return new Promise((res) => {
      const w = { pred: (m) => m.__close || pred(m), res };
      this.waiters.push(w);
      setTimeout(() => {
        const i = this.waiters.indexOf(w);
        if (i >= 0) {
          this.waiters.splice(i, 1);
          this.note(`timeout waiting ${label}`);
          res(null);
        }
      }, ms);
    });
  }
  send(obj, { quiet = false } = {}) {
    if (this.ws.readyState !== 1) return;
    this.ws.send(JSON.stringify(obj));
    if (!quiet) this.log("out", obj);
  }
  // Queue speech; resolves when the last chunk is sent.
  say(pcm) {
    const step = 16 * this.chunkMs * 2;
    for (let i = 0; i < pcm.length; i += step) this.queue.push(pcm.subarray(i, i + step));
    this.note(`mic: speech queued ${(pcm.length / 32000).toFixed(2)}s`);
    return new Promise((res) => this.queue.push(res));
  }
  startPump() {
    const silence = Buffer.alloc(16 * this.chunkMs * 2);
    let next = Date.now();
    const tick = () => {
      if (this.ws.readyState !== 1) return;
      let item = this.queue.shift();
      while (typeof item === "function") {
        item();
        item = this.queue.shift();
      }
      if (item) {
        this.ws.send(JSON.stringify(this.encodeAudio(item)));
        this.sentBytes += item.length;
      } else if (this.mic === "stream") {
        this.ws.send(JSON.stringify(this.encodeAudio(silence)));
        this.sentBytes += silence.length;
      }
      next += this.chunkMs;
      this.timer = setTimeout(tick, Math.max(0, next - Date.now()));
    };
    // Log one representative audio message only, to keep traces readable.
    this.log("out", this.encodeAudio(silence), {
      sample: "first mic chunk (all later mic chunks omitted from trace)",
    });
    tick();
  }
  stopPump() {
    clearTimeout(this.timer);
  }
  async close(code = 1000) {
    this.stopPump();
    if (this.ws.readyState === 1) {
      this.ws.close(code);
      await this.waitFor(() => false, 5000, "close");
    }
  }
  finish() {
    const sentS = this.sentBytes / 32000;
    const recvS = this.recvBytes / (this.outRate * 2);
    const durS = (this.trace.at(-1)?.t ?? 0) / 1000;
    const totals = ledger(this.provider, sentS, recvS, this.name, durS);
    const meta = {
      name: this.name,
      sentS,
      recvS,
      binaryFrames: this.binaryFrames,
      textFrames: this.textFrames,
      closed: this.closed,
    };
    fs.writeFileSync(
      path.join(TRACES, `${this.provider}-${this.name}.json`),
      JSON.stringify({ meta, trace: this.trace }, null, 1),
    );
    if (this.out.length)
      fs.writeFileSync(
        path.join(OUTWAV, `${this.provider}-${this.name}.wav`),
        wav(Buffer.concat(this.out.map((o) => o.pcm)), this.outRate),
      );
    console.log(
      `== ${this.name}: ${durS.toFixed(1)}s connected, sent ${sentS.toFixed(1)}s recv ${recvS.toFixed(1)}s; ${this.provider} total connected ${totals.dur.toFixed(0)}s (${totals.minutesRoundedUp} min rounded up per call)`,
    );
    return meta;
  }
}

// Compact one-line summary of the trace, dropping audio-only frames.
export function summarize(s, isAudioOnly) {
  return s.trace
    .filter((e) => !(e.dir === "in" && isAudioOnly(e.msg)))
    .map(
      (e) =>
        `${String(e.t).padStart(6)} ${e.dir.padEnd(5)} ${typeof e.msg === "string" ? e.msg : JSON.stringify(e.msg)}`,
    )
    .join("\n");
}
