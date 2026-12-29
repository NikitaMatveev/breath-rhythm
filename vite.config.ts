import { defineConfig } from 'vite';
import { resolve } from 'node:path';

export default defineConfig({
  base: './',
  worker: { format: 'es' },
  build: {
    rollupOptions: {
      input: {
        index: resolve(__dirname, 'index.html'),
        check: resolve(__dirname, 'check.html'),
        record: resolve(__dirname, 'record.html'),
        sounds: resolve(__dirname, 'sounds.html'),
        label: resolve(__dirname, 'label.html'),
        landing: resolve(__dirname, 'landing/index.html'),
        practice: resolve(__dirname, 'practice/index.html'),
      },
    },
  },
});
