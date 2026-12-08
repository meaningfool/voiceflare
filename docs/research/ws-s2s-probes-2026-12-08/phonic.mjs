// Phonic STS (phonic-1.1) wire probe, Node side. Usage: node phonic.mjs <scenario> [k=v ...]
import { Session, loadPcm, sleep } from "./lib.mjs";

const URL = "wss://api.phonic.ai/v1/sts/ws";
const PCM_OUT = 24000;

function phonic(name) {
  return new Session({
    name,
    provider: "phonic",
    url: URL,
    headers: { Authorization: `Bearer ${process.env.PHONIC_API_KEY}` },
    chunkMs: 20,
    outRate: PCM_OUT,
    encodeAudio: (pcm) => ({ type: "audio_chunk", audio: pcm.toString("base64") }),
    extractAudio: (m) =>
      m?.type === "audio_chunk" && m.audio ? Buffer.from(m.audio, "base64") : null,
  });
}

const FINISH = {
  type: "custom_websocket",
  tool_schema: {
    type: "function",
    function: {
      name: "finish",
      description:
        "End the interview. Call this once the participant says they have nothing more to add.",
      parameters: {
        type: "object",
        properties: { reason: { type: "string", description: "Why the interview ends." } },
        required: ["reason"],
        additionalProperties: false,
      },
      strict: true,
    },
  },
  execution_mode: "sync",
  tool_call_output_timeout_ms: 10000,
};

const PROMPT = (lang) =>
  `You are a short user-research interviewer. Speak ${lang === "fr" ? "French" : "English"}. ` +
  "Ask ONE short follow-up question after each answer. When the participant says they have nothing more to add, " +
  "call the finish tool immediately and say nothing else.";

export const FAREWELL = {
  en: "Thank you for your time today, this interview is now complete. Goodbye!",
  fr: "Merci pour votre temps aujourd'hui, cet entretien est maintenant terminé. Au revoir !",
};

function config({ lang = "fr", tools = [FINISH], extra = {} } = {}) {
  return {
    type: "config",
    model: "phonic-1.1",
    system_prompt: PROMPT(lang),
    voice_id: lang === "fr" ? "alice" : "sabrina",
    input_format: "pcm_16000",
    output_format: "pcm_24000",
    default_language: lang,
    additional_languages: [lang === "fr" ? "en" : "fr"],
    multilingual_mode: "request",
    tools,
    ...extra,
  };
}

async function openWith(s, cfg, { waitMs = 10000 } = {}) {
  await s.open();
  s.send(cfg);
  const r = await s.waitFor(
    (m) => m.type === "ready_to_start_conversation" || m.type === "error",
    waitMs,
    "ready",
  );
  return r && r.type === "ready_to_start_conversation";
}

const said = (s, t) =>
  s.trace
    .filter((e) => e.t >= t && e.dir === "in" && e.msg?.type === "audio_chunk")
    .map((e) => e.msg.text ?? "")
    .join("");

const scenarios = {
  // Config-only checks: open, send config, wait for ready or error, close. Billed seconds only.
  async configs() {
    const cases = {
      agentless: config(),
      zdrTopLevel: config({ extra: { zero_data_retention: true } }),
      zdrPolicy: config({ extra: { data_retention_policy: { zero_data_retention: true } } }),
    };
    for (const [name, cfg] of Object.entries(cases)) {
      const s = phonic(`config-${name}`);
      s.mic = "off";
      const ok = await openWith(s, cfg);
      console.log(name, ok ? "ready" : "NOT ready", s.closed ?? "");
      await s.close();
      s.finish();
    }
  },

  // Field-name checks. kind=valid runs the expected-valid messages in one session; kind=<name> runs one doubtful message alone.
  async wire({ kind = "valid" } = {}) {
    const s = phonic(`wire-${kind}`);
    if (!(await openWith(s, config({ lang: "en" })))) {
      await s.close();
      return s.finish();
    }
    s.startPump();
    await sleep(1000);
    const step = async (label, msg, ms = 8000) => {
      if (s.closed) return;
      s.note(`--- ${label}`);
      const t = s.now();
      s.send(msg);
      const r = await s.waitFor(
        (m) =>
          ["assistant_finished_speaking", "error", "warning", "interrupted_response"].includes(
            m.type,
          ),
        ms,
        label,
      );
      s.note(
        `${label}: ended by ${r?.type ?? (r?.__close ? "close" : "timeout")}; spoke ${JSON.stringify(said(s, t))}`,
      );
      await sleep(600);
    };
    const doubtful = {
      sayInput: ['say with "input" key', { type: "say", input: "Testing the input key." }],
      instructions: [
        'generate_reply with "instructions"',
        { type: "generate_reply", instructions: "Say only: instructions key works." },
      ],
      replyInterruptible: [
        "generate_reply with interruptible false",
        {
          type: "generate_reply",
          user_message: "Please say only the words: user message works.",
          interruptible: false,
        },
      ],
      unmute: ["unmute without push_to_talk", { type: "unmute" }],
    };
    if (kind === "valid") {
      await step('say with "text" key, interruptible false', {
        type: "say",
        text: "Testing the text key.",
        interruptible: false,
      });
      await step("generate_reply with system_message", {
        type: "generate_reply",
        system_message: "Say only the words: system message works.",
      });
      await step("generate_reply with user_message", {
        type: "generate_reply",
        user_message: "Please say only the words: user message works.",
      });
      await step(
        "update_tools_subset with tools []",
        { type: "update_tools_subset", tools: [] },
        2500,
      );
      await step(
        "update_tools_subset re-adding the inline finish tool",
        { type: "update_tools_subset", tools: [FINISH] },
        2500,
      );
    } else {
      await step(...doubtful[kind], 5000);
      await s.waitFor(() => false, 1500, "settle");
    }
    s.mic = "drop";
    await s.close();
    return s.finish();
  },

  // Gating: (a) real barge-in during an interruptible say -> interrupted_response;
  // (b) the same barge-in replaced by zero PCM at the "DO" (silence gate) -> no phantom turn;
  // (c) barge-in during an uninterruptible say.
  async gate() {
    const s = phonic("gate");
    if (!(await openWith(s, config({ lang: "en" })))) {
      await s.close();
      return s.finish();
    }
    s.startPump();
    await sleep(800);
    const LONG =
      "Before we finish, let me summarise what you told me today: the onboarding felt confusing, the support team was helpful, and pricing is something you would like to discuss further.";
    const barge = loadPcm("en_barge");
    for (const [label, interruptible, gated] of [
      ["a: no gate, interruptible", true, false],
      ["b: silence gate, interruptible", true, true],
      ["c: no gate, interruptible false", false, false],
    ]) {
      s.note(`--- ${label}`);
      s.send({ type: "say", text: LONG, interruptible });
      await s.waitFor((m) => m.type === "assistant_started_speaking", 8000, "started");
      await sleep(2000);
      s.note(
        gated
          ? "barge-in speech replaced by zero PCM (silence gate)"
          : "barge-in speech sent as is",
      );
      await s.say(gated ? Buffer.alloc(barge.length) : barge);
      const r = await s.waitFor(
        (m) => m.type === "assistant_finished_speaking" || m.type === "interrupted_response",
        20000,
        "end of say",
      );
      s.note(`${label}: ended by ${r?.type}${r?.text ? ` text=${JSON.stringify(r.text)}` : ""}`);
      // Give a possible reply to the barge-in time to start, then let it finish.
      const reply = await s.waitFor(
        (m) => m.type === "assistant_started_speaking",
        5000,
        "reply to barge-in",
      );
      if (reply)
        await s.waitFor(
          (m) => m.type === "assistant_finished_speaking" || m.type === "interrupted_response",
          15000,
          "reply end",
        );
      await sleep(800);
    }
    // English farewell with say, uninterruptible.
    s.send({ type: "update_tools_subset", tools: [] });
    await sleep(500);
    let t = s.now();
    s.send({ type: "say", text: FAREWELL.en, interruptible: false });
    await s.waitFor((m) => m.type === "assistant_finished_speaking", 15000, "farewell");
    s.note(`farewell audio_chunk text: ${JSON.stringify(said(s, t))}`);
    // reset while the agent is speaking: does output stop, and is memory wiped?
    s.send({ type: "say", text: LONG, interruptible: true });
    await s.waitFor((m) => m.type === "assistant_started_speaking", 8000, "started");
    await sleep(1500);
    const cfg = config({ lang: "en" });
    delete cfg.type;
    s.note("--- reset while speaking");
    s.send({ type: "reset", config: cfg });
    const r = await s.waitFor(
      (m) => ["assistant_finished_speaking", "interrupted_response", "error"].includes(m.type),
      15000,
      "after reset",
    );
    s.note(`after reset: ${r?.type ?? "timeout"}`);
    await sleep(1000);
    t = s.now();
    s.send({
      type: "generate_reply",
      user_message: "In one short sentence: what did you summarise about onboarding a moment ago?",
    });
    await s.waitFor(
      (m) => m.type === "assistant_finished_speaking" || m.type === "error",
      15000,
      "memory reply",
    );
    s.note(`memory check reply: ${JSON.stringify(said(s, t))}`);
    s.mic = "drop";
    await s.close();
    return s.finish();
  },

  // reset during output, then check memory and audio.
  async reset() {
    const s = phonic("reset");
    if (!(await openWith(s, config({ lang: "en" })))) {
      await s.close();
      return s.finish();
    }
    s.startPump();
    await s.say(loadPcm("en_q"));
    await s.waitFor((m) => m.type === "assistant_started_speaking", 15000, "reply started");
    await sleep(1200);
    const cfg = config({ lang: "en" });
    delete cfg.type;
    s.send({ type: "reset", config: cfg });
    const r = await s.waitFor(
      (m) => ["assistant_finished_speaking", "interrupted_response", "error"].includes(m.type),
      15000,
      "after reset",
    );
    s.note(`after reset: ${r?.type ?? "timeout"}`);
    await sleep(1500);
    const t = s.now();
    s.send({
      type: "generate_reply",
      user_message: "In one short sentence: what did I say about onboarding a moment ago?",
    });
    await s.waitFor(
      (m) => m.type === "assistant_finished_speaking" || m.type === "error",
      15000,
      "memory reply",
    );
    s.note(`memory check reply: ${JSON.stringify(said(s, t))}`);
    s.mic = "drop";
    await s.close();
    return s.finish();
  },

  // Interview: answer, done -> finish tool_call -> tool_call_output -> update_tools_subset [] -> say farewell.
  async interview({ lang = "fr", sayKey = "text", interruptible = "false" } = {}) {
    const s = phonic(`interview-${lang}-${sayKey}`);
    if (!(await openWith(s, config({ lang })))) {
      await s.close();
      return s.finish();
    }
    s.startPump();
    await s.say(loadPcm(`${lang}_q`));
    await s.waitFor((m) => m.type === "assistant_finished_speaking", 30000, "follow-up");
    await sleep(500);
    await s.say(loadPcm(`${lang}_done`));
    const call = await s.waitFor((m) => m.type === "tool_call", 30000, "tool_call");
    if (call?.tool_call_id) {
      s.send({
        type: "tool_call_output",
        tool_call_id: call.tool_call_id,
        output: { result: "ok" },
      });
      await s.waitFor((m) => m.type === "assistant_finished_speaking", 5000, "post-tool speech");
      s.send({ type: "update_tools_subset", tools: [] });
      await s.waitFor(() => false, 800, "update ack");
      const t = s.now();
      s.send({ type: "say", [sayKey]: FAREWELL[lang], interruptible: interruptible === "true" });
      await s.waitFor(
        (m) => m.type === "assistant_finished_speaking" || m.type === "error",
        20000,
        "farewell",
      );
      await s.waitFor((m) => m.type === "tool_call", 2000, "stray tool_call");
      s.note(`farewell audio_chunk text: ${JSON.stringify(said(s, t))}`);
      s.note(`expected:                  ${JSON.stringify(FAREWELL[lang])}`);
    }
    await s.close();
    return s.finish();
  },
};

const [, , name, ...args] = process.argv;
await scenarios[name](Object.fromEntries(args.map((a) => a.split("="))));
process.exit(0);
