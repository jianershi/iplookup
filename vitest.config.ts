import { defineConfig } from 'vitest/config';

export default defineConfig({
  define: {
    __STATIC_BUILD__: JSON.stringify(false),
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
});
