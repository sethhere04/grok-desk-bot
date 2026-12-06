// v1.16.0 kitchen iPad call: hands raw mic samples (context rate, mono) to the page in ~40 ms blocks.
// The page resamples to 16 kHz and frames them for the Mac bridge (see ipad-call.js).
class GrokMic extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(2048);
    this.n = 0;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      for (let i = 0; i < ch.length; i++) {
        this.buf[this.n++] = ch[i];
        if (this.n === this.buf.length) { this.port.postMessage(this.buf.slice(0)); this.n = 0; }
      }
    }
    return true;
  }
}
registerProcessor('grok-mic', GrokMic);
