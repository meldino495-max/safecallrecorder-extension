import { findSpeechPauses, rmsFramesFromChannels, type SpeechPause } from "./clip-pauses";
import { addSamplesToPeaks, createWavePeaks, WAVE_COLUMNS, type WavePeaks } from "./clip-waveform";
import { parseMp3FrameHeader, scanMp3Frames, skipId3v2, type Mp3FrameInfo } from "./mp3-metadata";

export type OpenedClipAudio = {
  pauses: SpeechPause[];
  durationMs: number;
  buffer?: AudioBuffer;
  mp3?: Uint8Array;
  frames?: Mp3FrameInfo[];
  peaks?: WavePeaks;
};

function samplesPerFrame(frame: Mp3FrameInfo): number {
  return frame.mpegVersion === 1 ? 1152 : 576;
}

export function mp3FrameDurationMs(frame: Mp3FrameInfo): number {
  return (samplesPerFrame(frame) / frame.sampleRate) * 1000;
}

export function mp3DurationMs(frames: Mp3FrameInfo[]): number {
  return frames.reduce((sum, frame) => sum + mp3FrameDurationMs(frame), 0);
}

function isInfoFrame(data: Uint8Array, frame: Mp3FrameInfo): boolean {
  const off = frame.offset + 4 + frame.sideInfoLen;
  if (off + 4 > data.length) return false;
  const tag = String.fromCharCode(data[off]!, data[off + 1]!, data[off + 2]!, data[off + 3]!);
  return tag === "Info" || tag === "Xing";
}

function playableFrames(data: Uint8Array): Mp3FrameInfo[] {
  const { frames } = scanMp3Frames(data, skipId3v2(data));
  return frames.filter((frame, index) => index > 0 || !isInfoFrame(data, frame));
}

async function tryDecode(ctx: AudioContext, bytes: Uint8Array): Promise<AudioBuffer | undefined> {
  try {
    const copy = bytes.slice();
    return await ctx.decodeAudioData(copy.buffer);
  } catch {
    return undefined;
  }
}

function standaloneBuffer(buffer: AudioBuffer): AudioBuffer {
  const out = new AudioBuffer({
    length: buffer.length,
    numberOfChannels: buffer.numberOfChannels,
    sampleRate: buffer.sampleRate
  });
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    out.copyToChannel(buffer.getChannelData(c).slice(), c);
  }
  return out;
}

function pausesFromBuffer(buffer: AudioBuffer): SpeechPause[] {
  const channels: Float32Array[] = [];
  for (let c = 0; c < buffer.numberOfChannels; c++) channels.push(buffer.getChannelData(c));
  return findSpeechPauses(rmsFramesFromChannels(channels, buffer.length, buffer.sampleRate || 48000));
}

function concatDecoded(parts: AudioBuffer[], sampleRate: number, channelCount: number): AudioBuffer {
  const length = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new AudioBuffer({ length, numberOfChannels: channelCount, sampleRate });
  let offset = 0;
  for (const part of parts) {
    for (let c = 0; c < channelCount; c++) {
      const src = part.getChannelData(Math.min(c, part.numberOfChannels - 1));
      out.getChannelData(c).set(src, offset);
    }
    offset += part.length;
  }
  return out;
}

async function pausesFromFrameChunks(
  ctx: AudioContext,
  data: Uint8Array,
  frames: Mp3FrameInfo[],
  onProgress?: (msg: string) => void
): Promise<{ pauses: SpeechPause[]; peaks: WavePeaks; buffer?: AudioBuffer }> {
  const windows: { startMs: number; rms: number }[] = [];
  let peaks = createWavePeaks(mp3DurationMs(frames));
  let shaped = false;
  const pieces: AudioBuffer[] = [];
  let channelCount = 1;
  let sampleRate = frames[0]?.sampleRate || 44100;
  let timeMs = 0;
  let index = 0;
  while (index < frames.length) {
    const start = index;
    const startMs = timeMs;
    let samples = 0;
    let byteLength = 0;
    const rate = frames[index]!.sampleRate || 44100;
    while (index < frames.length && samples < rate * 8) {
      const frame = frames[index]!;
      samples += samplesPerFrame(frame);
      byteLength += frame.frameLength;
      timeMs += mp3FrameDurationMs(frame);
      index += 1;
    }
    const first = frames[start]!;
    const slice = data.subarray(first.offset, first.offset + byteLength);
    const decoded = await tryDecode(ctx, slice);
    if (decoded) {
      sampleRate = decoded.sampleRate || sampleRate;
      channelCount = Math.max(channelCount, decoded.numberOfChannels);
      pieces.push(decoded);
      if (!shaped) {
        peaks = createWavePeaks(mp3DurationMs(frames), WAVE_COLUMNS, Math.max(1, decoded.numberOfChannels));
        shaped = true;
      }
      for (let c = 0; c < decoded.numberOfChannels; c++) {
        addSamplesToPeaks(peaks, decoded.getChannelData(c), decoded.sampleRate || rate, startMs, c);
      }
      for (const frame of rmsFramesFromChannels(
        Array.from({ length: decoded.numberOfChannels }, (_, c) => decoded.getChannelData(c)),
        decoded.length,
        decoded.sampleRate || rate
      )) {
        windows.push({ startMs: startMs + frame.startMs, rms: frame.rms });
      }
    } else {
      const chunkMs = timeMs - startMs;
      const silentLen = Math.max(1, Math.round((chunkMs / 1000) * sampleRate));
      pieces.push(new AudioBuffer({ length: silentLen, numberOfChannels: channelCount, sampleRate }));
      for (let t = 0; t < chunkMs; t += 40) windows.push({ startMs: startMs + t, rms: 1 });
    }
    if (index % 40 === 0) onProgress?.(`正在分段读取 MP3… ${Math.round((index / frames.length) * 100)}%`);
  }
  let buffer: AudioBuffer | undefined;
  try {
    if (pieces.length) buffer = standaloneBuffer(concatDecoded(pieces, sampleRate, channelCount));
  } catch {
    buffer = undefined;
  }
  return { pauses: findSpeechPauses(windows), peaks, buffer };
}

export function mp3CutIndex(frames: Mp3FrameInfo[], splitMs: number): number {
  if (frames.length < 2) throw new Error("MP3 太短，无法切开");
  let elapsed = 0;
  let index = frames.length - 1;
  for (let i = 0; i < frames.length; i++) {
    if (elapsed >= splitMs) {
      index = i;
      break;
    }
    elapsed += mp3FrameDurationMs(frames[i]!);
  }
  return Math.min(frames.length - 1, Math.max(1, index));
}

/** Cut on a frame boundary. The bytes before the first frame stay with the upper half. */
export function splitMp3AtMs(data: Uint8Array, frames: Mp3FrameInfo[], splitMs: number): { upper: Uint8Array; lower: Uint8Array } {
  const cut = frames[mp3CutIndex(frames, splitMs)]!.offset;
  return { upper: data.slice(0, cut), lower: data.slice(cut) };
}

/** Slice one MP3 into the ranges between ascending cut times. */
export function sliceMp3Parts(data: Uint8Array, frames: Mp3FrameInfo[], cutsMs: number[]): Uint8Array[] {
  const cuts = [...cutsMs].filter((cut) => cut > 0).sort((a, b) => a - b);
  const offsets = cuts.map((cut) => frames[mp3CutIndex(frames, cut)]!.offset);
  const bounds = [0, ...offsets, data.length];
  const parts: Uint8Array[] = [];
  for (let i = 1; i < bounds.length; i++) {
    const start = bounds[i - 1]!;
    const end = Math.max(start, bounds[i]!);
    parts.push(data.slice(start, end));
  }
  return parts;
}

/**
 * Open a dropped file. A long or unusual MP3 is read in pieces when the browser
 * cannot decode the whole file at once.
 */
export async function openDroppedAudio(file: File, onProgress?: (msg: string) => void): Promise<OpenedClipAudio> {
  const data = new Uint8Array(await file.arrayBuffer());
  const ctx = new AudioContext();
  try {
    const full = await tryDecode(ctx, data);
    if (full && full.length > 0) {
      const buffer = standaloneBuffer(full);
      return { buffer, pauses: pausesFromBuffer(buffer), durationMs: buffer.duration * 1000 };
    }

    const frames = playableFrames(data);
    if (frames.length >= 2) {
      const trimmed = data.subarray(frames[0]!.offset);
      const withoutPrefix = await tryDecode(ctx, trimmed);
      if (withoutPrefix && withoutPrefix.length > 0) {
        const buffer = standaloneBuffer(withoutPrefix);
        return { buffer, pauses: pausesFromBuffer(buffer), durationMs: buffer.duration * 1000 };
      }
      onProgress?.("整段一次读不开，改为分段读取这个 MP3…");
      const analyzed = await pausesFromFrameChunks(ctx, data, frames, onProgress);
      return {
        mp3: data,
        frames,
        buffer: analyzed.buffer,
        pauses: analyzed.pauses,
        peaks: analyzed.peaks,
        durationMs: analyzed.buffer?.duration ? analyzed.buffer.duration * 1000 : mp3DurationMs(frames)
      };
    }

    if (parseMp3FrameHeader(data, skipId3v2(data)) || file.name.toLowerCase().endsWith(".mp3")) {
      throw new Error("这是 MP3，但浏览器解不开里面的音频。请用播放软件另存一次，再拖进来。");
    }
    throw new Error("这个文件解不开。请换一个能正常播放的 MP3、WAV 或 M4A。");
  } finally {
    await ctx.close().catch(() => undefined);
  }
}
