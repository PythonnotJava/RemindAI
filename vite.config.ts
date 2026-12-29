import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

// Tauri 开发时由 tauri.conf.json 的 devUrl 指向固定端口，
// 因此这里必须钉死 1420，避免端口漂移导致白屏。
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    watch: {
      ignored: ['**/src-tauri/**'],
    },
  },
  // 测试只跑我们自己的源码。
  // src-tauri/resources 里是随包带的外部脚本（archify），
  // 它自带几百个 .mjs 测试，扫进来会让 pnpm test 跑上半小时。
  test: {
    // 内置主题以 CSS 字符串注入，测试也要读取实际内容。
    css: { include: [/twilight\.css/] },
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      '**/src-tauri/**',
      '**/release/**',
      // resources/ 里是随包带的外部脚本（archify），自带几百个 .mjs 测试
      '**/resources/**',
    ],
    testTimeout: 20000,
  },
  build: {
    target: 'chrome110',
    minify: 'esbuild',
    sourcemap: false,
    chunkSizeWarningLimit: 1500,
  },
});
