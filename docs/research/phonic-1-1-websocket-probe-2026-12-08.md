# Phonic 1.1 WebSocket probe

Date: 2026-12-08 (UTC). Status: read-only research snapshot filed for
[#87](https://github.com/meaningfool/voiceflare/issues/87) under
[#89](https://github.com/meaningfool/voiceflare/issues/89). It records what Phonic's speech-to-speech
WebSocket did on that date when probed from Node and from `workerd`. It is not a specification and
will not be maintained; Phonic's API can change after this date.

## Scope and method

- **Endpoint:** `wss://api.phonic.ai/v1/sts/ws`, model `phonic-1.1`, Starter plan.
- **Baseline revision:** `main` at `f8ae708` (`f8ae708afa7ea0a8fc52f491048e6fb8a4274839`). The probe
  wrote no code into the repository: no change to `worker/`, `src/` or any M1 file.
- **Clients:** a Node 22 script using the `ws` package (an `Authorization: Bearer` header on the
  upgrade), and a Worker run by Miniflare 4 (`workerd` 1.20260730.1) that opens the socket with
  `fetch(url, { headers: { Upgrade: "websocket", Authorization: "Bearer …" } })`. Both went through
  an HTTPS proxy.
- **Audio in:** generated test speech only (Gemini TTS, French and English), resampled to 16 kHz
  PCM16 LE and sent as one `audio_chunk` every 20 ms (640 bytes), in real time. Between clips the
  client sent zero-filled frames, never nothing, as a Durable Object (DO) would when it substitutes
  silence for a muted microphone.
- **Calls:** 16 conversations, 349 s in total (5.8 min): about $0.41 at $0.07/min if billed by the
  second, at most $1.19 if each conversation is rounded up to a minute. Phonic exposes no usage
  endpoint to tell which.
- **Docs read:** the AsyncAPI file (`docs.phonic.ai/asyncapi.yaml`), the WebSocket guide, the
  WebSocket-tools guide, the voices reference, rate limits and retention pages, as of 2026-12-08.

Traces below are copied from the probe's logs. They are sanitized: base64 audio is replaced by
`<N bytes>`, conversation ids are cut to their first 8 characters, and no request header was
recorded. `t` is milliseconds since the socket opened.

## Verdicts

| Question                                             | Verdict                                                  | In one line                                                                                                                                                                                                                     |
| ---------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workerd` upgrade + agentless config                 | **Go**                                                   | `fetch` with `Upgrade` and `Authorization` returns 101 in `workerd`; the full config with an inline tool and no dashboard agent is accepted.                                                                                    |
| Verbatim `say`                                       | **Go, with two conditions**                              | Spoken word for word in French and English. Speech over a `say` with `interruptible: false` is discarded, and the model adds its own goodbye around a `finish` tool call unless the tool's speech flags forbid it.              |
| DO silence-substitution gating                       | **Go**                                                   | About 45 s of zero PCM, during and after assistant speech, produced no phantom turn. The frames must keep coming: a gap longer than `websocket_timeout_sec` closes the socket with 4506.                                        |
| `cut: true` truthfulness from `interrupted_response` | **Go, at the DO**                                        | `interrupted_response.text` equals the text of the audio chunks already streamed. Output is paced in real time, so it matches what reached the DO, not what the browser has played yet. A `reset` cut is not reported this way. |
| In-flight cancellation (X2 finish, Stop)             | **Partial**                                              | No `cancel` message exists. In VAD mode `reset` cuts about 3.6 s late and wipes memory. `unmute` cuts in 84 ms, but only in push-to-talk mode, set at the start. "Wait for `assistant_finished_speaking`, then `say`" is clean. |
| Operational limits                                   | **Go for development, no-go for participant data as is** | Data retention is indefinite on Starter (zero retention is Enterprise-only), no EU residency is documented, no usage event is sent on the socket, and concurrency limits were not reached.                                      |

## 1. `workerd` upgrade and the agentless config

The Worker's `fetch` returned status 101 with a `webSocket`, and the conversation started:

```text
255  fetch status 101, webSocket present
257  -> config (the config below, plus "stream_ahead_of_real_time": true)
511  <- {"type":"ready_to_start_conversation"}
539  <- {"type":"conversation_created","conversation_id":"conv_e57…","zero_data_retention":false}
1061 <- {"type":"assistant_started_speaking"}
2322 <- {"type":"assistant_finished_speaking"}
```

Without the header, the same `fetch` also returns 101, then
`{"type":"error","error":{"message":"Authentication data is missing"}}` and close
`4000 Authentication data is missing`. Authentication is checked after the upgrade, not before.

The config accepted by both clients. No agent, project or pre-created tool was needed:

```json
{
  "type": "config",
  "model": "phonic-1.1",
  "input_format": "pcm_16000",
  "output_format": "pcm_24000",
  "voice_id": "henri",
  "default_language": "fr",
  "additional_languages": ["en"],
  "multilingual_mode": "request",
  "system_prompt": "Tu es un intervieweur … Si le participant veut terminer, appelle l'outil finish.",
  "tools": [
    {
      "type": "custom_websocket",
      "tool_schema": {
        "type": "function",
        "function": {
          "name": "finish",
          "description": "Call this when the participant says they want to end the interview.",
          "parameters": {
            "type": "object",
            "properties": {
              "reason": { "type": "string", "description": "Why the interview ends" }
            },
            "required": ["reason"],
            "additionalProperties": false
          },
          "strict": true
        }
      },
      "execution_mode": "sync",
      "tool_call_output_timeout_ms": 10000
    }
  ],
  "welcome_message": "Bonjour et merci d'être là. Pour commencer, comment utilisez-vous votre agenda au quotidien ?"
}
```

- **Model name:** `phonic-1.1` exists. The conversation record returned by
  `GET /v1/conversations` shows both `"model": "phonic-1.1"` and `"phonic_model": "phonic-1.1"`.
- **`zero_data_retention: true` at the top level is rejected,** and the conversation never starts:

  ```json
  {
    "type": "error",
    "error": { "message": "Invalid parameters", "code": "user_message_validation_failed" },
    "param_errors": { "zero_data_retention": "Unrecognized key" }
  }
  ```

  followed by close `4204 Invalid parameters`. The documented form,
  `"data_retention_policy": {"zero_data_retention": true}`, is refused on Starter:

  ```json
  {
    "type": "error",
    "error": {
      "message": "Zero data retention and custom data retention policies are only available on the Enterprise plan. Contact us at support@phonic.ai to upgrade.",
      "code": "data_retention_not_allowed"
    }
  }
  ```

  followed by close `4318`. `conversation_created` carries a `zero_data_retention` boolean that the
  docs do not list.

- **The config is validated strictly:** an unknown key closes the socket.

## 2. Wire fields

### Client messages: validation is strict, and one bad message ends the call

Any client message that fails validation ends the whole conversation, with an `error` and close
`4204`. Phonic records it as `ended_by: "user_validation_failed"`. A first run of the main call was
lost this way. The validator's own error names every accepted client `type`, and there is no
`cancel`:

```json
{
  "type": "error",
  "error": { "message": "Invalid parameters", "code": "user_message_validation_failed" },
  "param_errors": {
    "type": "Invalid discriminator value. Expected 'config' | 'audio_chunk' | 'unmute' | 'mute' | 'add_system_message' | 'tool_call_output' | 'update_system_prompt' | 'update_tools_subset' | 'set_external_id' | 'set_twilio_call_sid' | 'transfer_to_phone_number_result' | 'open_downstream_websocket' | 'generate_reply' | 'say' | 'reset'"
  }
}
```

Unknown keys are not always rejected, though. `generate_reply` silently ignored an `instructions`
key, while `config` rejected `zero_data_retention`.

### `say`

- **The key is `text`.** `{"type":"say","input":"Bonjour."}` fails and ends the call:

  ```json
  {
    "type": "error",
    "error": { "message": "Invalid parameters", "code": "user_message_validation_failed" },
    "param_errors": { "text": "Invalid input: expected string, received undefined" }
  }
  ```

- **Verbatim:** every `say` was spoken word for word, in French and in English. The streamed text
  and Phonic's stored transcript match the request exactly, for example
  `"Merci beaucoup pour votre temps. Au revoir et bonne journée !"`. `interruptible` is optional.
- **`interruptible: false` holds, and speech over it is discarded.** A 2.1 s French clip was sent
  0.8 s into a 5.4 s uninterruptible `say`:

  ```text
  15566 -> {"type":"say","text":"Avant de continuer, je vous rappelle que cet entretien dure environ dix minutes et que vous pouvez arrêter à tout moment.","interruptible":false}
  15944 <- {"type":"assistant_started_speaking"}
  16745    mic: test speech starts (2.13 s)
  18883    mic: test speech ends
  21391 <- {"type":"assistant_finished_speaking"}
           (no user_started_speaking, no input_text, no reply in the next 16 s)
  ```

  Phonic's stored conversation has no user item for that speech either: it is dropped, not queued.
  In an earlier run the speech ran past the end of the `say`, and only the part after the end was
  transcribed.

### `generate_reply`

- `system_message` works and is followed:
  `{"type":"generate_reply","system_message":"Remercie le participant en une phrase courte, puis demande-lui à quel moment de la journée il consulte son agenda."}`
  produced "Merci beaucoup pour ça, et à quel moment de la journée tu consultes ton agenda en
  général ?".
- `user_message` works:
  `{"type":"generate_reply","user_message":"Comment est-ce que je m'appelle ? …"}` was answered.
- **`instructions` is ignored, not rejected.** `{"type":"generate_reply","instructions":"Dis bonjour."}`
  raised no error, and the reply did not follow it ("Merci d'avoir pris le …").
- **`interruptible: false` is accepted** (no error), but whether it takes effect was not tested.

### `update_tools_subset`

- `{"type":"update_tools_subset","tools":[]}` is accepted with **no acknowledgement event**.
- It disables tools: the same goodbye clip that triggered `finish` before the update triggered no
  `tool_call` after it. The model said goodbye in its own words instead.

### Server events

All event names seen on the wire, with the docs' discrepancies resolved:

| Event                                                        | Fields seen                                   | Notes                                                                                                                              |
| ------------------------------------------------------------ | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `ready_to_start_conversation`                                | `type`                                        | About 300–800 ms after `config`.                                                                                                   |
| `conversation_created`                                       | `conversation_id`, `zero_data_retention`      | `zero_data_retention` is not in the docs.                                                                                          |
| `audio_chunk`                                                | `audio`, `text`                               | The type is `audio_chunk`, not `audio_chunk_response`; the transcript key is **`text`**. A `timings` field never appeared.         |
| `user_started_speaking` / `user_finished_speaking`           | `type`                                        | `user_finished_speaking`, not `user_stopped_speaking`.                                                                             |
| `input_text`                                                 | `language`, `text`                            | **One event per word**, streamed while the user speaks. The last word arrives in the same millisecond as `user_finished_speaking`. |
| `input_cancelled`                                            | `type`                                        | Seen in push-to-talk after a `mute` with no speech.                                                                                |
| `assistant_started_speaking` / `assistant_finished_speaking` | `type`                                        | Start comes with the first voiced chunk. Also sent for `say` and for a turn cut by `reset`.                                        |
| `interrupted_response`                                       | `text`                                        | Replaces `assistant_finished_speaking` for a turn cut by the user. See section 4.                                                  |
| `tool_call`                                                  | `tool_call_id`, `tool_name`, `parameters`     | As documented.                                                                                                                     |
| `tool_call_output_processed`                                 | as documented, plus `tool_config`             | Also sent when the client never answers: `timed_out: true`, `output: null`.                                                        |
| `tool_call_interrupted`                                      | not seen                                      | Not sent for a tool-output timeout (above). Not reproduced otherwise.                                                              |
| `error`                                                      | `error.message`, `error.code`, `param_errors` | Always followed by a close on a validation error.                                                                                  |

`input_text` per word, with its language tag:

```text
6596  <- {"type":"user_started_speaking"}
7085  <- {"type":"input_text","language":"fr","text":"Bonjour,"}
7312  <- {"type":"input_text","language":"fr","text":"je"}
…
10166 <- {"type":"user_finished_speaking"}
10167 <- {"type":"input_text","language":"fr","text":"l'entretien."}
10465 <- {"type":"assistant_started_speaking"}
```

`audio_chunk` carries its text a word at a time, on the chunk where the word starts; the other
chunks have `"text": ""`:

```json
{"t":1311,"dir":"in","msg":{"type":"audio_chunk","text":"Bonjour ","audio":"<960 bytes>"}}
{"t":1468,"dir":"in","msg":{"type":"audio_chunk","text":"et ","audio":"<960 bytes>"}}
```

A complete `tool_call_output_processed` for the inline tool (ids are Phonic's, per call):

```json
{
  "type": "tool_call_output_processed",
  "tool_call_id": "tool_call_313c9beb-72a5-477b-9013-c4daaf08fdc3",
  "tool": { "id": "tool_client_5c620917-cdca-4157-ab87-0f76cadfdfa7", "name": "finish" },
  "tool_config": {
    "tool_call_output_timeout_ms": 10000,
    "require_speech_before_tool_call": true,
    "wait_for_speech_before_tool_call": false,
    "forbid_speech_after_tool_call": false,
    "forbid_tool_call_after_speech": false,
    "allow_tool_chaining": true,
    "wait_for_response": false,
    "uninterruptible": false,
    "can_run_during_user_speech": false
  },
  "endpoint_method": null,
  "endpoint_url": null,
  "endpoint_timeout_ms": null,
  "endpoint_called_at": null,
  "query_params": null,
  "request_body": null,
  "response_body": null,
  "parameters": { "reason": "Participant said the interview is over and wants to end." },
  "output": {
    "ok": true,
    "instruction": "Do not say anything more; the runtime will say goodbye."
  },
  "response_status_code": null,
  "duration_ms": 320,
  "timed_out": false,
  "error_message": null,
  "conversation_item_role": "assistant"
}
```

### Output audio: a continuous, real-time stream

- **Phonic streams output all the time, silence included.** From `conversation_created` to close,
  one 960-byte `audio_chunk` (20 ms at 24 kHz) arrives every 20 ms, zero-filled when nobody
  speaks. In the main call, 5,626 chunks (112.5 s of audio) arrived over 112.9 s; 3,489 were
  silent. Turns must be delimited by `assistant_started_speaking` and
  `assistant_finished_speaking` / `interrupted_response`, not by the arrival of audio.
- **Default pacing is real time.** For every turn the audio duration equals the wall-clock time
  between the start and end events within 1 %: for example 4,320 ms of audio in 4,313 ms.
- **`stream_ahead_of_real_time: true` bursts.** In the `workerd` call, 3,820 ms of audio arrived
  in 1,234 ms (about 3×). The first chunk was 1,280 bytes.

### Languages (`multilingual_mode: "request"`)

- French by default. On "Sorry, could we continue in English, please?" the assistant switched to
  English ("Sure thing, so at what point during the day do you usually check your calendar?").
- **`input_text.language` lags by one utterance.** The English request was tagged `fr` word by word;
  the next English answer was tagged `en`, and the following French goodbye was still tagged `en`.
  Treat the tag as the conversation language, not the language of each utterance.

## 3. Gating with continuous silent PCM

- **No phantom turns.** In the control call, a 15.6 s interruptible `say`, then 15 s with
  nobody speaking, then further assistant turns, all with only zero-filled 640-byte frames on the
  microphone: no `user_started_speaking` and no `input_cancelled` except during the real test
  speech. The same held in every other call.
- **The socket stays healthy only while frames keep coming.** With `websocket_timeout_sec: 5`, the
  microphone loop was paused:

  ```text
  65252    mic PAUSED (no audio_chunk frames)
  70293    close 4506 WebSocket input/output timed out
  ```

  The default is 60 s. A DO that gates by substituting silence must keep sending frames whenever
  the browser's stream stalls; substituting zeros is safe.

## 4. Interruption, cancellation and closing

### `interrupted_response` (a user cut in VAD mode)

```text
37392 -> {"type":"say","text":"Thank you. Now, could you tell me in detail how you organise a typical week, …","interruptible":true}
37729 <- {"type":"assistant_started_speaking"}
40230    mic: French test speech starts
41190 <- {"type":"interrupted_response","text":"Thank you. Now, could you tell me in detail how you organise "}
41190 <- {"type":"user_started_speaking"}
```

- The cut came 960 ms after the speech started (`min_words_to_interrupt` defaults to 1, so Phonic
  waits for a word).
- The turn's audio streamed before the cut was 3,440 ms, and `text` is exactly the concatenated
  `text` of those chunks. Since output is paced in real time, this is what had reached the client;
  a browser playing behind a jitter buffer will have played a little less. With
  `stream_ahead_of_real_time: true` the text would run ahead of playback (not tested with a cut).
- `interrupted_response` comes instead of `assistant_finished_speaking`, in the same millisecond as
  `user_started_speaking`.

### `reset`

```text
44791 -> {"type":"say","text":"Voici une phrase assez longue que je vais prononcer pour tester l'interruption par une réinitialisation de la session, afin de voir si l'audio s'arrête immédiatement ou non.","interruptible":true}
45089 <- {"type":"assistant_started_speaking"}
46589 -> {"type":"reset","config":{"model":"phonic-1.1", … the config without "type" …}}
50190 <- {"type":"assistant_finished_speaking"}
          streamed text: "Voici une phrase assez longue que je vais prononcer pour tester l'interruption par une réinitialisation de la session, "
52590 -> {"type":"generate_reply","user_message":"Comment est-ce que je m'appelle ? Réponds juste avec le prénom, ou dis que tu ne sais pas."}
52954 <- {"type":"assistant_started_speaking"}   text: "Je ne sais pas."
```

- `reset` cut the speech **3.6 s after it was sent**, mid-sentence, and reported it as
  `assistant_finished_speaking`, not `interrupted_response`. There is no reset acknowledgement.
- `reset` **wipes the conversation memory**: the participant's name, given earlier, was gone.
- `reset` is accepted without the `type` key inside `config`, and it can change the tools and
  their flags.

### Push-to-talk (`push_to_talk: true`, set in the first `config`)

```text
2620   mic: speech without unmute (4.05 s)          -> no event at all
9670  -> {"type":"unmute"}
9726  <- {"type":"user_started_speaking"}
14140 -> {"type":"mute"}
14761 <- {"type":"user_finished_speaking"}
15142 <- {"type":"assistant_started_speaking"}
16343 -> {"type":"unmute"}
16427 <- {"type":"interrupted_response","text":"Super, c'est noté, "}
16428 <- {"type":"user_started_speaking"}
20344 -> {"type":"mute"}
21386 <- {"type":"user_finished_speaking"}
21392 <- {"type":"input_cancelled"}
21707 <- {"type":"assistant_started_speaking"}   text: "et qu'est-ce qui vous plaît le plus dans l'application pour ce rituel du matin ?"
```

- `unmute` while the assistant speaks **cuts it in 84 ms**, with a truthful `interrupted_response`.
- The `mute` that follows, with no speech in between, gives `input_cancelled`, and then the
  assistant **resumes its cut reply**. `unmute` alone is a pause, not a cancel.
- In VAD mode (`push_to_talk` false), `mute` and `unmute` are accepted and do nothing visible.

### The `finish` hand-off (X2) and the farewell

With the default tool flags, the model speaks around the tool call, so a runtime farewell makes
two goodbyes:

```text
99321 <- {"type":"user_finished_speaking"}   ("Merci beaucoup. C'est tout pour moi. On peut terminer.")
99383 <- {"type":"tool_call","tool_call_id":"tool_call_313c…","tool_name":"finish","parameters":{"reason":"Participant said the interview is over and wants to end."}}
99459 <- {"type":"assistant_started_speaking"}   text: "alright... thanks a lot...Merci Camille, c'était super utile, bonne journée !"
99682 -> {"type":"tool_call_output", … "output":{"ok":true,"instruction":"Do not say anything more; …"}}
104487 <- {"type":"assistant_finished_speaking"}
106488 -> {"type":"update_tools_subset","tools":[]}
107989 -> {"type":"say","text":"Merci beaucoup pour votre temps. Au revoir et bonne journée !","interruptible":false}
```

The speech started before the tool output was sent, so instructions in the output cannot stop it.

With `require_speech_before_tool_call: false` and `forbid_speech_after_tool_call: true` on the tool,
the hand-off is clean:

```text
57703 <- {"type":"user_finished_speaking"}
57720 <- {"type":"tool_call","tool_call_id":"tool_call_80ca…","tool_name":"finish","parameters":{"reason":"Le participant a terminé l'entretien."}}
58020 -> {"type":"tool_call_output","tool_call_id":"tool_call_80ca…","output":{"ok":true}}
58052 <- {"type":"tool_call_output_processed", …}
          (no assistant speech for 5 s)
63022 -> {"type":"say","text":"Merci beaucoup pour votre temps. Au revoir !","interruptible":false}
63178 <- {"type":"assistant_started_speaking"}
65252 <- {"type":"assistant_finished_speaking"}
```

But if the client does not answer in time, those flags do not hold. With a 1,000 ms timeout and no
answer, Phonic sent `tool_call_output_processed` with `"timed_out": true, "output": null` exactly
1,000 ms after `tool_call` (no `tool_call_interrupted`), and the assistant then said goodbye in its
own words.

### Conclusions for X2 and Stop

- **X2 finish hand-off: go**, with the quiet tool flags above, a prompt `tool_call_output`, then a
  verbatim `say` (`interruptible: false`) and a close after its `assistant_finished_speaking`.
  Sending `update_tools_subset` with `tools: []` before the farewell is optional but clean.
- **Stop:** there is no message that stops speech at once in VAD mode. `reset` is late (3.6 s) and
  destroys memory; `unmute` needs push-to-talk from the start, which hands turn-taking to the
  client. Stop should close the socket (close 1000 was immediate in every call) and silence the
  browser's playback itself.
- **"Wait for `assistant_finished_speaking`, then `say`"** worked every time it was used, with no
  overlap and no reply from the model.

## 5. Operational constraints

- **Voices (`GET /v1/voices`).** 42 voices; each entry has `id`, `name`, `description`, `gender`,
  `accent`, `language_proficiency` (a 1–4 score per language) and `style_tags`, more fields than
  the docs list. Native French (`fr: 4`): `henri`, `jerome` ("Moderate French accent"), `kourtney`
  and `alice` (described as French Canadian). Most other voices score `fr: 3`. `henri` was used
  for every call.
- **No usage or duration event on the socket.** No call emitted one. Duration is available
  afterwards from `GET /v1/conversations` (`duration_ms`, `started_at`, `ended_at`, `ended_by`).
  That endpoint also returns the full transcript, a generated summary, per-turn latencies and an
  audio URL. `/v1/usage` does not exist (404).
- **Retention.** On Starter, transcripts and audio recordings are kept indefinitely
  (`"delete_after_hours": null`), and Phonic generates a summary of each conversation. Zero or
  custom retention is Enterprise-only (section 1). For real interviews this is the main blocker.
- **EU residency.** Not documented anywhere in Phonic's docs; the issue's "Enterprise only" could
  not be confirmed. Phonic's stored audio URLs point to Cloudflare R2.
- **Concurrency.** The probe never ran two calls at once. The docs give no number; they list close
  code `4010` (concurrency limit reached) and `4004` (insufficient capacity), and 500 requests per
  second shared by `/sts/ws`. The Starter cap of 10 concurrent calls comes from the issue, not
  from the docs. In practice, 10 live interviews per key, and one key is shared by everything that
  uses it: during this probe another client made 11 conversations on the same key.
- **Close codes seen:** `1000` (client close), `4000` (no auth), `4204` (validation failed),
  `4318` (retention policy not allowed), `4506` (input timeout).
- **Latency** (from `user_finished_speaking` to `assistant_started_speaking`): 100–300 ms for
  most turns; 2.0 s for the language-switch turn. Phonic's own `analysis.latencies_ms` for the main
  call is in the same range.
