import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
    }),
  ],
  test: {
    include: ["test/**/*.spec.ts"],
    // A cold Workers call can take longer than Vitest's 5s default, and wiping
    // a full KV page can take longer than the 10s hook default.
    testTimeout: 20_000,
    hookTimeout: 30_000,
  },
});
