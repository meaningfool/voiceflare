// Gemini Live (gemini-4-live) wire probe, Node side. Usage: node gemini.mjs <scenario>
import { Session, loadPcm, sleep, summarize } from "./lib.mjs";

const URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const isAudioOnly = (m) => m?.serverContent?.modelTurn && Object.keys(m.serverContent).length === 1;

function gemini(name) {
  return new Session({
    name,
    provider: "gemini",
    url: URL,
    headers: { "x-goog-api-key": process.env.GEMINI_API_KEY },
    encodeAudio: (pcm) => ({
      realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: pcm.toString("base64") } },
    }),
    extractAudio: (m) => {
      const parts = m?.serverContent?.modelTurn?.parts ?? [];
      const b = parts
        .filter((p) => p.inlineData)
        .map((p) => Buffer.from(p.inlineData.data, "base64"));
      return b.length ? Buffer.concat(b) : null;
    },
  });
}

const FINISH = (behavior) => ({
  name: "finish",
  description:
    "End the interview. Call this once the participant says they have nothing more to add.",
  parameters: {
    type: "OBJECT",
    properties: { reason: { type: "STRING", description: "Why the interview ends." } },
    required: ["reason"],
  },
  ...(behavior ? { behavior } : {}),
});

const PROMPT = (lang) =>
  `You are a short user-research interviewer. Speak ${lang === "fr" ? "French" : "English"}. ` +
  "Ask ONE short follow-up question after each answer. When the participant says they have nothing more to add, " +
  "call the finish tool immediately and say nothing else.";

const FAREWELL = {
  en: "Thank you for your time today, this interview is now complete. Goodbye!",
  fr: "Merci pour votre temps aujourd'hui, cet entretien est maintenant terminé. Au revoir !",
};

function setup({ lang = "en", thinking = "MINIMAL", behavior, extra = {}, rt = {} } = {}) {
  return {
    setup: {
      model: "models/gemini-4-live",
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: { languageCode: lang === "fr" ? "fr-FR" : "en-US" },
        ...(thinking ? { thinkingConfig: { thinkingLevel: thinking } } : {}),
      },
      systemInstruction: { parts: [{ text: PROMPT(lang) }] },
      tools: [{ functionDeclarations: [FINISH(behavior)] }],
      realtimeInputConfig: rt,
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      ...extra,
    },
  };
}

async function openWith(s, msg) {
  await s.open();
  s.send(msg);
  const r = await s.waitFor((m) => m.setupComplete, 15000, "setupComplete");
  return r && !r.__close;
}

const turnDone = (s) => s.waitFor((m) => m.serverContent?.turnComplete, 40000, "turnComplete");
const transcriptSince = (s, t) =>
  s.trace
    .filter((e) => e.t >= t && e.dir === "in" && e.msg?.serverContent?.outputTranscription)
    .map((e) => e.msg.serverContent.outputTranscription.text)
    .join("");

const scenarios = {
  // Setup-only checks: no audio sent.
  async setups() {
    const cases = {
      transparent: setup({ extra: { sessionResumption: { transparent: true } } }),
      handleOnly: setup({ extra: { sessionResumption: {} } }),
      blockingLow: setup({ thinking: "LOW", behavior: "BLOCKING" }),
      nonBlockingLow: setup({ thinking: "LOW", behavior: "NON_BLOCKING" }),
      lowercaseMinimal: setup({ thinking: "minimal" }),
      frFR: setup({ lang: "fr" }),
      noInterruption: setup({ rt: { activityHandling: "NO_INTERRUPTION" } }),
    };
    for (const [name, msg] of Object.entries(cases)) {
      const s = gemini(`setup-${name}`);
      s.mic = "off";
      const ok = await openWith(s, msg);
      if (ok) await s.waitFor(() => false, 1500, "idle");
      console.log(name, ok ? "setupComplete" : "FAILED", s.closed ?? "");
      await s.close();
      s.finish();
    }
    // activityStart while automatic VAD is enabled.
    const s = gemini("setup-activityStart-autoVAD");
    s.mic = "off";
    if (await openWith(s, setup())) {
      s.send({ realtimeInput: { activityStart: {} } });
      await s.waitFor(() => false, 3000, "reaction");
    }
    console.log("activityStart+autoVAD", s.closed ?? "still open");
    await s.close();
    s.finish();
  },

  // Raw text of the first frames, to see what the empty {} frames are.
  async raw() {
    const ws = new WebSocket(URL, { headers: { "x-goog-api-key": process.env.GEMINI_API_KEY } });
    ws.binaryType = "arraybuffer";
    const pcm = loadPcm("en_q");
    let n = 0;
    ws.onopen = () => ws.send(JSON.stringify(setup()));
    ws.onmessage = async (e) => {
      const text = typeof e.data === "string" ? e.data : new TextDecoder().decode(e.data);
      if (n++ < 200 && !text.includes("inlineData"))
        console.log(
          typeof e.data === "string" ? "text" : "binary",
          JSON.stringify(text.slice(0, 200)),
        );
      if (text.includes("setupComplete")) {
        const all = Buffer.concat([pcm, Buffer.alloc(32000 * 1.5)]);
        for (let i = 0; i < all.length; i += 1280) {
          ws.send(
            JSON.stringify({
              realtimeInput: {
                audio: {
                  mimeType: "audio/pcm;rate=16000",
                  data: all.subarray(i, i + 1280).toString("base64"),
                },
              },
            }),
          );
          await sleep(40);
        }
      }
      if (text.includes("turnComplete")) ws.close();
    };
    await new Promise((r) => {
      ws.onclose = r;
    });
    const { ledger } = await import("./lib.mjs");
    ledger("gemini", (pcm.length + 48000) / 32000, 4, "raw (recv estimated)");
  },

  // Q4: user barges in while the agent speaks; mic frames are NOT dropped at the DO.
  async barge({ handling = "NO_INTERRUPTION" } = {}) {
    const s = gemini(`barge-${handling}`);
    if (!(await openWith(s, setup({ rt: { activityHandling: handling } })))) return s.finish();
    s.startPump();
    await s.say(loadPcm("en_q"));
    await s.waitFor((m) => m.serverContent?.modelTurn, 20000, "first agent audio");
    await sleep(1000);
    s.note("barge-in starts (agent is speaking)");
    await s.say(loadPcm("en_barge"));
    s.note("barge-in speech sent");
    await turnDone(s);
    // Wait for a possible second turn answering the queued barge-in.
    await s.waitFor((m) => m.serverContent?.turnComplete, 15000, "second turnComplete");
    s.mic = "drop";
    await s.close();
    return s.finish();
  },

  // Q4: cancel in-flight speech with clientContent (no response.cancel exists), e.g. X2 finish hand-off or Stop.
  async cancel() {
    const s = gemini("cancel-clientContent");
    if (!(await openWith(s, setup()))) return s.finish();
    s.startPump();
    await s.say(loadPcm("en_q"));
    await s.waitFor((m) => m.serverContent?.modelTurn, 20000, "first agent audio");
    await sleep(800);
    s.mic = "drop";
    s.send({ contextUpdate: { tools: { tools: [] } } });
    const t = s.now();
    s.send({
      clientContent: {
        turns: [
          {
            role: "user",
            parts: [{ text: `Stop. Say exactly this sentence and nothing else: "${FAREWELL.en}"` }],
          },
        ],
        turnComplete: true,
      },
    });
    await turnDone(s);
    await s.waitFor((m) => m.serverContent?.turnComplete, 8000, "second turnComplete");
    s.note(`transcript after cancel: ${JSON.stringify(transcriptSince(s, t))}`);
    // Stop: close the socket while the farewell would be playing is the only hard stop; record the close.
    await s.close();
    return s.finish();
  },

  // Q6: hold an idle connection (mic off, no audio) until goAway and the server close.
  async lifetime({ keepaliveMs } = {}) {
    const s = gemini(keepaliveMs ? `lifetime-keepalive${keepaliveMs}` : "lifetime");
    s.mic = "off";
    if (
      !(await openWith(
        s,
        setup({
          extra: { sessionResumption: {}, contextWindowCompression: { slidingWindow: {} } },
        }),
      ))
    )
      return s.finish();
    s.send({
      clientContent: {
        turns: [
          {
            role: "user",
            parts: [{ text: 'Remember the code word: PELICAN. Reply only with "OK".' }],
          },
        ],
        turnComplete: true,
      },
    });
    await turnDone(s);
    let ka;
    if (keepaliveMs) {
      const chunk = Buffer.alloc(1280);
      s.note(
        `keepalive: one 40 ms silent realtimeInput.audio chunk every ${keepaliveMs} ms (not traced)`,
      );
      ka = setInterval(() => {
        s.send(s.encodeAudio(chunk), { quiet: true });
        s.sentBytes += chunk.length;
      }, +keepaliveMs);
    }
    const ga = await s.waitFor((m) => m.goAway, 15 * 60000, "goAway");
    clearInterval(ka);
    if (ga)
      s.note(
        ga.goAway
          ? `goAway received after ${s.now()} ms: ${JSON.stringify(ga.goAway)}`
          : `socket closed before any goAway, after ${s.now()} ms`,
      );
    await s.waitFor(() => false, 120000, "server close");
    const handle = [...s.trace].reverse().find((e) => e.msg?.sessionResumptionUpdate?.newHandle)
      ?.msg.sessionResumptionUpdate.newHandle;
    s.note(`last handle ${handle}`);
    await s.close();
    s.finish();
    // Resume on a fresh socket with the last handle and check memory survived.
    const r = gemini(keepaliveMs ? "lifetime-keepalive-resume" : "lifetime-resume");
    r.mic = "off";
    const ok = await openWith(
      r,
      setup({
        extra: { sessionResumption: { handle }, contextWindowCompression: { slidingWindow: {} } },
      }),
    );
    if (ok) {
      const t = r.now();
      r.send({
        clientContent: {
          turns: [
            {
              role: "user",
              parts: [{ text: "What was the code word? Answer with the word only." }],
            },
          ],
          turnComplete: true,
        },
      });
      await turnDone(r);
      r.note(`resume answer: ${JSON.stringify(transcriptSince(r, t))}`);
    }
    await r.close();
    r.finish();
  },

  // Q2/Q3/Q5: answer, say done -> finish toolCall -> toolResponse -> contextUpdate tools:[] -> verbatim farewell.
  async interview({ lang = "en", thinking = "MINIMAL", behavior = "BLOCKING" } = {}) {
    const s = gemini(`interview-${lang}-${thinking}-${behavior ?? "default"}`);
    if (!(await openWith(s, setup({ lang, thinking, behavior })))) return s.finish();
    s.startPump();
    await s.say(loadPcm(`${lang}_q`));
    s.note("waiting for follow-up question");
    await turnDone(s);
    await sleep(500);
    await s.say(loadPcm(`${lang}_done`));
    const call = await s.waitFor((m) => m.toolCall, 30000, "toolCall");
    const fc = call?.toolCall?.functionCalls?.[0];
    if (fc) {
      s.note(`finish called: ${JSON.stringify(fc.args)}`);
      // Interview over: stop forwarding mic (the DO 'drop' gate), so no new user turn starts.
      s.mic = "drop";
      await sleep(300);
      s.send({
        toolResponse: {
          functionResponses: [{ id: fc.id, name: fc.name, response: { result: "ok" } }],
        },
      });
      // See whether the model speaks on its own after the tool response.
      await s.waitFor((m) => m.serverContent?.turnComplete, 6000, "post-tool turnComplete");
      s.send({ contextUpdate: { tools: { tools: [] } } });
      const t = s.now();
      s.send({
        clientContent: {
          turns: [
            {
              role: "user",
              parts: [{ text: `Say exactly this sentence and nothing else: "${FAREWELL[lang]}"` }],
            },
          ],
          turnComplete: true,
        },
      });
      await turnDone(s);
      await s.waitFor((m) => m.toolCall, 2000, "stray toolCall");
      const said = transcriptSince(s, t);
      s.note(`farewell transcript: ${JSON.stringify(said)}`);
      s.note(`expected:            ${JSON.stringify(FAREWELL[lang])}`);
    }
    await s.close();
    console.log(summarize(s, isAudioOnly));
    return s.finish();
  },
};

const [, , name, ...args] = process.argv;
const opts = Object.fromEntries(args.map((a) => a.split("=")));
await scenarios[name](opts);
process.exit(0);
