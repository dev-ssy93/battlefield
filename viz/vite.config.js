import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    // /api 요청을 Python 백엔드(8000)로 프록시 → CORS 불필요
    proxy: {
      "/api": "http://localhost:8000",
    },
  },
});
