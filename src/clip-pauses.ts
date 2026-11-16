export type RmsFrame = { startMs: number; rms: number };

export type SpeechPause = { startMs: number; endMs: number; cutMs: number };

/** Ignore gaps inside a word. A breath between phrases is usually longer than this. */
export const MIN_SPEECH_PAUSE_MS = 280;

export function rmsFramesFromChannels(
  channels: ArrayLike<number>[],
  length: number,
  sampleRate: number,
  windowMs = 40
): RmsFrame[] {
  if (!channels.length || length <= 0 || sampleRate <= 0) return [];
  const frame = Math.max(1, Math.round((sampleRate * windowMs) / 1000));
  const frames: RmsFrame[] = [];
  for (let i = 0; i < length; i += frame) {
    const end = Math.min(length, i + frame);
    let sum = 0;
    const count = end - i;
    for (let j = i; j < end; j++) {
      let sample = 0;
      for (let c = 0; c < channels.length; c++) sample += channels[c]![j] || 0;
      sample /= channels.length;
      sum += sample * sample;
    }
    frames.push({ startMs: (i / sampleRate) * 1000, rms: Math.sqrt(sum / count) });
  }
  return frames;
}

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.floor(p * (sorted.length - 1))));
  return sorted[index]!;
}

function pausesBelow(frames: RmsFrame[], quietBelow: number, minPauseMs: number): SpeechPause[] {
  if (frames.length < 2) return [];
  const windowMs = Math.max(1, frames[1]!.startMs - frames[0]!.startMs);
  const pauses: SpeechPause[] = [];
  let runStart = -1;
  let quietest = Infinity;
  let quietestAt = 0;
  const close = (lastIndex: number) => {
    if (runStart < 0 || lastIndex < runStart) return;
    const startMs = frames[runStart]!.startMs;
    const endMs = frames[lastIndex]!.startMs + windowMs;
    if (endMs - startMs >= minPauseMs) {
      pauses.push({ startMs, endMs, cutMs: quietestAt + windowMs / 2 });
    }
    runStart = -1;
    quietest = Infinity;
  };
  for (let i = 0; i < frames.length; i++) {
    if (frames[i]!.rms <= quietBelow) {
      if (runStart < 0) runStart = i;
      if (frames[i]!.rms < quietest) {
        quietest = frames[i]!.rms;
        quietestAt = frames[i]!.startMs;
      }
    } else {
      close(i - 1);
    }
  }
  close(frames.length - 1);
  return pauses;
}

/** Quiet stretches between phrases. Short dips inside a word are ignored. */
export function findSpeechPauses(frames: RmsFrame[], minPauseMs = MIN_SPEECH_PAUSE_MS): SpeechPause[] {
  if (frames.length < 3) return [];
  const sorted = frames.map((frame) => frame.rms).sort((a, b) => a - b);
  const median = percentile(sorted, 0.5);
  const quietCluster = percentile(sorted, 0.2);
  if (median <= 0.004) return [];
  const primary = Math.min(0.03, Math.max(0.004, median * 0.4));
  const found = pausesBelow(frames, primary, minPauseMs);
  if (found.length || quietCluster >= median * 0.7) return found;
  return pausesBelow(frames, Math.min(0.03, Math.max(primary, quietCluster * 1.2)), minPauseMs);
}

/**
 * Pick a cut that stays inside a pause and inside the size window.
 * Returns undefined when every allowed moment is still speech.
 */
export function snapCutToPause(
  pauses: SpeechPause[],
  preferredMs: number,
  minMs: number,
  maxMs: number
): SpeechPause | undefined {
  let best: SpeechPause | undefined;
  let bestDist = Infinity;
  for (const pause of pauses) {
    const start = Math.max(pause.startMs, minMs);
    const end = Math.min(pause.endMs, maxMs);
    if (end - start < 120) continue;
    const cutMs = pause.cutMs >= start && pause.cutMs <= end ? pause.cutMs : (start + end) / 2;
    const dist = Math.abs(cutMs - preferredMs);
    if (dist < bestDist) {
      bestDist = dist;
      best = { startMs: pause.startMs, endMs: pause.endMs, cutMs };
    }
  }
  return best;
}
