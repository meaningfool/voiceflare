# Phonic 1.1 over WebSocket: wire probe

Date: 2026-12-08. Status: read-only research snapshot for
[#87](https://github.com/meaningfool/voiceflare/issues/87), under
[#89](https://github.com/meaningfool/voiceflare/issues/89). It records what Phonic's speech-to-speech
WebSocket did on this date, from a standalone probe. It is not a specification and will not be kept
up to date. The companion note for Gemini is
[gemini-4-live-ws-probe-2026-12-08.md](gemini-4-live-ws-probe-2026-12-08.md).

## Verdicts

| Question                                    | Verdict                             | In one line                                                                                                                                                                                        |
| ------------------------------------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Workers upgrade, agentless `config`      | **Go**                              | `fetch()` with `Authorization: Bearer` gets a 101 on workerd. An agentless `config` with `model: "phonic-1.1"` and an inline `finish` tool works. Frames are text.                                 |
| 1b. Zero data retention                     | **No-go on Starter**                | `zero_data_retention` is not a `config` key. `data_retention_policy` with ZDR needs Enterprise. By default Phonic keeps transcripts and audio recordings with no deletion date.                    |
| 2. Wire field names                         | **Settled**                         | `say.text`, `generate_reply.system_message` / `user_message`, `update_tools_subset.tools`, `audio_chunk.text`, `user_finished_speaking`. A wrong field closes the call; an unknown one is ignored. |
| 2b. Verbatim `say` farewell                 | **Go**                              | English and French farewells were spoken word for word with `interruptible: false`.                                                                                                                |
| 3. Silence substitution in the DO           | **Go**                              | Zero PCM in place of the participant's speech while the agent talks: no `user_started_speaking`, no phantom turn, socket healthy.                                                                  |
| 4. Cancel in flight (`X2`, Stop)            | **Go by waiting; `reset` is no-go** | There is no cancel message. `reset` wipes memory and lets about 2.6 s of audio play on. Waiting for `assistant_finished_speaking`, then `say`, is clean. Stop is closing the socket.               |
| 4b. `cut: true` from `interrupted_response` | **Go**                              | Its `text` is exactly the text of the audio streamed before the cut, and audio streams in real time, so it matches what was played up to the client's own buffer.                                  |
| 5. Operations                               | **Go for the Lab; limits to weigh** | Four voices rate French at the top level. No usage event on the socket; `GET /v1/conversations` gives `duration_ms`. The 10-call cap and EU residency are not in the docs read.                    |

## Setup and method

- **Endpoint.** `wss://api.phonic.ai/v1/sts/ws`, key in the `Authorization: Bearer <key>` header.
  Without a key the server sends
  `{"type":"error","error":{"message":"Authentication data is missing"}}`.
- **Model.** `model: "phonic-1.1"` was accepted, and Phonic's own conversation records list
  `"model": "phonic-1.1"`. The reference used is Phonic's AsyncAPI schema at
  `docs.phonic.ai/asyncapi.yaml`, read on this date.
- **workerd and Node** as in the Gemini note: Miniflare 4 at the repository's compatibility date
  `2026-06-05` with `nodejs_compat` and `new_module_registry`, and Node 22's built-in `WebSocket`
  with a `headers` option, through an HTTPS proxy.
- **Audio.** The same synthetic English and French sentences (Gemini TTS, 16 kHz PCM16 LE),
  sent as 20 ms `audio_chunk` messages in real time, with silence between sentences.
- **`config`** for every Node run unless stated:

  ```json
  {"type": "config", "model": "phonic-1.1", "system_prompt": "<interviewer prompt>",
   "voice_id": "alice", "input_format": "pcm_16000", "output_format": "pcm_24000",
   "default_language": "fr", "additional_languages": ["en"], "multilingual_mode": "request",
   "tools": [<the finish tool below>]}
  ```

  English runs swap `voice_id: "sabrina"`, `default_language: "en"`, `additional_languages: ["fr"]`.

- **Budget.** 14 calls, 173.7 s of call time as recorded by Phonic, about $0.20 at $0.07 a minute
  if billed by the second. If Phonic rounds each call up to a minute, the worst case is $1.05.
- **Traces.** Times are milliseconds since the socket opened. Each microphone chunk was sent as
  `{"type": "audio_chunk", "audio": "<base64>"}`; the traces show the first one only. Runs of
  server `audio_chunk` frames are folded into one line with their length and joined `text`;
  silent ones (`text: ""`), which flow all the time, are left out except in the workerd trace.
  Base64 audio and conversation IDs are replaced by placeholders. `//` lines are the probe's own
  notes. The probe scripts are in [ws-s2s-probes-2026-12-08/](ws-s2s-probes-2026-12-08/).

## 1. Workers upgrade and agentless `config`

```ts
const resp = await fetch("https://api.phonic.ai/v1/sts/ws", {
  headers: { Upgrade: "websocket", Authorization: `Bearer ${env.KEY}` },
});
const ws = resp.webSocket; // status 101
ws.accept();
ws.send(JSON.stringify(config));
```

- The upgrade returns 101 on workerd. No dashboard agent or saved tool was needed.
- Every server frame is a **text** frame of compact JSON, so workerd's `binaryType` does not
  matter for Phonic (it does for Gemini).
- `ready_to_start_conversation` comes first, about 0.7 s after `config`, then
  `conversation_created` with `conversation_id` and `zero_data_retention`.
- From the first moment the server sends a **continuous output stream**: one 20 ms `audio_chunk`
  (960 bytes at 24 kHz) every 20 ms, silent with `text: ""` when the agent is not speaking.
- In this run the French prompt was mangled into `RÃ©ponds` by the probe's own Worker source,
  not by Phonic; the reply was still in French.

```text
frame kinds received (binaryType set to "arraybuffer" before accept(); it started as "blob"): {'string': 644}
   204  fetch() -> status 101, resp.webSocket present: True
   206  out  {"type": "config", "model": "phonic-1.1", "system_prompt": "Tu es un intervieweur. RÃ©ponds en une phrase courte.", "voice_id": "alice", "input_format": "pcm_16000", "output_format": "pcm_24000", "default_language": "fr", "additional_languages": ["en"], "multilingual_mode": "request"}
   909  in   [string] {"type": "ready_to_start_conversation"}
   915  in   [5 audio_chunk frames] (silence)
   952  in   [string] {"type": "conversation_created", "conversation_id": "conv_<id>", "zero_data_retention": false}
   973  in   [59 audio_chunk frames] (silence)
  2145  in   [string] {"type": "user_started_speaking"}
  2151  in   [29 audio_chunk frames] (silence)
  2726  in   [string] {"type": "input_text", "language": "fr", "text": "Bonjour,"}
  2735  in   [12 audio_chunk frames] (silence)
  2968  in   [string] {"type": "input_text", "language": "fr", "text": "je"}
  2975  in   [5 audio_chunk frames] (silence)
  3060  in   [string] {"type": "input_text", "language": "fr", "text": "trouve"}
  3073  in   [29 audio_chunk frames] (silence)
  3646  in   [string] {"type": "input_text", "language": "fr", "text": "que"}
  3651  in   [21 audio_chunk frames] (silence)
  4058  in   [string] {"type": "input_text", "language": "fr", "text": "l'inscription"}
  4074  in   [12 audio_chunk frames] (silence)
  4300  in   [string] {"type": "input_text", "language": "fr", "text": "était"}
  4314  in   [13 audio_chunk frames] (silence)
  4552  in   [string] {"type": "input_text", "language": "fr", "text": "un"}
  4571  in   [37 audio_chunk frames] (silence)
  5303  in   [string] {"type": "input_text", "language": "fr", "text": "peu"}
  5314  in   [37 audio_chunk frames] (silence)
  6050  in   [string] {"type": "input_text", "language": "fr", "text": "compliquée,"}
  6050  in   [18 audio_chunk frames] (silence)
  6399  in   [string] {"type": "input_text", "language": "fr", "text": "mais"}
  6412  in   [24 audio_chunk frames] (silence)
  6878  in   [string] {"type": "input_text", "language": "fr", "text": "l'équipe"}
  6895  in   [14 audio_chunk frames] (silence)
  7168  in   [string] {"type": "input_text", "language": "fr", "text": "support"}
  7174  in   [23 audio_chunk frames] (silence)
  7622  in   [string] {"type": "input_text", "language": "fr", "text": "était"}
  7631  in   [23 audio_chunk frames] (silence)
  8091  in   [string] {"type": "user_finished_speaking"}
  8091  in   [string] {"type": "input_text", "language": "fr", "text": "super."}
  8094  in   [7 audio_chunk frames] (silence)
  8235  in   [string] {"type": "assistant_started_speaking"}
  8235  in   [256 audio_chunk frames] text: "Ah contente que le support t'ait bien aidé, c'est quoi qui était compliqué dans l'inscription exactement ?"
 13333  in   [string] {"type": "assistant_finished_speaking"}
 13348  out  "sent 378880 bytes of mic audio as audio_chunk (20 ms chunks)"
```

The inline tool, accepted in `config.tools` and in `update_tools_subset.tools`:

```json
{
  "type": "custom_websocket",
  "tool_schema": {
    "type": "function",
    "function": {
      "name": "finish",
      "description": "End the interview. Call this once the participant says they have nothing more to add.",
      "parameters": {
        "type": "object",
        "properties": { "reason": { "type": "string", "description": "Why the interview ends." } },
        "required": ["reason"],
        "additionalProperties": false
      },
      "strict": true
    }
  },
  "execution_mode": "sync",
  "tool_call_output_timeout_ms": 10000
}
```

The `tool_call_output_processed` event echoes the tool's full settings with their defaults, which
is the most reliable list of them:

```json
"tool_config": {"tool_call_output_timeout_ms": 10000, "require_speech_before_tool_call": true,
  "wait_for_speech_before_tool_call": false, "forbid_speech_after_tool_call": false,
  "forbid_tool_call_after_speech": false, "allow_tool_chaining": true, "wait_for_response": false,
  "uninterruptible": false, "can_run_during_user_speech": false}
```

### Zero data retention

| `config` addition                                        | Result                                                                                                                                                                                                                                            |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| none                                                     | `ready_to_start_conversation`                                                                                                                                                                                                                     |
| `"zero_data_retention": true`                            | `{"type": "error", "error": {"message": "Invalid parameters", "code": "user_message_validation_failed"}, "param_errors": {"zero_data_retention": "Unrecognized key"}}`, then close `4204 "Invalid parameters"`                                    |
| `"data_retention_policy": {"zero_data_retention": true}` | `{"type": "error", "error": {"message": "Zero data retention and custom data retention policies are only available on the Enterprise plan. Contact us at support@phonic.ai to upgrade.", "code": "data_retention_not_allowed"}}`, then close 1000 |

`GET /v1/conversations` shows what a Starter call keeps:
`"data_retention_policy": {"transcripts": {"delete_after_hours": null}, "audio_recordings": {"delete_after_hours": null}, "zero_data_retention": false}`,
with an `audio_url` for each call. Real participant audio on this plan would be stored by Phonic
with no deletion date. That is a decision for the maintainer before Phonic carries real interviews.

## 2. Wire field names

**A client message that fails validation ends the call.** `say` with `input` instead of `text`
got an `error` naming the missing field, and the socket closed with `4204` a second later. A
driver must treat any `error` as fatal to the call. Unknown extra fields, on the other hand, are
ignored without a word.

```text
   314  open {}
   315  out  {"type": "config", "model": "phonic-1.1", "system_prompt": "You are a short user-research interviewer. Speak English. Ask ONE short follow-up question after each answer. When the participant says they have nothing more to add, call the finish tool immediately and say nothing else.", "voice_id": "sabrina", "input_format": "pcm_16000", "output_format": "pcm_24000", "default_language": "en", "additional_languages": ["fr"], "multilingual_mode": "request", "tools": [{"type": "custom_websocket", "tool_schema": {"type": "function", "function": {"name": "finish", "description": "End the interview. Call this once the participant says they have nothing more to add.", "parameters": {"type": "object", "properties": {"reason": {"type": "string", "description": "Why the interview ends."}}, "required": ["reason"], "additionalProperties": false}, "strict": true}}, "execution_mode": "sync", "tool_call_output_timeout_ms": 10000}]}
  1139  in   {"type": "ready_to_start_conversation"}
  1139  out  {"type": "audio_chunk", "audio": "<base64 642 bytes>"}   // first mic chunk (all later mic chunks omitted from trace)
  1218  in   {"type": "conversation_created", "conversation_id": "conv_<id>", "zero_data_retention": false}
  2140  //   --- say with "input" key
  2141  out  {"type": "say", "input": "Testing the input key."}
  2185  in   {"type": "error", "error": {"message": "Invalid parameters", "code": "user_message_validation_failed"}, "param_errors": {"text": "Invalid input: expected string, received undefined"}}
  2186  //   say with "input" key: ended by error; spoke ""
  3187  close {"code": 4204, "reason": "Invalid parameters"}
```

| Message                                                                     | Result                                                                                                      |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `{"type": "say", "text": "...", "interruptible": false}`                    | Spoken word for word.                                                                                       |
| `{"type": "say", "input": "..."}`                                           | `error` `param_errors: {"text": "Invalid input: expected string, received undefined"}`, call closed `4204`. |
| `{"type": "generate_reply", "system_message": "..."}`                       | Followed: "system message works".                                                                           |
| `{"type": "generate_reply", "user_message": "..."}`                         | Followed, **and echoed as an `input_text` event** as if the participant had said it.                        |
| `{"type": "generate_reply", "instructions": "..."}`                         | No error; `instructions` ignored, and the agent started an unrelated greeting.                              |
| `{"type": "generate_reply", "user_message": "...", "interruptible": false}` | No error; whether `interruptible` did anything is not visible.                                              |
| `{"type": "update_tools_subset", "tools": []}`                              | No reply of any kind. No `tool_call` came after it, in two runs.                                            |
| `{"type": "update_tools_subset", "tools": [<inline finish>]}`               | No reply of any kind.                                                                                       |
| `{"type": "unmute"}` without `push_to_talk`                                 | No reply and no effect.                                                                                     |

Server events seen, with their exact shapes:

- `input_text`: `{"type": "input_text", "language": "fr", "text": "Bonjour,"}`, **one word at a
  time** while the participant speaks, the last word around `user_finished_speaking`.
- `user_started_speaking`, `user_finished_speaking`. No `user_stopped_speaking`.
- `assistant_started_speaking`, `assistant_finished_speaking`. The second is not sent when the
  reply is cut.
- `audio_chunk` from the server: `{"type": "audio_chunk", "text": "word ", "audio": "<base64>"}`.
  The transcript key is `text`, one word (with its trailing space) on the chunk that starts it,
  `""` otherwise. No `transcript` key.
- `interrupted_response`: `{"type": "interrupted_response", "text": "<what was spoken>"}`.
- `tool_call`: `{"type": "tool_call", "tool_call_id": "tool_call_<uuid>", "tool_name": "finish", "parameters": {"reason": "..."}}`.
- `tool_call_output_processed`: as above, plus `tool` (`id`, `name`), `parameters`, `output`,
  `duration_ms`, `timed_out`, `error_message`, `conversation_item_role`, and `endpoint_*` fields
  set to `null`.
- `tool_call_interrupted` never occurred.

Output pacing: 12.48 s of reply audio arrived over 12.42 s. Phonic streams in real time and does
not burst (`stream_ahead_of_real_time` defaults to false).

Valid messages, one session:

```text
   347  open {}
   348  out  {"type": "config", "model": "phonic-1.1", "system_prompt": "<interviewer prompt, as in the first trace>", "voice_id": "sabrina", "input_format": "pcm_16000", "output_format": "pcm_24000", "default_language": "en", "additional_languages": ["fr"], "multilingual_mode": "request", "tools": "<finish tool, as in the first trace>"}
   990  in   {"type": "ready_to_start_conversation"}
   990  out  {"type": "audio_chunk", "audio": "<base64 642 bytes>"}   // first mic chunk (all later mic chunks omitted from trace)
  1026  in   {"type": "conversation_created", "conversation_id": "conv_<id>", "zero_data_retention": false}
  1992  //   --- say with "text" key, interruptible false
  1992  out  {"type": "say", "text": "Testing the text key.", "interruptible": false}
  2212  in   {"type": "assistant_started_speaking"}
  2532  in   [41 audio_chunk frames, 0.82s of 24 kHz PCM, until t=3335] text: "Testing the text key."
  3335  in   {"type": "assistant_finished_speaking"}
  3335  //   say with "text" key, interruptible false: ended by assistant_finished_speaking; spoke "Testing the text key."
  3935  //   --- generate_reply with system_message
  3935  out  {"type": "generate_reply", "system_message": "Say only the words: system message works."}
  4287  in   {"type": "assistant_started_speaking"}
  4693  in   [64 audio_chunk frames, 1.28s of 24 kHz PCM, until t=5951] text: "system message works"
  5951  in   {"type": "assistant_finished_speaking"}
  5951  //   generate_reply with system_message: ended by assistant_finished_speaking; spoke "system message works"
  6553  //   --- generate_reply with user_message
  6553  out  {"type": "generate_reply", "user_message": "Please say only the words: user message works."}
  6579  in   {"type": "input_text", "language": "en", "text": "Please say only the words: user message works."}
  6889  in   {"type": "assistant_started_speaking"}
  7292  in   [52 audio_chunk frames, 1.04s of 24 kHz PCM, until t=8312] text: "user message works"
  8313  in   {"type": "assistant_finished_speaking"}
  8313  //   generate_reply with user_message: ended by assistant_finished_speaking; spoke "user message works"
  8913  //   --- update_tools_subset with tools []
  8913  out  {"type": "update_tools_subset", "tools": []}
 11413  //   timeout waiting update_tools_subset with tools []
 11414  //   update_tools_subset with tools []: ended by timeout; spoke ""
 12014  //   --- update_tools_subset re-adding the inline finish tool
 12014  out  {"type": "update_tools_subset", "tools": ["<finish tool, as in config>"]}
 14514  //   timeout waiting update_tools_subset re-adding the inline finish tool
 14515  //   update_tools_subset re-adding the inline finish tool: ended by timeout; spoke ""
 16138  close {"code": 1000, "reason": ""}
```

`generate_reply` with `instructions`:

```text
   270  open {}
   271  out  {"type": "config", "model": "phonic-1.1", "system_prompt": "<interviewer prompt, as in the first trace>", "voice_id": "sabrina", "input_format": "pcm_16000", "output_format": "pcm_24000", "default_language": "en", "additional_languages": ["fr"], "multilingual_mode": "request", "tools": "<finish tool, as in the first trace>"}
   988  in   {"type": "ready_to_start_conversation"}
   989  out  {"type": "audio_chunk", "audio": "<base64 642 bytes>"}   // first mic chunk (all later mic chunks omitted from trace)
  1020  in   {"type": "conversation_created", "conversation_id": "conv_<id>", "zero_data_retention": false}
  1989  //   --- generate_reply with "instructions"
  1990  out  {"type": "generate_reply", "instructions": "Say only: instructions key works."}
  3635  in   {"type": "assistant_started_speaking"}
  3734  in   [163 audio_chunk frames, 3.26s of 24 kHz PCM, until t=6972] text: "Thanks so much for joining today, I'd love to hear a bit about how you first came "
  6990  //   timeout waiting generate_reply with "instructions"
  6991  //   generate_reply with "instructions": ended by timeout; spoke "Thanks so much for joining today, I'd love to hear a bit about how you first came "
  7174  in   [96 audio_chunk frames, 1.92s of 24 kHz PCM, until t=9073] text: "across Phonic and what made you wanna "
  9091  //   timeout waiting settle
 10126  close {"code": 1000, "reason": ""}
```

## 2b. The `finish` tool and the verbatim farewell

French interview: the participant answers, the agent asks a follow-up, the participant says they
have nothing to add. The `tool_call` arrives with `user_finished_speaking`, before any speech. The
probe answers at once. The agent then says, unprompted, "okay... merci beaucoup...Merci, bonne
journée !". The probe waits for `assistant_finished_speaking`, removes the tools and sends `say`
with the farewell and `interruptible: false`: it is spoken word for word, and no `tool_call`
follows. The English farewell, sent the same way in the gating run (section 3), was also word for
word.

The unprompted thanks after the tool output is what `forbid_speech_after_tool_call: true` is for;
that setting was not tried.

```text
   572  open {}
   573  out  {"type": "config", "model": "phonic-1.1", "system_prompt": "<interviewer prompt, as in the first trace>", "voice_id": "alice", "input_format": "pcm_16000", "output_format": "pcm_24000", "default_language": "fr", "additional_languages": ["en"], "multilingual_mode": "request", "tools": "<finish tool, as in the first trace>"}
  1325  in   {"type": "ready_to_start_conversation"}
  1326  out  {"type": "audio_chunk", "audio": "<base64 642 bytes>"}   // first mic chunk (all later mic chunks omitted from trace)
  1326  //   mic: speech queued 6.12s
  1357  in   {"type": "conversation_created", "conversation_id": "conv_<id>", "zero_data_retention": false}
  2600  in   {"type": "user_started_speaking"}
  3079  in   {"type": "input_text", "language": "fr", "text": "Bonjour,"}
  3314  in   {"type": "input_text", "language": "fr", "text": "je"}
  3471  in   {"type": "input_text", "language": "fr", "text": "trouve"}
  3955  in   {"type": "input_text", "language": "fr", "text": "que"}
  4433  in   {"type": "input_text", "language": "fr", "text": "l'inscription"}
  4599  in   {"type": "input_text", "language": "fr", "text": "était"}
  4831  in   {"type": "input_text", "language": "fr", "text": "un"}
  5558  in   {"type": "input_text", "language": "fr", "text": "peu"}
  6277  in   {"type": "input_text", "language": "fr", "text": "compliquée,"}
  6597  in   {"type": "input_text", "language": "fr", "text": "mais"}
  7076  in   {"type": "input_text", "language": "fr", "text": "l'équipe"}
  7235  in   {"type": "input_text", "language": "fr", "text": "support"}
  7797  in   {"type": "input_text", "language": "fr", "text": "était"}
  8256  in   {"type": "user_finished_speaking"}
  8257  in   {"type": "input_text", "language": "fr", "text": "super."}
  8414  in   {"type": "assistant_started_speaking"}
  8592  in   [288 audio_chunk frames, 5.76s of 24 kHz PCM, until t=14331] text: "Ah super, contente que le support t'ait bien aidé, c'est quoi qui était compliqué dans l'inscription exactement ?"
 14331  in   {"type": "assistant_finished_speaking"}
 14832  //   mic: speech queued 3.44s
 15628  in   {"type": "user_started_speaking"}
 15876  in   {"type": "input_text", "language": "fr", "text": "C'est"}
 16039  in   {"type": "input_text", "language": "fr", "text": "tout"}
 16349  in   {"type": "input_text", "language": "fr", "text": "pour"}
 16834  in   {"type": "input_text", "language": "fr", "text": "moi."}
 16915  in   {"type": "input_text", "language": "fr", "text": "Je"}
 17228  in   {"type": "input_text", "language": "fr", "text": "n'ai"}
 17395  in   {"type": "input_text", "language": "fr", "text": "rien"}
 17558  in   {"type": "input_text", "language": "fr", "text": "d'autre"}
 18028  in   {"type": "input_text", "language": "fr", "text": "à"}
 18597  in   {"type": "input_text", "language": "fr", "text": "ajouter."}
 19048  in   {"type": "user_finished_speaking"}
 19048  in   {"type": "input_text", "language": "fr", "text": "Merci."}
 19072  in   {"type": "tool_call", "tool_call_id": "tool_call_3bf2da57-d407-4e59-9231-4532024065f3", "tool_name": "finish", "parameters": {"reason": "Le participant n'a rien d'autre à ajouter."}}
 19072  out  {"type": "tool_call_output", "tool_call_id": "tool_call_3bf2da57-d407-4e59-9231-4532024065f3", "output": {"result": "ok"}}
 19091  in   {"type": "tool_call_output_processed", "tool_call_id": "tool_call_3bf2da57-d407-4e59-9231-4532024065f3", "tool": {"id": "tool_client_c060966d-a8aa-42e5-8e04-2769f0f9a411", "name": "finish"}, "tool_config": {"tool_call_output_timeout_ms": 10000, "require_speech…
 19168  in   {"type": "assistant_started_speaking"}
 19731  in   [176 audio_chunk frames, 3.52s of 24 kHz PCM, until t=23228] text: "okay... merci beaucoup...Merci, bonne journée !"
 23228  in   {"type": "assistant_finished_speaking"}
 23228  out  {"type": "update_tools_subset", "tools": []}
 24029  //   timeout waiting update ack
 24029  out  {"type": "say", "text": "Merci pour votre temps aujourd'hui, cet entretien est maintenant terminé. Au revoir !", "interruptible": false}
 24374  in   {"type": "assistant_started_speaking"}
 24475  in   [232 audio_chunk frames, 4.64s of 24 kHz PCM, until t=29088] text: "Merci pour votre temps aujourd'hui, cet entretien est maintenant terminé. Au revoir !"
 29088  in   {"type": "assistant_finished_speaking"}
 31088  //   timeout waiting stray tool_call
 31088  //   farewell audio_chunk text: "Merci pour votre temps aujourd'hui, cet entretien est maintenant terminé. Au revoir !"
 31088  //   expected:                  "Merci pour votre temps aujourd'hui, cet entretien est maintenant terminé. Au revoir !"
 32115  close {"code": 1000, "reason": ""}
```

## 3. Silence substitution and interruption

One English session (`gate`), with the microphone streaming silence throughout. Three times the
probe has the agent `say` a long sentence and, two seconds in, plays the participant's barge-in
"Wait, sorry, can I add one more thing about the pricing?":

| Case                                                                        | What the server did                                                                                                                                                              |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a. `say` interruptible, speech sent as is                                   | `interrupted_response` 720 ms after the speech starts, `text` = the words streamed so far; then `user_started_speaking`, word-by-word `input_text`, and a reply to the question. |
| b. `say` interruptible, speech replaced by zero PCM (the DO `silence` gate) | Nothing: no `user_started_speaking`, no `input_text`, the sentence played to the end, no reply.                                                                                  |
| c. `say` with `interruptible: false`, speech sent as is                     | The sentence played to the end. The barge-in was **dropped**: no `user_started_speaking`, no `input_text`, no reply after it.                                                    |

Case a shows how truthful `interrupted_response` is. The text is "Before we finish, let me
summarise what you told me today: ", exactly the joined `text` of the 2.72 s of audio streamed
before the cut. As the audio arrives in real time, that is what the participant heard, less what
sits in the client's playback buffer. Gemini's transcript, by contrast, runs about a second ahead
of playback.

Case b settles the `not_allowed` gate: the DO keeps sending `audio_chunk` frames, filled with
zeros, while the agent speaks. Case c shows that `interruptible: false` on `say` does the same job
on Phonic's side, for `say` only.

What the probe did not test: starving the socket. The docs say it closes with `4506` when nothing
arrives for `websocket_timeout_sec` (60 s by default, the value in Phonic's conversation records),
which is why the stream must not stop.

The probe's own notes in this trace mislabel which event ended each case (a waiter was set up
late); they are left out, and the events are accurate.

```text
   414  open {}
   415  out  {"type": "config", "model": "phonic-1.1", "system_prompt": "<interviewer prompt, as in the first trace>", "voice_id": "sabrina", "input_format": "pcm_16000", "output_format": "pcm_24000", "default_language": "en", "additional_languages": ["fr"], "multilingual_mode": "request", "tools": "<finish tool, as in the first trace>"}
  1278  in   {"type": "ready_to_start_conversation"}
  1278  out  {"type": "audio_chunk", "audio": "<base64 642 bytes>"}   // first mic chunk (all later mic chunks omitted from trace)
  1322  in   {"type": "conversation_created", "conversation_id": "conv_<id>", "zero_data_retention": false}
  2080  //   --- a: no gate, interruptible
  2080  out  {"type": "say", "text": "Before we finish, let me summarise what you told me today: the onboarding felt confusing, the support team was helpful, and pricing is something you would like to discuss further.", "interruptible": true}
  2307  in   {"type": "assistant_started_speaking"}
  2403  in   [96 audio_chunk frames, 1.92s of 24 kHz PCM, until t=4300] text: "Before we finish, let me summarise what "
  4307  //   barge-in speech sent as is
  4308  //   mic: speech queued 2.77s
  4320  in   [36 audio_chunk frames, 0.72s of 24 kHz PCM, until t=5023] text: "you told me today: "
  5026  in   {"type": "interrupted_response", "text": "Before we finish, let me summarise what you told me today: "}
  5026  in   {"type": "user_started_speaking"}
  5340  in   {"type": "input_text", "language": "en", "text": "Wait,"}
  5580  in   {"type": "input_text", "language": "en", "text": "sorry,"}
  5656  in   {"type": "input_text", "language": "en", "text": "can"}
  5819  in   {"type": "input_text", "language": "en", "text": "I"}
  6055  in   {"type": "input_text", "language": "en", "text": "add"}
  6306  in   {"type": "input_text", "language": "en", "text": "one"}
  6620  in   {"type": "input_text", "language": "en", "text": "more"}
  6782  in   {"type": "input_text", "language": "en", "text": "thing"}
  6853  in   {"type": "input_text", "language": "en", "text": "about"}
  7441  in   {"type": "input_text", "language": "en", "text": "the"}
  7892  in   {"type": "user_finished_speaking"}
  7893  in   {"type": "input_text", "language": "en", "text": "pricing?"}
  8314  in   {"type": "assistant_started_speaking"}
  8403  in   [149 audio_chunk frames, 2.98s of 24 kHz PCM, until t=11363] text: "Of course, go ahead, what would you like to add about the pricing?"
 11363  in   {"type": "assistant_finished_speaking"}
 17164  //   --- b: silence gate, interruptible
 17164  out  {"type": "say", "text": "Before we finish, let me summarise what you told me today: the onboarding felt confusing, the support team was helpful, and pricing is something you would like to discuss further.", "interruptible": true}
 17369  in   {"type": "assistant_started_speaking"}
 17622  in   [88 audio_chunk frames, 1.76s of 24 kHz PCM, until t=19364] text: "Before we finish, let me summarise what "
 19369  //   barge-in speech replaced by zero PCM (silence gate)
 19369  //   mic: speech queued 2.77s
 19384  in   [345 audio_chunk frames, 6.90s of 24 kHz PCM, until t=26262] text: "you told me today: the onboarding felt confusing, the support team was helpful, and pricing is something you would like to discuss further."
 26262  in   {"type": "assistant_finished_speaking"}
 32062  //   --- c: no gate, interruptible false
 32062  out  {"type": "say", "text": "Before we finish, let me summarise what you told me today: the onboarding felt confusing, the support team was helpful, and pricing is something you would like to discuss further.", "interruptible": false}
 32250  in   {"type": "assistant_started_speaking"}
 32342  in   [96 audio_chunk frames, 1.92s of 24 kHz PCM, until t=34242] text: "Before we finish, let me summarise what "
 34251  //   barge-in speech sent as is
 34251  //   mic: speech queued 2.77s
 34262  in   [349 audio_chunk frames, 6.98s of 24 kHz PCM, until t=41221] text: "you told me today: the onboarding felt confusing, the support team was helpful, and pricing is something you would like to discuss further."
 41221  in   {"type": "assistant_finished_speaking"}
 47021  out  {"type": "update_tools_subset", "tools": []}
 47522  out  {"type": "say", "text": "Thank you for your time today, this interview is now complete. Goodbye!", "interruptible": false}
 47721  in   {"type": "assistant_started_speaking"}
 47804  in   [176 audio_chunk frames, 3.52s of 24 kHz PCM, until t=51302] text: "Thank you for your time today, this interview is now complete. Goodbye!"
 51302  in   {"type": "assistant_finished_speaking"}
 51302  //   farewell audio_chunk text: "Thank you for your time today, this interview is now complete. Goodbye!"
 51303  out  {"type": "say", "text": "Before we finish, let me summarise what you told me today: the onboarding felt confusing, the support team was helpful, and pricing is something you would like to discuss further.", "interruptible": true}
 51499  in   {"type": "assistant_started_speaking"}
 51582  in   [71 audio_chunk frames, 1.42s of 24 kHz PCM, until t=52985] text: "Before we finish, let me "
 53000  //   --- reset while speaking
 53000  out  {"type": "reset", "config": "<the same config as at the start, without \"type\">"}
 53106  in   [128 audio_chunk frames, 2.56s of 24 kHz PCM, until t=55643] text: "summarise what you told me today: the onboarding felt confusing, "
 55643  in   {"type": "assistant_finished_speaking"}
 55643  //   after reset: assistant_finished_speaking
 56644  out  {"type": "generate_reply", "user_message": "In one short sentence: what did you summarise about onboarding a moment ago?"}
 56755  in   {"type": "input_text", "language": "en", "text": "In one short sentence: what did you summarise about onboarding a moment ago?"}
 57199  in   {"type": "assistant_started_speaking"}
 57524  in   [429 audio_chunk frames, 8.58s of 24 kHz PCM, until t=66081] text: "Hmm, I don't actually have anything from a moment ago, this is the start of our call, so there's no summary I can point back to, what would you like to chat about?"
 66081  in   {"type": "assistant_finished_speaking"}
 66081  //   memory check reply: "Hmm, I don't actually have anything from a moment ago, this is the start of our call, so there's no summary I can point back to, what would you like to chat about?"
 67114  close {"code": 1000, "reason": ""}
```

## 4. Cancelling a reply

- There is no cancel message for a speaking agent in VAD mode.
- **`reset`** sent 1.5 s into a long `say`: the audio went on for 2.6 s more and stopped
  mid-sentence, ended by `assistant_finished_speaking`, not `interrupted_response`. Asked what it
  had just summarised, the agent said "this is the start of our call". So `reset` wipes the
  conversation and is not a cancel. See the end of the `gate` trace above.
- **`unmute`** without `push_to_talk: true` in `config` does nothing. Push-to-talk was not tried,
  so whether `unmute` cuts the agent when push-to-talk is on is still open; it would change how the
  participant's turns work, which the interview does not want.
- **Waiting for `assistant_finished_speaking`, then `say`** gave a clean close in both farewells.
  For the `X2` hand-off that means: on `finish`, answer the call, wait for the agent to finish its
  current sentence, remove the tools, `say` the farewell with `interruptible: false`, wait for
  `assistant_finished_speaking`, close. Stop is closing the socket with 1000.

## 5. Operations

- **Voices.** `GET /v1/voices` returns 42 voices, each with
  `id`, `name`, `description`, `audio_url`, `gender`, `accent`, `style_tags` and a
  `language_proficiency` map from 1 to 4. Four rate French at 4: `alice`, `henri`, `jerome`
  (described as "Moderate French accent") and `kourtney`; 36 more rate it 3. The `model` query
  parameter changes nothing. The French interview used `alice`.
- **Usage.** No usage or duration event on the socket. `GET /v1/conversations` gives each call's
  `duration_ms`, `started_at`, `ended_at`, `ended_by` and settings, so a Run can read its billed
  time after the call.
- **Concurrency and residency.** The Starter cap of 10 simultaneous calls and Enterprise-only EU
  residency come from the issue; neither appears in the Phonic pages read, and the probe did not
  test them. Ten calls is plenty for the Lab, and limits how many interviews can run at once in
  production. Close codes `4004`, `4010` and `4429` are documented for capacity, concurrency and
  rate limits.

## Not covered

- `forbid_speech_after_tool_call`, `push_to_talk`, `tool_call_interrupted`, socket starvation,
  the concurrency cap, and `multilingual_mode` switching between French and English in one call.
- Each behavior was seen once or twice. These are wire facts, not rates.

## Reply recordings

The agent side of each run was saved as 24 kHz WAV for listening. The recordings are not
committed.
