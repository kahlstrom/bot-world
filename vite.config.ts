import { defineConfig } from "vitest/config";

export default defineConfig({
  server: {
    host: "127.0.0.1",
    proxy: {
      "/api": "http://127.0.0.1:4310",
    },
  },
  test: {
    include: ["src/**/*.test.ts"],
    environment: "node",
  },
});
