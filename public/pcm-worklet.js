// Downsamples microphone Float32 samples to mono 16 kHz signed PCM16.
// Chunks are posted as transferable ArrayBuffers to the main thread.
class SkydivePcmWorklet extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;
    this.phase = 0;
    this.pending = [];
  }

  process(inputs) {
    const input = inputs[0] && inputs[0][0];
    if (!input) return true;
    for (let index = 0; index < input.length; index += 1) {
      this.phase += 1;
      if (this.phase >= this.ratio) {
        this.phase -= this.ratio;
        this.pending.push(Math.max(-1, Math.min(1, input[index])));
      }
    }
    while (this.pending.length >= 1024) {
      const chunk = this.pending.splice(0, 1024);
      const pcm = new Int16Array(chunk.length);
      for (let index = 0; index < chunk.length; index += 1) {
        pcm[index] = Math.round(chunk[index] * 32767);
      }
      this.port.postMessage(pcm.buffer, [pcm.buffer]);
    }
    return true;
  }
}

registerProcessor('skydive-pcm', SkydivePcmWorklet);
