import { DatabaseSync } from "node:sqlite";
import { createAuth } from "./src/auth.ts";

/**
 * CLI-only Better Auth instance for schema generation. The Worker still
 * builds a request-scoped instance through createAuth. Do not import this
 * file from the Worker.
 */
const database = new DatabaseSync(":memory:");

export const auth = createAuth({
  DB: database as unknown as D1Database,
  NOTES: {} as KVNamespace,
  BETTER_AUTH_SECRET: "cli-schema-only-not-a-worker-secret-32",
  BETTER_AUTH_URL: "http://127.0.0.1:8787",
});
