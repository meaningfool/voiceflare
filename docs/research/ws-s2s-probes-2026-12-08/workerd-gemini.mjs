// Runs a Worker in workerd (Miniflare 4) that opens the Gemini Live socket with the key in a header.
import { Miniflare } from "miniflare";
import fs from "node:fs";
import { ledger, sanitize, TRACES, OUTWAV, AUDIO, wav } from "./lib.mjs";
const script = `
export default {
  async fetch(req, env) {
    const pcm = new Uint8Array(await req.arrayBuffer());
    const t0 = Date.now(); const log = []; const note = (m) => { log.push({ t: Date.now() - t0, ...m }); console.log('W', Date.now() - t0, JSON.stringify(m).slice(0, 200)); };
    const resp = await fetch('https://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent', {
      headers: { Upgrade: 'websocket', 'x-goog-api-key': env.KEY } });
    note({ dir: 'upgrade', status: resp.status, hasWebSocket: !!resp.webSocket }); console.log('upgrade', resp.status);
    const ws = resp.webSocket; if (!ws) return Response.json({ log });
    ws.accept();
    const kinds = {}; let outBytes = 0; const audio = [];
    const done = new Promise((res) => {
      ws.addEventListener('message', async (e) => {
        const kind = e.data instanceof ArrayBuffer ? 'ArrayBuffer' : typeof e.data === 'string' ? 'string' : (e.data?.constructor?.name ?? typeof e.data);
        kinds[kind] = (kinds[kind] ?? 0) + 1;
        const text = typeof e.data === 'string' ? e.data : e.data instanceof ArrayBuffer ? new TextDecoder().decode(e.data) : await e.data.text();
        const msg = JSON.parse(text);
        for (const p of msg.serverContent?.modelTurn?.parts ?? []) if (p.inlineData) { audio.push(p.inlineData.data); outBytes += atob(p.inlineData.data).length; }
        note({ dir: 'in', kind, msg });
        if (msg.serverContent?.turnComplete) res('turnComplete');
      });
      ws.addEventListener('close', (e) => { note({ dir: 'close', code: e.code, reason: e.reason }); res('close'); });
      setTimeout(() => res('timeout'), 40000);
    });
    const setup = { setup: { model: 'models/gemini-4-live',
      generationConfig: { responseModalities: ['AUDIO'], speechConfig: { languageCode: 'en-US' }, thinkingConfig: { thinkingLevel: 'MINIMAL' } },
      systemInstruction: { parts: [{ text: 'You are a friendly interviewer. Reply in one short sentence.' }] },
      inputAudioTranscription: {}, outputAudioTranscription: {} } };
    ws.send(JSON.stringify(setup)); note({ dir: 'out', msg: setup });
    // wait for setupComplete
    await new Promise(r => { const h = (e) => { r(); ws.removeEventListener('message', h); }; ws.addEventListener('message', h); ws.addEventListener('close', r); setTimeout(r, 15000); });
    const b64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); };
    const step = 1280; const total = pcm.length + 32000 * 2; let sent = 0;
    for (let i = 0; i < total; i += step) {
      const chunk = i < pcm.length ? pcm.subarray(i, i + step) : new Uint8Array(step);
      ws.send(JSON.stringify({ realtimeInput: { audio: { mimeType: 'audio/pcm;rate=16000', data: b64(chunk) } } })); sent += chunk.length;
      await new Promise(r => setTimeout(r, 40));
    }
    note({ dir: 'out', msg: 'sent ' + sent + ' bytes of mic audio (speech + 2s silence) as realtimeInput.audio' });
    const why = await done; ws.close(1000);
    return Response.json({ why, kinds, outBytes, sent, log, audio });
  } };`;
const mf = new Miniflare({
  modules: true,
  script,
  bindings: { KEY: process.env.GEMINI_API_KEY },
  compatibilityDate: "2026-06-05",
  compatibilityFlags: ["nodejs_compat", "new_module_registry"],
});
const pcm = fs.readFileSync(`${AUDIO}/en_q.16k.pcm`);
const res = await mf.dispatchFetch("http://localhost/", { method: "POST", body: pcm });
const out = await res.json();
await mf.dispose();
const audio = Buffer.concat((out.audio ?? []).map((a) => Buffer.from(a, "base64")));
delete out.audio;
fs.writeFileSync(`${TRACES}/gemini-workerd.json`, JSON.stringify(sanitize(out), null, 1));
if (audio.length) fs.writeFileSync(`${OUTWAV}/gemini-workerd.wav`, wav(audio, 24000));
const p = ledger("gemini", out.sent / 32000, out.outBytes / 48000, "workerd");
console.log(
  out.why,
  out.kinds,
  "sentS",
  out.sent / 32000,
  "recvS",
  out.outBytes / 48000,
  "total",
  p.sent,
  p.recv,
);
for (const e of out.log) {
  const m = sanitize(e.msg);
  if (m?.serverContent?.modelTurn) continue;
  console.log(e.t, e.dir, e.kind ?? "", JSON.stringify(m ?? e).slice(0, 300));
}
