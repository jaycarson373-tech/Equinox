/// <reference types="vitest/config" />
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
export default defineConfig({
  plugins: [
    react(),
    {
      // Serves the /api routes in dev and preview, the same handlers Vercel runs.
      name: "local-api",
      configureServer(server) {
        const route = (path: string, file: string, fn: string, label: string) =>
          server.middlewares.use(path, async (_req, res) => {
            const mod = await server.ssrLoadModule(file);
            res.setHeader("Content-Type", "application/json");
            try {
              res.end(JSON.stringify(await mod[fn]()));
            } catch (e: any) {
              res.statusCode = 502;
              res.end(JSON.stringify({ error: `${label} is unavailable right now (${e.message}).` }));
            }
          });
        route("/api/elysium", "/api/elysium.ts", "elysium", "Elysium data");
        route("/api/opportunities", "/api/opportunities.ts", "loadOpportunities", "Market data");
        route("/api/treasury", "/api/treasury.ts", "treasury", "Wallet data");
        route("/api/claims", "/api/claims.ts", "claims", "Claim history");
        route("/api/history", "/api/history.ts", "history", "P&L history");
        route("/api/burns", "/api/burns.ts", "burns", "Burn history");
        route("/api/deposits", "/api/deposits.ts", "deposits", "Deposit history");
      },
    },
  ],
  test: { include: ["tests/**/*.test.ts"] },
});
