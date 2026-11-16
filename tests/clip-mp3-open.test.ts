import { describe, expect, it } from "vitest";
import { scanMp3Frames } from "../src/mp3-metadata";
import { mp3DurationMs, splitMp3AtMs } from "../src/clip-mp3-open";

function mpeg1Frame(): Uint8Array {
  const frame = new Uint8Array(417);
  frame[0] = 0xff;
  frame[1] = 0xfb;
  frame[2] = 0x90;
  frame[3] = 0x00;
  return frame;
}

describe("splitMp3AtMs", () => {
  it("cuts a real MP3 frame list into two non-empty parts", () => {
    const data = new Uint8Array(417 * 8);
    for (let i = 0; i < 8; i++) data.set(mpeg1Frame(), i * 417);
    const { frames } = scanMp3Frames(data);
    expect(frames).toHaveLength(8);
    const mid = mp3DurationMs(frames) / 2;
    const parts = splitMp3AtMs(data, frames, mid);
    expect(parts.upper.byteLength).toBeGreaterThan(0);
    expect(parts.lower.byteLength).toBeGreaterThan(0);
    expect(parts.upper.byteLength + parts.lower.byteLength).toBe(data.byteLength);
    expect(parts.upper[0]).toBe(0xff);
    expect(parts.lower[0]).toBe(0xff);
  });
});
