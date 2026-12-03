import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  test: {
    // jsdom, because the units under test are localStorage-backed: the cart
    // store subscribes to the `storage` event and reads/writes localStorage,
    // and testing that against a hand-rolled stub would be testing the stub.
    environment: 'jsdom',
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    restoreMocks: true,
    // Explicit, because the default stopped working on this machine with
    // vitest 4.1: every file failed before its first test ("failed to find the
    // current suite" / "reading 'config'"), so the suite reported nothing at
    // all. Forks runs it correctly.
    pool: 'forks',
  },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
});
