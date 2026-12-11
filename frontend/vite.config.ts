import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { resolve } from "node:path";
import { nodePolyfills } from "vite-plugin-node-polyfills";

// The off-chain package root is browser-safe (no fs); import its sources directly.
export default defineConfig({
  plugins: [react(), nodePolyfills({ include: ["crypto", "stream", "buffer", "util", "process"], globals: { Buffer: true, process: true } })],
  resolve: {
    alias: {
      "regret-off-chain": resolve(__dirname, "../off-chain/src/index.ts"),
      // one copy of each dependency: the off-chain sources must resolve them from here
      "@meshsdk/core": resolve(__dirname, "node_modules/@meshsdk/core"),
      "@contracts-library/meshjs": resolve(__dirname, "node_modules/@contracts-library/meshjs"),
    },
  },
  build: { chunkSizeWarningLimit: 6000 },
  server: { fs: { allow: [resolve(__dirname, "..")] } },
});
