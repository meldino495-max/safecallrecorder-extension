import { resolveBitrate } from "./bitrate-presets";
import { outputSampleRateForMp3, shouldExportMono } from "./mp3-params";

export type LiveMp3Result = {
  blob: Blob;
  durationMs: number;
  /** Wall-clock time spent recording, without pauses. */
  activeMs: number;
  bitrate: number;
};

type WorkerReply = { ok: boolean; mp3?: ArrayBuffer; mp3Slice?: ArrayBuffer; error?: string; stage?: string };

/**
 * Encodes MP3 while recording, so stop does not need to decode and re-encode the whole capture.
 * The WebM capture keeps running beside it as the safe original.
 */
export class LiveMp3Encoder {
  private ctx?: AudioContext;
  private source?: MediaStreamAudioSourceNode;
  private tap?: AudioWorkletNode;
  private sink?: GainNode;
  private worker?: Worker;
  private readonly requestId = crypto.randomUUID();
  private readonly bitrate: number;
  private readonly mono: boolean;
  private parts: ArrayBuffer[] = [];
  private samples = 0;
  private started = false;
  private failed = false;
  private finishing?: (reply: WorkerReply) => void;
  private flushed?: () => void;
  private activeMs = 0;
  private runningSince = 0;

  constructor(private readonly stream: MediaStream, bitrate: number) {
    this.bitrate = resolveBitrate(bitrate);
    this.mono = shouldExportMono(this.bitrate);
  }

  get broken(): boolean {
    return this.failed;
  }

  async start(): Promise<void> {
    const track = this.stream.getAudioTracks()[0];
    if (!track) throw new Error("没有音轨");
    const inputRate = track.getSettings().sampleRate || 48000;
    const encodeRate = outputSampleRateForMp3(this.bitrate, inputRate);
    this.ctx = new AudioContext({ sampleRate: encodeRate });
    await this.ctx.audioWorklet.addModule(chrome.runtime.getURL("pcm-tap-worklet.js"));
    if (this.ctx.state === "suspended") await this.ctx.resume().catch(() => undefined);
    if (this.ctx.state !== "running") throw new Error("音频处理没有启动");
    this.source = this.ctx.createMediaStreamSource(this.stream);
    this.tap = new AudioWorkletNode(this.ctx, "pcm-tap", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCountMode: "max",
      processorOptions: { mono: this.mono }
    });
    this.sink = this.ctx.createGain();
    this.sink.gain.value = 0;
    this.source.connect(this.tap);
    this.tap.connect(this.sink);
    this.sink.connect(this.ctx.destination);

    this.worker = new Worker(chrome.runtime.getURL("mp3-worker.js"));
    this.worker.onmessage = (event: MessageEvent) => this.onWorkerReply(event.data as WorkerReply & { requestId?: string });
    this.worker.onerror = () => {
      this.failed = true;
    };
    this.tap.port.onmessage = (event: MessageEvent) => this.onPcm(event.data);
    this.runningSince = performance.now();
  }

  private onWorkerReply(reply: WorkerReply & { requestId?: string }) {
    if (reply.requestId !== this.requestId) return;
    if (!reply.ok) this.failed = true;
    if (reply.mp3Slice) this.parts.push(reply.mp3Slice);
    if (reply.mp3) this.parts.push(reply.mp3);
    const isFinishReply = !reply.ok || reply.stage === undefined;
    if (this.finishing && isFinishReply) {
      const done = this.finishing;
      this.finishing = undefined;
      done(reply);
    }
  }

  private onPcm(data: { type?: string; channels?: number; left?: Float32Array; right?: Float32Array }) {
    if (data.type === "flushed") {
      const done = this.flushed;
      this.flushed = undefined;
      done?.();
      return;
    }
    if (data.type !== "pcm" || !data.left || !this.worker || this.failed) return;
    if (!this.started) {
      this.worker.postMessage({
        type: "start",
        requestId: this.requestId,
        sampleRate: this.ctx?.sampleRate || 48000,
        channels: data.channels === 2 ? 2 : 1,
        bitrate: this.bitrate
      });
      this.started = true;
    }
    this.samples += data.left.length;
    const transfer: Transferable[] = [data.left.buffer];
    if (data.right) transfer.push(data.right.buffer);
    this.worker.postMessage({ type: "pcm", requestId: this.requestId, left: data.left, right: data.right }, transfer);
  }

  pause() {
    if (this.runningSince) this.activeMs += performance.now() - this.runningSince;
    this.runningSince = 0;
    this.tap?.port.postMessage({ type: "pause" });
  }

  resume() {
    if (!this.runningSince) this.runningSince = performance.now();
    this.tap?.port.postMessage({ type: "resume" });
  }

  /** Flush what is buffered and return the finished MP3, or undefined when it cannot be trusted. */
  async finish(): Promise<LiveMp3Result | undefined> {
    if (this.runningSince) this.activeMs += performance.now() - this.runningSince;
    this.runningSince = 0;
    try {
      if (this.tap && !this.failed) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1500);
          this.flushed = () => {
            clearTimeout(timer);
            resolve();
          };
          this.tap!.port.postMessage({ type: "flush" });
        });
      }
      this.disconnectAudio();
      if (!this.worker || !this.started || this.failed) return undefined;
      const reply = await new Promise<WorkerReply>((resolve) => {
        const timer = setTimeout(() => resolve({ ok: false, error: "timeout" }), 60_000);
        this.finishing = (r) => {
          clearTimeout(timer);
          resolve(r);
        };
        this.worker!.postMessage({ type: "finish", requestId: this.requestId });
      });
      if (!reply.ok || this.failed || !this.parts.length) return undefined;
      const rate = this.ctx?.sampleRate || 48000;
      return {
        blob: new Blob(this.parts, { type: "audio/mpeg" }),
        durationMs: (this.samples / rate) * 1000,
        activeMs: this.activeMs,
        bitrate: this.bitrate
      };
    } finally {
      this.dispose();
    }
  }

  private disconnectAudio() {
    try {
      this.source?.disconnect();
      this.tap?.disconnect();
      this.sink?.disconnect();
    } catch {
      /* already gone */
    }
    if (this.tap) this.tap.port.onmessage = null;
    void this.ctx?.close().catch(() => undefined);
    this.source = undefined;
    this.tap = undefined;
    this.sink = undefined;
  }

  dispose() {
    this.disconnectAudio();
    this.worker?.terminate();
    this.worker = undefined;
    this.parts = [];
  }
}

/** Live MP3 must cover nearly all of the time spent recording, or the slower full conversion runs instead. */
export function liveMp3Covers(result: LiveMp3Result): boolean {
  if (result.blob.size < 1024 || result.durationMs < 1000) return false;
  return result.durationMs >= result.activeMs * 0.95 - 2000;
}
