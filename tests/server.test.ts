import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContextStore } from "../src/context.js";
import { HevyClient } from "../src/hevy.js";
import { createServer } from "../src/server.js";

// End-to-end through the MCP protocol, with the Hevy API faked.
let dir: string;
let calls: Array<{ url: string; method: string; body?: unknown }>;
let mcp: Client;

const routes: Record<string, unknown> = {
  "GET /v1/exercise_templates": {
    page: 1,
    page_count: 1,
    exercise_templates: [
      { id: "A1", title: "Bench Press (Barbell)", primary_muscle_group: "chest", equipment: "barbell" },
      { id: "B2", title: "Lat Pulldown (Cable)", primary_muscle_group: "lats", equipment: "machine" },
    ],
  },
  "GET /v1/exercise_history/A1": {
    exercise_history: [
      { workout_id: "w1", workout_start_time: "2026-12-08T10:00:00Z", weight_kg: 100, reps: 5, set_type: "normal" },
    ],
  },
  "PUT /v1/routines/r1": { routine: [{ id: "r1" }] },
};

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "hevy-mcp-"));
  calls = [];
  const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
    const u = new URL(url);
    calls.push({ url, method: init.method!, body: init.body ? JSON.parse(String(init.body)) : undefined });
    const body = routes[`${init.method} ${u.pathname}`];
    return body ? new Response(JSON.stringify(body)) : new Response("Not found", { status: 404 });
  });
  const client = new HevyClient({ apiKey: "k", fetchImpl: fetchImpl as unknown as typeof fetch });
  const server = createServer(client, new ContextStore(path.join(dir, "context.json")));
  const [a, b] = InMemoryTransport.createLinkedPair();
  mcp = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), mcp.connect(b)]);
});

afterEach(async () => {
  await mcp.close();
  await fs.rm(dir, { recursive: true, force: true });
});

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const result = await mcp.callTool({ name, arguments: args });
  const text = (result.content as Array<{ text: string }>)[0].text;
  return { isError: !!result.isError, text };
};

describe("MCP server", () => {
  it("keeps every original tool name and adds the new ones", async () => {
    const { tools } = await mcp.listTools();
    const names = tools.map((t) => t.name);
    for (const name of [
      "get_workouts", "get_all_workouts", "get_workout", "get_workout_count", "get_routines", "get_all_routines",
      "get_routine", "create_routine", "update_routine", "get_exercise_templates", "get_exercise_template",
      "get_exercise_history", "get_routine_folders", "create_routine_folder", "get_user_info", "save_context",
      "get_context", "search_exercise_templates", "get_body_measurements", "get_workout_events", "get_routine_folder",
    ]) {
      expect(names).toContain(name);
    }
    expect(tools.find((t) => t.name === "update_routine")?.annotations?.destructiveHint).toBe(true);
  });

  it("searches the exercise catalog", async () => {
    const { text } = await call("search_exercise_templates", { query: "bench" });
    expect(JSON.parse(text).results.map((r: { id: string }) => r.id)).toEqual(["A1"]);
  });

  it("summarizes exercise history by session", async () => {
    const data = JSON.parse((await call("get_exercise_history", { exerciseTemplateId: "A1" })).text);
    expect(data.sessions[0].top_set).toMatchObject({ weight_kg: 100, reps: 5 });
    expect(data.best_est_1rm.kg).toBeCloseTo(116.7, 1);
  });

  it("rejects bad input before calling Hevy", async () => {
    const result = await call("update_routine", { routineId: "r1", title: "Push", exercises: [] });
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("sends a valid update with pounds converted and notes filled", async () => {
    const result = await call("update_routine", {
      routineId: "r1",
      title: "Push",
      exercises: [{ exercise_template_id: "A1", sets: [{ type: "normal", weight_lbs: 225, reps: 5 }] }],
    });
    expect(result.isError).toBe(false);
    const sent = calls[0].body as { routine: { exercises: Array<{ notes: string; sets: Array<{ weight_kg: number }> }> } };
    expect(sent.routine.exercises[0].notes).toBe(" ");
    expect(sent.routine.exercises[0].sets[0].weight_kg).toBeCloseTo(102.06, 2);
  });

  it("encodes IDs in paths", async () => {
    await call("get_routine", { routineId: "../user/info" });
    expect(calls[0].url).toContain("/v1/routines/..%2Fuser%2Finfo");
  });

  it("merges saved context and clears a field with an empty string", async () => {
    await call("save_context", { goals: "get big", injuries: "left shoulder" });
    await call("save_context", { injuries: "" });
    const { text } = await call("get_context");
    expect(text).toContain("Goals: get big");
    expect(text).not.toContain("shoulder");
  });

  it("reports Hevy errors as tool errors", async () => {
    const result = await call("get_workout", { workoutId: "missing" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("404");
  });
});
