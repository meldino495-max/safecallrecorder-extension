import { describe, expect, it } from "vitest";
import {
  CLIP_PART_LIMIT_BYTES,
  clampSplitMs,
  clipPartFileName,
  clipPartFits,
  defaultSplitMs,
  estimateMp3Bytes,
  formatSplitMinutes,
  planCustomSplit,
  planEqualPartCuts,
  planHalfSplit
} from "../src/clip-split";

const HOUR = 3_600_000;

describe("planHalfSplit", () => {
  it("keeps a short recording splittable anywhere near the middle", () => {
    const plan = planHalfSplit(30 * 60 * 1000, 64000);
    expect(plan.wholeFits).toBe(true);
    expect(plan.possible).toBe(true);
    const split = defaultSplitMs(plan);
    expect(clipPartFits(estimateMp3Bytes(64000, split))).toBe(true);
    expect(clipPartFits(estimateMp3Bytes(64000, plan.durationMs - split))).toBe(true);
  });

  it("rejects a part that is exactly 16MB or that would display as 16.0", () => {
    expect(clipPartFits(CLIP_PART_LIMIT_BYTES)).toBe(false);
    expect(clipPartFits(15_950_001)).toBe(false);
    expect(clipPartFits(15_940_000)).toBe(true);
  });

  it("places a one-hour 64 kbps cut where both halves stay under 16MB", () => {
    const plan = planHalfSplit(HOUR, 64000);
    expect(plan.possible).toBe(true);
    expect(plan.wholeFits).toBe(false);
    const split = defaultSplitMs(plan);
    expect(clipPartFits(estimateMp3Bytes(64000, split))).toBe(true);
    expect(clipPartFits(estimateMp3Bytes(64000, plan.durationMs - split))).toBe(true);
  });

  it("splits into three equal parts when each stays under 16MB", () => {
    const cuts = planEqualPartCuts(HOUR, 64000, 3);
    expect(cuts).toEqual([1_200_000, 2_400_000]);
    const edges = [0, ...(cuts ?? []), HOUR];
    for (let i = 1; i < edges.length; i++) {
      expect(clipPartFits(estimateMp3Bytes(64000, edges[i]! - edges[i - 1]!))).toBe(true);
    }
  });

  it("refuses three parts when one slice would reach 16MB", () => {
    expect(planEqualPartCuts(3 * HOUR, 64000, 3)).toBeUndefined();
  });

  it("previews equal parts and the size of each one", () => {
    const plan = planCustomSplit(HOUR, 64000, { mode: "count", count: 3 });
    expect(plan.ok).toBe(true);
    expect(plan.cuts).toEqual([1_200_000, 2_400_000]);
    expect(plan.parts).toHaveLength(3);
    expect(plan.parts.every((part) => part.fits)).toBe(true);
    expect(formatSplitMinutes(plan.maxPartMs)).toBe("33");
  });

  it("keeps a shorter last piece when splitting by minutes", () => {
    const plan = planCustomSplit(100 * 60_000, 64000, { mode: "minutes", minutes: 30 });
    expect(plan.ok).toBe(true);
    expect(plan.cuts).toEqual([30 * 60_000, 60 * 60_000, 90 * 60_000]);
    expect(plan.parts[3]!.endMs - plan.parts[3]!.startMs).toBe(10 * 60_000);
  });

  it("refuses a minute length that would reach 16MB and still previews the pieces", () => {
    const plan = planCustomSplit(2 * HOUR, 64000, { mode: "minutes", minutes: 45 });
    expect(plan.ok).toBe(false);
    expect(plan.maxPartMs).toBeLessThan(45 * 60_000);
    expect(plan.parts.length).toBeGreaterThan(1);
    expect(plan.reason).toContain("16MB");
  });

  it("refuses a cut when even the smaller half would exceed 16MB", () => {
    const plan = planHalfSplit(3 * HOUR, 64000);
    expect(plan.possible).toBe(false);
  });

  it("pulls a cut that would overflow one half back into the safe range", () => {
    const plan = planHalfSplit(HOUR, 64000);
    const clamped = clampSplitMs(plan, 1000);
    expect(clamped).toBeGreaterThanOrEqual(plan.minSplitMs);
    expect(clipPartFits(estimateMp3Bytes(64000, plan.durationMs - clamped))).toBe(true);
  });

  it("names the two downloaded files", () => {
    expect(clipPartFileName("通话:1", "上半")).toBe("通话_1_上半.mp3");
    expect(clipPartFileName("通话:1", "下半")).toBe("通话_1_下半.mp3");
  });
});
