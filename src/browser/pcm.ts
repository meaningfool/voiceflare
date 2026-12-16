/**
 * The page's side of `ws-media-v1`'s audio (`worker/shared/contracts/wsMedia.ts`), as plain
 * functions the capture worklet and the playback use: the microphone resampled to 16 kHz and cut
 * into 20 ms frames of PCM16 LE, and the agent's 24 kHz PCM16 LE read back as samples.
 */

/** The rate the page sends at, and the samples in one 20 ms frame. */
const captureRateHz = 16_000;
const frameSamples = (captureRateHz * 20) / 1000;

/**
 * Resamples the microphone's blocks, at the context's own rate, to 16 kHz by linear
 * interpolation, and hands each full 20 ms frame over as PCM16 LE.
 */
export class CaptureFramer {
  private readonly step: number;
  /** Where the next output sample falls, in input samples, from the start of `carry`. */
  private position = 0;
  /** The last input sample of the previous block, which the next interpolation starts from. */
  private carry: number | null = null;
  private frame = new Int16Array(frameSamples);
  private filled = 0;

  constructor(inputRateHz: number) {
    this.step = inputRateHz / captureRateHz;
  }

  /** Takes one block of input samples; returns each frame it completed, in order. */
  push(block: Float32Array): ArrayBuffer[] {
    const frames: ArrayBuffer[] = [];
    // The block, with the previous block's last sample in front of it.
    const offset = this.carry === null ? 0 : 1;
    const length = block.length + offset;
    const sampleAt = (index: number) =>
      offset === 1 && index === 0 ? (this.carry ?? 0) : (block[index - offset] ?? 0);

    while (this.position <= length - 1) {
      const left = Math.floor(this.position);
      const fraction = this.position - left;
      const value =
        left + 1 < length
          ? sampleAt(left) * (1 - fraction) + sampleAt(left + 1) * fraction
          : sampleAt(left);
      this.frame[this.filled] = Math.round(Math.max(-1, Math.min(1, value)) * 0x7fff);
      this.filled += 1;

      if (this.filled === frameSamples) {
        frames.push(littleEndian(this.frame));
        this.frame = new Int16Array(frameSamples);
        this.filled = 0;
      }

      this.position += this.step;
    }

    // The next block starts after this one's last sample, which it carries.
    this.position -= length - 1;
    this.carry = block.length > 0 ? (block[block.length - 1] ?? 0) : this.carry;

    return frames;
  }
}

function littleEndian(samples: Int16Array): ArrayBuffer {
  const buffer = new ArrayBuffer(samples.length * 2);
  const view = new DataView(buffer);

  for (const [index, sample] of samples.entries()) view.setInt16(index * 2, sample, true);

  return buffer;
}

/** The agent's PCM16 LE as samples, from -1 to 1. */
export function samplesOf(pcm: ArrayBuffer): Float32Array<ArrayBuffer> {
  const view = new DataView(pcm);
  const samples = new Float32Array(Math.floor(pcm.byteLength / 2));

  for (let index = 0; index < samples.length; index += 1)
    samples[index] = view.getInt16(index * 2, true) / 0x8000;

  return samples;
}
