import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { cloudflare } from '@cloudflare/vite-plugin';

const isStaticBuild = process.env.STATIC_BUILD === '1';

export default defineConfig({
  base: isStaticBuild ? './' : '/',
  define: {
    __STATIC_BUILD__: JSON.stringify(isStaticBuild),
  },
  resolve: {
    alias: {
      react: 'preact/compat',
      'react-dom': 'preact/compat',
      'react-dom/client': 'preact/compat/client',
      'react/jsx-runtime': 'preact/jsx-runtime',
      'react/jsx-dev-runtime': 'preact/jsx-runtime',
    },
  },
  plugins: [
    react(),
    tailwindcss(),
    ...(!isStaticBuild ? [cloudflare()] : []),
  ],
  build: {
    outDir: 'dist',
    sourcemap: false,
  },
});
