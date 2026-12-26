import { describe, expect, it } from "vitest";
import { liveMp3Covers, type LiveMp3Result } from "../src/live-mp3";

function result(durationMs: number, activeMs: number, bytes = 64_000): LiveMp3Result {
  return { blob: new Blob([new Uint8Array(bytes)]), durationMs, activeMs, bitrate: 64000 };
}

describe("liveMp3Covers", () => {
  it("accepts a live MP3 that heard the whole recording", () => {
    expect(liveMp3Covers(result(3_600_000, 3_600_400))).toBe(true);
  });

  it("falls back when the live MP3 missed part of the recording", () => {
    expect(liveMp3Covers(result(3_000_000, 3_600_000))).toBe(false);
  });

  it("falls back when nothing usable was encoded", () => {
    expect(liveMp3Covers(result(500, 600))).toBe(false);
    expect(liveMp3Covers(result(60_000, 60_000, 100))).toBe(false);
  });
});
