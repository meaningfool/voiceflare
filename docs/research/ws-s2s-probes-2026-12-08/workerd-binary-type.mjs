import { Miniflare } from "miniflare";
const script = `export default { async fetch(req, env) {
  const out = {};
  for (const bt of ['default', 'arraybuffer']) {
    const resp = await fetch('https://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent', { headers: { Upgrade: 'websocket', 'x-goog-api-key': env.KEY } });
    const ws = resp.webSocket; const before = ws.binaryType;
    if (bt !== 'default') ws.binaryType = bt;
    ws.accept();
    const got = await new Promise(r => { ws.addEventListener('message', e => r(e.data instanceof ArrayBuffer ? 'ArrayBuffer' : e.data?.constructor?.name)); setTimeout(() => r('timeout'), 8000);
      ws.send(JSON.stringify({ setup: { model: 'models/gemini-4-live' } })); });
    ws.close(1000); out[bt] = { binaryTypeBefore: before, frame: got };
  }
  return Response.json(out); } };`;
for (const flags of [["nodejs_compat", "new_module_registry"]]) {
  const mf = new Miniflare({
    modules: true,
    script,
    bindings: { KEY: process.env.GEMINI_API_KEY },
    compatibilityDate: "2026-06-05",
    compatibilityFlags: flags,
  });
  try {
    console.log(flags, await (await mf.dispatchFetch("http://x/")).text());
  } catch (e) {
    console.log(flags, e.message.slice(0, 200));
  }
  await mf.dispose();
}
