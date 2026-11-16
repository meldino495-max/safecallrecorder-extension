/**
 * @vitest-environment happy-dom
 */
import { describe, expect, it } from "vitest";
import { cropAudioRange, deleteAudioRange, NORMALIZE_PEAK, normalizeAudio, sliceAudioRange, spliceAudio } from "../src/clip-edit";

class FakeAudioBuffer {
  readonly length: number;
  readonly numberOfChannels: number;
  readonly sampleRate: number;
  readonly duration: number;
  private readonly channels: Float32Array[];

  constructor(options: { length: number; numberOfChannels: number; sampleRate: number }) {
    this.length = options.length;
    this.numberOfChannels = options.numberOfChannels;
    this.sampleRate = options.sampleRate;
    this.duration = options.length / options.sampleRate;
    this.channels = Array.from({ length: options.numberOfChannels }, () => new Float32Array(options.length));
  }

  getChannelData(channel: number): Float32Array {
    return this.channels[channel]!;
  }
}

globalThis.AudioBuffer = FakeAudioBuffer as unknown as typeof AudioBuffer;

function tone(seconds: number, rate = 1000): AudioBuffer {
  const length = Math.floor(seconds * rate);
  const buffer = new AudioBuffer({ length, numberOfChannels: 1, sampleRate: rate });
  const data = buffer.getChannelData(0);
  for (let i = 0; i < length; i++) data[i] = i / length;
  return buffer;
}

describe("clip edit", () => {
  it("deletes the middle and joins the sides", () => {
    const buffer = tone(1);
    const next = deleteAudioRange(buffer, 0.25, 0.75);
    expect(next).toBeTruthy();
    expect(next!.length).toBe(500);
    expect(next!.getChannelData(0)[0]).toBeCloseTo(0);
    expect(next!.getChannelData(0)[249]).toBeCloseTo(0.249);
    expect(next!.getChannelData(0)[250]).toBeCloseTo(0.75);
  });

  it("raises the loudest sample to -1 dB and leaves the rest of the file", () => {
    const buffer = tone(1);
    buffer.getChannelData(0)[100] = 0.25;
    const next = normalizeAudio(buffer, 0.05, 0.2);
    expect(next).toBeTruthy();
    expect(next!.length).toBe(buffer.length);
    expect(Math.abs(next!.getChannelData(0)[100])).toBeCloseTo(NORMALIZE_PEAK, 5);
    expect(next!.getChannelData(0)[0]).toBeCloseTo(0);
    expect(next!.getChannelData(0)[900]).toBeCloseTo(0.9);
  });

  it("copies a range and inserts it at the cursor", () => {
    const buffer = tone(1);
    const clip = sliceAudioRange(buffer, 0.1, 0.3);
    expect(clip).toBeTruthy();
    expect(clip!.length).toBe(200);
    const next = spliceAudio(buffer, 0.5, 0.5, clip);
    expect(next).toBeTruthy();
    expect(next!.length).toBe(1200);
    expect(next!.getChannelData(0)[500]).toBeCloseTo(0.1);
  });

  it("keeps only the selection", () => {
    const buffer = tone(1);
    const next = cropAudioRange(buffer, 0.2, 0.4);
    expect(next).toBeTruthy();
    expect(next!.length).toBe(200);
    expect(next!.getChannelData(0)[0]).toBeCloseTo(0.2);
  });
});
