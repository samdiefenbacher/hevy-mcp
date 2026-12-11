#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { HevyClient } from "./hevy.js";
import { createServer } from "./server.js";

async function main() {
  if (!process.env.HEVY_API_KEY) {
    // Keep starting so clients can list tools; each call explains what's missing.
    console.error("Warning: HEVY_API_KEY is not set. Tool calls will fail until it is.");
  }
  const client = new HevyClient({ apiKey: () => process.env.HEVY_API_KEY ?? "" });
  const server = createServer(client);
  await server.connect(new StdioServerTransport());
  console.error("Hevy MCP server running on stdio");
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
