# Gemini 4 Live late tool offer: wire probe

Date: 2026-12-10. Status: read-only research snapshot for
[#114](https://github.com/meaningfool/voiceflare/issues/114), following the initial wire probe in
[gemini-4-live-ws-probe-2026-12-08.md](gemini-4-live-ws-probe-2026-12-08.md). It records what
Google's `BidiGenerateContent` WebSocket did on `models/gemini-4-live` on this date, from a
standalone Node 24 probe. It is not a specification and will not be kept up to date.

## Verdicts

| Question                                               | Verdict                    | In one line                                                                                                                                                                                                                                          |
| ------------------------------------------------------ | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Control: tools in `setup`                           | **Reproduced**             | Gemini called `finish` during 7 of 16 openings, each time after it had started speaking.                                                                                                                                                             |
| 2. Adding tools with `contextUpdate` at `turnComplete` | **Go**                     | 8 of 8 spoken calls ran through answer, `finish`, tool removal and farewell. Required shape is `{"contextUpdate": {"tools": {"tools": [{"functionDeclarations": [...]}]}}}`; the unwrapped list closes with `1007`.                                  |
| 3. Adding tools mid-turn                               | **Go, no gain**            | Sent at the opening's first audio frame (12 runs) or at `generationComplete` (1 run), it cut no audio, started no stray turn and did not change the next turn's delay.                                                                               |
| 4. Participant speaks before the opening starts        | **Needs a second trigger** | Waiting for `turnComplete` alone left 2 of 8 calls with no tools and no reply because Gemini dropped the opening without sending its turn. Sending `contextUpdate` when speech starts left 0 of 10 stalled, and 10 of 10 barge-ins reached `finish`. |
| 5. `toolConfig` (`functionCallingConfig`)              | **No-go**                  | Refused with close `1007` in `setup`, in `contextUpdate` and in `contextUpdate.tools`.                                                                                                                                                               |
| 6. Verbatim farewell transcript                        | **Watch**                  | Output transcription missed exact word-for-word matching in 3 of 56 calls with late tools and 1 of 31 with tools in `setup`.                                                                                                                         |

## Setup and method

- **Model and wire.** `models/gemini-4-live` on
  `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent`
  with `x-goog-api-key`, `responseModalities: ["AUDIO"]`, `thinkingLevel: "MINIMAL"`, `en-US`,
  `inputAudioTranscription: {}`, `outputAudioTranscription: {}`, and `finish` declared with
  `behavior: "BLOCKING"`.
- **Prompt and opening.** The live voice suite's `finishWithFarewellPrompt` and
  `farewellFinishDescription` (`tests/voice/prompts.ts`), triggered by Runtime's `clientContent`
  opening call note (`turnComplete: true`) and closed with `tools_off` plus the verbatim farewell
  prompt for `suiteFarewell`.
- **Input.** Synthetic 16 kHz PCM participant speech streamed over `realtimeInput.audio`.
- **Probe script.** Temporary standalone script run from Node 24 against `main` at `3b05dc0`;
  deleted after the runs rather than committed.

## 1. Control: tools in `setup`

With `finish` offered in `setup` and Runtime's opening call note sent over `clientContent`, Gemini
called `finish` during 7 of 16 openings. In every failure, Gemini had already started speaking
before calling `finish`, confirming the defect is structural (offering `finish` on a synthetic
`role: "user"` turn at `MINIMAL` thinking), not the wording of the call note or system instruction
(which also failed 3 of 11 live runs in PR #115).

One control run (run 14) cut off the opening after `"Welcome. What did you"` with no tool call and
emitted `turnComplete`, matching an earlier one-off observation on `01b0291` where agent audio
stopped early while the Run stayed live.

## 2. Adding tools with `contextUpdate`

Setting up the session with no `tools` field and adding `finish` mid-call uses the same wrapped
shape that tool removal required in the 2026-12-08 probe:

```json
{
  "contextUpdate": {
    "tools": {
      "tools": [
        {
          "functionDeclarations": [
            {
              "name": "finish",
              "description": "...",
              "behavior": "BLOCKING"
            }
          ]
        }
      ]
    }
  }
}
```

- Sending an unwrapped list (`{"contextUpdate": {"tools": [...]}}`) closes the socket with `1007`.
- The wrapped shape with `behavior: "BLOCKING"` is accepted silently and triggers no model turn of
  its own.
- Sent at the opening's `turnComplete`, 8 of 8 spoken calls completed the full sequence: opening
  question, participant answer, `finish` tool call, `toolResponse`, `tools_off`, and farewell.
- `finish` arrived about 2.3 s after speech ended, matching the latency measured with tools in
  `setup`.

## 3. Mid-turn timing vs. `turnComplete`

Sending the wrapped `contextUpdate` while the opening turn was still open:

- At the opening's first `modelTurn` audio frame (12 runs): did not cut audio, did not trigger a
  stray turn, and did not change latency on the following turn.
- At `generationComplete` (1 run): same result.

Keeping `turnComplete` as the normal trigger avoids exposing tools while the opening turn is still
generating, without losing responsiveness on normal calls.

## 4. Early participant speech and barge-in

Two timing edge cases came up when tools are withheld during `setup`:

- **Speech starting as the Run goes live (before the opening starts).** Gemini may drop the
  opening turn and answer the participant directly, sometimes never emitting a `turnComplete` for
  the opening at all. Waiting only for `turnComplete` left 2 of 8 such runs with no tools and no
  reply.
- **Triggering on participant speech start as well.** Adding tools at the first of the opening's
  `turnComplete`, Gemini cutting the opening (`interrupted`), or `ACTIVITY_START` (excluding speech
  over the agent under `NO_INTERRUPTION` / `not_allowed`) resolved the stall: 0 of 10 stalled, and
  10 of 10 barge-ins on an opening being spoken reached `finish`.
- **Consequence for `offered`.** Because Gemini can replace a dropped opening with a reply to early
  participant speech, each output must record `offered` from the session's tools when that turn
  starts rather than when the opening was requested; otherwise a legitimate `finish` on that reply
  would be discarded as not offered.

## 5. `toolConfig` (`functionCallingConfig`)

Attempting to keep tool declarations in `setup` and toggle `functionCallingConfig.mode` (`NONE` to
`AUTO`) failed: `models/gemini-4-live` closed the socket with `1007` when `toolConfig` /
`functionCallingConfig` was placed in `setup`, in `contextUpdate`, or inside `contextUpdate.tools`.

## 6. Verbatim farewell observation

Across all probe calls that reached the closing farewell:

- With late tools (`contextUpdate`): 3 of 56 farewell transcripts were not word for word (words
  missing at the end, or the first word repeated).
- With tools in `setup`: 1 of 31 farewell transcripts was not word for word.

Both samples are too small to tell whether late tool updates change the rate, and the 2026-12-08
probe already noted that verbatim farewells rely on model instruction-following rather than a hard
guarantee. Keep watching this rate during paid voice suite runs.
