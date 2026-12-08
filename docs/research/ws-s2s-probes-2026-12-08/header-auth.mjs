const url =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const ws = new WebSocket(url, {
  headers: { "x-goog-api-key": process.argv[2] === "bad" ? "bogus" : process.env.GEMINI_API_KEY },
});
ws.binaryType = "arraybuffer";
ws.onopen = () => ws.send(JSON.stringify({ setup: { model: "models/none" } }));
ws.onmessage = (e) =>
  console.log("msg", typeof e.data, e.data instanceof ArrayBuffer, String(e.data).slice(0, 200));
ws.onclose = (e) => console.log("close", e.code, e.reason);
ws.onerror = (e) => console.log("error", e.message);
