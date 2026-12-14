import { defineConfig } from 'vite'

// The web side of the overlay app. Tauri loads http://localhost:1420 in dev
// and the files in app-dist/ in a release build (see src-tauri/tauri.conf.json).
export default defineConfig({
  root: 'app',
  // Relative asset paths work for both the dev server and the Tauri asset protocol.
  base: './',
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
  },
  build: {
    outDir: '../app-dist',
    emptyOutDir: true,
    // WebView2 on Windows 11 is a current Chromium.
    target: 'chrome120',
  },
})
