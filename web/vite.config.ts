import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 3000,
    proxy: {
      '/api': {
        target: 'http://localhost:8080',
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    rollupOptions: {
      output: {
        // Libraries change far less often than the app: in their own files
        // they stay in the browser cache across deploys.
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          if (/[\\/]node_modules[\\/](recharts|d3-[^\\/]+|victory-vendor)[\\/]/.test(id)) return 'charts';
          if (/[\\/]node_modules[\\/]lucide-react[\\/]/.test(id)) return 'icons';
          // the rich text editor: only the evaluation pages need it
          if (/[\\/]node_modules[\\/](@tiptap|prosemirror-[^\\/]+|orderedmap|rope-sequence|w3c-keyname|linkifyjs|@popperjs)[\\/]/.test(id)) return 'editor';
          // the browser phone: only live listening needs it
          if (/[\\/]node_modules[\\/](jssip|sdp-transform)[\\/]/.test(id)) return 'sip';
          return 'vendor';
        },
      },
    },
  },
});
