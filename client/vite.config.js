import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/webhooks': 'http://localhost:4500',
      '/api': 'http://localhost:4500',
      '/healthz': 'http://localhost:4500',
    },
  },
});

