// Окрема Vite-конфігурація для кнопки на сайтах партнерів.
// Збірка: `npm run build:widget` → dist/widget/widget.js (один IIFE-файл).
import path from 'path';
import { defineConfig } from 'vite';

export default defineConfig({
  publicDir: false,
  build: {
    outDir: 'dist/widget',
    emptyOutDir: true,
    lib: {
      entry: path.resolve(__dirname, 'widget/button.ts'),
      name: 'BlukachWidget',
      formats: ['iife'],
      fileName: () => 'widget.js',
    },
    rollupOptions: {
      output: {
        // Усе в одному файлі — без чанків та окремого CSS.
        inlineDynamicImports: true,
        assetFileNames: 'widget.[ext]',
      },
    },
    // Базова мініфікація вистачає для CSS-in-JS.
    cssCodeSplit: false,
    minify: 'esbuild',
    // Інлайнимо в JS усі ассети до 100KB (логотип ~33KB) — щоб бандл був
    // самодостатнім і не вимагав окремих запитів.
    assetsInlineLimit: 100_000,
  },
  define: {
    'process.env.NODE_ENV': JSON.stringify('production'),
  },
});
