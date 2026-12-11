// Mic capture (16 kHz PCM16) and model playback (24 kHz PCM16) with instant stop for barge-in.
const WORKLET = `
class Pcm16Capture extends AudioWorkletProcessor {
  constructor() { super(); this.ratio = sampleRate / 16000; this.buf = []; this.acc = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      this.acc += 1;
      if (this.acc >= this.ratio) { this.acc -= this.ratio; this.buf.push(ch[i]); }
    }
    if (this.buf.length >= 640) { // 40 ms at 16 kHz
      const out = new Int16Array(this.buf.length);
      for (let i = 0; i < this.buf.length; i++) { const s = Math.max(-1, Math.min(1, this.buf[i])); out[i] = s < 0 ? s * 0x8000 : s * 0x7fff; }
      this.port.postMessage(out.buffer, [out.buffer]); this.buf = [];
    }
    return true;
  }
}
registerProcessor('pcm16-capture', Pcm16Capture);`;

export function b64FromBuffer(buf) {
  const bytes = new Uint8Array(buf); let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function bufferFromB64(b64) { const s = atob(b64); const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u.buffer; }

export class MicCapture {
  constructor(onChunk) { this.onChunk = onChunk; this.muted = false; }
  async start() {
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    this.ctx = new AudioContext();
    const url = URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' }));
    await this.ctx.audioWorklet.addModule(url);
    this.src = this.ctx.createMediaStreamSource(this.stream);
    this.analyser = this.ctx.createAnalyser(); this.analyser.fftSize = 512;
    this.node = new AudioWorkletNode(this.ctx, 'pcm16-capture');
    this.node.port.onmessage = e => { if (!this.muted) this.onChunk(b64FromBuffer(e.data)); };
    this.src.connect(this.analyser); this.src.connect(this.node);
  }
  level() { return rms(this.analyser); }
  stop() { try { this.stream?.getTracks().forEach(t => t.stop()); this.ctx?.close(); } catch {} }
}

export class Player {
  constructor() {
    this.ctx = new AudioContext({ sampleRate: 24000 });
    this.analyser = this.ctx.createAnalyser(); this.analyser.fftSize = 512;
    this.gain = this.ctx.createGain(); this.gain.connect(this.analyser); this.analyser.connect(this.ctx.destination);
    this.next = 0; this.sources = new Set();
  }
  async resume() { if (this.ctx.state !== 'running') await this.ctx.resume(); }
  play(b64) {
    const pcm = new Int16Array(bufferFromB64(b64));
    const f = new Float32Array(pcm.length); for (let i = 0; i < pcm.length; i++) f[i] = pcm[i] / 32768;
    const ab = this.ctx.createBuffer(1, f.length, 24000); ab.copyToChannel(f, 0);
    const s = this.ctx.createBufferSource(); s.buffer = ab; s.connect(this.gain);
    const t = Math.max(this.ctx.currentTime + 0.02, this.next); s.start(t); this.next = t + ab.duration;
    this.sources.add(s); s.onended = () => this.sources.delete(s);
  }
  get playing() { return this.next > this.ctx.currentTime + 0.01; }
  // Barge-in: drop everything queued, immediately.
  interrupt() { for (const s of this.sources) { try { s.stop(); } catch {} } this.sources.clear(); this.next = 0; }
  level() { return rms(this.analyser); }
  close() { this.interrupt(); try { this.ctx.close(); } catch {} }
}

function rms(an) {
  if (!an) return 0; const d = new Uint8Array(an.fftSize); an.getByteTimeDomainData(d);
  let s = 0; for (let i = 0; i < d.length; i++) { const v = (d[i] - 128) / 128; s += v * v; } return Math.sqrt(s / d.length);
}
