import { gui } from "@opencode/plugin/gui/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [gui()],
  publicDir: false,
  esbuild: { jsx: "automatic", jsxImportSource: "solid-js" },
  build: { minify: "esbuild", reportCompressedSize: false },
});
