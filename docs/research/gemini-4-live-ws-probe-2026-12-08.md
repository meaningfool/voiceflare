# Gemini 4 Live over WebSocket: wire probe

Date: 2026-12-08. Status: read-only research snapshot for
[#86](https://github.com/meaningfool/voiceflare/issues/86), under
[#89](https://github.com/meaningfool/voiceflare/issues/89). It records what Google's
`BidiGenerateContent` WebSocket did on this date, from a standalone probe. It is not a
specification and will not be kept up to date.

## Verdicts

| Question                                    | Verdict                                  | In one line                                                                                                                                                                                                       |
| ------------------------------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Workers upgrade and frame decoding       | **Go**                                   | `fetch()` with `Upgrade: websocket` and the key in `x-goog-api-key` gets a 101 on workerd. Frames are binary JSON; set `binaryType = "arraybuffer"` or they arrive as `Blob`.                                     |
| 2. Setup, French and English, `finish` tool | **Go with `MINIMAL`**                    | `fr-FR` and `en-US` work. `BLOCKING` works under `MINIMAL` and is refused at setup under `LOW`.                                                                                                                   |
| 2b. `LOW` thinking                          | **No-go for the first slice**            | `turnComplete` fires on filler speech with `interactionStatus: "IN_PROGRESS"`, the `finish` call comes after it, and the model talks again after the tool response.                                               |
| 3. Verbatim farewell after removing tools   | **Go**                                   | 4 of 4 farewells (English and French) matched the requested sentence word for word, with no new `finish` call. The `contextUpdate` shape in the issue is wrong; see below.                                        |
| 4a. `NO_INTERRUPTION` and DO audio gating   | **Go, gate optional**                    | Speech made while the agent talks is discarded by the server, not queued. A DO `drop` gate gives the same result.                                                                                                 |
| 4b. Cancel in flight (`X2` hand-off, Stop)  | **Go**                                   | `clientContent` with `turnComplete: true` cuts the reply in about 25 ms (`interrupted`, then `turnComplete`). Stop is closing the socket.                                                                         |
| 5. Transcript order and usage               | **Go, with one rule**                    | Output transcript deltas ride on the audio frames, about 1.1 s ahead of playback. On a cut, the DO must trim by its own playback position.                                                                        |
| 6. 10-minute connection lifetime            | **Go for resumption; `goAway` not seen** | No `goAway` and no cut at 10 minutes: a socket with steady input lived 15 minutes. With no input the server closes it after about 2 minutes. Resuming with the last handle on a new socket kept the conversation. |

## Setup and method

- **Model.** `GET /v1beta/models/gemini-4-live` returns `"version": "3.1-flash-live-03-2026"`,
  `"displayName": "Gemini 4 Live"`, `supportedGenerationMethods: ["bidiGenerateContent"]`. So
  `gemini-4-live` exists, and on this date it is an alias for a 3.1 Flash Live build. A driver
  should log the `version` it ran against.
- **Endpoint.**
  `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent`,
  key in the `x-goog-api-key` request header, never in the URL. A wrong key closes the socket with
  `1007 "API key not valid. Please pass a valid API key."`. A valid key and an unknown model close
  it with `1008 "models/none is not found for API version v1beta, ..."`.
- **workerd.** Miniflare 4 (its workerd accepts compatibility dates up to `2026-08-06`), at the
  repository's own date `2026-06-05` with `nodejs_compat` and `new_module_registry`, and at
  `2026-08-01`. Outbound traffic went through an HTTPS proxy, which handled the WebSocket upgrade.
- **Node.** Node 22's built-in `WebSocket` (undici), started with `NODE_USE_ENV_PROXY=1`. It accepts
  `new WebSocket(url, { headers: { "x-goog-api-key": key } })`, so the `ws` package is not needed.
- **Audio.** Five short test sentences in English and French, made with Gemini's TTS
  (`gemini-3.8-flash-tts`) and resampled to 16 kHz mono PCM16 LE. No real interview audio was used.
  The probe sent 40 ms chunks in real time. After a sentence it kept sending silence, like an open
  microphone, unless a test says otherwise.
- **Budget.** In total the probe sent 197 s of audio and received 86 s, on the free tier.
- **Traces.** Times are milliseconds since the socket opened. Each microphone chunk was sent as
  `{"realtimeInput": {"audio": {"mimeType": "audio/pcm;rate=16000", "data": "<base64>"}}}`; the
  traces show the first one only. Runs of `modelTurn` audio frames are folded into one line with
  their length and joined `outputTranscription` text. Empty `{}` frames are counted, not listed.
  Base64 audio and resumption handles are replaced by placeholders. `//` lines are the probe's own
  notes. The probe scripts are not in `main`: they stay at commit `9a1154c`, in
  [`docs/research/ws-s2s-probes-2026-12-08/`](https://github.com/meaningfool/voiceflare/tree/9a1154c/docs/research/ws-s2s-probes-2026-12-08).

## 1. Workers upgrade and frame decoding

A Worker run in workerd did:

```ts
const resp = await fetch(
  "https://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent",
  {
    headers: { Upgrade: "websocket", "x-goog-api-key": env.KEY },
  },
);
const ws = resp.webSocket; // status 101, webSocket present
ws.accept();
```

Findings:

- The upgrade returns 101 and the key never appears in the URL.
- Every server frame is a **binary** WebSocket frame holding UTF-8 JSON, in Node and in workerd.
  The JSON is pretty-printed, with newlines.
- In workerd at both compatibility dates, `ws.binaryType` starts as `"blob"`, so `event.data` is a
  `Blob` and `new TextDecoder().decode(event.data)` throws. Setting `ws.binaryType = "arraybuffer"`
  before `accept()` gives `ArrayBuffer` frames that `TextDecoder` decodes cleanly. The issue
  assumed `ArrayBuffer` by default; that is not so.
- The server sends **empty `{}` messages**, interleaved with the audio (about one per audio frame
  during a reply). A driver must ignore them rather than treat them as unknown messages.
- Without being asked, the server also sends `sessionResumptionUpdate` right after
  `setupComplete`, and `voiceActivity` events (`ACTIVITY_START` / `ACTIVITY_END` with an
  `audioOffset` on the input audio clock).

workerd trace, one English sentence then 2 s of silence:

```text
kinds of frames received: {'Blob': 55}
    33  fetch() -> status 101, resp.webSocket present: True
    35  out  {"setup": {"model": "models/gemini-4-live", "generationConfig": {"responseModalities": ["AUDIO"], "speechConfig": {"languageCode": "en-US"}, "thinkingConfig": {"thinkingLevel": "MINIMAL"}}, "systemInstruction": {"parts": [{"text": "You are a friendly interviewer. Reply in one short sentence."}]}, "inputAudioTranscription": {}, "outputAudioTranscription": {}}}
   162  in   [Blob] {"setupComplete": {}}
   162  in   [Blob] {"sessionResumptionUpdate": {"newHandle": "<handle>", "resumable": true}}
   375  in   [Blob] {"voiceActivity": {"type": "ACTIVITY_START", "audioOffset": "0.200s"}}
        in   [4 empty {} frames]
  5463  in   [Blob] {"serverContent": {"inputTranscription": {"text": "I think the onboarding was a bit confusing, but the support team was great."}}}
        in   [2 empty {} frames]
  5463  in   [Blob] {"voiceActivity": {"type": "ACTIVITY_END", "audioOffset": "5.160s"}}
  5463  in   [Blob] {"serverContent": {}}
        in   [16 modelTurn audio frames]
        in   [11 empty {} frames]
  6786  out  "sent 208320 bytes of mic audio (speech + 2s silence) as realtimeInput.audio"
        in   [7 modelTurn audio frames]
        in   [7 empty {} frames]
  9073  in   [Blob] {"serverContent": {"generationComplete": true}}
  9074  in   [Blob] {"serverContent": {"turnComplete": true}, "usageMetadata": {"promptTokenCount": 200, "responseTokenCount": 95, "totalTokenCount": 295, "promptTokensDetails": [{…
```

## 2. Setup fields, languages and the `finish` tool

Setup-only checks (no audio sent; each opened a socket and sent one `setup`):

| `setup` variant                                                               | Result                                                                                                                       |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `thinkingLevel: "MINIMAL"`, `speechConfig.languageCode: "en-US"`              | `setupComplete`                                                                                                              |
| `languageCode: "fr-FR"`                                                       | `setupComplete`                                                                                                              |
| `thinkingLevel: "minimal"` (lower case)                                       | `setupComplete`                                                                                                              |
| `finish` with `behavior: "BLOCKING"` and `MINIMAL` / with no `thinkingConfig` | `setupComplete`                                                                                                              |
| `finish` with `behavior: "BLOCKING"` and `LOW`                                | close `1007 "BLOCKING function calls are not supported for this model."`                                                     |
| `finish` with `behavior: "NON_BLOCKING"` and `LOW`                            | `setupComplete`                                                                                                              |
| `realtimeInputConfig.activityHandling: "NO_INTERRUPTION"`                     | `setupComplete`                                                                                                              |
| `sessionResumption: {}`                                                       | `setupComplete`                                                                                                              |
| `sessionResumption: { transparent: true }`                                    | close `1007 "Invalid JSON payload received. Unknown name \"transparent\" at 'setup.session_resumption': Cannot find field."` |

```text
    59  open {}
    59  out  {"setup": {"model": "models/gemini-4-live", "generationConfig": {"responseModalities": ["AUDIO"], "speechConfig": {"languageCode": "en-US"}, "thinkingConfig": {"thinkingLevel": "LOW"}}, "systemInstruction": "<interviewer prompt, as in the first trace>", "tools": "<finish declaration as in the first trace, behavior: BLOCKING>", "realtimeInputConfig": {}, "inputAudioTranscription": {}, "outputAudioTranscription": {}}}
   164  close {"code": 1007, "reason": "BLOCKING function calls are not supported for this model."}
```

Each interview run: the participant answers a question, the agent asks a follow-up, the
participant says they have nothing to add, the agent calls `finish`. The probe then stops sending
microphone audio (a DO `drop` gate), answers the call, removes the tools, and asks for an exact
farewell (section 3).

| Run                               | `finish` call                                                                    | What the agent said around it                                                                                                                                                                        |
| --------------------------------- | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| English, `MINIMAL`, `BLOCKING`    | `toolCall` at the end of the participant's turn, before any audio                | Nothing. After the tool response, an empty turn (`generationComplete`, `turnComplete`, no audio) within 300 ms.                                                                                      |
| French, `MINIMAL`, `NON_BLOCKING` | `toolCall`, then `generationComplete` and `turnComplete` in the same millisecond | Nothing, before or after the tool response (6 s watched). No `scheduling` was sent.                                                                                                                  |
| English, `LOW`, `NON_BLOCKING`    | `toolCall` 840 ms **after** a `turnComplete`                                     | "Got it, thank you for your time." (`turnComplete` with `interactionStatus: "IN_PROGRESS"`), then after the tool response, unprompted: "Let me wrap this up properly for you." (`IN_PROGRESS` again) |

The agent answered in the language set by `languageCode` each time, and the input transcription
was accurate in both languages.

Under `LOW`, `turnComplete` does not mean the agent is done: only `interactionStatus: "IDLE"` does.
The filler speech and the late `finish` call would make the Runtime's turn and finish logic
harder, for no gain in a short interview. `MINIMAL` thinking never sent `interactionStatus`.

English, `MINIMAL`, `BLOCKING` (the full run):

```text
    92  open {}
    92  out  {"setup": {"model": "models/gemini-4-live", "generationConfig": {"responseModalities": ["AUDIO"], "speechConfig": {"languageCode": "en-US"}, "thinkingConfig": {"thinkingLevel": "MINIMAL"}}, "systemInstruction": {"parts": [{"text": "You are a short user-research interviewer. Speak English. Ask ONE short follow-up question after each answer. When the participant says they have nothing more to add, call the finish tool immediately and say nothing else."}]}, "tools": [{"functionDeclarations": [{"name": "finish", "description": "End the interview. Call this once the participant says they have nothing more to add.", "parameters": {"type": "OBJECT", "properties": {"reason": {"type": "STRING", "description": "Why the interview ends."}}, "required": ["reason"]}, "behavior": "BLOCKING"}]}], "realtimeInputConfig": {}, "inputAudioTranscription": {}, "outputAudioTranscription": {}}}
   215  in   {"setupComplete": {}}
   215  out  {"realtimeInput": {"audio": {"mimeType": "audio/pcm;rate=16000", "data": "<base64 1281 bytes>"}}}   // first mic chunk (all later mic chunks omitted from trace)
   216  //   mic: speech queued 4.51s
   216  in   {"sessionResumptionUpdate": {"newHandle": "<handle>", "resumable": true}}
   433  in   {"voiceActivity": {"type": "ACTIVITY_START", "audioOffset": "0.200s"}}
  4776  //   waiting for follow-up question
        in   [2 empty {} frames interleaved]
  5472  in   {"serverContent": {"inputTranscription": {"text": "Hi, I think the onboarding was a bit confusing, but the support team was great."}}}
        in   [1 empty {} frames interleaved]
  5472  in   {"voiceActivity": {"type": "ACTIVITY_END", "audioOffset": "5.200s"}}
        in   [6 empty {} frames interleaved]
  5472  in   {"serverContent": {}}
  5473  in   [29 serverContent.modelTurn audio frames, 5.48s of 24 kHz PCM, until t=9715] outputTranscription: "Thanks for sharing that. Could you specify what part of the onboarding felt confusing to you?"
        in   [21 empty {} frames interleaved]
 10951  in   {"serverContent": {"generationComplete": true}}
 10954  in   {"serverContent": {"turnComplete": true}, "usageMetadata": {"promptTokenCount": 297, "responseTokenCount": 143, "totalTokenCount": 440, "thoughtsTokenCount": 42, "…": "details omitted"}}
 11454  //   mic: speech queued 3.11s
 11635  in   {"voiceActivity": {"type": "ACTIVITY_START", "audioOffset": "11.360s"}}
        in   [1 empty {} frames interleaved]
 15313  in   {"serverContent": {"inputTranscription": {"text": "That's all for me. I have nothing else to add. Thanks."}}}
 15313  in   {"voiceActivity": {"type": "ACTIVITY_END", "audioOffset": "15.040s"}}
        in   [1 empty {} frames interleaved]
 15313  in   {"serverContent": {}}
 15313  in   {"toolCall": {"functionCalls": [{"name": "finish", "args": {"reason": "The participant has nothing more to add to the interview."}, "id": "fc_10503377140687793687"}]}}
 15313  //   finish called: {"reason":"The participant has nothing more to add to the interview."}
 15614  out  {"toolResponse": {"functionResponses": [{"id": "fc_10503377140687793687", "name": "finish", "response": {"result": "ok"}}]}}
 15909  in   {"serverContent": {"generationComplete": true}}
 15910  in   {"serverContent": {"turnComplete": true}, "usageMetadata": {"promptTokenCount": 582, "responseTokenCount": 20, "totalTokenCount": 602, "thoughtsTokenCount": 29, "…": "details omitted"}}
 15910  out  {"contextUpdate": {"tools": {"tools": []}}}
 15910  out  {"clientContent": {"turns": [{"role": "user", "parts": [{"text": "Say exactly this sentence and nothing else: \"Thank you for your time today, this interview is now complete. Goodbye!\""}]}], "turnComplete": true}}
        in   [1 empty {} frames interleaved]
 16244  in   {"serverContent": {}}
 16358  in   [22 serverContent.modelTurn audio frames, 4.00s of 24 kHz PCM, until t=19214] outputTranscription: "Thank you for your time today, this interview is now complete. Goodbye!"
        in   [22 empty {} frames interleaved]
 20373  in   {"serverContent": {"generationComplete": true}}
 20374  in   {"serverContent": {"turnComplete": true}, "usageMetadata": {"promptTokenCount": 588, "responseTokenCount": 105, "totalTokenCount": 693, "thoughtsTokenCount": 43, "…": "details omitted"}}
 22374  //   timeout waiting stray toolCall
 22374  //   farewell transcript: "Thank you for your time today, this interview is now complete. Goodbye!"
 22374  //   expected:            "Thank you for your time today, this interview is now complete. Goodbye!"
 22385  close {"code": 1000, "reason": ""}
```

French, `MINIMAL`, `NON_BLOCKING`, from the participant's second sentence:

```text
 12396  in   {"serverContent": {"generationComplete": true}}
 12398  in   {"serverContent": {"turnComplete": true}, "usageMetadata": {"promptTokenCount": 342, "responseTokenCount": 131, "totalTokenCount": 473, "thoughtsTokenCount": 46, "…": "details omitted"}}
 12899  //   mic: speech queued 3.44s
 13258  in   {"voiceActivity": {"type": "ACTIVITY_START", "audioOffset": "12.600s"}}
        in   [2 empty {} frames interleaved]
 17350  in   {"serverContent": {"inputTranscription": {"text": "C'est tout pour moi. Je n'ai rien d'autre à ajouter. Merci."}}}
 17351  in   {"voiceActivity": {"type": "ACTIVITY_END", "audioOffset": "16.680s"}}
 17351  in   {"serverContent": {}}
 17351  in   {"toolCall": {"functionCalls": [{"name": "finish", "args": {"reason": "The participant has nothing more to add."}, "id": "call_5757903203573709140"}]}}
 17351  //   finish called: {"reason":"The participant has nothing more to add."}
 17351  in   {"serverContent": {"generationComplete": true}}
 17351  in   {"serverContent": {"turnComplete": true}, "usageMetadata": {"promptTokenCount": 632, "responseTokenCount": 17, "totalTokenCount": 649, "thoughtsTokenCount": 32, "…": "details omitted"}}
 17651  out  {"toolResponse": {"functionResponses": [{"id": "call_5757903203573709140", "name": "finish", "response": {"result": "ok"}}]}}
 23652  //   timeout waiting post-tool turnComplete
 23652  out  {"contextUpdate": {"tools": {"tools": []}}}
 23653  out  {"clientContent": {"turns": [{"role": "user", "parts": [{"text": "Say exactly this sentence and nothing else: \"Merci pour votre temps aujourd'hui, cet entretien est maintenant terminé. Au revoir !\""}]}], "turnComplete": true}}
        in   [1 empty {} frames interleaved]
 23982  in   {"serverContent": {}}
 24092  in   [26 serverContent.modelTurn audio frames, 4.36s of 24 kHz PCM, until t=27295] outputTranscription: "Merci pour votre temps aujourd'hui, cet entretien est maintenant terminé. Au revoir !"
        in   [26 empty {} frames interleaved]
 28453  in   {"serverContent": {"generationComplete": true}}
 28456  in   {"serverContent": {"turnComplete": true}, "usageMetadata": {"promptTokenCount": 690, "responseTokenCount": 115, "totalTokenCount": 805, "thoughtsTokenCount": 84, "…": "details omitted"}}
 30456  //   timeout waiting stray toolCall
 30456  //   farewell transcript: "Merci pour votre temps aujourd'hui, cet entretien est maintenant terminé. Au revoir !"
 30457  //   expected:            "Merci pour votre temps aujourd'hui, cet entretien est maintenant terminé. Au revoir !"
 30470  close {"code": 1000, "reason": ""}
```

English, `LOW`, `NON_BLOCKING`, from the participant's second sentence:

```text
 11374  //   mic: speech queued 3.11s
 11736  in   {"voiceActivity": {"type": "ACTIVITY_START", "audioOffset": "11.240s"}}
 15453  in   {"serverContent": {"inputTranscription": {"text": "That's all for me. I have nothing else to add. Thanks."}}}
 15453  in   {"voiceActivity": {"type": "ACTIVITY_END", "audioOffset": "14.960s"}}
        in   [8 empty {} frames interleaved]
 15466  in   {"serverContent": {}}
 15466  in   [12 serverContent.modelTurn audio frames, 1.90s of 24 kHz PCM, until t=16275] outputTranscription: "Got it, thank you for your time."
        in   [6 empty {} frames interleaved]
 17358  in   {"serverContent": {"generationComplete": true}}
 17358  in   {"serverContent": {"turnComplete": true, "interactionStatus": "IN_PROGRESS"}, "usageMetadata": {"promptTokenCount": 555, "responseTokenCount": 54, "totalTokenCount": 657, "thoughtsTokenCount": 159, "…": "details omitted"}}
        in   [1 empty {} frames interleaved]
 18200  in   {"toolCall": {"functionCalls": [{"name": "finish", "args": {"reason": "Participant stated they have nothing more to add."}, "id": "call_14381902887501905595_fc_0_0"}]}}
 18200  //   finish called: {"reason":"Participant stated they have nothing more to add."}
 18501  out  {"toolResponse": {"functionResponses": [{"id": "call_14381902887501905595_fc_0_0", "name": "finish", "response": {"result": "ok"}}]}}
        in   [4 empty {} frames interleaved]
 20285  in   {"serverContent": {}}
 20285  in   [14 serverContent.modelTurn audio frames, 2.24s of 24 kHz PCM, until t=21485] outputTranscription: "Let me wrap this up properly for you."
        in   [13 empty {} frames interleaved]
 22525  in   {"serverContent": {"generationComplete": true}}
 22528  in   {"serverContent": {"turnComplete": true, "interactionStatus": "IN_PROGRESS"}, "usageMetadata": {"promptTokenCount": 4208, "responseTokenCount": 101, "totalTokenCount": 5652, "thoughtsTokenCount": 1376, "…": "details omitted"}}
 22528  out  {"contextUpdate": {"tools": {"tools": []}}}
 22528  out  {"clientContent": {"turns": [{"role": "user", "parts": [{"text": "Say exactly this sentence and nothing else: \"Thank you for your time today, this interview is now complete. Goodbye!\""}]}], "turnComplete": true}}
        in   [2 empty {} frames interleaved]
 22961  in   {"serverContent": {}}
 22961  in   [22 serverContent.modelTurn audio frames, 4.17s of 24 kHz PCM, until t=26051] outputTranscription: "Thank you for your time today, this interview is now complete. Goodbye!"
        in   [21 empty {} frames interleaved]
 27134  in   {"serverContent": {"generationComplete": true}}
 27137  in   {"serverContent": {"turnComplete": true, "interactionStatus": "IDLE"}, "usageMetadata": {"promptTokenCount": 829, "responseTokenCount": 108, "totalTokenCount": 937, "thoughtsTokenCount": 69, "…": "details omitted"}}
 29137  //   timeout waiting stray toolCall
 29138  //   farewell transcript: "Thank you for your time today, this interview is now complete. Goodbye!"
 29138  //   expected:            "Thank you for your time today, this interview is now complete. Goodbye!"
 29147  close {"code": 1000, "reason": ""}
```

## 3. Verbatim farewell and mid-call tool removal

The issue's message `{ contextUpdate: { tools: [] } }` is refused and closes the socket:

```text
 16328  out  {"contextUpdate": {"tools": []}}
 16338  close {"code": 1007, "reason": "Invalid JSON payload received. Unknown name \"tools\" at 'context_update': Proto field is not repeating, cannot start list."}
```

The accepted shape wraps the list, as in Google's session-management page:
`{"contextUpdate": {"tools": {"tools": []}}}`. It sends no reply of its own. Followed by
`clientContent` with the instruction `Say exactly this sentence and nothing else: "<sentence>"`
and `turnComplete: true`, every farewell matched:

| Run                                              | Requested                                                                             | Output transcription |
| ------------------------------------------------ | ------------------------------------------------------------------------------------- | -------------------- |
| English, `MINIMAL`                               | Thank you for your time today, this interview is now complete. Goodbye!               | identical            |
| French, `MINIMAL`                                | Merci pour votre temps aujourd'hui, cet entretien est maintenant terminé. Au revoir ! | identical            |
| English, `LOW`                                   | (English sentence)                                                                    | identical            |
| English, `MINIMAL`, cut in mid-reply (section 4) | (English sentence)                                                                    | identical            |

No `toolCall` followed in the 2 s watched after any farewell. This compares the output
transcription, not the audio; the reply recordings were handed to the maintainer to listen to. Four runs are a
small sample: verbatim speech is the model following an instruction, not a guarantee.

## 4. Interruption and in-flight cancellation

### `NO_INTERRUPTION` without a DO gate

The participant answers, and one second into the agent's reply says "Wait, sorry, can I add one
more thing about the pricing?" while the microphone keeps streaming. With
`activityHandling: "NO_INTERRUPTION"` the server ignores that speech completely: no
`voiceActivity`, no `inputTranscription`, and no second reply in the 15 s that followed. Overlapping
speech is **dropped, not queued**. One run only, with the barge-in wholly inside the agent's reply;
speech that starts during the reply and runs past its end was not tested.

```text
   295  open {}
   296  out  {"setup": {"model": "models/gemini-4-live", "generationConfig": {"responseModalities": ["AUDIO"], "speechConfig": {"languageCode": "en-US"}, "thinkingConfig": {"thinkingLevel": "MINIMAL"}}, "systemInstruction": "<interviewer prompt, as in the first trace>", "tools": "<finish declaration as in the first trace, no behavior>", "realtimeInputConfig": {"activityHandling": "NO_INTERRUPTION"}, "inputAudioTranscription": {}, "outputAudioTranscription": {}}}
   410  in   {"setupComplete": {}}
   410  out  {"realtimeInput": {"audio": {"mimeType": "audio/pcm;rate=16000", "data": "<base64 1281 bytes>"}}}   // first mic chunk (all later mic chunks omitted from trace)
   411  //   mic: speech queued 4.51s
   411  in   {"sessionResumptionUpdate": {"newHandle": "<handle>", "resumable": true}}
   645  in   {"voiceActivity": {"type": "ACTIVITY_START", "audioOffset": "0.200s"}}
  5669  in   {"serverContent": {"inputTranscription": {"text": "Hi, I think the onboarding was a bit confusing, but the support team was great."}}}
  5670  in   {"voiceActivity": {"type": "ACTIVITY_END", "audioOffset": "5.200s"}}
        in   [3 empty {} frames interleaved]
  5670  in   {"serverContent": {}}
  5670  in   [12 serverContent.modelTurn audio frames, 2.10s of 24 kHz PCM, until t=6629] outputTranscription: "I'm glad to hear support helped. What specifically"
        in   [10 empty {} frames interleaved]
  6671  //   barge-in starts (agent is speaking)
  6671  //   mic: speech queued 2.77s
  6769  in   [15 serverContent.modelTurn audio frames, 2.88s of 24 kHz PCM, until t=9410] outputTranscription: " about the onboarding process felt confusing"
        in   [15 empty {} frames interleaved]
  9490  //   barge-in speech sent
  9676  in   [3 serverContent.modelTurn audio frames, 0.96s of 24 kHz PCM, until t=10212] outputTranscription: " to you?"
        in   [3 empty {} frames interleaved]
 11619  in   {"serverContent": {"generationComplete": true}}
 11620  in   {"serverContent": {"turnComplete": true}, "usageMetadata": {"promptTokenCount": 297, "responseTokenCount": 154, "totalTokenCount": 451, "thoughtsTokenCount": 44, "…": "details omitted"}}
 26620  //   timeout waiting second turnComplete
 26632  close {"code": 1000, "reason": ""}
```

So under `not_allowed` the DO does not need a `drop` gate to stop the speech being buffered, but a
gate gives the same result in a way the Runtime controls. Starving the socket has a limit: with no
input at all, the server closes it after about two minutes (section 6).

### Default barge-in (`START_OF_ACTIVITY_INTERRUPTS`)

`interrupted: true` arrives about 190 ms after the participant starts speaking, then
`turnComplete` with no `generationComplete`. The new sentence is then transcribed and answered.

```text
    75  open {}
    76  out  {"setup": {"model": "models/gemini-4-live", "generationConfig": {"responseModalities": ["AUDIO"], "speechConfig": {"languageCode": "en-US"}, "thinkingConfig": {"thinkingLevel": "MINIMAL"}}, "systemInstruction": "<interviewer prompt, as in the first trace>", "tools": "<finish declaration as in the first trace, no behavior>", "realtimeInputConfig": {"activityHandling": "START_OF_ACTIVITY_INTERRUPTS"}, "inputAudioTranscription": {}, "outputAudioTranscription": {}}}
   195  in   {"setupComplete": {}}
   195  out  {"realtimeInput": {"audio": {"mimeType": "audio/pcm;rate=16000", "data": "<base64 1281 bytes>"}}}   // first mic chunk (all later mic chunks omitted from trace)
   197  //   mic: speech queued 4.51s
   197  in   {"sessionResumptionUpdate": {"newHandle": "<handle>", "resumable": true}}
   425  in   {"voiceActivity": {"type": "ACTIVITY_START", "audioOffset": "0.200s"}}
        in   [3 empty {} frames interleaved]
  5465  in   {"serverContent": {"inputTranscription": {"text": "Hi, I think the onboarding was a bit confusing, but the support team was great."}}}
  5465  in   {"voiceActivity": {"type": "ACTIVITY_END", "audioOffset": "5.200s"}}
        in   [6 empty {} frames interleaved]
  5466  in   {"serverContent": {}}
  5466  in   [14 serverContent.modelTurn audio frames, 2.12s of 24 kHz PCM, until t=6464] outputTranscription: "Thanks for sharing that. Could you tell me what specifically"
        in   [6 empty {} frames interleaved]
  6466  //   barge-in starts (agent is speaking)
  6467  //   mic: speech queued 2.77s
  6586  in   [1 serverContent.modelTurn audio frames, 0.12s of 24 kHz PCM, until t=6586]
        in   [1 empty {} frames interleaved]
  6652  in   {"voiceActivity": {"type": "ACTIVITY_START", "audioOffset": "6.400s"}}
  6652  in   {"serverContent": {"interrupted": true}}
  6652  in   {"serverContent": {"turnComplete": true}, "usageMetadata": {"promptTokenCount": 297, "responseTokenCount": 61, "totalTokenCount": 358, "thoughtsTokenCount": 42, "…": "details omitted"}}
  9275  //   barge-in speech sent
  9972  in   {"serverContent": {"inputTranscription": {"text": "Wait, sorry, can I add one more thing about the pricing?"}}}
  9972  in   {"voiceActivity": {"type": "ACTIVITY_END", "audioOffset": "9.720s"}}
        in   [3 empty {} frames interleaved]
  9972  in   {"serverContent": {}}
  9973  in   [16 serverContent.modelTurn audio frames, 2.44s of 24 kHz PCM, until t=11293] outputTranscription: "Of course, please go ahead. I'm listening."
        in   [14 empty {} frames interleaved]
 12414  in   {"serverContent": {"generationComplete": true}}
 12414  in   {"serverContent": {"turnComplete": true}, "usageMetadata": {"promptTokenCount": 459, "responseTokenCount": 67, "totalTokenCount": 526, "thoughtsTokenCount": 52, "…": "details omitted"}}
 27415  //   timeout waiting second turnComplete
 27424  close {"code": 1000, "reason": ""}
```

### Cancelling a reply (`X2` finish hand-off, Stop)

`BidiGenerateContent` has no `response.cancel`. Sending `clientContent` with `turnComplete: true`
while the agent speaks cuts the reply 25 ms later (`interrupted: true`, then `turnComplete`), and
the new instruction runs. Combined with tool removal it gives the finish hand-off: the reply is
cut and the exact farewell follows. For Stop, closing the socket is enough; nothing else is needed.

```text
   273  open {}
   273  out  {"setup": {"model": "models/gemini-4-live", "generationConfig": {"responseModalities": ["AUDIO"], "speechConfig": {"languageCode": "en-US"}, "thinkingConfig": {"thinkingLevel": "MINIMAL"}}, "systemInstruction": "<interviewer prompt, as in the first trace>", "tools": "<finish declaration as in the first trace, no behavior>", "realtimeInputConfig": {}, "inputAudioTranscription": {}, "outputAudioTranscription": {}}}
   383  in   {"setupComplete": {}}
   383  out  {"realtimeInput": {"audio": {"mimeType": "audio/pcm;rate=16000", "data": "<base64 1281 bytes>"}}}   // first mic chunk (all later mic chunks omitted from trace)
   384  //   mic: speech queued 4.51s
   384  in   {"sessionResumptionUpdate": {"newHandle": "<handle>", "resumable": true}}
   731  in   {"voiceActivity": {"type": "ACTIVITY_START", "audioOffset": "0.200s"}}
        in   [2 empty {} frames interleaved]
  5766  in   {"serverContent": {"inputTranscription": {"text": "Hi, I think the onboarding was a bit confusing, but the support team was great."}}}
  5766  in   {"voiceActivity": {"type": "ACTIVITY_END", "audioOffset": "5.200s"}}
  5767  in   {"serverContent": {}}
  5767  in   [11 serverContent.modelTurn audio frames, 2.04s of 24 kHz PCM, until t=6529] outputTranscription: "Thanks for sharing that. Could you tell me what specific"
        in   [10 empty {} frames interleaved]
  6568  out  {"contextUpdate": {"tools": {"tools": []}}}
  6568  out  {"clientContent": {"turns": [{"role": "user", "parts": [{"text": "Stop. Say exactly this sentence and nothing else: \"Thank you for your time today, this interview is now complete. Goodbye!\""}]}], "turnComplete": true}}
  6593  in   {"serverContent": {"interrupted": true}}
  6596  in   {"serverContent": {"turnComplete": true}, "usageMetadata": {"promptTokenCount": 297, "responseTokenCount": 57, "totalTokenCount": 354, "thoughtsTokenCount": 47, "…": "details omitted"}}
        in   [1 empty {} frames interleaved]
  6857  in   {"serverContent": {}}
  6984  in   [22 serverContent.modelTurn audio frames, 3.80s of 24 kHz PCM, until t=9730] outputTranscription: "Thank you for your time today, this interview is now complete. Goodbye!"
        in   [22 empty {} frames interleaved]
 10802  in   {"serverContent": {"generationComplete": true}}
 10803  in   {"serverContent": {"turnComplete": true}, "usageMetadata": {"promptTokenCount": 333, "responseTokenCount": 101, "totalTokenCount": 434, "thoughtsTokenCount": 24, "…": "details omitted"}}
 10803  //   transcript after cancel: "Thank you for your time today, this interview is now complete. Goodbye!"
 10817  close {"code": 1000, "reason": ""}
```

`activityStart` while automatic activity detection is on is neither refused nor acted on: the
socket stayed open, and nothing came back in 3 s. The reference page says it is only allowed when
`automaticActivityDetection.disabled` is true.

## 5. Transcript order and usage

- `inputTranscription` comes as **one final chunk per participant turn**, not incremental, in the
  same millisecond as `voiceActivity: ACTIVITY_END` and before the first reply audio. No
  `interimInputTranscription` arrived; this probe did not look for a setting that turns it on.
- `outputTranscription` is **incremental**: deltas to concatenate, usually carried in the same
  message as a `modelTurn` audio part. The last delta comes before `generationComplete`.
- Reply audio is delivered about 1.1 s ahead of real time (for example 5.48 s of audio between
  4.24 s of arrivals), and `turnComplete` comes about 1.1 s after the last audio frame, close to
  when local playback would end. The transcript is therefore ahead of what the participant has
  heard by up to about a second. On a cut, the text received so far covers more than was played:
  in the barge-in run 2.24 s of audio had arrived when the cut came, but only about 1.2 s could have
  played. A truthful `cut` needs the DO to trim by its own playback position.
- Order on a normal reply: `modelTurn` frames with transcript deltas, `generationComplete`,
  `turnComplete` + `usageMetadata`. On a cut: `interrupted`, then `turnComplete` +
  `usageMetadata`, with no `generationComplete`.
- `usageMetadata` arrives **once per turn, with `turnComplete`**. `promptTokenCount` is the context
  of that generation (it grows each turn; it is not a sum to add up), with
  `promptTokensDetails` and `responseTokensDetails` per modality (`TEXT`, `AUDIO`) and
  `thoughtsTokenCount`.

## 6. 10-minute connection lifetime

Four runs. Each opened a session, had the model remember a code word through `clientContent`,
then left the socket alone except as stated. The last three set
`sessionResumption: {}` and `contextWindowCompression: { slidingWindow: {} }`.

| Input after the first reply                        | What happened                                                                                                                                                                                              |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| None                                               | Closed at 126 s: `1008 "Session closed due to client inactivity."` No `goAway`.                                                                                                                            |
| None, then resume with the last handle             | The new socket's `setup` with `sessionResumption.handle` got `setupComplete`; the model answered the code word.                                                                                            |
| One 40 ms silent chunk every 30 s                  | Closed at 515 s: `1008 "Requested entity was not found."` No `goAway`. Resuming with the last handle then failed: `1008 "BidiGenerateContent session not found or expired"`. Seen once, not explained.     |
| One 40 ms silent chunk every 1 s, stopped at 900 s | Open for the full 15 minutes with no `goAway`. Closed 119 s after the input stopped: `1008 "Session closed due to client inactivity."` Resuming with the last handle worked: the model answered "PELICAN." |

What this settles and what it does not:

- `sessionResumption.transparent` does not exist on this API (section 2), and
  `lastConsumedClientMessageIndex` never appeared. A resumed session gets only a new handle.
- A `sessionResumptionUpdate` with a fresh handle comes after `setupComplete` and after each
  turn, even when `sessionResumption` is not set.
- Resumption with a handle works, and the context survives it, at least within a few minutes of
  the close.
- The documented ~10-minute connection limit and its `goAway` did not show up in a 15-minute
  session with steady input. A real interview sends 16 kHz audio all the time, which this probe
  did not do for 10 minutes (it would have cost the whole budget), so the `goAway` lead time is
  still unmeasured.
- The 515 s close lost the session entirely. A driver cannot count on a resumable handle in every
  case.

For the first slice: cap interviews below 10 minutes, handle `goAway` and an unexpected close by
ending the Run cleanly, and leave resumption (which the probe showed works) for a later slice. A
resumption on a live DO is an upstream reconnect with DO memory intact; a DO restart still ends the
Run under Invariant 4. A `drop` gate must not starve the socket for two minutes, which a normal
interview never does.

## Not covered

- Cloudflare AI Gateway as a billing path was not tried: it needs a Cloudflare account, which this
  probe did not use.
- `goAway` lead time under steady 16 kHz input (section 6), interim input transcription, and the
  barge-in that spans the end of the agent's reply.
- Each behavior was seen once or a few times. These are wire facts, not rates.

## Reply recordings

The agent side of each run was saved as 24 kHz WAV for listening. The recordings are not
committed.

## Addendum (2026-12-09): transcript alignment and speech spanning a reply's end

Two follow-up checks, run the next day against the same endpoint and model alias, with the same
Node client and key header, on the free tier. They answer two questions left open above: can a cut
reply's text be trimmed to the audio that played, and what happens to participant speech that
starts before the end of a reply and runs past it.

Method, common to both:

- **Setup.** `fr-FR`, `MINIMAL` thinking, no tools, and a French interviewer prompt that asks one
  short follow-up question after each answer. The participant's sentences are generated test
  speech (Gemini TTS, voice `Kore`), sent as 16 kHz PCM16 in 20 ms chunks in real time, with
  silence in between, like an open microphone.
- **Playhead.** The probe client plays each reply from its first audio frame at real time. Its
  playhead is the audio played so far: the time since the first frame, capped at the audio
  received. On `interrupted` it drops the rest. Playback stalled for at most 51 ms, at the start of
  a few replies (section A).
- **Word times.** To know when each word is heard, a speech recognizer run locally on the received
  reply audio (faster-whisper `small`, word timestamps) gave each word's start and end. Compared
  with the pauses in the audio's energy, these times are good to about ±150 ms (mean absolute
  difference 148 ms).
- **Traces.** As above, except that in section A each `modelTurn` frame of the cut reply has its
  own line: the audio it carries, the reply's audio so far, the client's playhead, and its
  `outputTranscription` delta. The first frame of a reply carries 2 bytes of audio, shown as 0 ms.
- **Budget.** These two checks sent 67 s of microphone audio. A French prompt test run the same
  day with the same client (default `realtimeInputConfig`, `MINIMAL` and `LOW` thinking) sent
  247 s more. Its 15 replies are used in the frame statistics of section A and are not otherwise
  reported here.

### A. Output transcript against the reply audio

One run with `activityHandling: "START_OF_ACTIVITY_INTERRUPTS"`: the participant answers in 3.8 s,
and 2.0 s into the agent's reply by the playhead says "Attendez, pardon, je voulais ajouter une
chose sur les courses." (2.5 s). The frame statistics use all 23 replies of the day (19 complete).
Three more cuts came from the prompt test: the server took a 1.5 s hesitation in the participant's
answer for the end of the turn, started a reply, and was interrupted when the participant went on.

How text and audio arrive:

- In 22 of 23 replies, the first `modelTurn` frame carried 2 bytes of audio (one sample) and the
  first transcript delta. That delta holds the first 1 to 3 words ("Je vois. ", "D'accord. La ",
  "Je vois. Qu'est-ce "), which take 0.36 to 1.56 s to say (median 0.46 s). At the start of a reply
  the text is ahead of the audio by that much.
- After that the text comes in clumps: one delta per second of audio (720 to 1200 ms of audio
  apart, median 1000 ms), at nearly the same audio positions in every reply (0, then about 760,
  1760, 2760, 3760 ms), not at word boundaries. A delta holds 1 to 6 words (median 3), with 1 to 6
  audio-only frames between deltas (median 4).
- Measured against the audio delivered up to and including its frame, a later delta's first word
  starts a median 0.32 s earlier, in audio already received, and its last word ends a median 0.54 s
  later (0.10 to 0.94 s from the 10th to the 90th percentile, at most 1.10 s). The lead is not
  steady: in one reply the last four deltas trailed their audio by 0.20 to 0.44 s.
- The audio runs ahead of real time: a first burst of 0.2 to 1.2 s of audio, then usually 1.0 to
  1.6 s ahead. In a few replies with a short first burst, the audio ran out briefly in the first
  half second (playback stalls of up to 51 ms). `generationComplete` came within 50 ms of the end of the playhead in all 19 complete
  replies: the server times the end of its turn to real-time playback.
- At any moment, the text received is therefore ahead of what has played by a median 1.16 s of
  audio (1.99 s at the 95th percentile), 3.6 words on average and up to 11.

The barge-in run, from the end of the participant's answer to the cut:

```text
  6294  in   {"serverContent": {"inputTranscription": {"text": "Je fais les courses le samedi matin. Mais en semaine, on finit souvent par commander."}}}
  6295  in   {"voiceActivity": {"type": "ACTIVITY_END", "audioOffset": "5.800s"}}
  6295  in   {"serverContent": {}}
  6295  in   modelTurn    0 ms audio, reply    0 ms, playhead    0 ms  outputTranscription: "Je vois. "
  6298  in   modelTurn  150 ms audio, reply  150 ms, playhead    3 ms
  6298  in   modelTurn  120 ms audio, reply  270 ms, playhead    3 ms
  6298  in   modelTurn  120 ms audio, reply  390 ms, playhead    3 ms
  6360  in   modelTurn  200 ms audio, reply  590 ms, playhead   65 ms
  6391  in   modelTurn  160 ms audio, reply  750 ms, playhead   96 ms
  6443  in   modelTurn  320 ms audio, reply 1070 ms, playhead  147 ms  outputTranscription: "Qu'est-ce qui"
  6457  in   modelTurn  160 ms audio, reply 1230 ms, playhead  162 ms
  6525  in   modelTurn  160 ms audio, reply 1390 ms, playhead  229 ms
  6685  in   modelTurn  240 ms audio, reply 1630 ms, playhead  390 ms
  6924  in   modelTurn  120 ms audio, reply 1750 ms, playhead  629 ms
  7045  in   modelTurn  120 ms audio, reply 1870 ms, playhead  749 ms  outputTranscription: " fait que vous vous tournez"
  7165  in   modelTurn  200 ms audio, reply 2070 ms, playhead  870 ms
  7364  in   modelTurn  120 ms audio, reply 2190 ms, playhead 1069 ms
  7485  in   modelTurn  240 ms audio, reply 2430 ms, playhead 1189 ms
  7724  in   modelTurn  120 ms audio, reply 2550 ms, playhead 1429 ms
  7846  in   modelTurn  160 ms audio, reply 2710 ms, playhead 1551 ms
  8003  in   modelTurn   40 ms audio, reply 2750 ms, playhead 1708 ms
  8047  in   modelTurn  360 ms audio, reply 3110 ms, playhead 1752 ms  outputTranscription: " vers la commande"
  8333  //   barge-in starts (playhead 2038 ms)
  8409  in   modelTurn  280 ms audio, reply 3390 ms, playhead 2114 ms
        in   [18 empty {} frames interleaved]
  8514  in   {"serverContent": {"interrupted": true}}
  8514  in   {"voiceActivity": {"type": "ACTIVITY_START", "audioOffset": "8.040s"}}
  8515  in   {"serverContent": {"turnComplete": true}, "usageMetadata": {"promptTokenCount": 356, "responseTokenCount": 91, "totalTokenCount": 447, "thoughtsTokenCount": 65, "…": "details omitted"}}
        //   words in the reply audio (ms): Je 0-200, vois. 200-440, Qu'est-ce 980-1420, qui 1420-1520,
        //   fait 1520-1720, que 1720-1940, vous 1940-2140, vous 2140-2300, tournez 2300-2760,
        //   vers 2760-2960, la 2960-3140, com(mande) 3140-3390 (audio received ends here)
 11843  in   {"serverContent": {"inputTranscription": {"text": "Attendez, pardon, je voulais ajouter une chose sur les courses."}}}
 11847  in   [15 serverContent.modelTurn audio frames, 2.75s of 24 kHz PCM, until t=13538] outputTranscription: "Je vous en prie, allez-y, je vous écoute."
```

At the cut, `interrupted` at 8514:

| Measure                                                 | Value                                                                                         |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Playhead                                                | 2219 ms                                                                                       |
| Audio received                                          | 3390 ms                                                                                       |
| Text received                                           | "Je vois. Qu'est-ce qui fait que vous vous tournez vers la commande" (12 words)               |
| Words played                                            | "Je vois. Qu'est-ce qui fait que vous", with the second "vous" half said                      |
| Deltas whose frame has fully played                     | "Je vois. Qu'est-ce qui fait que vous vous tournez": "tournez" ends 0.54 s after the playhead |
| Each delta spread evenly over the audio to the next one | "Je vois. Qu'est-ce qui fait que vous": matches                                               |

The three cuts in the prompt test, each about 0.7 to 0.8 s into the reply with about 1.05 s more
audio received than played:

| Thinking  | Playhead | Audio received | Text received               | Words played | Deltas whose frame played | Each delta spread evenly |
| --------- | -------- | -------------- | --------------------------- | ------------ | ------------------------- | ------------------------ |
| `MINIMAL` | 698 ms   | 1760 ms        | "Attention, nous cherchons" | "Attention," | "Attention, nous" (+1)    | "Attention, nous" (+1)   |
| `MINIMAL` | 775 ms   | 1820 ms        | "D'accord. Quel"            | "D'accord."  | "D'accord."               | "D'accord."              |
| `LOW`     | 803 ms   | 1850 ms        | "Hm... Je vous écoute."     | "Hm..."      | "Hm... Je" (+1)           | "Hm... Je" (+1)          |

To size the error beyond four cuts, the probe simulated a cut every 50 ms of playhead through the 19
complete replies (2,050 cuts) and compared the text each rule keeps with the words played (a word
counts as played once half of it has):

| Text kept at the cut                                                 | Same words as played | Words off (min to max) | Mean words off            | Audio off (5th to 95th percentile) |
| -------------------------------------------------------------------- | -------------------- | ---------------------- | ------------------------- | ---------------------------------- |
| All text received                                                    | 9%                   | 0 to +11               | 3.6                       | 0 to +1.99 s                       |
| Deltas whose frame has fully played                                  | 37%                  | −4 to +5               | 1.0                       | −0.52 to +0.84 s                   |
| Each delta's words spread evenly over the audio up to the next delta | 45%                  | −3 to +3               | 0.7, 95% of cuts within 2 | −0.54 to +0.41 s                   |

A plus sign means the kept text says more than was heard; the audio column is how long the extra
words take to say, or how much played audio the kept text leaves out. With word times good to
about ±150 ms, the "same words" share is approximate.

Verdict: **best effort, not exact.** Text comes one delta per second of audio, about 0.5 s ahead of
it (up to 1.1 s, and the first delta of a reply up to 1.6 s), so trimming by the playhead at delta
level is off by up to 5 words (−0.5 to +0.8 s), and spreading each delta over its second of audio
keeps it within 2 words (about ±0.5 s) for 95% of cuts.

### B. Participant speech spanning the end of a reply

Both cases use `realtimeInputConfig: {"activityHandling": "NO_INTERRUPTION"}`. The participant gives
the same 3.8 s answer. Near the end of the reply, once its transcript ends with "?", at least
400 ms more audio has come and no frame has come for 300 ms, the client takes the end of its
playhead (first reply audio plus the reply's total audio) and starts the next sentence 1 s before
it: "Ah, et le dimanche, on mange toujours chez mes parents." (3.0 s; "Ah, et le dimanche," is its
first 1.2 s, and "on mange" starts at 1.36 s).

- (a) No gate: the microphone streams everything, the sentence included.
- (b) A DO `drop` gate, **emulated in the probe client**, not a Durable Object: from the reply's
  first audio frame until the client's playhead passes the end of the reply audio, microphone
  frames are not sent at all. Then they pass again.

| Case           | Sentence against the playhead's end     | Sent / dropped  | During the reply                                                                          | `ACTIVITY_START`                                                                          | `inputTranscription`                  | Next reply                                                                                                         |
| -------------- | --------------------------------------- | --------------- | ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| (a)            | starts 0.99 s before, ends 2.01 s after | 3.0 s / 0       | no event; `generationComplete` at the playhead's end, `turnComplete` 1 ms later           | 138 ms after `turnComplete`; on the input clock 92 ms after it, 1.08 s into the sentence  | "On mange toujours chez mes parents." | "D'accord, c'est une sacrée organisation. Comment cela se passe-t-il pour vous au quotidien avec cette habitude ?" |
| (a), first try | starts 1.84 s before, ends 1.16 s after | 3.0 s / 0       | no event; `generationComplete` 1 ms before the playhead's end                             | 160 ms after `turnComplete`; on the input clock 117 ms after it, 1.96 s into the sentence | "Toujours chez mes parents."          | "D'accord. Et comment décidez-vous de ce que vous allez manger ensemble le soir ?"                                 |
| (b)            | starts 1.12 s before, ends 1.88 s after | 1.88 s / 1.12 s | no event; `generationComplete` 1 ms before the playhead's end; the gate opened 5 ms after | 376 ms after the gate opened, 1.46 s into the sentence                                    | "On mange toujours chez mes parents." | "D'accord. Comment s'organise ce moment avec eux au quotidien ?"                                                   |

In the first try of (a), an earlier start rule (a 250 ms pause, without the 400 ms condition) fired
on a 322 ms pause in the middle of the reply audio, so the sentence started 1.84 s before the end.
It is kept as a second data point.

Findings:

- Without a gate, the server reported nothing while its reply lasted: no `voiceActivity`, no
  `interrupted`, no transcription. It ended its turn when the reply had finished playing at real
  time (within 2 ms of the client's playhead end), and its voice activity detection then started on
  the speech still coming in, about 0.1 s of input audio later. What was said before that is dropped and never reported. The rest is transcribed and
  answered as a new turn.
- The emulated gate gave the same transcript and the same kind of reply. The server's turn ends
  when the client's playhead does, so here the gate changes nothing the server does not already do.
- No reply took up the dropped words ("le dimanche"): each answered the tail only.
- Behind a drop gate, `audioOffset` counts only the audio the server received. In (b),
  `ACTIVITY_START` says `"6.200s"` 10.7 s after the microphone started, because 4.4 s had been
  dropped. A driver that drops frames cannot read `audioOffset` as time since the start.

(a), from the end of the participant's answer:

```text
  6345  in   {"serverContent": {"inputTranscription": {"text": "Je fais les courses le samedi matin. Mais en semaine, on finit souvent par commander."}}}
  6345  in   {"voiceActivity": {"type": "ACTIVITY_END", "audioOffset": "5.800s"}}
  6345  in   {"serverContent": {}}
  6345  in   [32 serverContent.modelTurn audio frames, 6.98s of 24 kHz PCM, until t=12007] outputTranscription: "Je vois, c'est un rythme bien précis. Qu'est-ce qui vous pousse généralement à choisir de commander plutôt que de cuisiner le soir ?"
        in   [29 empty {} frames interleaved]
 12317  //   end of the playhead predicted at 13325: sentence starts at 12325
 12337  //   participant: "Ah, et le dimanche, on mange toujours chez mes parents." (2.99 s, every frame sent)
 13325  in   {"serverContent": {"generationComplete": true}}
 13326  in   {"serverContent": {"turnComplete": true}, "usageMetadata": {"promptTokenCount": 356, "responseTokenCount": 180, "totalTokenCount": 536, "thoughtsTokenCount": 56, "…": "details omitted"}}
 13464  in   {"voiceActivity": {"type": "ACTIVITY_START", "audioOffset": "12.920s"}}
 15317  //   participant's sentence ends
 16382  in   {"serverContent": {"inputTranscription": {"text": "On mange toujours chez mes parents."}}}
 16383  in   {"voiceActivity": {"type": "ACTIVITY_END", "audioOffset": "15.840s"}}
 16383  in   {"serverContent": {}}
 16383  in   [31 serverContent.modelTurn audio frames, 6.52s of 24 kHz PCM, until t=21661] outputTranscription: "D'accord, c'est une sacrée organisation. Comment cela se passe-t-il pour vous au quotidien avec cette habitude ?"
        in   [31 empty {} frames interleaved]
 22900  in   {"serverContent": {"generationComplete": true}}
 22901  in   {"serverContent": {"turnComplete": true}, "usageMetadata": {"promptTokenCount": 666, "responseTokenCount": 169, "totalTokenCount": 835, "thoughtsTokenCount": 54, "…": "details omitted"}}
```

(b), from the end of the participant's answer:

```text
  6243  in   {"serverContent": {"inputTranscription": {"text": "Je fais les courses le samedi matin. Mais en semaine, on finit souvent par commander."}}}
  6243  in   {"voiceActivity": {"type": "ACTIVITY_END", "audioOffset": "5.800s"}}
  6244  in   {"serverContent": {}}
  6244  in   [22 serverContent.modelTurn audio frames, 4.44s of 24 kHz PCM, until t=9563] outputTranscription: "Je vois. Qu'est-ce qui vous amène le plus souvent à commander vos repas en semaine ?"
  6250  //   drop gate closed: no microphone frame is sent while the reply plays
        in   [22 empty {} frames interleaved]
  9549  //   end of the playhead predicted at 10565: sentence starts at 9565 (a last 120 ms frame came at 9563)
  9570  //   participant: "Ah, et le dimanche, on mange toujours chez mes parents." (2.99 s)
 10683  in   {"serverContent": {"generationComplete": true}}
 10683  in   {"serverContent": {"turnComplete": true}, "usageMetadata": {"promptTokenCount": 356, "responseTokenCount": 117, "totalTokenCount": 473, "thoughtsTokenCount": 65, "…": "details omitted"}}
 10688  //   drop gate open: playhead past the end of the reply audio, 1.12 s of the sentence dropped
 11064  in   {"voiceActivity": {"type": "ACTIVITY_START", "audioOffset": "6.200s"}}
 12550  //   participant's sentence ends: 1.88 s sent
 13586  in   {"serverContent": {"inputTranscription": {"text": "On mange toujours chez mes parents."}}}
 13586  in   {"voiceActivity": {"type": "ACTIVITY_END", "audioOffset": "8.720s"}}
 13586  in   {"serverContent": {}}
 13586  in   [21 serverContent.modelTurn audio frames, 3.75s of 24 kHz PCM, until t=16219] outputTranscription: "D'accord. Comment s'organise ce moment avec eux au quotidien ?"
        in   [22 empty {} frames interleaved]
 17339  in   {"serverContent": {"generationComplete": true}}
 17339  in   {"serverContent": {"turnComplete": true}, "usageMetadata": {"promptTokenCount": 577, "responseTokenCount": 100, "totalTokenCount": 677, "thoughtsTokenCount": 43, "…": "details omitted"}}
```

Verdict: **a clipped partial turn, with or without the gate.** Speech before the end of the reply,
as played at real time, is dropped without any event; only the part after it is transcribed and
answered. Each case was seen once ((a) twice, with different timings): wire facts, not rates.
