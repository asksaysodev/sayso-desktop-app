import { sentryVitePlugin } from "@sentry/vite-plugin";
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'path';
import { writeShippedEnvFiles } from './scripts/shipped-env.js';

// main.ts reads electron/.env* at runtime, so those files ship inside the app.
// Only an allowlist of variables is written there (SAYSO-777).
const copyEnvFiles = () => {
  return {
    name: 'copy-env-files',
    writeBundle() {
      writeShippedEnvFiles(__dirname);
    }
  };
};

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react(), // Add our custom plugin
  copyEnvFiles(), sentryVitePlugin({
    org: "sayso-zj",
    project: "sayso-app"
  })],
  optimizeDeps: {
    include: ['ws'],
  },
  resolve: {
    // Array form so one entry can be a RegExp. '@' keeps object-form semantics:
    // a string `find` matches only an exact hit or the `find + '/'` prefix, so
    // it can never swallow '@sentry/…'.
    alias: [
      { find: '@', replacement: resolve(__dirname, './src') },
      {
        find: /^\.\.\/\.\.\/electron\/shared\/redact$/,
        replacement: resolve(__dirname, './electron/shared/redact.ts'),
      },
    ],
  },
  base: './', // Use relative paths for Electron
  build: {
    // Output directory for the build
    outDir: 'dist',

    // Assets directory
    assetsDir: 'assets',

    rollupOptions: {
      input: {
        'coach-window': resolve(__dirname, 'coach-window.html'),
        'tray-menu': resolve(__dirname, 'tray-menu.html'),
        'app-settings-window': resolve(__dirname, 'app-settings-window.html'),
        'splash-window': resolve(__dirname, 'splash-window.html'),
        'playbook-window': resolve(__dirname, 'playbook-window.html'),
        'onboarding-window': resolve(__dirname, 'onboarding-window.html'),
      },
      output: {
        manualChunks: undefined, // Disable manual chunks for better Electron compatibility
      },
    },

    sourcemap: true
  },
  server: {
    port: 5173,
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, PATCH, OPTIONS',
      'Access-Control-Allow-Headers': 'X-Requested-With, content-type, Authorization'
    },
    proxy: {
      '/av': {
        target: 'https://source.zoom.us',
        changeOrigin: true,
        secure: false,
        headers: {
          'Access-Control-Allow-Origin': '*'
        }
      },
      '/lib': {
        target: 'https://source.zoom.us',
        changeOrigin: true,
        secure: false,
        headers: {
          'Access-Control-Allow-Origin': '*'
        }
      },
      '/ui': {
        target: 'https://source.zoom.us',
        changeOrigin: true,
        secure: false,
        headers: {
          'Access-Control-Allow-Origin': '*'
        }
      }
    }
  },
  // Ensure assets are properly handled
  publicDir: 'public',
  assetsInclude: ['**/*.png', '**/*.jpg', '**/*.jpeg', '**/*.gif', '**/*.svg', '**/*.ico', '**/*.icns'],
});