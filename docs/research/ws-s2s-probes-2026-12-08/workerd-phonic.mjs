// workerd: upgrade to Phonic with Authorization header, send agentless config, one French sentence, report frame kinds.
import { Miniflare } from "miniflare";
import fs from "node:fs";
import { ledger, sanitize, TRACES, OUTWAV, AUDIO, wav } from "./lib.mjs";
const script = `
export default {
  async fetch(req, env) {
    const pcm = new Uint8Array(await req.arrayBuffer());
    const t0 = Date.now(); const log = []; const note = (m) => log.push({ t: Date.now() - t0, ...m });
    const resp = await fetch('https://api.phonic.ai/v1/sts/ws', { headers: { Upgrade: 'websocket', Authorization: 'Bearer ' + env.KEY } });
    note({ dir: 'upgrade', status: resp.status, hasWebSocket: !!resp.webSocket });
    const ws = resp.webSocket; if (!ws) return Response.json({ log, text: await resp.text() });
    const binaryTypeBefore = ws.binaryType; ws.binaryType = 'arraybuffer'; ws.accept();
    const kinds = {}; let outBytes = 0; const audio = [];
    let ready; const readyP = new Promise(r => { ready = r; });
    const done = new Promise((res) => {
      ws.addEventListener('message', (e) => {
        const kind = typeof e.data === 'string' ? 'string' : e.data instanceof ArrayBuffer ? 'ArrayBuffer' : e.data?.constructor?.name;
        kinds[kind] = (kinds[kind] ?? 0) + 1;
        const msg = JSON.parse(typeof e.data === 'string' ? e.data : new TextDecoder().decode(e.data));
        if (msg.type === 'audio_chunk' && msg.audio) { audio.push(msg.audio); outBytes += atob(msg.audio).length; }
        note({ dir: 'in', kind, msg });
        if (msg.type === 'ready_to_start_conversation' || msg.type === 'error') ready();
        if (msg.type === 'assistant_finished_speaking') res('assistant_finished_speaking');
      });
      ws.addEventListener('close', (e) => { note({ dir: 'close', code: e.code, reason: e.reason }); ready(); res('close'); });
      setTimeout(() => res('timeout'), 40000);
    });
    const config = { type: 'config', model: 'phonic-1.1', system_prompt: 'Tu es un intervieweur. R\\u00e9ponds en une phrase courte.', voice_id: 'alice',
      input_format: 'pcm_16000', output_format: 'pcm_24000', default_language: 'fr', additional_languages: ['en'], multilingual_mode: 'request' };
    ws.send(JSON.stringify(config)); note({ dir: 'out', msg: config });
    await readyP;
    const b64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); };
    const step = 640; let sent = 0; const tEnd = Date.now() + 25000; let i = 0;
    // Stream speech then silence in 20 ms chunks until the reply ends (or 25 s).
    const pump = (async () => { while (Date.now() < tEnd && ws.readyState === 1) {
      const chunk = i < pcm.length ? pcm.subarray(i, i + step) : new Uint8Array(step); i += step;
      ws.send(JSON.stringify({ type: 'audio_chunk', audio: b64(chunk) })); sent += chunk.length;
      await new Promise(r => setTimeout(r, 20)); if (stop) break; } })();
    let stop = false;
    const why = await done; stop = true; await pump; ws.close(1000);
    note({ dir: 'out', msg: 'sent ' + sent + ' bytes of mic audio as audio_chunk (20 ms chunks)' });
    return Response.json({ why, binaryTypeBefore, kinds, outBytes, sent, log, audio, durS: (Date.now() - t0) / 1000 });
  } };`;
const mf = new Miniflare({
  modules: true,
  script,
  bindings: { KEY: process.env.PHONIC_API_KEY },
  compatibilityDate: "2026-06-05",
  compatibilityFlags: ["nodejs_compat", "new_module_registry"],
});
const pcm = fs.readFileSync(`${AUDIO}/fr_q.16k.pcm`);
const out = await (
  await mf.dispatchFetch("http://localhost/", { method: "POST", body: pcm })
).json();
await mf.dispose();
const audio = Buffer.concat((out.audio ?? []).map((a) => Buffer.from(a, "base64")));
delete out.audio;
fs.writeFileSync(`${TRACES}/phonic-workerd.json`, JSON.stringify(sanitize(out), null, 1));
if (audio.length) fs.writeFileSync(`${OUTWAV}/phonic-workerd.wav`, wav(audio, 24000));
const p = ledger("phonic", out.sent / 32000, out.outBytes / 48000, "workerd", out.durS);
console.log(out.why, out.binaryTypeBefore, out.kinds, "durS", out.durS, "phonic total s", p.dur);
for (const e of out.log) {
  const m = sanitize(e.msg);
  if (m?.type === "audio_chunk") continue;
  console.log(e.t, e.dir, e.kind ?? "", JSON.stringify(m ?? e).slice(0, 300));
}
