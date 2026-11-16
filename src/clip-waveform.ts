export const WAVE_COLUMNS = 4800;

export type WaveChannel = { min: Float32Array; max: Float32Array };

export type WavePeaks = {
  durationMs: number;
  channels: WaveChannel[];
};

export type WaveView = { startMs: number; endMs: number };

export function createWavePeaks(durationMs: number, columns = WAVE_COLUMNS, channelCount = 1): WavePeaks {
  const count = Math.max(1, channelCount);
  const channels: WaveChannel[] = [];
  for (let c = 0; c < count; c++) {
    const min = new Float32Array(columns);
    const max = new Float32Array(columns);
    min.fill(1);
    max.fill(-1);
    channels.push({ min, max });
  }
  return { durationMs: Math.max(1, durationMs), channels };
}

/** Fold every sample into min/max columns. Untouched columns stay empty (min > max). */
export function addSamplesToPeaks(
  peaks: WavePeaks,
  samples: ArrayLike<number>,
  sampleRate: number,
  startMs: number,
  channel = 0
): void {
  const ch = peaks.channels[Math.min(channel, peaks.channels.length - 1)];
  const n = samples.length;
  if (!ch || n <= 0 || sampleRate <= 0 || peaks.durationMs <= 0) return;
  const cols = ch.min.length;
  const durSec = peaks.durationMs / 1000;
  const startSec = startMs / 1000;
  let col = -1;
  let lo = 1;
  let hi = -1;
  const flush = () => {
    if (col < 0) return;
    if (lo < ch.min[col]!) ch.min[col] = lo;
    if (hi > ch.max[col]!) ch.max[col] = hi;
  };
  for (let i = 0; i < n; i++) {
    const t = startSec + i / sampleRate;
    let next = Math.floor((t / durSec) * cols);
    if (next < 0) next = 0;
    if (next >= cols) next = cols - 1;
    if (next !== col) {
      flush();
      col = next;
      lo = 1;
      hi = -1;
    }
    const v = samples[i] || 0;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  flush();
}

export function peaksFromBuffer(buffer: AudioBuffer, columns = 0): WavePeaks {
  const count =
    columns >= 2 ? columns : Math.min(200_000, Math.max(8_000, Math.ceil((buffer.duration || 1) * 100)));
  const channelCount = Math.max(1, buffer.numberOfChannels);
  const peaks = createWavePeaks(buffer.duration * 1000, count, channelCount);
  const length = buffer.length;
  const samplesPerCol = length / count;
  for (let c = 0; c < channelCount; c++) {
    const data = buffer.getChannelData(c);
    const ch = peaks.channels[c]!;
    for (let col = 0; col < count; col++) {
      const i0 = Math.floor(col * samplesPerCol);
      const i1 = Math.max(i0 + 1, Math.min(length, Math.floor((col + 1) * samplesPerCol)));
      let lo = 1;
      let hi = -1;
      for (let i = i0; i < i1; i++) {
        const v = data[i] || 0;
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      ch.min[col] = lo;
      ch.max[col] = hi;
    }
  }
  return peaks;
}

export function timeToX(ms: number, viewStart: number, viewEnd: number, width: number): number {
  const span = Math.max(1, viewEnd - viewStart);
  return ((ms - viewStart) / span) * width;
}

export function xToTime(x: number, viewStart: number, viewEnd: number, width: number): number {
  const span = Math.max(1, viewEnd - viewStart);
  return viewStart + (x / Math.max(1, width)) * span;
}

export function formatClipClock(ms: number, tenths = true): string {
  const clamped = Math.max(0, ms);
  const totalSec = Math.floor(clamped / 1000);
  const frac = Math.floor((clamped % 1000) / 100);
  const s = totalSec % 60;
  const m = Math.floor(totalSec / 60) % 60;
  const h = Math.floor(totalSec / 3600);
  const pad = (n: number) => String(n).padStart(2, "0");
  const body = tenths ? `${pad(m)}:${pad(s)}.${frac}` : `${pad(m)}:${pad(s)}`;
  return h > 0 ? `${h}:${body}` : body;
}

export function rulerStepMs(spanMs: number): number {
  const steps = [100, 200, 500, 1000, 2000, 5000, 10000, 15000, 30000, 60000, 120000, 300000, 600000];
  const target = Math.max(1, spanMs) / 8;
  return steps.find((step) => step >= target) ?? 600000;
}

const WAVE_INK = "#06a986";
const WAVE_GRID = "#203030";

export type WaveGap = { startMs: number; endMs: number };

function fillWaveBackdrop(ctx: CanvasRenderingContext2D, view: WaveView, width: number, height: number, lanes: number): number {
  const count = Math.max(1, lanes);
  const laneH = height / count;
  ctx.fillStyle = "#000000";
  ctx.fillRect(0, 0, width, height);
  for (let lane = 0; lane < count; lane++) {
    const top = lane * laneH;
    const fade = ctx.createLinearGradient(0, top, 0, top + laneH);
    fade.addColorStop(0, "#002020");
    fade.addColorStop(0.5, "#000000");
    fade.addColorStop(1, "#002020");
    ctx.fillStyle = fade;
    ctx.fillRect(0, top, width, laneH);
  }
  ctx.strokeStyle = WAVE_GRID;
  ctx.lineWidth = 1;
  ctx.beginPath();
  if (view.endMs > view.startMs) {
    const step = rulerStepMs(view.endMs - view.startMs);
    const first = Math.ceil(view.startMs / step) * step;
    for (let t = first; t <= view.endMs; t += step) {
      const x = timeToX(t, view.startMs, view.endMs, width);
      ctx.moveTo(x + 0.5, 0);
      ctx.lineTo(x + 0.5, height);
    }
  }
  for (let lane = 0; lane < count; lane++) {
    const mid = lane * laneH + laneH / 2;
    const half = laneH / 2;
    for (const frac of [-2 / 3, -1 / 3, 1 / 3, 2 / 3]) {
      const y = mid - frac * half;
      ctx.moveTo(0, y + 0.5);
      ctx.lineTo(width, y + 0.5);
    }
  }
  ctx.stroke();
  if (count > 1) {
    ctx.strokeStyle = "#141e1e";
    ctx.beginPath();
    for (let lane = 1; lane < count; lane++) {
      ctx.moveTo(0, lane * laneH + 0.5);
      ctx.lineTo(width, lane * laneH + 0.5);
    }
    ctx.stroke();
  }
  return laneH;
}

/** A pixel that sits inside a detected pause is drawn as silence, so the gap stays visible. */
function pixelIsQuiet(gaps: WaveGap[], startMs: number, endMs: number): boolean {
  if (!gaps.length) return false;
  const span = Math.max(1, endMs - startMs);
  for (const gap of gaps) {
    const overlap = Math.min(gap.endMs, endMs) - Math.max(gap.startMs, startMs);
    if (overlap >= span * 0.45) return true;
  }
  return false;
}

function paintColumn(
  ctx: CanvasRenderingContext2D,
  x: number,
  lane: number,
  laneH: number,
  lo: number,
  hi: number
): void {
  const mid = lane * laneH + laneH / 2;
  const half = laneH / 2;
  const yTop = mid - Math.max(-1, Math.min(1, hi)) * half;
  const yBot = mid - Math.max(-1, Math.min(1, lo)) * half;
  ctx.fillRect(x, Math.min(yTop, yBot), 1, Math.max(1, Math.abs(yBot - yTop)));
}

/**
 * Centered min/max waveform: dark field, teal shape, zero in the middle.
 * Sample ±1 fills the lane. Detected pauses are drawn flat so blanks stay visible.
 */
export function drawWaveform(
  ctx: CanvasRenderingContext2D,
  peaks: WavePeaks,
  view: WaveView,
  width: number,
  height: number,
  gaps: WaveGap[] = []
): void {
  const channels = peaks.channels.slice(0, 2);
  const laneH = fillWaveBackdrop(ctx, view, width, height, Math.max(1, channels.length));
  const cols = channels[0]?.max.length ?? 0;
  if (!cols || width < 1 || peaks.durationMs <= 0) return;
  ctx.fillStyle = WAVE_INK;
  for (let x = 0; x < width; x++) {
    const t0 = xToTime(x, view.startMs, view.endMs, width);
    const t1 = xToTime(x + 1, view.startMs, view.endMs, width);
    const quiet = pixelIsQuiet(gaps, t0, t1);
    let col = Math.floor(((t0 + t1) / 2 / peaks.durationMs) * cols);
    if (col < 0) col = 0;
    if (col >= cols) col = cols - 1;
    for (let lane = 0; lane < channels.length; lane++) {
      const channel = channels[lane]!;
      const lo = quiet ? 0 : channel.min[col]!;
      const hi = quiet ? 0 : channel.max[col]!;
      paintColumn(ctx, x, lane, laneH, lo > hi ? 0 : lo, lo > hi ? 0 : hi);
    }
  }
}

/** Zoomed in, Ocenaudio draws each sample. Far out, it draws the min/max shape. */
export function useSampleTrace(samplesPerPixel: number): boolean {
  return samplesPerPixel <= 100;
}

function drawSampleTrace(
  ctx: CanvasRenderingContext2D,
  data: Float32Array[],
  rate: number,
  length: number,
  view: WaveView,
  width: number,
  laneH: number
): void {
  let i0 = Math.floor((view.startMs / 1000) * rate) - 1;
  let i1 = Math.ceil((view.endMs / 1000) * rate) + 1;
  if (i0 < 0) i0 = 0;
  if (i1 >= length) i1 = length - 1;
  if (i1 < i0) return;
  ctx.lineWidth = 1;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  for (let lane = 0; lane < data.length; lane++) {
    const mid = lane * laneH + laneH / 2;
    const half = laneH / 2;
    const samples = data[lane]!;
    ctx.strokeStyle = "#990000";
    ctx.beginPath();
    ctx.moveTo(0, mid + 0.5);
    ctx.lineTo(width, mid + 0.5);
    ctx.stroke();
    ctx.strokeStyle = WAVE_INK;
    ctx.beginPath();
    for (let i = i0; i <= i1; i++) {
      const x = timeToX((i / rate) * 1000, view.startMs, view.endMs, width);
      const y = mid - Math.max(-1, Math.min(1, samples[i] || 0)) * half;
      if (i === i0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
}

/** Read the visible window straight from the samples, one column per screen pixel. */
export function drawWaveformFromBuffer(
  ctx: CanvasRenderingContext2D,
  buffer: AudioBuffer,
  view: WaveView,
  width: number,
  height: number,
  gaps: WaveGap[] = []
): void {
  const channelCount = Math.min(2, Math.max(1, buffer.numberOfChannels));
  const laneH = fillWaveBackdrop(ctx, view, width, height, channelCount);
  const data: Float32Array[] = [];
  for (let c = 0; c < channelCount; c++) data.push(buffer.getChannelData(c));
  const rate = buffer.sampleRate || 48000;
  const length = buffer.length;
  if (width < 1 || length < 1) return;
  const samplesInView = ((view.endMs - view.startMs) / 1000) * rate;
  if (useSampleTrace(samplesInView / width)) {
    drawSampleTrace(ctx, data, rate, length, view, width, laneH);
    return;
  }
  ctx.fillStyle = WAVE_INK;
  for (let x = 0; x < width; x++) {
    const t0 = xToTime(x, view.startMs, view.endMs, width);
    const t1 = xToTime(x + 1, view.startMs, view.endMs, width);
    const quiet = pixelIsQuiet(gaps, t0, t1);
    let i0 = Math.floor((t0 / 1000) * rate);
    let i1 = Math.ceil((t1 / 1000) * rate);
    if (i0 < 0) i0 = 0;
    if (i1 > length) i1 = length;
    if (i1 <= i0) i1 = Math.min(length, i0 + 1);
    const span = i1 - i0;
    const step = span > 6000 ? Math.max(1, Math.floor(span / 96)) : 1;
    for (let lane = 0; lane < channelCount; lane++) {
      let lo = 0;
      let hi = 0;
      if (!quiet) {
        lo = 1;
        hi = -1;
        const samples = data[lane]!;
        for (let i = i0; i < i1; i += step) {
          const v = samples[i] || 0;
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
        if (lo > hi) {
          lo = 0;
          hi = 0;
        }
      }
      paintColumn(ctx, x, lane, laneH, lo, hi);
    }
  }
}

/** Right-hand sample scale, matching Ocenaudio's ±30000 axis. */
export function drawAmplitudeScale(ctx: CanvasRenderingContext2D, width: number, height: number, lanes: number): void {
  ctx.fillStyle = "#000000";
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = "#8aa39c";
  ctx.font = "11px Segoe UI, sans-serif";
  ctx.textAlign = "right";
  const count = Math.max(1, lanes);
  const laneH = height / count;
  const marks = [30000, 15000, 0, -15000, -30000];
  for (let lane = 0; lane < count; lane++) {
    const top = lane * laneH;
    const mid = top + laneH / 2;
    const half = laneH / 2;
    for (const mark of marks) {
      const y = mid - (mark / 32768) * half;
      if (y < top + 10 || y > top + laneH - 2) continue;
      const label = mark > 0 ? `+${mark}` : String(mark);
      ctx.fillText(label, width - 6, y + 4);
    }
  }
}

export function drawRuler(ctx: CanvasRenderingContext2D, view: WaveView, width: number, height: number): void {
  ctx.fillStyle = "#000000";
  ctx.fillRect(0, 0, width, height);
  ctx.font = "12px Segoe UI, sans-serif";
  ctx.fillStyle = "#d5ddd9";
  ctx.strokeStyle = "rgba(213,221,217,0.45)";
  ctx.lineWidth = 1;
  const step = rulerStepMs(view.endMs - view.startMs);
  const first = Math.ceil(view.startMs / step) * step;
  const withTenths = step < 1000;
  for (let t = first; t <= view.endMs; t += step) {
    const x = timeToX(t, view.startMs, view.endMs, width);
    ctx.beginPath();
    ctx.moveTo(x, height - 7);
    ctx.lineTo(x, height);
    ctx.stroke();
    ctx.fillText(formatClipClock(t, withTenths), Math.min(width - 64, x + 4), 15);
  }
}

export function drawMarker(
  ctx: CanvasRenderingContext2D,
  x: number,
  width: number,
  height: number,
  color: string,
  label?: string
): void {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(x, 0);
  ctx.lineTo(x, height);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(x - 7, 0);
  ctx.lineTo(x + 7, 0);
  ctx.lineTo(x, 12);
  ctx.closePath();
  ctx.fill();
  if (label) {
    ctx.font = "12px Segoe UI, sans-serif";
    const textW = ctx.measureText(label).width;
    const left = x + 10 + textW > width ? x - 10 - textW : x + 10;
    ctx.fillText(label, left, 24);
  }
  ctx.restore();
}
