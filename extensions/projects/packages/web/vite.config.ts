import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const sidecar = "http://127.0.0.1:43118";

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      "/api": {
        target: sidecar,
        changeOrigin: true,
        ws: true,
        configure: (proxy) => {
          proxy.on("proxyReq", (proxyReq) => {
            proxyReq.setHeader("origin", sidecar);
            proxyReq.removeHeader("sec-fetch-site");
          });
          proxy.on("proxyReqWs", (proxyReq) => {
            proxyReq.setHeader("origin", sidecar);
            proxyReq.removeHeader("sec-fetch-site");
          });
        },
      },
    },
  },
});
