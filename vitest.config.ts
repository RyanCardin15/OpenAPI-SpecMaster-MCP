import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // The Streamable HTTP handshake starts a real listener; give it headroom.
    testTimeout: 20000,
    hookTimeout: 20000,
  },
});
