// Test-only placeholder secrets, generated at load time (never real credentials, never used outside the tests).
// Shared by vitest.config.ts and the tests. Each value is unique and at least 32 chars, which the Worker requires.
const fake = (label: string) => `fake-${label}-`.padEnd(48, label.charAt(0).toUpperCase());
export const TEST_SECRETS = {
  MCP_TOKEN: fake('mcp'),
  DEVICE_TOKENS: JSON.stringify({ 'desk-01': fake('desk01'), 'desk-02': fake('desk02'), short: 'too-short' }),
  FACE_TOKEN: fake('face'),
  HA_READ_TOKEN: fake('ha-read'),
  HA_STATE_TOKEN: fake('ha-state'),
  FAMILY_FACE_TOKEN: fake('family-face'),
};
