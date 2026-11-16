import { estimateMp3Mb, resolveBitrate } from "./bitrate-presets";
import { sanitizeFileBase } from "./filename";

/** 16MB in decimal bytes, the same unit as estimateMp3Mb. */
export const CLIP_PART_LIMIT_BYTES = 16_000_000;

/**
 * One-decimal labels round 15.95 MB up to 16.0.
 * Planning stays under 15.9 MB so a finished file is not shown as 16MB.
 */
export const CLIP_PART_PLAN_BYTES = 15_900_000;

/** True only when the part is strictly under 16MB and does not display as 16.0. */
export function clipPartFits(bytes: number, limitBytes = CLIP_PART_LIMIT_BYTES): boolean {
  if (!(bytes < limitBytes)) return false;
  const shown = Number((bytes / 1_000_000).toFixed(1));
  const limitShown = Number((limitBytes / 1_000_000).toFixed(1));
  return shown < limitShown;
}

export function estimateMp3Bytes(bitrate: number, durationMs: number): number {
  return estimateMp3Mb(resolveBitrate(bitrate), durationMs) * 1_000_000;
}

export type HalfSplitPlan = {
  durationMs: number;
  bitrate: number;
  minSplitMs: number;
  maxSplitMs: number;
  /** A cut exists that keeps both halves under the limit. */
  possible: boolean;
  /** The whole recording is already under the limit. */
  wholeFits: boolean;
};

function minPartMs(durationMs: number): number {
  return Math.min(1000, Math.max(200, durationMs / 20));
}

/**
 * One cut into an upper half and a lower half.
 * The allowed cut sits where both estimated sizes stay under 16MB.
 */
export function planHalfSplit(
  durationMs: number,
  bitrate: number,
  limitBytes = CLIP_PART_LIMIT_BYTES,
  knownBytes?: number
): HalfSplitPlan {
  const duration = Math.max(0, durationMs);
  const resolved = resolveBitrate(bitrate);
  const wholeBytes = knownBytes && knownBytes > 0 ? knownBytes : estimateMp3Bytes(resolved, duration);
  const edge = minPartMs(duration);
  const empty: HalfSplitPlan = {
    durationMs: duration,
    bitrate: resolved,
    minSplitMs: duration / 2,
    maxSplitMs: duration / 2,
    possible: false,
    wholeFits: false
  };
  if (duration < edge * 2 || wholeBytes <= 0) return empty;

  const wholeFits = clipPartFits(wholeBytes, limitBytes);
  if (wholeFits) {
    return {
      durationMs: duration,
      bitrate: resolved,
      minSplitMs: edge,
      maxSplitMs: duration - edge,
      possible: true,
      wholeFits: true
    };
  }

  const bytesPerMs = wholeBytes / duration;
  const budget = Math.min(CLIP_PART_PLAN_BYTES, limitBytes - 1);
  const maxPartMs = budget / bytesPerMs;
  const minSplit = duration - maxPartMs;
  const maxSplit = maxPartMs;
  const minSplitMs = Math.max(edge, minSplit);
  const maxSplitMs = Math.min(duration - edge, maxSplit);
  if (!(minSplitMs < maxSplitMs)) return empty;
  return {
    durationMs: duration,
    bitrate: resolved,
    minSplitMs,
    maxSplitMs,
    possible: true,
    wholeFits: false
  };
}

/** Middle of the range where both halves stay under 16MB. */
export function defaultSplitMs(plan: HalfSplitPlan): number {
  if (!plan.possible) return plan.durationMs / 2;
  return (plan.minSplitMs + plan.maxSplitMs) / 2;
}

export function clampSplitMs(plan: HalfSplitPlan, splitMs: number): number {
  if (!plan.possible) return plan.durationMs / 2;
  return Math.min(plan.maxSplitMs, Math.max(plan.minSplitMs, splitMs));
}

export function clipPartFileName(displayName: string, part: string): string {
  const base = sanitizeFileBase(displayName) || "录音";
  return `${base}_${part}.mp3`;
}

/** One click can download at most this many files. */
export const MAX_SPLIT_PARTS = 24;

export type SplitRequest = { mode: "count"; count: number } | { mode: "minutes"; minutes: number };

export type SplitPartPreview = {
  startMs: number;
  endMs: number;
  bytes: number;
  fits: boolean;
};

export type SplitPlan = {
  bitrate: number;
  durationMs: number;
  wholeBytes: number;
  /** Longest slice that stays under the 16MB planning budget. */
  maxPartMs: number;
  parts: SplitPartPreview[];
  cuts: number[];
  ok: boolean;
  reason: string;
};

function partBudgetBytes(): number {
  return Math.min(CLIP_PART_PLAN_BYTES, CLIP_PART_LIMIT_BYTES - 1);
}

/** Rough minute label for the longest safe slice, such as "33" or "8.5". */
export function formatSplitMinutes(ms: number): string {
  const minutes = Math.max(0, ms) / 60_000;
  if (minutes >= 10) return String(Math.floor(minutes));
  const tenths = Math.floor(minutes * 10) / 10;
  return tenths.toFixed(1).replace(/\.0$/, "");
}

function previewParts(duration: number, bitrate: number, cuts: number[]): SplitPartPreview[] {
  const bounds = [0, ...cuts, duration];
  const parts: SplitPartPreview[] = [];
  for (let i = 1; i < bounds.length; i++) {
    const startMs = bounds[i - 1]!;
    const endMs = bounds[i]!;
    const bytes = estimateMp3Bytes(bitrate, endMs - startMs);
    parts.push({ startMs, endMs, bytes, fits: clipPartFits(bytes) });
  }
  return parts;
}

function blankPlan(bitrate: number, durationMs: number, wholeBytes: number, maxPartMs: number, reason: string): SplitPlan {
  return { bitrate, durationMs, wholeBytes, maxPartMs, parts: [], cuts: [], ok: false, reason };
}

/**
 * Equal pieces, or slices of about N minutes with a shorter last piece.
 * `ok` is false when any piece would reach 16MB or the recording is too short to split.
 */
export function planCustomSplit(durationMs: number, bitrate: number, request: SplitRequest, knownBytes?: number): SplitPlan {
  const duration = Math.max(0, durationMs);
  const resolved = resolveBitrate(bitrate);
  const wholeBytes = knownBytes && knownBytes > 0 ? knownBytes : estimateMp3Bytes(resolved, duration);
  const bytesPerMs = duration > 0 && wholeBytes > 0 ? wholeBytes / duration : 0;
  const maxPartMs = bytesPerMs > 0 ? partBudgetBytes() / bytesPerMs : duration;
  const edge = minPartMs(duration);
  const fail = (reason: string, cuts: number[] = []) => {
    const plan = blankPlan(resolved, duration, wholeBytes, maxPartMs, reason);
    if (cuts.length) {
      plan.cuts = cuts;
      plan.parts = previewParts(duration, resolved, cuts);
    }
    return plan;
  };

  if (duration < edge * 2 || wholeBytes <= 0) return fail("录音太短，不用拆。");

  let cuts: number[] = [];
  if (request.mode === "count") {
    const count = Math.round(request.count);
    if (!Number.isFinite(count) || count < 2) return fail("至少分成 2 份。");
    if (count > MAX_SPLIT_PARTS) return fail(`一次最多拆成 ${MAX_SPLIT_PARTS} 份。`);
    const sliceMs = duration / count;
    if (sliceMs < edge) return fail("录音太短，分不出这么多段。");
    let previous = 0;
    for (let i = 1; i < count; i++) {
      const cut = Math.round(sliceMs * i);
      if (cut - previous < edge || cut >= duration) return fail("录音太短，分不出这么多段。");
      cuts.push(cut);
      previous = cut;
    }
    if (duration - previous < edge) return fail("录音太短，分不出这么多段。");
  } else {
    const minutes = request.minutes;
    if (!Number.isFinite(minutes) || minutes <= 0) return fail("请填写每份大约多少分钟。");
    const sliceMs = Math.round(minutes * 60_000);
    if (sliceMs < edge) return fail("每份时间太短。");
    if (duration <= sliceMs) return fail("整段不到这么长，不用拆。可以把每份时间改短。");
    const count = Math.ceil(duration / sliceMs);
    if (count > MAX_SPLIT_PARTS) {
      return fail(`这样大约会拆成 ${count} 份，一次最多 ${MAX_SPLIT_PARTS} 份。请把每份时间加长。`);
    }
    for (let t = sliceMs; t <= duration - edge; t += sliceMs) cuts.push(t);
    if (!cuts.length) return fail("整段差不多就是一份，不用拆。");
  }

  const parts = previewParts(duration, resolved, cuts);
  if (parts.some((part) => !part.fits)) {
    return fail(
      `这个音质每段最长约 ${formatSplitMinutes(maxPartMs)} 分钟，再长会达到 16MB。请把音质调低，或把每段改短。`,
      cuts
    );
  }
  return {
    bitrate: resolved,
    durationMs: duration,
    wholeBytes,
    maxPartMs,
    parts,
    cuts,
    ok: true,
    reason: ""
  };
}

/**
 * Equal cuts. Undefined when any part would reach 16MB or a part would be too short.
 */
export function planEqualPartCuts(
  durationMs: number,
  bitrate: number,
  partCount: number,
  knownBytes?: number
): number[] | undefined {
  if (partCount < 2) return undefined;
  const plan = planCustomSplit(durationMs, bitrate, { mode: "count", count: partCount }, knownBytes);
  return plan.ok ? plan.cuts : undefined;
}
