import { describe, expect, it } from "vitest";
import { findSpeechPauses, rmsFramesFromChannels, snapCutToPause, type SpeechPause } from "../src/clip-pauses";

function pattern(parts: Array<[number, number]>, frameMs = 40) {
  const frames = [];
  let t = 0;
  for (const [rms, count] of parts) {
    for (let i = 0; i < count; i++) {
      frames.push({ startMs: t, rms });
      t += frameMs;
    }
  }
  return frames;
}

describe("findSpeechPauses", () => {
  it("keeps a breath between two phrases and ignores a short dip", () => {
    const pauses = findSpeechPauses(pattern([[0.08, 40], [0.001, 2], [0.08, 10], [0.001, 10], [0.08, 40]]));
    expect(pauses).toHaveLength(1);
    expect(pauses[0]!.endMs - pauses[0]!.startMs).toBeGreaterThanOrEqual(280);
    expect(pauses[0]!.cutMs).toBeGreaterThan(pauses[0]!.startMs);
    expect(pauses[0]!.cutMs).toBeLessThan(pauses[0]!.endMs);
  });

  it("reads silence from sample windows", () => {
    const samples = new Float32Array(16000);
    for (let i = 0; i < 6400; i++) samples[i] = Math.sin(i / 8) * 0.2;
    for (let i = 6400; i < 9600; i++) samples[i] = 0;
    for (let i = 9600; i < 16000; i++) samples[i] = Math.sin(i / 8) * 0.2;
    const frames = rmsFramesFromChannels([samples], samples.length, 16000, 40);
    const pauses = findSpeechPauses(frames, 80);
    expect(pauses.length).toBeGreaterThan(0);
    expect(pauses[0]!.startMs).toBeGreaterThan(50);
  });
});

describe("snapCutToPause", () => {
  const pauses: SpeechPause[] = [
    { startMs: 1000, endMs: 1500, cutMs: 1250 },
    { startMs: 5000, endMs: 5600, cutMs: 5300 }
  ];

  it("uses the pause inside the size window, not one that would cut speech", () => {
    expect(snapCutToPause(pauses, 4000, 4500, 8000)?.cutMs).toBe(5300);
  });

  it("refuses to cut when the window contains no pause", () => {
    expect(snapCutToPause(pauses, 4000, 2000, 4000)).toBeUndefined();
  });

  it("stays inside the pause when only part of it fits the size window", () => {
    const cut = snapCutToPause(pauses, 4800, 5400, 8000);
    expect(cut).toBeDefined();
    expect(cut!.cutMs).toBeGreaterThanOrEqual(5400);
    expect(cut!.cutMs).toBeLessThanOrEqual(5600);
  });
});
