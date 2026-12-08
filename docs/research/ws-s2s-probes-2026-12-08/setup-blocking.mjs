import { Session } from "./lib.mjs";
const URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const fn = (b) => ({
  name: "finish",
  description: "End.",
  parameters: { type: "OBJECT", properties: {} },
  behavior: b,
});
for (const [name, gc, b] of /** @type {[string, object, string][]} */ ([
  ["blocking-minimal", { thinkingConfig: { thinkingLevel: "MINIMAL" } }, "BLOCKING"],
  ["blocking-nothinking", {}, "BLOCKING"],
  ["blocking-minimal-lower", { thinkingConfig: { thinkingLevel: "minimal" } }, "BLOCKING"],
])) {
  const s = new Session({
    name: `setup-${name}`,
    provider: "gemini",
    url: URL,
    headers: { "x-goog-api-key": process.env.GEMINI_API_KEY },
  });
  await s.open();
  s.send({
    setup: {
      model: "models/gemini-4-live",
      generationConfig: { responseModalities: ["AUDIO"], ...gc },
      tools: [{ functionDeclarations: [fn(b)] }],
    },
  });
  const r = await s.waitFor((m) => m.setupComplete, 8000, "setup");
  console.log(name, r && !r.__close ? "setupComplete" : s.closed);
  await s.close();
  s.finish();
}
process.exit(0);
