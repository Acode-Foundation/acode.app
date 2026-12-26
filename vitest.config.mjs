import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const client = (folder) => fileURLToPath(new URL(`client/${folder}`, import.meta.url));

export default defineConfig({
  // As in webpack's `resolve.modules`.
  resolve: { alias: { components: client('components'), lib: client('lib') } },
  test: {
    globals: true,
    include: ['tests/unit/**/*.test.js'],
  },
});
