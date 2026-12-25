import path from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { readBuildInfo } from './scripts/build-info.ts';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig(({ mode }) => ({
  base: './',
  plugins: [react()],
  define: { __TUNEFREE_BUILD_INFO__: JSON.stringify(readBuildInfo()) },
  server: {
    host: '127.0.0.1',
    port: 3101,
    strictPort: true,
    watch: {
      ignored: ['**/coverage/**', '**/.playwright-mcp/**', '**/src-tauri/target/**'],
    },
  },
  preview: {
    host: '127.0.0.1',
    port: 3101,
    strictPort: true,
  },
  resolve: {
    alias: {
      '@': path.resolve(rootDir, 'src'),
    },
  },
  build: {
    ...(mode === 'android' && { target: 'chrome85' }),
    outDir: mode === 'android' ? 'src-tauri/target/android-frontend' : 'out',
    emptyOutDir: true,
    rolldownOptions: {
      input: {
        main: path.resolve(rootDir, 'index.html'),
        ...(mode !== 'android' && { desktopLyric: path.resolve(rootDir, 'desktop-lyric/index.html') }),
      },
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'react-vendor',
              test: /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/,
              priority: 20,
            },
            {
              name: 'motion-vendor',
              test: /[\\/]node_modules[\\/](framer-motion|motion-dom|motion-utils)[\\/]/,
              priority: 10,
            },
          ],
        },
      },
    },
  },
}));
