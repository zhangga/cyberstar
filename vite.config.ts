import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const apiHost =
  process.env.CYBERSTAR_HOST && process.env.CYBERSTAR_HOST !== "0.0.0.0"
    ? process.env.CYBERSTAR_HOST
    : "127.0.0.1";
const apiPort = process.env.CYBERSTAR_PORT || "8787";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    outDir: "dist/web",
    emptyOutDir: true,
  },
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: `http://${apiHost}:${apiPort}`,
        changeOrigin: true,
      },
    },
  },
});
