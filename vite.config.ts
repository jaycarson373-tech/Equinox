/// <reference types="vitest/config" />
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
export default defineConfig({
  plugins: [
    react(),
    {
      // Serves /api/opportunities in dev and preview, the same handler Vercel runs.
      name: "local-api",
      configureServer(server) {
        server.middlewares.use("/api/opportunities", async (_req, res) => {
          const { loadOpportunities } = await server.ssrLoadModule("/api/opportunities.ts");
          try {
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify(await loadOpportunities()));
          } catch (e: any) {
            res.statusCode = 502;
            res.end(JSON.stringify({ error: `Market data is unavailable right now (${e.message}).` }));
          }
        });
      },
    },
  ],
  test: { include: ["tests/**/*.test.ts"] },
});
