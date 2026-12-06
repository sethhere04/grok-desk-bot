// Real-model check (node, no browser): node scripts/wake-smoke.mjs <16k mono s16le wav>...
// Prints the max hey_jarvis score per file. Uses the same face/wake.js pipeline the browser runs.
import fs from 'node:fs'; import vm from 'node:vm';
import * as ort from 'onnxruntime-web';
ort.env.wasm.numThreads = 1;
const ctx = { console }; ctx.window = ctx; vm.createContext(ctx);
vm.runInContext(fs.readFileSync('face/wake.js', 'utf8'), ctx);
const W = ctx.GrokWake;
const sess = async (u) => ort.InferenceSession.create(fs.readFileSync('wake-assets' + u));
const S = { mel: await sess(W.MODELS.mel), emb: await sess(W.MODELS.emb), word: await sess(W.MODELS.word) };
for (const f of process.argv.slice(2)) {
  const b = fs.readFileSync(f); const d = b.indexOf('data') + 8; const n = (b.length - d) >> 1;
  const x = new Float32Array(n); for (let i = 0; i < n; i++) x[i] = b.readInt16LE(d + 2 * i) / 32768;
  const p = new W.Pipeline(S, (t, a, dims) => new ort.Tensor(t, Float32Array.from(a), dims));
  let max = 0; const t0 = Date.now();
  for (let i = 0; i < n; i += 4096) for (const s of await p.push(x.subarray(i, i + 4096))) max = Math.max(max, s);
  console.log(f, 'max', max.toFixed(3), 'ms/chunk', ((Date.now() - t0) / Math.max(1, p.chunks)).toFixed(1));
}
