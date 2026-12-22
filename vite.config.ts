import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  // In `npm run dev`, forward API calls to the server (run it with `node server/server.mjs`).
  server: { proxy: { '/api': 'http://localhost:8095' } },
});