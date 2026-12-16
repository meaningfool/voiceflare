/**
 * Throwaway probe for #136: an `AudioWorklet` that listens for the probe's two agent tones on one
 * tap and posts each time a tone crosses a level, with the audio clock's time of the crossing.
 *
 * Every 128-sample block it runs a Hann-windowed Goertzel over the last 10 ms (480 samples at
 * 48 kHz) at each tone's frequency, both on exact bins, and compares the amplitude to two levels:
 * 10% (-20 dB) and 3.2% (-30 dB) of the tone's 0.3 full-scale amplitude. A crossing is dated at
 * the window's centre, so times are good to about +/-5 ms.
 */

declare const sampleRate: number;
declare const currentTime: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor();
}
declare function registerProcessor(name: string, processor: unknown): void;

const windowSize = 480;
const frequencies = [700, 1300] as const;
const levels = [0.03, 0.0095] as const;

class ToneTap extends AudioWorkletProcessor {
  private readonly ring = new Float32Array(windowSize);
  private readonly hann = new Float32Array(windowSize);
  private readonly coefficients = frequencies.map(
    (freq) => 2 * Math.cos((2 * Math.PI * freq) / sampleRate),
  );
  private readonly on = frequencies.map(() => levels.map(() => false));
  private written = 0;

  constructor() {
    super();

    for (let index = 0; index < windowSize; index += 1)
      this.hann[index] = 0.5 - 0.5 * Math.cos((2 * Math.PI * index) / (windowSize - 1));
  }

  process(inputs: Float32Array[][]): boolean {
    const channel = inputs[0]?.[0];

    if (channel === undefined) return true;

    for (const sample of channel) {
      this.ring[this.written % windowSize] = sample;
      this.written += 1;
    }

    if (this.written < windowSize) return true;
    // The window's centre, on the audio clock.
    const at = currentTime + (channel.length - windowSize / 2) / sampleRate;

    frequencies.forEach((freq, which) => {
      const coefficient = this.coefficients[which] ?? 0;
      let previous = 0;
      let beforePrevious = 0;

      for (let index = 0; index < windowSize; index += 1) {
        const sample =
          (this.ring[(this.written + index) % windowSize] ?? 0) * (this.hann[index] ?? 0);
        const next = sample + coefficient * previous - beforePrevious;
        beforePrevious = previous;
        previous = next;
      }
      const power =
        previous * previous +
        beforePrevious * beforePrevious -
        coefficient * previous * beforePrevious;
      // Hann's coherent gain is 0.5.
      const amplitude = (4 * Math.sqrt(Math.max(0, power))) / windowSize;
      const states = this.on[which];

      if (states === undefined) return;
      levels.forEach((level, rank) => {
        const now = amplitude >= level;

        if (now === states[rank]) return;
        states[rank] = now;
        this.port.postMessage({ freq, level: rank, on: now, at });
      });
    });

    return true;
  }
}

registerProcessor("tone-tap", ToneTap);
