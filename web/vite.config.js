import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [react()],
  server: { port: 5173, proxy: { '/api': 'http://127.0.0.1:3000' } },
  // R8-P1-09：pdfjs / @xyflow 拆独立 chunk（配合 PdfViewer/Workflow 的 React.lazy），主包只保留首屏必需的代码
  build: {
    outDir: 'dist', emptyOutDir: true, chunkSizeWarningLimit: 900,
    rollupOptions: { output: { manualChunks(id) {
      if (id.includes('node_modules/pdfjs-dist')) return 'pdfjs';
      if (id.includes('node_modules/@xyflow')) return 'xyflow';
      return undefined;
    } } },
  },
});
