import { defineConfig } from 'vitest/config';
// Plain Node tests for the browser-side wake word pipeline (face/wake.js), incl. the real ONNX models.
export default defineConfig({ test: { include: ['test/node/**/*.test.ts'], environment: 'node', testTimeout: 30_000 } });
