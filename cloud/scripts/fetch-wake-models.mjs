// Download the three openWakeWord models the browser wake word uses into wake-assets/face/wake/.
// They are not committed to this repo. Run: npm run fetch:wake-models
// Source: https://github.com/dscripka/openWakeWord (release v0.5.1). The pretrained models there are
// licensed CC BY-NC-SA 4.0 (non-commercial), so check that license before any commercial use.
import fs from 'node:fs';
import crypto from 'node:crypto';
const base = 'https://github.com/dscripka/openWakeWord/releases/download/v0.5.1/';
const out = 'wake-assets/face/wake/';
const files = {
  'melspectrogram.onnx': 'ba2b0e0f8b7b875369a2c89cb13360ff53bac436f2895cced9f479fa65eb176f',
  'embedding_model.onnx': '70d164290c1d095d1d4ee149bc5e00543250a7316b59f31d056cff7bd3075c1f',
  'hey_jarvis_v0.1.onnx': '94a13cfe60075b132f6a472e7e462e8123ee70861bc3fb58434a73712ee0d2cb',
};
fs.mkdirSync(out, { recursive: true });
for (const [name, sha] of Object.entries(files)) {
  const res = await fetch(base + name, { redirect: 'follow' });
  if (!res.ok) { console.error(`download failed for ${name}: HTTP ${res.status}`); process.exit(1); }
  const buf = Buffer.from(await res.arrayBuffer());
  const got = crypto.createHash('sha256').update(buf).digest('hex');
  if (got !== sha) { console.error(`checksum mismatch for ${name}`); process.exit(1); }
  fs.writeFileSync(out + name, buf);
  console.log('ok', name);
}
