import { describe, it, expect } from 'vitest';
import { workerFetch } from './helpers';
import { FACE_FILES } from '../src/face-assets';

describe('local voice URL (v1.6.2+)', () => {
  it('face CSP allows only the loopback dashboard voice port beyond self', async () => {
    const csp = (await workerFetch('/face')).headers.get('content-security-policy')!;
    const connect = csp.split(';').map((s) => s.trim()).find((s) => s.startsWith('connect-src'))!;
    expect(connect).toContain('http://127.0.0.1:8790');
    expect(connect).toContain('http://localhost:8790');
    expect(connect).not.toMatch(/http:\/\/\*|https?:\/\/192\.168/);
    expect(csp).toContain("frame-ancestors 'none'");
  });

  it('face only accepts loopback local voice URLs and never sends the face token there', () => {
    const js = FACE_FILES['/face/app.js'].body;
    const m = /const LOCAL_TTS_RE = (\/.*\/);/.exec(js)!;
    const src = m[1]; const re = new RegExp(src.slice(1, src.lastIndexOf('/')), src.slice(src.lastIndexOf('/') + 1));
    expect(re.test('http://127.0.0.1:8790/api/tts')).toBe(true);
    expect(re.test('http://localhost:8790/api/tts')).toBe(true);
    for (const bad of ['https://evil.example/tts', 'http://192.0.2.10:8790/api/tts', 'http://127.0.0.1.evil.com:80/x', 'javascript:alert(1)'])
      expect(re.test(bad)).toBe(false);
    expect(js).toMatch(/fetchFrom\(local, \{\}, /); // no authorization header for the local server
    expect(js).toContain("{ bytes, fx: false }");
  });

  it('audio plays local clips without the sample-A chain', () => {
    const a = FACE_FILES['/face/audio.js'].body;
    expect(a).toMatch(/function chainA\(buffer, fx = true\)/);
    expect(a).toContain('chainA(buf, fx)');
  });
});
