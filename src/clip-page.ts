import { BITRATE_PRESETS, DEFAULT_BITRATE, resolveBitrate } from "./bitrate-presets";
import { cropAudioRange, deleteAudioRange, normalizeAudio, sliceAudioRange, spliceAudio } from "./clip-edit";
import { loadClipJob, type ClipJobRecord } from "./clip-job";
import { mp3CutIndex, openDroppedAudio, sliceMp3Parts, splitMp3AtMs } from "./clip-mp3-open";
import { findSpeechPauses, rmsFramesFromChannels, snapCutToPause, type SpeechPause } from "./clip-pauses";
import {
  CLIP_PART_LIMIT_BYTES,
  clipPartFileName,
  clipPartFits,
  clampSplitMs,
  defaultSplitMs,
  estimateMp3Bytes,
  planCustomSplit,
  planHalfSplit,
  type SplitPlan
} from "./clip-split";
import {
  drawAmplitudeScale,
  drawMarker,
  drawRuler,
  drawWaveform,
  drawWaveformFromBuffer,
  formatClipClock,
  peaksFromBuffer,
  timeToX,
  xToTime,
  type WavePeaks,
  type WaveView
} from "./clip-waveform";
import { getMp3BlobForSession } from "./download/mp3-download-service";
import { prepareOriginalExport } from "./download/original-download-service";
import { saveDownloadBlob } from "./download-save";
import {
  encodeDecodedAudioToMp3,
  splitDecodedAudioToMp3Parts,
  splitDecodedAudioToMp3s,
  splitSessionToMp3Parts,
  splitSessionToMp3s
} from "./export-manager";
import { applyAudioOutput, listAudioOutputs, pickAudioOutput, type AudioOutputChoice } from "./output-device";
import type { Mp3FrameInfo } from "./mp3-metadata";
import { StorageManager } from "./storage-manager";

type ClipPlayer = {
  currentSec(): number;
  play(fromSec?: number): Promise<void>;
  pause(): void;
  seek(sec: number): void;
  setSink(id: string): Promise<void>;
  setVolume(level: number): void;
};

type LoadedClip = {
  name: string;
  durationMs: number;
  pauses: SpeechPause[];
  peaks: WavePeaks;
  buffer?: AudioBuffer;
  mp3?: Uint8Array;
  frames?: Mp3FrameInfo[];
  sessionId?: string;
  byteSplit: boolean;
  previewBlob?: Blob;
  bitrate: number;
};

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const audio = $<HTMLAudioElement>("clipAudio");
const wave = $<HTMLCanvasElement>("clipWave");
const ruler = $<HTMLCanvasElement>("clipRuler");
const overview = $<HTMLCanvasElement>("clipOverview");
const playBtn = $<HTMLButtonElement>("clipPlay");
const pauseBtn = $<HTMLButtonElement>("clipPause");
const exportBtn = $<HTMLButtonElement>("clipExport");
const rateSelect = $<HTMLSelectElement>("clipRate");
const deviceSelect = $<HTMLSelectElement>("clipDevice");
const volumeInput = $<HTMLInputElement>("clipVolume");
const volumeReadout = $("clipVolumeReadout");
const titleEl = $("clipTitle");
const timeEl = $("clipTime");

let loaded: LoadedClip | undefined;
let player: ClipPlayer | undefined;
let pauses: SpeechPause[] = [];
let peaks: WavePeaks | undefined;
let durationMs = 0;
let viewStart = 0;
let viewEnd = 0;
let cutMs = 0;
let activePause: SpeechPause | undefined;
let selection: { startMs: number; endMs: number } | undefined;
let playLimitMs: number | undefined;
let undoStack: AudioBuffer[] = [];
let clipboard: AudioBuffer | undefined;

type OpenDoc = {
  id: string;
  loaded: LoadedClip;
  undo: AudioBuffer[];
  selection?: { startMs: number; endMs: number };
  cutMs: number;
  viewStart: number;
  viewEnd: number;
  cursorMs: number;
};

let docs: OpenDoc[] = [];
let activeDocId = "";
let editRev = 0;
let playing = false;
let busy = false;
let ready = false;
let knownOutputs: AudioOutputChoice[] = [];
let outputId = "";
let listenVolume = 1;

const LISTEN_DEVICE_KEY = "clipListenDeviceId";
const LISTEN_LABEL_KEY = "clipListenDeviceLabel";
const LISTEN_VOLUME_KEY = "clipListenVolume";
let waveCssW = 1;
let waveCssH = 1;
let overviewCssW = 1;
let cache: HTMLCanvasElement | undefined;
let cacheKey = "";
let overviewCache: HTMLCanvasElement | undefined;
let overviewKey = "";
let raf = 0;
let drag:
  | { kind: "cut" | "pan" | "select" | "maybe" | "overview"; x: number; viewStart: number; viewEnd: number; moved: boolean }
  | undefined;

function setStatus(text: string) {
  $("clipStatus").textContent = text;
}

function formatClipMb(bytes: number): string {
  const mb = bytes / 1_000_000;
  return `${mb < 0.1 ? mb.toFixed(2) : mb.toFixed(1)} MB`;
}

function minViewSpan(): number {
  const rate = loaded?.buffer?.sampleRate || 48000;
  const width = Math.max(400, waveCssW);
  return Math.max(4, (width / 4 / rate) * 1000);
}

function clampView() {
  let span = viewEnd - viewStart;
  const minSpan = Math.min(minViewSpan(), durationMs || minViewSpan());
  if (span > durationMs) span = durationMs;
  if (span < minSpan) span = minSpan;
  if (viewStart < 0) viewStart = 0;
  viewEnd = viewStart + span;
  if (viewEnd > durationMs) {
    viewEnd = durationMs;
    viewStart = Math.max(0, viewEnd - span);
  }
}

function view(): WaveView {
  return { startMs: viewStart, endMs: viewEnd };
}

function currentPlan() {
  const bitrate = resolveBitrate(Number(rateSelect.value) || loaded?.bitrate || DEFAULT_BITRATE);
  return planHalfSplit(durationMs, bitrate, CLIP_PART_LIMIT_BYTES, loaded?.byteSplit ? loaded.mp3?.byteLength : undefined);
}

function currentMs(): number {
  return Math.min(durationMs, Math.max(0, (player?.currentSec() ?? 0) * 1000));
}

function halfSizes(split: number, bitrate: number): { upper: number; lower: number } {
  if (loaded?.byteSplit && loaded.mp3 && loaded.frames) {
    const upper = loaded.frames[mp3CutIndex(loaded.frames, split)]!.offset;
    return { upper, lower: loaded.mp3.byteLength - upper };
  }
  return { upper: estimateMp3Bytes(bitrate, split), lower: estimateMp3Bytes(bitrate, Math.max(0, durationMs - split)) };
}

function placeCut(ms: number, snapFar = false) {
  const preferred = Math.min(Math.max(0, ms), Math.max(0, durationMs));
  const plan = currentPlan();
  if (snapFar && plan.possible) {
    const nearest = snapCutToPause(pauses, clampSplitMs(plan, preferred), plan.minSplitMs, plan.maxSplitMs);
    if (nearest) {
      activePause = nearest;
      cutMs = nearest.cutMs;
      return;
    }
  }
  cutMs = preferred;
  if (!plan.possible) {
    activePause = undefined;
    return;
  }
  const containing = pauses.find((pause) => {
    const start = Math.max(pause.startMs, plan.minSplitMs);
    const end = Math.min(pause.endMs, plan.maxSplitMs);
    return end - start >= 120 && preferred >= start && preferred <= end;
  });
  activePause = containing ? { ...containing, cutMs: preferred } : undefined;
}

function refreshLcd() {
  timeEl.textContent = `${formatClipClock(currentMs())} / ${formatClipClock(durationMs)}`;
}

function refreshEditButtons() {
  const can = Boolean(loaded?.buffer) && ready && !busy;
  const span = selection ? selection.endMs - selection.startMs : 0;
  $<HTMLButtonElement>("clipDelete").disabled = !can || span < 40;
  $<HTMLButtonElement>("clipCrop").disabled = !can || span < 40;
  $<HTMLButtonElement>("clipNormalize").disabled = !can;
  $<HTMLButtonElement>("clipUndo").disabled = !can || undoStack.length === 0;
  $<HTMLButtonElement>("clipSave").disabled = !can;
}

function refreshStatus() {
  refreshEditButtons();
  $<HTMLButtonElement>("clipAutoSplit").disabled = busy || !ready || !loaded || durationMs < 2000;
  if (!ready || !loaded) return;
  if (selection && selection.endMs - selection.startMs >= 40) {
    const len = selection.endMs - selection.startMs;
    setStatus(
      `已选 ${formatClipClock(selection.startMs)} 到 ${formatClipClock(selection.endMs)}，长 ${formatClipClock(len)}。右键可以剪切、复制、删除。`
    );
    const plan = currentPlan();
    const bitrate = resolveBitrate(Number(rateSelect.value) || loaded.bitrate);
    const sizes = halfSizes(cutMs, bitrate);
    const cutInWindow = cutMs >= plan.minSplitMs && cutMs <= plan.maxSplitMs;
    exportBtn.disabled =
      busy || durationMs < 2000 || !plan.possible || !cutInWindow || !clipPartFits(sizes.upper) || !clipPartFits(sizes.lower);
    return;
  }
  const plan = currentPlan();
  const bitrate = resolveBitrate(Number(rateSelect.value) || loaded.bitrate);
  const sizes = halfSizes(cutMs, bitrate);
  const upper = formatClipMb(sizes.upper);
  const lower = formatClipMb(sizes.lower);
  const fits = clipPartFits(sizes.upper) && clipPartFits(sizes.lower);
  const cutInWindow = cutMs >= plan.minSplitMs && cutMs <= plan.maxSplitMs;
  exportBtn.disabled = busy || durationMs < 2000 || !plan.possible || !cutInWindow || !fits;
  if (durationMs < 2000) {
    setStatus("录音太短，不用分成两半。可以试听。");
    return;
  }
  if (!plan.possible || !cutInWindow || !fits) {
    setStatus(`黄线在 ${formatClipClock(cutMs)}。这个位置会让一边达到 16MB。请把黄线移一移，或把音质调低。上半 ${upper}，下半 ${lower}。`);
    return;
  }
  const mode = loaded.byteSplit ? "这次按原文件切开。" : "";
  setStatus(`将从黄线 ${formatClipClock(cutMs)} 切开。上半 ${upper}，下半 ${lower}。${mode}`);
}

function bitmap(canvas: HTMLCanvasElement, cssW: number, cssH: number): CanvasRenderingContext2D {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.max(1, Math.floor(cssW * dpr));
  const h = Math.max(1, Math.floor(cssH * dpr));
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("画布不可用");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return ctx;
}

function ensureWaveCache() {
  if (!peaks && !loaded?.buffer) return;
  const key = `${editRev}:${waveCssW}x${waveCssH}:${Math.round(viewStart)}:${Math.round(viewEnd)}`;
  if (cache && cacheKey === key) return;
  cache = document.createElement("canvas");
  cacheKey = key;
  const ctx = bitmap(cache, waveCssW, waveCssH);
  if (loaded?.buffer) drawWaveformFromBuffer(ctx, loaded.buffer, view(), waveCssW, waveCssH, pauses);
  else if (peaks) drawWaveform(ctx, peaks, view(), waveCssW, waveCssH, pauses);
}

function ensureOverviewCache() {
  if (!peaks) return;
  const overviewH = Math.max(1, overview.clientHeight || 52);
  const key = `${editRev}:${overviewCssW}x${overviewH}:${Math.round(durationMs)}`;
  if (overviewCache && overviewKey === key) return;
  overviewCache = document.createElement("canvas");
  overviewKey = key;
  const ctx = bitmap(overviewCache, overviewCssW, overviewH);
  drawWaveform(ctx, peaks, { startMs: 0, endMs: durationMs }, overviewCssW, overviewH, pauses);
}

function paintScale() {
  const scale = $<HTMLCanvasElement>("clipScale");
  if (!scale) return;
  const w = Math.max(1, scale.clientWidth);
  const h = Math.max(1, scale.clientHeight);
  if (w < 2 || h < 2) return;
  const lanes = Math.min(2, Math.max(1, peaks?.channels.length || 1));
  drawAmplitudeScale(bitmap(scale, w, h), w, h, lanes);
}

function paint() {
  if (!peaks || waveCssW < 2 || waveCssH < 2) return;
  ensureWaveCache();
  ensureOverviewCache();
  const waveCtx = bitmap(wave, waveCssW, waveCssH);
  waveCtx.setTransform(1, 0, 0, 1, 0, 0);
  if (cache) waveCtx.drawImage(cache, 0, 0, wave.width, wave.height);
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  waveCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (selection && selection.endMs > selection.startMs) {
    const left = Math.max(0, Math.min(waveCssW, timeToX(selection.startMs, viewStart, viewEnd, waveCssW)));
    const right = Math.max(0, Math.min(waveCssW, timeToX(selection.endMs, viewStart, viewEnd, waveCssW)));
    if (right - left > 0) {
      waveCtx.fillStyle = "rgba(90, 170, 255, 0.28)";
      waveCtx.fillRect(Math.min(left, right), 0, Math.abs(right - left), waveCssH);
    }
  }
  const playX = timeToX(currentMs(), viewStart, viewEnd, waveCssW);
  if (playX >= -2 && playX <= waveCssW + 2) {
    waveCtx.strokeStyle = "#f4f7f6";
    waveCtx.lineWidth = 1;
    waveCtx.beginPath();
    waveCtx.moveTo(playX + 0.5, 0);
    waveCtx.lineTo(playX + 0.5, waveCssH);
    waveCtx.stroke();
  }
  const cutX = timeToX(cutMs, viewStart, viewEnd, waveCssW);
  if (cutX >= -8 && cutX <= waveCssW + 8) drawMarker(waveCtx, cutX, waveCssW, waveCssH, "#ffe08a", "切开");
  else paintCutEdge(waveCtx, cutX < 0);

  const rulerW = Math.max(1, ruler.clientWidth || waveCssW);
  const rulerH = Math.max(1, ruler.clientHeight || 26);
  const rulerCtx = bitmap(ruler, rulerW, rulerH);
  drawRuler(rulerCtx, view(), rulerW, rulerH);

  const overviewH = Math.max(1, overview.clientHeight || 52);
  const overCtx = bitmap(overview, overviewCssW, overviewH);
  overCtx.setTransform(1, 0, 0, 1, 0, 0);
  if (overviewCache) overCtx.drawImage(overviewCache, 0, 0, overview.width, overview.height);
  overCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const x0 = timeToX(viewStart, 0, durationMs, overviewCssW);
  const x1 = timeToX(viewEnd, 0, durationMs, overviewCssW);
  overCtx.strokeStyle = "rgba(255,255,255,0.85)";
  overCtx.lineWidth = 1;
  overCtx.strokeRect(x0 + 0.5, 0.5, Math.max(4, x1 - x0), overviewH - 1);
  overCtx.strokeStyle = "#ffe08a";
  overCtx.lineWidth = 2;
  overCtx.beginPath();
  const cutOverview = timeToX(cutMs, 0, durationMs, overviewCssW);
  overCtx.moveTo(cutOverview + 0.5, 0);
  overCtx.lineTo(cutOverview + 0.5, overviewH);
  overCtx.stroke();
  overCtx.strokeStyle = "#f4f7f6";
  overCtx.lineWidth = 1;
  overCtx.beginPath();
  const px = timeToX(currentMs(), 0, durationMs, overviewCssW);
  overCtx.moveTo(px + 0.5, 0);
  overCtx.lineTo(px + 0.5, overviewH);
  overCtx.stroke();
  paintScale();
  refreshLcd();
}

function paintCutEdge(ctx: CanvasRenderingContext2D, atLeft: boolean) {
  const mid = waveCssH / 2;
  const tip = atLeft ? 8 : waveCssW - 8;
  const back = atLeft ? 24 : waveCssW - 24;
  ctx.fillStyle = "#ffe08a";
  ctx.beginPath();
  ctx.moveTo(tip, mid);
  ctx.lineTo(back, mid - 11);
  ctx.lineTo(back, mid + 11);
  ctx.closePath();
  ctx.fill();
  ctx.font = "12px Segoe UI, sans-serif";
  ctx.textAlign = atLeft ? "left" : "right";
  ctx.fillText("切开在这边", atLeft ? 30 : waveCssW - 30, mid + 4);
  ctx.textAlign = "left";
}

function invalidate() {
  cache = undefined;
  overviewCache = undefined;
  paint();
}

function resize() {
  waveCssW = Math.max(1, wave.clientWidth);
  waveCssH = Math.max(1, wave.clientHeight);
  overviewCssW = Math.max(1, overview.clientWidth);
  cache = undefined;
  overviewCache = undefined;
  paint();
}

function followPlayhead() {
  const t = currentMs();
  if (t >= viewStart && t <= viewEnd) return;
  const span = viewEnd - viewStart;
  viewStart = t - span * 0.25;
  viewEnd = viewStart + span;
  clampView();
  cache = undefined;
}

function loop() {
  if (playLimitMs != null && currentMs() >= playLimitMs - 30) {
    playLimitMs = undefined;
    onPause();
    return;
  }
  if (playing && !drag) followPlayhead();
  paint();
  raf = playing ? requestAnimationFrame(loop) : 0;
}

function syncTransport() {
  playBtn.classList.toggle("is-on", playing);
  pauseBtn.classList.toggle("is-on", ready && !playing);
  if (playing && !raf) raf = requestAnimationFrame(loop);
  else if (!playing) paint();
}

async function playAt(ms: number) {
  if (!player || !ready || busy) return;
  const at = Math.min(durationMs, Math.max(0, ms));
  playLimitMs = selection && at >= selection.startMs && at < selection.endMs - 40 ? selection.endMs : undefined;
  try {
    await player.play(at / 1000);
    playing = true;
    syncTransport();
  } catch {
    playing = false;
    syncTransport();
    setStatus("没有开始播放。请再点一次播放。");
  }
}

function seekAt(ms: number) {
  const at = Math.min(durationMs, Math.max(0, ms));
  playLimitMs = undefined;
  player?.seek(at / 1000);
  paint();
}

function resume() {
  const sec = (player?.currentSec() ?? 0) * 1000;
  void playAt(sec >= durationMs - 50 ? 0 : sec);
}

function onPause() {
  player?.pause();
  playing = false;
  syncTransport();
}

function zoomAt(factor: number, anchorMs: number) {
  const cutInside = cutMs >= viewStart && cutMs <= viewEnd;
  const span = Math.max(1, viewEnd - viewStart);
  let next = span * factor;
  const minSpan = Math.min(minViewSpan(), durationMs);
  next = Math.min(durationMs, Math.max(minSpan, next));
  const ratio = (anchorMs - viewStart) / span;
  viewStart = anchorMs - next * ratio;
  viewEnd = viewStart + next;
  clampView();
  if (cutInside && (cutMs < viewStart || cutMs > viewEnd)) {
    const kept = viewEnd - viewStart;
    if (cutMs < viewStart) viewStart = cutMs;
    else viewStart = cutMs - kept;
    viewEnd = viewStart + kept;
    clampView();
  }
  cache = undefined;
  paint();
}

function revealCut() {
  const span = Math.max(minViewSpan(), viewEnd - viewStart);
  viewStart = cutMs - span / 2;
  viewEnd = viewStart + span;
  clampView();
  cache = undefined;
  paint();
}

function toBlob(bytes: Uint8Array): Blob {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return new Blob([copy], { type: "audio/mpeg" });
}

function mediaPlayer(el: HTMLAudioElement, lengthMs: number): ClipPlayer {
  const dur = () => (Number.isFinite(el.duration) && el.duration > 0 ? el.duration : lengthMs / 1000);
  el.volume = listenVolume;
  return {
    currentSec: () => el.currentTime || 0,
    async play(fromSec?: number) {
      if (fromSec != null) el.currentTime = Math.min(dur(), Math.max(0, fromSec));
      else if (el.ended || el.currentTime >= dur() - 0.05) el.currentTime = 0;
      await el.play();
    },
    pause: () => el.pause(),
    seek: (sec) => {
      el.currentTime = Math.min(dur(), Math.max(0, sec));
    },
    setSink: (id) => applyAudioOutput(el, id),
    setVolume: (level) => {
      el.volume = level;
    }
  };
}

function bufferPlayer(buffer: AudioBuffer): ClipPlayer {
  const ctx = new AudioContext();
  const gain = ctx.createGain();
  gain.gain.value = listenVolume;
  gain.connect(ctx.destination);
  let offset = 0;
  let startedAt = 0;
  let source: AudioBufferSourceNode | undefined;
  let running = false;
  const stopSource = () => {
    const current = source;
    source = undefined;
    if (!current) return;
    try {
      current.stop();
    } catch {
      /* already stopped */
    }
  };
  return {
    currentSec: () => (running ? Math.min(buffer.duration, offset + (ctx.currentTime - startedAt)) : offset),
    async play(fromSec?: number) {
      if (fromSec != null) offset = Math.min(buffer.duration, Math.max(0, fromSec));
      else if (offset >= buffer.duration - 0.05) offset = 0;
      await ctx.resume();
      stopSource();
      const next = ctx.createBufferSource();
      next.buffer = buffer;
      next.connect(gain);
      const start = offset;
      next.onended = () => {
        if (source !== next) return;
        running = false;
        offset = buffer.duration;
        source = undefined;
        playing = false;
        syncTransport();
      };
      next.start(0, start);
      startedAt = ctx.currentTime;
      source = next;
      running = true;
    },
    pause: () => {
      if (!running) return;
      offset = Math.min(buffer.duration, offset + (ctx.currentTime - startedAt));
      running = false;
      stopSource();
    },
    seek: (sec) => {
      const was = running;
      if (running) {
        offset = Math.min(buffer.duration, offset + (ctx.currentTime - startedAt));
        running = false;
        stopSource();
      }
      offset = Math.min(buffer.duration, Math.max(0, sec));
      if (was) {
        const next = ctx.createBufferSource();
        next.buffer = buffer;
        next.connect(gain);
        next.onended = () => {
          if (source !== next) return;
          running = false;
          offset = buffer.duration;
          playing = false;
          syncTransport();
        };
        next.start(0, offset);
        startedAt = ctx.currentTime;
        source = next;
        running = true;
      }
    },
    async setSink(id: string) {
      const sink = ctx as AudioContext & { setSinkId?: (value: string) => Promise<void> };
      if (sink.setSinkId) await sink.setSinkId(id || "");
    },
    setVolume: (level) => {
      gain.gain.value = level;
    }
  };
}

function concatBuffers(parts: AudioBuffer[]): AudioBuffer {
  const rate = parts[0]?.sampleRate || 48000;
  if (parts.some((part) => part.sampleRate !== rate)) {
    throw new Error("这几段录音的采样率不一致，暂时不能拼在一起剪。");
  }
  const channels = Math.max(...parts.map((part) => part.numberOfChannels));
  const length = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new AudioBuffer({ length, numberOfChannels: channels, sampleRate: rate });
  let offset = 0;
  for (const part of parts) {
    for (let c = 0; c < channels; c++) {
      out.getChannelData(c).set(part.getChannelData(Math.min(c, part.numberOfChannels - 1)), offset);
    }
    offset += part.length;
  }
  return out;
}

async function loadFile(file: File, preview: Blob, job: ClipJobRecord): Promise<LoadedClip> {
  const opened = await openDroppedAudio(file, setStatus);
  const wavePeaks = opened.buffer ? peaksFromBuffer(opened.buffer) : opened.peaks;
  if (!wavePeaks) throw new Error("画不出这段音频的波形。");
  wavePeaks.durationMs = opened.durationMs;
  return {
    name: job.name || file.name,
    durationMs: opened.durationMs,
    pauses: opened.pauses,
    peaks: wavePeaks,
    buffer: opened.buffer,
    mp3: opened.mp3,
    frames: opened.frames,
    sessionId: job.sessionId,
    byteSplit: Boolean(opened.mp3 && !opened.buffer),
    previewBlob: preview,
    bitrate: job.bitrate || DEFAULT_BITRATE
  };
}

async function loadJob(job: ClipJobRecord): Promise<LoadedClip> {
  if (job.bytes && job.bytes.byteLength > 0) {
    const file = new File([job.bytes], job.name || "音频", { type: job.mime || "application/octet-stream" });
    return loadFile(file, new Blob([job.bytes], { type: job.mime || "application/octet-stream" }), job);
  }
  if (!job.sessionId) throw new Error("没有可剪的音频。请从录音页重新打开。");
  const session = await new StorageManager().getSession(job.sessionId);
  if (!session) throw new Error("找不到这条录音。");
  if (session.hasMp3) {
    const mp3 = await getMp3BlobForSession(session.id);
    if (mp3.ok) {
      const file = new File([mp3.blob], `${job.name}.mp3`, { type: mp3.blob.type || "audio/mpeg" });
      return loadFile(file, mp3.blob, job);
    }
  }
  setStatus("正在读取原始录音…");
  const prepared = await prepareOriginalExport(session.id, job.durationHintMs || session.durationMs || 0);
  const usable = prepared.assembled.filter((part) => part.ok && part.blob.size > 0);
  if (!usable.length) throw new Error("这条录音没有可以剪的音频。");
  if (usable.length === 1) {
    const blob = usable[0]!.blob;
    const file = new File([blob], `${job.name}.webm`, { type: blob.type || usable[0]!.mimeType || "audio/webm" });
    return loadFile(file, blob, job);
  }
  const ctx = new AudioContext();
  try {
    const buffers: AudioBuffer[] = [];
    for (const part of usable) buffers.push(await ctx.decodeAudioData((await part.blob.arrayBuffer()).slice(0)));
    const buffer = concatBuffers(buffers);
    const channels: Float32Array[] = [];
    for (let c = 0; c < buffer.numberOfChannels; c++) channels.push(buffer.getChannelData(c));
    return {
      name: job.name,
      durationMs: buffer.duration * 1000,
      pauses: findSpeechPauses(rmsFramesFromChannels(channels, buffer.length, buffer.sampleRate || 48000)),
      peaks: peaksFromBuffer(buffer),
      buffer,
      sessionId: session.id,
      byteSplit: false,
      bitrate: job.bitrate || DEFAULT_BITRATE
    };
  } finally {
    await ctx.close().catch(() => undefined);
  }
}

async function refreshOutputs() {
  try {
    const listed = await listAudioOutputs();
    const merged = new Map<string, AudioOutputChoice>();
    for (const device of [...knownOutputs, ...listed]) merged.set(device.deviceId, device);
    knownOutputs = [...merged.values()];
  } catch {
    /* picker can still add one */
  }
  deviceSelect.replaceChildren(new Option("浏览器默认", ""));
  for (const device of knownOutputs) deviceSelect.append(new Option(device.label, device.deviceId));
  if (outputId && ![...deviceSelect.options].some((option) => option.value === outputId)) {
    deviceSelect.append(new Option("已选输出设备", outputId));
  }
  deviceSelect.value = [...deviceSelect.options].some((option) => option.value === outputId) ? outputId : "";
  outputId = deviceSelect.value;
  await player?.setSink(outputId);
  player?.setVolume(listenVolume);
}

function saveListenPrefs() {
  if (!chrome.storage?.local) return;
  const device = knownOutputs.find((item) => item.deviceId === outputId);
  void chrome.storage.local
    .set({
      [LISTEN_DEVICE_KEY]: outputId,
      [LISTEN_LABEL_KEY]: device?.label || "",
      [LISTEN_VOLUME_KEY]: Math.round(listenVolume * 100)
    })
    .catch(() => undefined);
}

async function loadListenPrefs() {
  if (!chrome.storage?.local) return;
  try {
    const stored = await chrome.storage.local.get([LISTEN_DEVICE_KEY, LISTEN_LABEL_KEY, LISTEN_VOLUME_KEY]);
    const id = stored[LISTEN_DEVICE_KEY];
    const label = stored[LISTEN_LABEL_KEY];
    if (typeof id === "string") {
      outputId = id;
      if (id && typeof label === "string" && label.trim()) knownOutputs = [{ deviceId: id, label: label.trim() }];
    }
    const volume = stored[LISTEN_VOLUME_KEY];
    if (typeof volume === "number" && volume >= 0 && volume <= 100) {
      listenVolume = volume / 100;
      volumeInput.value = String(Math.round(volume));
      volumeReadout.textContent = String(Math.round(volume));
    }
  } catch {
    /* keep the browser default and full volume */
  }
}

function enableControls() {
  ready = true;
  playBtn.disabled = false;
  pauseBtn.disabled = false;
  rateSelect.disabled = Boolean(loaded?.byteSplit);
  for (const id of ["clipZoomIn", "clipZoomOut", "clipZoomAll", "clipCutHere"]) {
    $<HTMLButtonElement>(id).disabled = false;
  }
  refreshEditButtons();
  pauseBtn.classList.add("is-on");
}

function bind() {
  playBtn.onclick = () => resume();
  pauseBtn.onclick = () => onPause();
  $<HTMLButtonElement>("clipZoomIn").onclick = () => zoomAt(0.5, currentMs() || durationMs / 2);
  $<HTMLButtonElement>("clipZoomOut").onclick = () => zoomAt(2, currentMs() || durationMs / 2);
  $<HTMLButtonElement>("clipZoomAll").onclick = () => {
    viewStart = 0;
    viewEnd = durationMs;
    clampView();
    cache = undefined;
    paint();
  };
  $<HTMLButtonElement>("clipCutHere").onclick = () => {
    placeCut(currentMs());
    refreshStatus();
    paint();
  };
  $<HTMLButtonElement>("clipNormalize").onclick = () => normalizeVolume();
  $<HTMLButtonElement>("clipDelete").onclick = () => deleteSelection();
  $<HTMLButtonElement>("clipCrop").onclick = () => cropSelection();
  $<HTMLButtonElement>("clipUndo").onclick = () => undoEdit();
  $<HTMLButtonElement>("clipSave").onclick = () => void exportEdited();
  $<HTMLButtonElement>("clipAutoSplit").onclick = () => openClipSplit();
  $<HTMLButtonElement>("clipSplitCancel").onclick = () => closeClipSplit();
  $<HTMLButtonElement>("clipSplitGo").onclick = () => void downloadClipSplit();
  $<HTMLInputElement>("clipSplitCount").addEventListener("input", () => paintClipSplit());
  $("clipSplit").addEventListener("click", (event) => {
    if (event.target === $("clipSplit")) closeClipSplit();
  });
  rateSelect.onchange = () => {
    placeCut(cutMs);
    refreshStatus();
    invalidate();
    if (!$("clipSplit").hidden) paintClipSplit();
  };
  exportBtn.onclick = () => void exportHalves();
  deviceSelect.onchange = () => {
    outputId = deviceSelect.value;
    void player?.setSink(outputId);
    saveListenPrefs();
  };
  volumeInput.addEventListener("input", () => {
    const next = Math.min(100, Math.max(0, Number(volumeInput.value) || 0));
    listenVolume = next / 100;
    volumeReadout.textContent = String(Math.round(next));
    player?.setVolume(listenVolume);
    saveListenPrefs();
  });
  $<HTMLButtonElement>("clipPickDevice").onclick = () => {
    void (async () => {
      try {
        const picked = await pickAudioOutput();
        if (!picked) return;
        knownOutputs = knownOutputs.filter((device) => device.deviceId !== picked.deviceId).concat(picked);
        outputId = picked.deviceId;
        await refreshOutputs();
        saveListenPrefs();
      } catch (e) {
        const name = e instanceof DOMException ? e.name : "";
        if (name === "NotAllowedError" || name === "AbortError") return;
        setStatus(e instanceof Error ? e.message : "选不了这个输出设备。");
      }
    })();
  };
  wave.addEventListener("pointerdown", (event) => {
    if (!ready || event.button === 2) return;
    const x = event.offsetX;
    const cutOffLeft = cutMs < viewStart;
    const cutOffRight = cutMs > viewEnd;
    if ((cutOffLeft && x < 120) || (cutOffRight && x > waveCssW - 120)) {
      revealCut();
      return;
    }
    wave.setPointerCapture(event.pointerId);
    const cutX = timeToX(cutMs, viewStart, viewEnd, waveCssW);
    const nearCut = Math.abs(x - cutX) <= 10;
    const pan = event.button === 1 || event.shiftKey;
    drag = {
      kind: nearCut ? "cut" : pan ? "pan" : "maybe",
      x,
      viewStart,
      viewEnd,
      moved: false
    };
  });
  wave.addEventListener("pointermove", (event) => {
    if (!drag || (drag.kind !== "cut" && drag.kind !== "pan" && drag.kind !== "maybe" && drag.kind !== "select")) {
      const cutX = timeToX(cutMs, viewStart, viewEnd, waveCssW);
      const towardCut =
        (cutMs < viewStart && event.offsetX < 120) || (cutMs > viewEnd && event.offsetX > waveCssW - 120);
      wave.style.cursor = towardCut ? "pointer" : Math.abs(event.offsetX - cutX) <= 10 ? "ew-resize" : "text";
      return;
    }
    const dx = event.offsetX - drag.x;
    if (drag.kind === "maybe" && Math.abs(dx) > 4) drag.kind = "select";
    if (drag.kind === "select") {
      const a = xToTime(drag.x, viewStart, viewEnd, waveCssW);
      const b = xToTime(event.offsetX, viewStart, viewEnd, waveCssW);
      selection = { startMs: Math.max(0, Math.min(a, b)), endMs: Math.min(durationMs, Math.max(a, b)) };
      paint();
      return;
    }
    if (drag.kind === "pan") {
      const span = drag.viewEnd - drag.viewStart;
      viewStart = drag.viewStart - (dx / waveCssW) * span;
      viewEnd = viewStart + span;
      clampView();
      cache = undefined;
      paint();
    } else if (drag.kind === "cut") {
      placeCut(xToTime(event.offsetX, viewStart, viewEnd, waveCssW));
      refreshStatus();
      paint();
    }
  });
  wave.addEventListener("pointerup", (event) => {
    if (drag?.kind === "maybe") {
      selection = undefined;
      seekAt(xToTime(event.offsetX, viewStart, viewEnd, waveCssW));
    } else if (drag?.kind === "select" && selection && selection.endMs - selection.startMs < 40) {
      selection = undefined;
      seekAt(xToTime(event.offsetX, viewStart, viewEnd, waveCssW));
    }
    drag = undefined;
    refreshStatus();
  });
  wave.addEventListener("contextmenu", (event) => {
    if (!ready) return;
    event.preventDefault();
    openClipMenu(event.clientX, event.clientY);
  });
  wave.addEventListener(
    "wheel",
    (event) => {
      if (!ready) return;
      event.preventDefault();
      const notches = Math.min(1.5, Math.abs(event.deltaY) / 100);
      const step = Math.pow(1.12, Math.max(0.35, notches));
      zoomAt(event.deltaY > 0 ? step : 1 / step, xToTime(event.offsetX, viewStart, viewEnd, waveCssW));
    },
    { passive: false }
  );
  overview.addEventListener("pointerdown", (event) => {
    if (!ready) return;
    overview.setPointerCapture(event.pointerId);
    drag = { kind: "overview", x: event.offsetX, viewStart, viewEnd, moved: false };
  });
  overview.addEventListener("pointermove", (event) => {
    if (drag?.kind !== "overview") return;
    if (Math.abs(event.offsetX - drag.x) > 3) drag.moved = true;
    const span = drag.viewEnd - drag.viewStart;
    viewStart = drag.viewStart + ((event.offsetX - drag.x) / overviewCssW) * durationMs;
    viewEnd = viewStart + span;
    clampView();
    cache = undefined;
    paint();
  });
  overview.addEventListener("pointerup", (event) => {
    if (drag?.kind === "overview" && !drag.moved) {
      const span = viewEnd - viewStart;
      const t = (event.offsetX / overviewCssW) * durationMs;
      viewStart = t - span / 2;
      viewEnd = viewStart + span;
      clampView();
      cache = undefined;
      paint();
    }
    drag = undefined;
  });
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !$("clipSplit").hidden) {
      closeClipSplit();
      return;
    }
    const tag = (event.target as HTMLElement | null)?.tagName;
    if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
    if ((event.key === "Delete" || event.key === "Backspace") && loaded?.buffer) {
      event.preventDefault();
      deleteSelection();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z" && !event.shiftKey) {
      event.preventDefault();
      undoEdit();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "c") {
      event.preventDefault();
      copySelection();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "x") {
      event.preventDefault();
      cutSelection();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "v") {
      event.preventDefault();
      pasteClipboard();
      return;
    }
    if (event.key === " " || event.code === "Space") {
      if (tag === "BUTTON") return;
      event.preventDefault();
      if (!ready) return;
      if (playing) onPause();
      else resume();
      return;
    }
    if (!ready || !player) return;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      const next = Math.min(durationMs, Math.max(0, currentMs() + (event.key === "ArrowLeft" ? -1000 : 1000)));
      if (playing) void playAt(next);
      else {
        player.seek(next / 1000);
        paint();
      }
    } else if (event.key === "Home") {
      player.seek(0);
      paint();
    } else if (event.key === "End") {
      player.seek(durationMs / 1000);
      paint();
    }
  });
  audio.addEventListener("ended", () => {
    playing = false;
    syncTransport();
  });
  new ResizeObserver(() => resize()).observe($("clipStage"));
}

function clipSplitKnownBytes(): number | undefined {
  if (loaded?.byteSplit && !loaded.buffer && loaded.mp3) return loaded.mp3.byteLength;
  return undefined;
}

function clipSplitPlan(count: number): SplitPlan | null {
  if (!loaded) return null;
  const bitrate = resolveBitrate(Number(rateSelect.value) || loaded.bitrate);
  return planCustomSplit(durationMs, bitrate, { mode: "count", count }, clipSplitKnownBytes());
}

function paintClipSplit() {
  const count = Math.round(Number($<HTMLInputElement>("clipSplitCount").value));
  const plan = clipSplitPlan(count);
  const go = $<HTMLButtonElement>("clipSplitGo");
  if (!loaded || !plan) {
    go.disabled = true;
    return;
  }
  $("clipSplitWhole").textContent = `${loaded.name} · 整段 ${formatClipClock(plan.durationMs)} · 约 ${formatClipMb(plan.wholeBytes)}`;
  const summary = $("clipSplitSummary");
  if (plan.parts.length) {
    const first = plan.parts[0]!;
    const last = plan.parts[plan.parts.length - 1]!;
    const firstMs = first.endMs - first.startMs;
    const lastMs = last.endMs - last.startMs;
    summary.textContent =
      Math.abs(firstMs - lastMs) < 2000
        ? `分成 ${plan.parts.length} 份：每份 ${formatClipClock(firstMs)}，约 ${formatClipMb(first.bytes)}`
        : `分成 ${plan.parts.length} 份：每份大约 ${formatClipClock(firstMs)}，约 ${formatClipMb(first.bytes)}；最后一份 ${formatClipClock(lastMs)}，约 ${formatClipMb(last.bytes)}`;
  } else {
    summary.textContent = "这个份数分不出来。";
  }
  const reason = $("clipSplitReason");
  reason.textContent = plan.ok ? "可以下载。每一段都小于 16MB。" : plan.reason;
  reason.classList.toggle("ok", plan.ok);
  const preview = $("clipSplitPreview");
  preview.replaceChildren();
  plan.parts.forEach((part, index) => {
    const li = document.createElement("li");
    if (!part.fits) li.classList.add("over");
    for (const text of [
      `第${index + 1}段`,
      `${formatClipClock(part.startMs)}–${formatClipClock(part.endMs)}`,
      formatClipClock(part.endMs - part.startMs),
      `约 ${formatClipMb(part.bytes)}`
    ]) {
      const span = document.createElement("span");
      span.textContent = text;
      li.append(span);
    }
    preview.append(li);
  });
  const list = $("clipSplitList");
  list.replaceChildren();
  for (let n = 2; n <= 8; n++) {
    const choice = planCustomSplit(durationMs, plan.bitrate, { mode: "count", count: n }, clipSplitKnownBytes());
    const button = document.createElement("button");
    button.type = "button";
    if (n === count) button.classList.add("on");
    if (!choice.ok) button.classList.add("over");
    const name = document.createElement("span");
    name.textContent = `${n} 份`;
    const time = document.createElement("span");
    const size = document.createElement("span");
    const head = choice.parts[0];
    time.textContent = head ? `每份 ${formatClipClock(head.endMs - head.startMs)}` : "分不出";
    size.textContent = head ? `约 ${formatClipMb(head.bytes)}` : "";
    button.append(name, time, size);
    button.onclick = () => {
      $<HTMLInputElement>("clipSplitCount").value = String(n);
      paintClipSplit();
    };
    list.append(button);
  }
  go.disabled = busy || !plan.ok;
}

function openClipSplit() {
  if (!loaded || busy || durationMs < 2000) return;
  const bitrate = resolveBitrate(Number(rateSelect.value) || loaded.bitrate);
  const known = clipSplitKnownBytes();
  let count = 2;
  for (let n = 2; n <= 8; n++) {
    if (planCustomSplit(durationMs, bitrate, { mode: "count", count: n }, known).ok) {
      count = n;
      break;
    }
  }
  $<HTMLInputElement>("clipSplitCount").value = String(count);
  paintClipSplit();
  $("clipSplit").hidden = false;
}

function closeClipSplit() {
  if (busy) return;
  $("clipSplit").hidden = true;
}

async function downloadClipSplit() {
  if (!loaded || busy) return;
  const plan = clipSplitPlan(Math.round(Number($<HTMLInputElement>("clipSplitCount").value)));
  if (!plan?.ok) {
    setStatus(plan?.reason || "这个份数分不出来。");
    return;
  }
  const base = loaded.name.replace(/\.[^.]+$/, "") || "剪辑";
  const partNames = plan.parts.map((_, index) => `第${index + 1}段`);
  const filenames = partNames.map((part) => clipPartFileName(base, part));
  const go = $<HTMLButtonElement>("clipSplitGo");
  busy = true;
  onPause();
  go.disabled = true;
  $<HTMLButtonElement>("clipSplitCancel").disabled = true;
  go.textContent = "正在拆…";
  try {
    const blobs = loaded.buffer
      ? await splitDecodedAudioToMp3Parts(loaded.buffer, plan.cuts, plan.bitrate, filenames, setStatus)
      : loaded.mp3 && loaded.frames
        ? sliceMp3Parts(loaded.mp3, loaded.frames, plan.cuts).map((part) => toBlob(part))
        : loaded.sessionId
          ? await splitSessionToMp3Parts(loaded.sessionId, plan.cuts, plan.bitrate, filenames, setStatus)
          : (() => {
              throw new Error("没有可以拆分的音频。");
            })();
    if (blobs.some((blob) => blob.size < 128 || !clipPartFits(blob.size))) {
      setStatus("剪完后有一段达不到要求，没有保存。请把音质调低，或把份数增加。");
      return;
    }
    for (let i = 0; i < blobs.length; i++) {
      setStatus(`正在保存${partNames[i]}…`);
      const saved = await saveDownloadBlob(blobs[i]!, filenames[i]!);
      if (!saved.ok) {
        const rest = i + 1 < blobs.length ? "后面的段落还没保存。" : "";
        setStatus(`${partNames[i]}没有保存。${saved.error.message}${rest}`);
        return;
      }
    }
    const last = filenames[filenames.length - 1];
    setStatus(`已下载 ${filenames.length} 个文件，从${filenames[0]}到${last}。`);
    busy = false;
    $<HTMLButtonElement>("clipSplitCancel").disabled = false;
    closeClipSplit();
  } catch (e) {
    setStatus(e instanceof Error ? e.message : "拆开失败");
  } finally {
    const note = $("clipStatus").textContent || "";
    busy = false;
    $<HTMLButtonElement>("clipSplitCancel").disabled = false;
    go.textContent = "按这个份数下载";
    refreshStatus();
    if (note) setStatus(note);
    if (!$("clipSplit").hidden) paintClipSplit();
  }
}

async function exportHalves() {
  if (!loaded || busy || exportBtn.disabled) return;
  const split = cutMs;
  const bitrate = resolveBitrate(Number(rateSelect.value) || loaded.bitrate);
  const base = loaded.name.replace(/\.[^.]+$/, "");
  const upperName = clipPartFileName(base, "上半");
  const lowerName = clipPartFileName(base, "下半");
  busy = true;
  onPause();
  exportBtn.disabled = true;
  exportBtn.textContent = "正在导出…";
  try {
    const result = loaded.buffer
      ? await splitDecodedAudioToMp3s(loaded.buffer, split, bitrate, { upper: upperName, lower: lowerName }, setStatus)
      : loaded.mp3 && loaded.frames
        ? (() => {
            const parts = splitMp3AtMs(loaded.mp3, loaded.frames, split);
            return { upper: toBlob(parts.upper), lower: toBlob(parts.lower) };
          })()
        : loaded.sessionId
          ? await splitSessionToMp3s(loaded.sessionId, split, bitrate, { upper: upperName, lower: lowerName }, setStatus)
          : (() => {
              throw new Error("没有可以导出的音频。");
            })();
    if (!clipPartFits(result.upper.size) || !clipPartFits(result.lower.size)) {
      setStatus(
        `剪完后上半 ${formatClipMb(result.upper.size)}、下半 ${formatClipMb(result.lower.size)}。有一边等于或超过 16MB，没有保存。请把音质再调低。`
      );
      return;
    }
    const upperSaved = await saveDownloadBlob(result.upper, upperName);
    if (!upperSaved.ok) {
      setStatus(`上半没有保存。${upperSaved.error.message}`);
      return;
    }
    const lowerSaved = await saveDownloadBlob(result.lower, lowerName);
    if (!lowerSaved.ok) {
      setStatus(`下半没有保存。${lowerSaved.error.message}`);
      return;
    }
    setStatus(`已下载 ${upperName}（${formatClipMb(result.upper.size)}）和 ${lowerName}（${formatClipMb(result.lower.size)}）`);
  } catch (e) {
    setStatus(e instanceof Error ? e.message : "导出失败");
  } finally {
    const note = $("clipStatus").textContent || "";
    busy = false;
    exportBtn.textContent = "导出上半和下半";
    refreshStatus();
    if (note) setStatus(note);
  }
}

function replaceEditedBuffer(next: AudioBuffer, note: string) {
  if (!loaded) return;
  onPause();
  playLimitMs = undefined;
  loaded.buffer = next;
  loaded.byteSplit = false;
  loaded.mp3 = undefined;
  loaded.frames = undefined;
  loaded.previewBlob = undefined;
  durationMs = next.duration * 1000;
  loaded.durationMs = durationMs;
  peaks = peaksFromBuffer(next);
  const channels: Float32Array[] = [];
  for (let c = 0; c < next.numberOfChannels; c++) channels.push(next.getChannelData(c));
  pauses = findSpeechPauses(rmsFramesFromChannels(channels, next.length, next.sampleRate || 48000));
  loaded.pauses = pauses;
  selection = undefined;
  editRev += 1;
  cache = undefined;
  overviewCache = undefined;
  if (viewEnd > durationMs) viewEnd = durationMs;
  clampView();
  player = bufferPlayer(next);
  playing = false;
  placeCut(Math.min(durationMs * 0.5, cutMs), true);
  syncTransport();
  refreshStatus();
  resize();
  setStatus(note);
}

function normalizeVolume() {
  if (!loaded?.buffer || busy) return;
  const hasSelection = Boolean(selection && selection.endMs - selection.startMs >= 40);
  const start = hasSelection ? selection!.startMs / 1000 : 0;
  const end = hasSelection ? selection!.endMs / 1000 : loaded.buffer.duration;
  const next = normalizeAudio(loaded.buffer, start, end);
  if (!next) {
    setStatus("这段已经接近标准音量，或几乎没有声音。");
    return;
  }
  undoStack.push(loaded.buffer);
  if (undoStack.length > 8) undoStack.shift();
  replaceEditedBuffer(next, `已把${hasSelection ? "选区" : "整段"}的最大音量调到 -1 dB。Ctrl+Z 可以撤销。`);
}

function deleteSelection() {
  if (!loaded?.buffer || !selection || busy) return;
  const next = deleteAudioRange(loaded.buffer, selection.startMs / 1000, selection.endMs / 1000);
  if (!next) {
    setStatus("选区太短，或删完后几乎没有声音了。");
    return;
  }
  undoStack.push(loaded.buffer);
  if (undoStack.length > 8) undoStack.shift();
  replaceEditedBuffer(next, "已删掉选区，两边接上了。Ctrl+Z 可以撤销。");
}

function cropSelection() {
  if (!loaded?.buffer || !selection || busy) return;
  const next = cropAudioRange(loaded.buffer, selection.startMs / 1000, selection.endMs / 1000);
  if (!next) {
    setStatus("选区太短，留不下来。");
    return;
  }
  undoStack.push(loaded.buffer);
  if (undoStack.length > 8) undoStack.shift();
  replaceEditedBuffer(next, "只留下选中的这一段。Ctrl+Z 可以撤销。");
}

function undoEdit() {
  const prev = undoStack.pop();
  if (!prev || !loaded || busy) return;
  replaceEditedBuffer(prev, "已撤销上一步剪辑。");
}

async function exportEdited() {
  if (!loaded?.buffer || busy) {
    setStatus("这段还没有完整波形，请用「导出上半和下半」。");
    return;
  }
  const bitrate = resolveBitrate(Number(rateSelect.value) || loaded.bitrate);
  const base = loaded.name.replace(/\.[^.]+$/, "") || "剪辑";
  const name = `${base}-剪辑.mp3`;
  const saveBtn = $<HTMLButtonElement>("clipSave");
  busy = true;
  onPause();
  saveBtn.disabled = true;
  saveBtn.textContent = "正在导出…";
  try {
    const blob = await encodeDecodedAudioToMp3(loaded.buffer, bitrate, base, setStatus);
    const saved = await saveDownloadBlob(blob, name);
    if (!saved.ok) {
      setStatus(saved.error.message);
      return;
    }
    setStatus(`已下载 ${name}（${formatClipMb(blob.size)}）`);
  } catch (e) {
    setStatus(e instanceof Error ? e.message : "导出失败");
  } finally {
    const note = $("clipStatus").textContent || "";
    busy = false;
    saveBtn.textContent = "导出整段";
    refreshStatus();
    if (note) setStatus(note);
  }
}

function showLoaded(
  clip: LoadedClip,
  restore?: { cutMs: number; viewStart: number; viewEnd: number; cursorMs: number }
) {
  onPause();
  loaded = clip;
  pauses = clip.pauses;
  peaks = clip.peaks;
  durationMs = clip.durationMs;
  if (restore) {
    viewStart = restore.viewStart;
    viewEnd = restore.viewEnd;
  } else {
    viewStart = 0;
    viewEnd = durationMs;
    selection = undefined;
  }
  clampView();
  titleEl.textContent = clip.name;
  document.title = `剪辑 · ${clip.name}`;
  rateSelect.replaceChildren();
  const initial = resolveBitrate(clip.bitrate);
  for (const preset of BITRATE_PRESETS) {
    rateSelect.append(new Option(preset.label, String(preset.bitrate), false, preset.bitrate === initial));
  }
  rateSelect.value = String(initial);
  if (clip.byteSplit) rateSelect.title = "整段无法重新压缩，按原文件切开，音质不会改变大小";
  if (clip.buffer) {
    player = bufferPlayer(clip.buffer);
  } else if (clip.previewBlob) {
    const url = URL.createObjectURL(clip.previewBlob);
    audio.src = url;
    player = mediaPlayer(audio, durationMs);
    window.addEventListener("pagehide", () => URL.revokeObjectURL(url));
  }
  if (restore) {
    placeCut(restore.cutMs);
    player?.seek(restore.cursorMs / 1000);
  } else placeCut(defaultSplitMs(currentPlan()), true);
  enableControls();
  refreshStatus();
  renderFileList();
  resize();
  void refreshOutputs();
}

function rememberActive() {
  const doc = docs.find((item) => item.id === activeDocId);
  if (!doc || !loaded) return;
  doc.loaded = loaded;
  doc.undo = undoStack;
  doc.selection = selection;
  doc.cutMs = cutMs;
  doc.viewStart = viewStart;
  doc.viewEnd = viewEnd;
  doc.cursorMs = currentMs();
}

function renderFileList() {
  const list = $("clipFileList");
  const query = ($<HTMLInputElement>("clipFileSearch").value || "").trim().toLowerCase();
  list.replaceChildren();
  for (const doc of docs) {
    if (query && !doc.loaded.name.toLowerCase().includes(query)) continue;
    const row = document.createElement("div");
    row.className = "clip-file-row" + (doc.id === activeDocId ? " is-on" : "");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "clip-file" + (doc.id === activeDocId ? " is-on" : "");
    const name = document.createElement("strong");
    name.textContent = doc.loaded.name;
    const meta = document.createElement("span");
    const seconds = doc.id === activeDocId ? durationMs : doc.loaded.durationMs;
    const kind = doc.loaded.name.split(".").pop()?.toUpperCase() || "音频";
    meta.textContent = `${kind} · ${formatClipClock(seconds, false)}`;
    button.append(name, meta);
    button.onclick = () => activateDoc(doc.id);
    const close = document.createElement("button");
    close.type = "button";
    close.className = "clip-file-x";
    close.textContent = "×";
    close.title = "关闭";
    close.onclick = (event) => {
      event.stopPropagation();
      closeDoc(doc.id);
    };
    row.append(button, close);
    list.append(row);
  }
}

function adoptClip(clip: LoadedClip) {
  const doc: OpenDoc = {
    id: crypto.randomUUID(),
    loaded: clip,
    undo: [],
    cutMs: 0,
    viewStart: 0,
    viewEnd: clip.durationMs,
    cursorMs: 0
  };
  docs.push(doc);
  activeDocId = doc.id;
  undoStack = doc.undo;
  showLoaded(clip);
}

function activateDoc(id: string) {
  if (id === activeDocId || busy) return;
  rememberActive();
  const doc = docs.find((item) => item.id === id);
  if (!doc) return;
  activeDocId = id;
  undoStack = doc.undo;
  selection = doc.selection;
  showLoaded(doc.loaded, {
    cutMs: doc.cutMs,
    viewStart: doc.viewStart,
    viewEnd: doc.viewEnd,
    cursorMs: doc.cursorMs
  });
}

function closeDoc(id: string) {
  const index = docs.findIndex((item) => item.id === id);
  if (index < 0 || busy) return;
  const closingActive = id === activeDocId;
  docs.splice(index, 1);
  if (!docs.length) {
    activeDocId = "";
    loaded = undefined;
    ready = false;
    onPause();
    renderFileList();
    titleEl.textContent = "剪辑";
    setStatus("没有打开的音频。点「打开音频」，或把文件拖到这里。");
    return;
  }
  if (closingActive) {
    activeDocId = "";
    const next = docs[Math.max(0, index - 1)]!;
    activateDoc(next.id);
    return;
  }
  renderFileList();
}

async function addFiles(files: File[]) {
  if (!files.length || busy) return;
  rememberActive();
  for (const file of files) {
    try {
      setStatus(`正在读取「${file.name}」…`);
      const clip = await loadFile(file, file, { id: "local", name: file.name, createdAt: Date.now() });
      const doc: OpenDoc = {
        id: crypto.randomUUID(),
        loaded: clip,
        undo: [],
        cutMs: 0,
        viewStart: 0,
        viewEnd: clip.durationMs,
        cursorMs: 0
      };
      docs.push(doc);
      activeDocId = doc.id;
      undoStack = doc.undo;
      selection = undefined;
      showLoaded(clip);
    } catch (e) {
      setStatus(e instanceof Error ? e.message : `打不开「${file.name}」。`);
    }
  }
}

function hasSelectionRange(): boolean {
  return Boolean(selection && selection.endMs - selection.startMs >= 40 && loaded?.buffer);
}

function hideClipMenu() {
  $("clipMenu").hidden = true;
}

function openClipMenu(x: number, y: number) {
  const menu = $("clipMenu");
  const canEdit = hasSelectionRange();
  for (const button of menu.querySelectorAll<HTMLButtonElement>("button")) {
    const act = button.dataset.act;
    button.disabled = act === "paste" ? !clipboard || !loaded?.buffer : !canEdit;
  }
  menu.hidden = false;
  const width = menu.offsetWidth || 168;
  const height = menu.offsetHeight || 180;
  menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - width - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - height - 8))}px`;
}

function copySelection() {
  if (!loaded?.buffer || !selection) return;
  const slice = sliceAudioRange(loaded.buffer, selection.startMs / 1000, selection.endMs / 1000);
  if (!slice) return;
  clipboard = slice;
  hideClipMenu();
  setStatus("已复制选区。");
}

function cutSelection() {
  if (!hasSelectionRange()) return;
  copySelection();
  deleteSelection();
  hideClipMenu();
}

function pasteClipboard() {
  if (!clipboard || !loaded?.buffer || busy) {
    setStatus("没有可以粘贴的音频。");
    return;
  }
  const replacing = hasSelectionRange();
  const start = replacing ? selection!.startMs / 1000 : currentMs() / 1000;
  const end = replacing ? selection!.endMs / 1000 : start;
  const next = spliceAudio(loaded.buffer, start, end, clipboard);
  if (!next) {
    setStatus("贴不进去。采样率需要相同，贴完后也要留下一段声音。");
    return;
  }
  undoStack.push(loaded.buffer);
  if (undoStack.length > 8) undoStack.shift();
  hideClipMenu();
  replaceEditedBuffer(next, "已粘贴。Ctrl+Z 可以撤销。");
}

async function main() {
  bind();
  const menu = $("clipMenu");
  menu.addEventListener("click", (event) => {
    const act = (event.target as HTMLElement).closest("button")?.dataset.act;
    if (act === "cut") cutSelection();
    else if (act === "copy") copySelection();
    else if (act === "paste") pasteClipboard();
    else if (act === "delete") {
      hideClipMenu();
      deleteSelection();
    } else if (act === "crop") {
      hideClipMenu();
      cropSelection();
    }
  });
  window.addEventListener("pointerdown", (event) => {
    if (menu.hidden) return;
    if ((event.target as HTMLElement).closest("#clipMenu")) return;
    hideClipMenu();
  });
  $<HTMLInputElement>("clipFileSearch").addEventListener("input", () => renderFileList());
  $<HTMLButtonElement>("clipOpenFile").onclick = () => $<HTMLInputElement>("clipOpenInput").click();
  $<HTMLInputElement>("clipOpenInput").onchange = () => {
    const input = $<HTMLInputElement>("clipOpenInput");
    const picked = [...(input.files ?? [])];
    input.value = "";
    void addFiles(picked);
  };
  document.addEventListener("dragover", (event) => {
    if (![...(event.dataTransfer?.types ?? [])].includes("Files")) return;
    event.preventDefault();
  });
  document.addEventListener("drop", (event) => {
    const dropped = [...(event.dataTransfer?.files ?? [])];
    if (!dropped.length) return;
    event.preventDefault();
    void addFiles(dropped);
  });
  await loadListenPrefs();
  const id = new URLSearchParams(location.search).get("job") || "";
  if (!/^[0-9a-f-]{16,}$/i.test(id)) {
    setStatus("没有可剪的音频。请从录音页重新打开。");
    titleEl.textContent = "打不开剪辑";
    return;
  }
  try {
    const job = await loadClipJob(id);
    if (!job) {
      setStatus("这份剪辑已经失效。请从录音页重新打开。");
      titleEl.textContent = "打不开剪辑";
      return;
    }
    titleEl.textContent = job.name;
    setStatus(`正在读取「${job.name}」…`);
    adoptClip(await loadJob(job));
  } catch (e) {
    titleEl.textContent = "打不开这段音频";
    setStatus(e instanceof Error ? e.message : "这个文件解不开。");
  }
}

void main();
