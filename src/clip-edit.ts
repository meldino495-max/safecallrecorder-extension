/** Drop [startSec, endSec) and join the two sides. */
export function deleteAudioRange(buffer: AudioBuffer, startSec: number, endSec: number): AudioBuffer | undefined {
  const rate = buffer.sampleRate || 48000;
  const start = Math.max(0, Math.min(buffer.length, Math.floor(startSec * rate)));
  const end = Math.max(start, Math.min(buffer.length, Math.ceil(endSec * rate)));
  if (end - start < Math.floor(rate * 0.02)) return undefined;
  const keep = buffer.length - (end - start);
  if (keep < Math.floor(rate * 0.05)) return undefined;
  const out = new AudioBuffer({ length: keep, numberOfChannels: buffer.numberOfChannels, sampleRate: rate });
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const src = buffer.getChannelData(c);
    const dst = out.getChannelData(c);
    dst.set(src.subarray(0, start), 0);
    dst.set(src.subarray(end), start);
  }
  return out;
}

/** Peak normalize target: -1 dBFS, so the loudest sample is just under full scale. */
export const NORMALIZE_PEAK = 10 ** (-1 / 20);

/**
 * Scale [startSec, endSec) so its loudest sample reaches NORMALIZE_PEAK.
 * Channels share one gain. The rest of the buffer is copied unchanged.
 */
export function normalizeAudio(buffer: AudioBuffer, startSec = 0, endSec = Number.POSITIVE_INFINITY): AudioBuffer | undefined {
  const rate = buffer.sampleRate || 48000;
  const start = Math.max(0, Math.min(buffer.length, Math.floor(startSec * rate)));
  const end = Math.max(start, Math.min(buffer.length, Math.ceil(Number.isFinite(endSec) ? endSec * rate : buffer.length)));
  if (end <= start) return undefined;
  let peak = 0;
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const data = buffer.getChannelData(c);
    for (let i = start; i < end; i++) {
      const level = Math.abs(data[i] || 0);
      if (level > peak) peak = level;
    }
  }
  if (peak < 1e-5) return undefined;
  const gain = NORMALIZE_PEAK / peak;
  if (Math.abs(gain - 1) < 0.01) return undefined;
  const out = new AudioBuffer({ length: buffer.length, numberOfChannels: buffer.numberOfChannels, sampleRate: rate });
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const src = buffer.getChannelData(c);
    const dst = out.getChannelData(c);
    dst.set(src);
    for (let i = start; i < end; i++) {
      const scaled = (src[i] || 0) * gain;
      dst[i] = scaled > 1 ? 1 : scaled < -1 ? -1 : scaled;
    }
  }
  return out;
}

/** Copy [startSec, endSec) into a new buffer. */
export function sliceAudioRange(buffer: AudioBuffer, startSec: number, endSec: number): AudioBuffer | undefined {
  const rate = buffer.sampleRate || 48000;
  const start = Math.max(0, Math.min(buffer.length, Math.floor(startSec * rate)));
  const end = Math.max(start, Math.min(buffer.length, Math.ceil(endSec * rate)));
  if (end - start < 1) return undefined;
  const out = new AudioBuffer({ length: end - start, numberOfChannels: buffer.numberOfChannels, sampleRate: rate });
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    out.getChannelData(c).set(buffer.getChannelData(c).subarray(start, end));
  }
  return out;
}

/** Remove [startSec, endSec) and insert another buffer at the cut. */
export function spliceAudio(
  buffer: AudioBuffer,
  startSec: number,
  endSec: number,
  insert?: AudioBuffer
): AudioBuffer | undefined {
  const rate = buffer.sampleRate || 48000;
  if (insert && insert.sampleRate !== rate) return undefined;
  const start = Math.max(0, Math.min(buffer.length, Math.floor(startSec * rate)));
  const end = Math.max(start, Math.min(buffer.length, Math.ceil(endSec * rate)));
  const extra = insert?.length ?? 0;
  const length = buffer.length - (end - start) + extra;
  if (length < Math.floor(rate * 0.05)) return undefined;
  const channels = Math.max(buffer.numberOfChannels, insert?.numberOfChannels ?? 1);
  const out = new AudioBuffer({ length, numberOfChannels: channels, sampleRate: rate });
  for (let c = 0; c < channels; c++) {
    const dst = out.getChannelData(c);
    const src = buffer.getChannelData(Math.min(c, buffer.numberOfChannels - 1));
    dst.set(src.subarray(0, start), 0);
    if (insert && extra > 0) dst.set(insert.getChannelData(Math.min(c, insert.numberOfChannels - 1)), start);
    dst.set(src.subarray(end), start + extra);
  }
  return out;
}

/** Keep only [startSec, endSec). */
export function cropAudioRange(buffer: AudioBuffer, startSec: number, endSec: number): AudioBuffer | undefined {
  const rate = buffer.sampleRate || 48000;
  const start = Math.max(0, Math.min(buffer.length, Math.floor(startSec * rate)));
  const end = Math.max(start, Math.min(buffer.length, Math.ceil(endSec * rate)));
  if (end - start < Math.floor(rate * 0.05)) return undefined;
  const out = new AudioBuffer({
    length: end - start,
    numberOfChannels: buffer.numberOfChannels,
    sampleRate: rate
  });
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    out.getChannelData(c).set(buffer.getChannelData(c).subarray(start, end));
  }
  return out;
}
