import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

import { TEST_SECRETS } from './test/secrets';

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.example.toml' },
      miniflare: { bindings: { ...TEST_SECRETS, FACE_ENABLED: 'true' } },
    }),
  ],
  // Every file talks to the same singleton Desk object, so files run one at a time.
  test: { exclude: ['test/node/**', 'node_modules/**'], testTimeout: 20_000, setupFiles: ['./test/setup.ts'], fileParallelism: false },
});
