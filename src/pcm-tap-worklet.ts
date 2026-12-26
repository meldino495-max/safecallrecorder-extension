declare abstract class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor(options?: { processorOptions?: unknown });
  abstract process(inputs: Float32Array[][], outputs: Float32Array[][], parameters: Record<string, Float32Array>): boolean;
}
declare function registerProcessor(name: string, ctor: new (options?: { processorOptions?: unknown }) => AudioWorkletProcessor): void;

/** About 170 ms at 48 kHz; keeps message traffic low without delaying the encoder much. */
const BLOCK_FRAMES = 8192;

class PcmTapProcessor extends AudioWorkletProcessor {
  private mono: boolean;
  private paused = false;
  private channels = 0;
  private left = new Float32Array(BLOCK_FRAMES);
  private right = new Float32Array(BLOCK_FRAMES);
  private filled = 0;

  constructor(options?: { processorOptions?: unknown }) {
    super(options);
    const opts = (options?.processorOptions || {}) as { mono?: boolean };
    this.mono = opts.mono === true;
    this.port.onmessage = (event: MessageEvent) => {
      const type = (event.data as { type?: string } | undefined)?.type;
      if (type === "pause") this.paused = true;
      else if (type === "resume") this.paused = false;
      else if (type === "flush") {
        this.post();
        this.port.postMessage({ type: "flushed" });
      }
    };
  }

  private post() {
    if (!this.filled || !this.channels) return;
    const left = this.left.slice(0, this.filled);
    const right = this.channels > 1 ? this.right.slice(0, this.filled) : undefined;
    const transfer: Transferable[] = [left.buffer];
    if (right) transfer.push(right.buffer);
    this.port.postMessage({ type: "pcm", channels: this.channels, left, right }, transfer);
    this.filled = 0;
  }

  process(inputs: Float32Array[][]): boolean {
    const input = inputs[0];
    if (this.paused || !input || input.length === 0 || !input[0]) return true;
    const stereoIn = input.length > 1 && input[1];
    if (!this.channels) this.channels = this.mono || !stereoIn ? 1 : 2;
    const l = input[0];
    const r = stereoIn ? input[1]! : input[0];
    const frames = l.length;
    for (let i = 0; i < frames; i++) {
      if (this.channels === 1) {
        this.left[this.filled] = stereoIn ? (l[i]! + r[i]!) * 0.5 : l[i]!;
      } else {
        this.left[this.filled] = l[i]!;
        this.right[this.filled] = r[i]!;
      }
      this.filled += 1;
      if (this.filled === BLOCK_FRAMES) this.post();
    }
    return true;
  }
}

registerProcessor("pcm-tap", PcmTapProcessor);

export {};
