import { defineConfig } from "vitest/config"
import path from "path"

export default defineConfig({
  test: {
    environment: "node",
  },
  resolve: {
    alias: {
      "@/app": path.resolve(__dirname, "app"),
      "@/server": path.resolve(__dirname, "server"),
      "@/lib/supabase": path.resolve(__dirname, "server/supabase.ts"),
      "@/lib/evidence": path.resolve(__dirname, "lib/evidence.ts"),
      "@/lib": path.resolve(__dirname, "../web/lib"),
    },
  },
})
