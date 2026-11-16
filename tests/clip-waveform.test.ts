import { describe, expect, it } from "vitest";
import {
  addSamplesToPeaks,
  createWavePeaks,
  formatClipClock,
  rulerStepMs,
  timeToX,
  useSampleTrace,
  xToTime
} from "../src/clip-waveform";

describe("clip waveform", () => {
  it("draws real samples once a pixel covers a short stretch", () => {
    expect(useSampleTrace(8)).toBe(true);
    expect(useSampleTrace(100)).toBe(true);
    expect(useSampleTrace(400)).toBe(false);
  });

  it("maps a click back to the same time", () => {
    const x = timeToX(1500, 1000, 3000, 200);
    expect(xToTime(x, 1000, 3000, 200)).toBeCloseTo(1500);
  });

  it("formats the clock like an editor", () => {
    expect(formatClipClock(0)).toBe("00:00.0");
    expect(formatClipClock(12500)).toBe("00:12.5");
    expect(formatClipClock(3661500)).toBe("1:01:01.5");
  });

  it("picks a readable ruler step", () => {
    expect(rulerStepMs(8000)).toBe(1000);
  });

  it("keeps loud samples in the later columns", () => {
    const samples = new Float32Array(1000);
    for (let i = 0; i < samples.length; i++) samples[i] = i < 500 ? 0 : 0.5;
    const peaks = createWavePeaks(1000, 10);
    addSamplesToPeaks(peaks, samples, 1000, 0);
    expect(peaks.channels[0]!.max[1]!).toBeLessThan(0.1);
    expect(peaks.channels[0]!.max[8]!).toBeGreaterThan(0.4);
  });
});
