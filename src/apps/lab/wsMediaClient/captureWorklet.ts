/**
 * The capture worklet: it runs in the page's audio rendering thread, takes the microphone's
 * blocks at the context's own rate, resamples them to 16 kHz itself, rather than relying on a
 * 16 kHz context some browsers refuse to connect a microphone to, and posts each 20 ms frame of
 * PCM16 LE to the page (`pcm.ts`). Vite bundles it as a worker of its own
 * (`wsMediaSession.ts` imports its URL).
 */
import { CaptureFramer } from "./pcm.ts";

/** What the audio worklet's global scope gives a processor, which the DOM library does not name. */
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}

declare function registerProcessor(
  name: string,
  processor: new () => AudioWorkletProcessor & {
    process(inputs: readonly (readonly Float32Array[])[]): boolean;
  },
): void;

/** The context's sample rate, a global of the audio worklet's scope. */
declare const sampleRate: number;

class CaptureProcessor extends AudioWorkletProcessor {
  private readonly framer = new CaptureFramer(sampleRate);

  process(inputs: readonly (readonly Float32Array[])[]): boolean {
    const block = inputs[0]?.[0];

    if (block !== undefined)
      for (const frame of this.framer.push(block)) this.port.postMessage(frame, [frame]);

    return true;
  }
}

registerProcessor("ws-media-capture", CaptureProcessor);
