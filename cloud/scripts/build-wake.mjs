// Copy the wake-word runtime next to the models in wake-assets/face/wake/ (served same-origin by the Worker
// through the ASSETS binding, allowlisted in src/index.ts). Run: npm run build:wake
// The models are downloaded separately with `npm run fetch:wake-models`. If they are missing this warns and
// skips, so the Worker still deploys with the wake word off.
import fs from 'node:fs';
const out = 'wake-assets/face/wake/';
fs.mkdirSync(out, { recursive: true });
const models = ['melspectrogram.onnx', 'embedding_model.onnx', 'hey_jarvis_v0.1.onnx'];
const missing = models.filter((f) => !fs.existsSync(out + f));
if (missing.length) {
  console.warn('wake models missing (' + missing.join(', ') + '); skipping the wake word. Run npm run fetch:wake-models to enable it.');
  process.exit(0);
}
const ort = 'node_modules/onnxruntime-web/dist/';
for (const f of ['ort.wasm.min.js', 'ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm']) fs.copyFileSync(ort + f, out + f);
console.log('wake assets ok');
