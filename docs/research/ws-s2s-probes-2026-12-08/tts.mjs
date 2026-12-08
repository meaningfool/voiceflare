// Generate synthetic test speech with Gemini TTS (WAV) -> 16 kHz PCM16 LE mono.
// Usage: node tts.mjs <name> "<text>"
import fs from "node:fs";
import { execFileSync } from "node:child_process";
const [, , name, text] = process.argv;
const { AUDIO: out } = await import("./lib.mjs");
const r = await fetch(
  "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash-tts:generateContent",
  {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
    body: JSON.stringify({
      contents: [{ parts: [{ text }] }],
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } } },
      },
    }),
  },
);
const j = await r.json();
const part = j.candidates?.[0]?.content?.parts?.find((p) => p.inlineData);
if (!part) {
  console.error(JSON.stringify(j).slice(0, 500));
  process.exit(1);
}
console.error(part.inlineData.mimeType);
fs.writeFileSync(`${out}/${name}.24k.wav`, Buffer.from(part.inlineData.data, "base64"));
// The TTS reply is a WAV file (mimeType audio/wav); let ffmpeg read its header.
execFileSync("ffmpeg", [
  "-y",
  "-loglevel",
  "error",
  "-i",
  `${out}/${name}.24k.wav`,
  "-ar",
  "16000",
  "-ac",
  "1",
  "-f",
  "s16le",
  `${out}/${name}.16k.pcm`,
]);
console.log(name, fs.statSync(`${out}/${name}.16k.pcm`).size / 32000, "s");
