import fs from 'node:fs';
import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:workers';
import worker, { WAKE_FILES } from '../src/index';
import { workerFetch } from './helpers';
import { FACE_FILES } from '../src/face-assets';

// The runtime and models are not committed. Run `npm run fetch:wake-models && npm run build:wake` to enable this test.
const HAVE_WAKE_ASSETS = fs.existsSync('wake-assets/face/wake/hey_jarvis_v0.1.onnx') && fs.existsSync('wake-assets/face/wake/ort.wasm.min.js');

describe('wake word (v1.6.3)', () => {
  it.skipIf(!HAVE_WAKE_ASSETS)('serves exactly the allowlisted runtime + model files, same origin, with types and caching', async () => {
    expect(Object.keys(WAKE_FILES)).toHaveLength(6);
    for (const [p, type] of Object.entries(WAKE_FILES)) {
      const r = await workerFetch(p);
      expect(r.status, p).toBe(200);
      expect(r.headers.get('content-type')).toBe(type);
      expect(r.headers.get('x-content-type-options')).toBe('nosniff');
      expect(r.headers.get('cache-control')).toContain('max-age');
      expect((await r.arrayBuffer()).byteLength, p).toBeGreaterThan(1000);
    }
    const wasm = await workerFetch('/face/wake/ort-wasm-simd-threaded.wasm');
    expect(new Uint8Array(await wasm.arrayBuffer()).slice(0, 4)).toEqual(new Uint8Array([0, 97, 115, 109]));
  });

  it('nothing else in the asset directory is reachable', async () => {
    for (const p of ['/face/wake/', '/face/wake', '/face/wake/x.onnx', '/face/wake/ort.min.js', '/face/wake/%2e%2e/index.html', '/melspectrogram.onnx', '/face/melspectrogram.onnx', '/wake-assets/face/wake/ort.wasm.min.js']) {
      const r = await workerFetch(p);
      expect(r.status, p).toBe(404);
      expect(await r.text()).toBe('{"error":"not_found"}');
    }
    expect((await workerFetch('/face/wake/melspectrogram.onnx', { method: 'POST' })).status).toBe(404);
    const off = await worker.fetch(new Request('https://desk.example/face/wake/melspectrogram.onnx') as any, { ...(env as any), FACE_ENABLED: 'false' });
    expect(off.status).toBe(404);
  });

  it('CSP allows wasm compile but still no inline/eval script or third-party script host', async () => {
    const csp = (await workerFetch('/face')).headers.get('content-security-policy')!;
    const script = csp.split(';').map((s) => s.trim()).find((s) => s.startsWith('script-src'))!;
    expect(script).toContain("'wasm-unsafe-eval'");
    expect(script).not.toContain("'unsafe-eval'");
    expect(script).not.toContain("'unsafe-inline'");
    expect(script).not.toMatch(/jsdelivr|unpkg|cdnjs/);
  });

  it('face loads wake.js; wake word is off by default and only fetches from /face/wake/', () => {
    expect(FACE_FILES['/face'].body).toContain('<script src="/face/wake.js"></script>');
    expect(FACE_FILES['/face'].body).toContain('id="setup-wake"');
    const app = FACE_FILES['/face/app.js'].body;
    expect(app).toContain("localStorage.getItem(WAKE_KEY) === '1'"); // default off
    expect(app).toContain("const FW = FAMILY_MODE ? 'family-face-1.16.1' : 'face-cloud-1.16.1';");
    expect(app).toContain("fw: FW");
    const wake = FACE_FILES['/face/wake.js'].body;
    expect(wake).toContain("const BASE = '/face/wake/'");
    expect(wake).not.toMatch(/https?:\/\//);
    expect(wake).toContain('numThreads = 1');
    for (const f of ['ort.wasm.min.js', 'melspectrogram.onnx', 'embedding_model.onnx', 'hey_jarvis_v0.1.onnx']) expect(WAKE_FILES['/face/wake/' + f]).toBeTruthy();
  });

  it('wake word reuses push-to-talk recognition and the normal ask path, with cooldown and speaking suppression', () => {
    const app = FACE_FILES['/face/app.js'].body;
    expect(app).toMatch(/function onWake\(\)[\s\S]*startRecognition\(true\)/);
    expect(app).toMatch(/if \(t\) sendAsk\(t, true, kind\)/);
    expect(app).toContain('A.isSpeaking && A.isSpeaking()');
    expect(app).toMatch(/cooldownMs: \d{4}/);
    expect(FACE_FILES['/face/audio.js'].body).toContain('isSpeaking: () => speaking');
  });
});
