import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ContextStore, formatContext } from "./context.js";
import { ExerciseTemplate, HistorySet, TemplateCache, searchTemplates, summarizeHistory } from "./exercises.js";
import { HevyClient, seg } from "./hevy.js";
import { createRoutineBody, exerciseSchema, updateRoutineBody } from "./routines.js";
import { kgToLb, round } from "./units.js";

export const SERVER_VERSION = "1.1.0";

// Compact JSON: list results can run to hundreds of rows, and indentation
// roughly doubles the tokens a client has to read.
const json = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data) }] });
const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

const READ = { readOnlyHint: true, openWorldHint: true } as const;
const page = z.number().int().min(1).optional().describe("Page number (default 1)");
const pageSize10 = z.number().int().min(1).max(10).optional().describe("Items per page, max 10 (default 5)");
const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}/, "Use an ISO 8601 date, e.g. 2026-01-01 or 2026-01-01T00:00:00Z");

interface Workout {
  start_time?: string;
}
interface BodyMeasurement {
  date: string;
  weight_kg?: number | null;
  lean_mass_kg?: number | null;
  [key: string]: unknown;
}

export function createServer(client: HevyClient, store = new ContextStore()): McpServer {
  const server = new McpServer({ name: "hevy-mcp", version: SERVER_VERSION });
  const templates = new TemplateCache(() =>
    client.getAllPages<ExerciseTemplate>("/v1/exercise_templates", "exercise_templates", {
      pageSize: 100,
      maxPages: 30,
    })
  );
  const workoutsSince = (since: string, maxPages = 20) => {
    const cutoff = Date.parse(since);
    return client
      .getAllPages<Workout>("/v1/workouts", "workouts", {
        maxPages,
        // Newest first, so stop once a page reaches past the cutoff.
        stopWhen: (items) => items.some((w) => w.start_time && Date.parse(w.start_time) < cutoff),
      })
      .then((all) => all.filter((w) => w.start_time && Date.parse(w.start_time) >= cutoff));
  };

  // ---- Workouts ----------------------------------------------------------

  server.registerTool(
    "get_workouts",
    {
      description:
        "Get a page of workouts from the user's Hevy account, newest first. Use this to review recent training.",
      inputSchema: { page, pageSize: pageSize10 },
      annotations: READ,
    },
    async ({ page = 1, pageSize = 5 }) => json(await client.get("/v1/workouts", { page, pageSize }))
  );

  server.registerTool(
    "get_all_workouts",
    {
      description:
        "Fetch workouts across every page automatically (10 per page, up to 200). Pass `since` to stop at a date " +
        "instead of downloading the whole history.",
      inputSchema: {
        max_pages: z.number().int().min(1).max(50).optional().describe("Maximum pages to fetch (default 20)"),
        since: isoDate.optional().describe("Only workouts that started on or after this date"),
      },
      annotations: READ,
    },
    async ({ max_pages = 20, since }) => {
      const workouts = since
        ? await workoutsSince(since, max_pages)
        : await client.getAllPages("/v1/workouts", "workouts", { maxPages: max_pages });
      return json({ total: workouts.length, workouts });
    }
  );

  server.registerTool(
    "get_workout",
    {
      description: "Get the full details of a single workout by its ID, including all exercises and sets.",
      inputSchema: { workoutId: z.string().min(1).describe("The ID of the workout") },
      annotations: READ,
    },
    async ({ workoutId }) => json(await client.get(`/v1/workouts/${seg(workoutId)}`))
  );

  server.registerTool(
    "get_workout_count",
    { description: "Get the total number of workouts logged on the account.", annotations: READ },
    async () => json(await client.get("/v1/workouts/count"))
  );

  server.registerTool(
    "get_workout_events",
    {
      description:
        "List workouts that were logged, edited or deleted since a point in time (newest first). Use this to see " +
        "what changed since you last looked without re-reading the whole history.",
      inputSchema: {
        since: isoDate.describe("ISO 8601 date or timestamp, e.g. 2026-12-01T00:00:00Z"),
        page,
        pageSize: pageSize10,
      },
      annotations: READ,
    },
    async ({ since, page = 1, pageSize = 10 }) => json(await client.get("/v1/workouts/events", { since, page, pageSize }))
  );

  // ---- Routines ----------------------------------------------------------

  server.registerTool(
    "get_routines",
    {
      description:
        "Get a page of the user's workout routines. Use this to review existing plans before giving feedback or making changes.",
      inputSchema: { page, pageSize: pageSize10 },
      annotations: READ,
    },
    async ({ page = 1, pageSize = 5 }) => json(await client.get("/v1/routines", { page, pageSize }))
  );

  server.registerTool(
    "get_all_routines",
    {
      description:
        "Fetch every routine across all pages automatically. Use this for a complete picture of the user's programme.",
      inputSchema: {
        max_pages: z.number().int().min(1).max(50).optional().describe("Maximum pages to fetch (default 20)"),
      },
      annotations: READ,
    },
    async ({ max_pages = 20 }) => {
      const routines = await client.getAllPages("/v1/routines", "routines", { maxPages: max_pages });
      return json({ total: routines.length, routines });
    }
  );

  server.registerTool(
    "get_routine",
    {
      description: "Get the full details of a single routine by its ID, including all exercises, sets and notes.",
      inputSchema: { routineId: z.string().min(1).describe("The ID of the routine") },
      annotations: READ,
    },
    async ({ routineId }) => json(await client.get(`/v1/routines/${seg(routineId)}`))
  );

  server.registerTool(
    "create_routine",
    {
      description:
        "Create a new workout routine in the user's Hevy account. Find exercise_template_ids with " +
        "search_exercise_templates first. Weights can be given in kg (weight_kg) or pounds (weight_lbs).",
      inputSchema: {
        title: z.string().min(1).describe("Routine title"),
        notes: z.string().optional().describe("General notes for the routine"),
        folder_id: z.number().int().optional().describe("Folder ID (omit for the default 'My Routines')"),
        exercises: z.array(exerciseSchema).min(1),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (input) => json(await client.request("POST", "/v1/routines", { body: createRoutineBody(input) }))
  );

  server.registerTool(
    "update_routine",
    {
      description:
        "Update an existing routine. This REPLACES the routine's title, notes and full exercise list, so call " +
        "get_routine first and send every exercise you want to keep, not just the changed ones.",
      inputSchema: {
        routineId: z.string().min(1),
        title: z.string().min(1),
        notes: z.string().optional(),
        exercises: z.array(exerciseSchema).min(1),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ routineId, ...input }) =>
      json(await client.request("PUT", `/v1/routines/${seg(routineId)}`, { body: updateRoutineBody(input) }))
  );

  // ---- Exercise templates ------------------------------------------------

  server.registerTool(
    "search_exercise_templates",
    {
      description:
        "Search the exercise catalog (built-in and custom exercises) by name, muscle group or equipment, and get " +
        "their exercise_template_ids. Prefer this over paging through get_exercise_templates. Examples: " +
        '{ query: "incline dumbbell press" }, { muscle: "lats" }, { query: "curl", equipment: "cable" }.',
      inputSchema: {
        query: z.string().optional().describe("Words to match in the exercise name, muscle group or equipment"),
        muscle: z
          .string()
          .optional()
          .describe(
            "Primary or secondary muscle group: chest, shoulders, triceps, biceps, forearms, lats, upper_back, " +
              "lower_back, traps, abdominals, quadriceps, hamstrings, glutes, calves, abductors, adductors, neck, " +
              "cardio, full_body"
          ),
        equipment: z
          .string()
          .optional()
          .describe(
            "barbell, dumbbell, machine, cable, kettlebell, plate, resistance_band, suspension, none or other " +
              '("cable" matches exercises with Cable in the name)'
          ),
        custom_only: z.boolean().optional().describe("Only the user's custom exercises"),
        limit: z.number().int().min(1).max(100).optional().describe("Maximum results (default 20)"),
      },
      annotations: READ,
    },
    async ({ query, muscle, equipment, custom_only, limit }) => {
      if (!query && !muscle && !equipment && !custom_only) {
        throw new Error("Give at least one of query, muscle, equipment or custom_only.");
      }
      const all = await templates.all();
      const results = searchTemplates(all, { query, muscle, equipment, customOnly: custom_only, limit }).map(
        ({ id, title, type, primary_muscle_group, secondary_muscle_groups, equipment, is_custom }) => ({
          id,
          title,
          type,
          primary_muscle_group,
          secondary_muscle_groups,
          equipment,
          is_custom,
        })
      );
      return json({ total_in_catalog: all.length, matches: results.length, results });
    }
  );

  server.registerTool(
    "get_exercise_templates",
    {
      description:
        "Browse one page of the exercise catalog. To find a specific exercise, use search_exercise_templates instead.",
      inputSchema: {
        page,
        pageSize: z.number().int().min(1).max(100).optional().describe("Items per page, max 100 (default 50)"),
      },
      annotations: READ,
    },
    async ({ page = 1, pageSize = 50 }) => json(await client.get("/v1/exercise_templates", { page, pageSize }))
  );

  server.registerTool(
    "get_exercise_template",
    {
      description: "Get full details for a single exercise template by ID.",
      inputSchema: { exerciseTemplateId: z.string().min(1) },
      annotations: READ,
    },
    async ({ exerciseTemplateId }) => json(await client.get(`/v1/exercise_templates/${seg(exerciseTemplateId)}`))
  );

  // ---- Exercise history --------------------------------------------------

  server.registerTool(
    "get_exercise_history",
    {
      description:
        "Get a user's history for one exercise to track progress and PRs. By default returns one row per workout " +
        "(newest first) with the top set, estimated 1RM, volume and working-set count, in both kg and lb, plus " +
        'all-time bests. Use format: "sets" for the raw per-set log.',
      inputSchema: {
        exerciseTemplateId: z.string().min(1),
        start_date: isoDate.optional().describe("ISO 8601 start date filter (e.g. '2026-01-01T00:00:00Z')"),
        end_date: isoDate.optional().describe("ISO 8601 end date filter"),
        format: z.enum(["sessions", "sets"]).optional().describe('"sessions" (default) or "sets"'),
        limit: z.number().int().min(1).optional().describe("Return only the most recent N sessions or sets"),
      },
      annotations: READ,
    },
    async ({ exerciseTemplateId, start_date, end_date, format = "sessions", limit }) => {
      const data = await client.get<{ exercise_history?: HistorySet[] }>(
        `/v1/exercise_history/${seg(exerciseTemplateId)}`,
        { start_date, end_date }
      );
      const sets = data.exercise_history ?? [];
      if (format === "sets") return json({ total: sets.length, exercise_history: limit ? sets.slice(0, limit) : sets });

      const sessions = summarizeHistory(sets);
      const byOneRm = sessions.filter((s) => s.est_1rm_kg).sort((a, b) => b.est_1rm_kg! - a.est_1rm_kg!)[0];
      const byWeight = sessions
        .filter((s) => s.top_set)
        .sort((a, b) => b.top_set!.weight_kg - a.top_set!.weight_kg || b.top_set!.reps - a.top_set!.reps)[0];
      return json({
        exercise_template_id: exerciseTemplateId,
        sessions_total: sessions.length,
        best_est_1rm: byOneRm ? { date: byOneRm.date, kg: byOneRm.est_1rm_kg, lb: byOneRm.est_1rm_lb } : null,
        heaviest_set: byWeight ? { date: byWeight.date, ...byWeight.top_set } : null,
        sessions: limit ? sessions.slice(0, limit) : sessions,
      });
    }
  );

  // ---- Routine folders ---------------------------------------------------

  server.registerTool(
    "get_routine_folders",
    {
      description: "Get a page of routine folders.",
      inputSchema: { page, pageSize: pageSize10 },
      annotations: READ,
    },
    async ({ page = 1, pageSize = 10 }) => json(await client.get("/v1/routine_folders", { page, pageSize }))
  );

  server.registerTool(
    "get_routine_folder",
    {
      description: "Get a single routine folder by ID.",
      inputSchema: { folderId: z.union([z.string().min(1), z.number().int()]) },
      annotations: READ,
    },
    async ({ folderId }) => json(await client.get(`/v1/routine_folders/${seg(folderId)}`))
  );

  server.registerTool(
    "create_routine_folder",
    {
      description: "Create a new folder to organise routines.",
      inputSchema: { title: z.string().min(1) },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ title }) =>
      json(await client.request("POST", "/v1/routine_folders", { body: { routine_folder: { title } } }))
  );

  // ---- Body measurements -------------------------------------------------

  server.registerTool(
    "get_body_measurements",
    {
      description:
        "Get logged body measurements (bodyweight, lean mass, body fat % and more), newest first, with weights in " +
        "both kg and lb. Pass `since` to get every entry from a date onward, e.g. to track a bulk or cut.",
      inputSchema: {
        since: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
          .optional()
          .describe("YYYY-MM-DD; return all entries on or after this date"),
        page,
        pageSize: pageSize10,
      },
      annotations: READ,
    },
    async ({ since, page = 1, pageSize = 10 }) => {
      const withLb = (m: BodyMeasurement) => ({
        ...m,
        ...(m.weight_kg != null ? { weight_lb: round(kgToLb(m.weight_kg)) } : {}),
        ...(m.lean_mass_kg != null ? { lean_mass_lb: round(kgToLb(m.lean_mass_kg)) } : {}),
      });
      if (since) {
        const all = await client.getAllPages<BodyMeasurement>("/v1/body_measurements", "body_measurements", {
          maxPages: 40,
          stopWhen: (items) => items.some((m) => m.date < since),
        });
        const rows = all.filter((m) => m.date >= since).map(withLb);
        return json({ total: rows.length, body_measurements: rows });
      }
      const data = await client.get<{ body_measurements?: BodyMeasurement[] }>("/v1/body_measurements", {
        page,
        pageSize,
      });
      return json({ ...data, body_measurements: (data.body_measurements ?? []).map(withLb) });
    }
  );

  // ---- User and context --------------------------------------------------

  server.registerTool(
    "get_user_info",
    { description: "Get the authenticated user's Hevy profile.", annotations: READ },
    async () => json(await client.get("/v1/user/info"))
  );

  server.registerTool(
    "save_context",
    {
      description:
        "Save the user's fitness context (goals, experience level, equipment, injuries, schedule, preferences, " +
        "notes). It persists between conversations. Call this whenever you learn something new about the user. " +
        "Fields you leave out are kept; send an empty string to clear one.",
      inputSchema: {
        goals: z.string().optional().describe("Fitness goals (e.g. 'build muscle', 'lose fat', 'run a 5k')"),
        experience_level: z.enum(["beginner", "intermediate", "advanced", ""]).optional(),
        equipment: z.array(z.string()).optional().describe("Available equipment (e.g. ['barbell', 'dumbbells'])"),
        injuries: z.string().optional().describe("Injuries or physical limitations"),
        schedule: z.string().optional().describe("Training schedule (e.g. '4 days/week, Mon/Tue/Thu/Fri')"),
        preferences: z.string().optional().describe("Training preferences"),
        notes: z.string().optional().describe("Free-form notes"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (incoming) => text(`Context saved.\n\n${formatContext(await store.merge(incoming))}`)
  );

  server.registerTool(
    "get_context",
    {
      description:
        "Retrieve the saved fitness context for this user. Call this at the start of a conversation to personalise your responses.",
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => text(formatContext(await store.read()))
  );

  // ---- Resources ---------------------------------------------------------

  server.registerResource(
    "context",
    "hevy://context",
    {
      title: "User fitness context",
      description: "Saved fitness goals, experience level, equipment, injuries, schedule and preferences.",
      mimeType: "text/plain",
    },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/plain", text: formatContext(await store.read()) }] })
  );

  server.registerResource(
    "user",
    "hevy://user",
    { title: "User profile", description: "Hevy account profile information.", mimeType: "application/json" },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(await client.get("/v1/user/info")) }],
    })
  );

  server.registerResource(
    "routines",
    "hevy://routines",
    { title: "All routines", description: "Every workout routine saved in the account.", mimeType: "application/json" },
    async (uri) => {
      const routines = await client.getAllPages("/v1/routines", "routines");
      return {
        contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify({ total: routines.length, routines }) }],
      };
    }
  );

  server.registerResource(
    "recent-workouts",
    "hevy://workouts/recent",
    { title: "Recent workouts", description: "The 10 most recent logged workouts.", mimeType: "application/json" },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(await client.get("/v1/workouts", { page: 1, pageSize: 10 })),
        },
      ],
    })
  );

  // ---- Prompts -----------------------------------------------------------

  const userPrompt = (lines: string[]) => ({
    messages: [{ role: "user" as const, content: { type: "text" as const, text: lines.join("\n") } }],
  });

  server.registerPrompt(
    "analyse_routines",
    { description: "Review all routines and identify muscle imbalances, missing movements, or improvements." },
    async () => {
      const [routines, ctx] = await Promise.all([client.getAllPages("/v1/routines", "routines"), store.read()]);
      return userPrompt([
        "Please analyse my Hevy workout routines in detail.",
        "",
        "## My fitness context",
        formatContext(ctx),
        "",
        "## My routines",
        JSON.stringify(routines),
        "",
        "Please identify:",
        "- Muscle group imbalances (e.g. too much push, not enough pull)",
        "- Any major movement patterns that are missing",
        "- Volume and frequency across muscle groups",
        "- Specific suggestions to improve each routine",
        "- Overall programme structure feedback",
      ]);
    }
  );

  server.registerPrompt(
    "create_workout_plan",
    {
      description: "Build a personalised workout plan based on the user's saved goals and equipment.",
      argsSchema: {
        days_per_week: z.string().optional().describe("How many days per week to train"),
        focus: z.string().optional().describe("Training focus (e.g. strength, hypertrophy, cardio)"),
      },
    },
    async ({ days_per_week, focus }) => {
      const ctx = await store.read();
      return userPrompt([
        "Please create a complete workout plan for me and save it to Hevy using the create_routine tool.",
        "",
        "## My fitness context",
        formatContext(ctx),
        "",
        `## Requested training days per week: ${days_per_week ?? "not specified"}`,
        `## Training focus: ${focus ?? "general fitness"}`,
        "",
        "Instructions:",
        "- Design a balanced programme that matches my goals and equipment",
        "- Find each exercise's ID with search_exercise_templates (search by name, muscle or equipment)",
        "- Use realistic sets, reps and weights for my experience level",
        "- Add helpful notes to each exercise",
        "- Call create_routine for each day to save it directly to my Hevy account",
        "- Confirm each routine was created successfully",
      ]);
    }
  );

  server.registerPrompt(
    "progress_report",
    {
      description: "Generate a progress report from recent workout history.",
      argsSchema: { weeks: z.string().optional().describe("Number of weeks to look back (default: 4)") },
    },
    async ({ weeks: weeksArg }) => {
      const weeks = Math.max(1, Number.parseInt(weeksArg ?? "4", 10) || 4);
      const since = new Date(Date.now() - weeks * 7 * 24 * 60 * 60 * 1000).toISOString();
      const [recent, ctx] = await Promise.all([workoutsSince(since), store.read()]);
      return userPrompt([
        `Please generate a detailed progress report for the last ${weeks} weeks.`,
        "",
        "## My fitness context",
        formatContext(ctx),
        "",
        `## Workouts in the last ${weeks} weeks (${recent.length} sessions)`,
        JSON.stringify(recent),
        "",
        "Please cover:",
        "- Training frequency and consistency",
        "- Volume trends per muscle group",
        "- Any notable PRs or strength improvements (get_exercise_history has per-exercise trends)",
        "- Recovery patterns (gaps between sessions)",
        "- Specific achievements to celebrate",
        "- Areas to focus on going forward",
      ]);
    }
  );

  server.registerPrompt(
    "routine_feedback",
    {
      description: "Get detailed feedback on a specific routine.",
      argsSchema: { routine_id: z.string().describe("The ID of the routine to review") },
    },
    async ({ routine_id }) => {
      const [routine, ctx] = await Promise.all([client.get(`/v1/routines/${seg(routine_id)}`), store.read()]);
      return userPrompt([
        "Please give me detailed feedback on this workout routine.",
        "",
        "## My fitness context",
        formatContext(ctx),
        "",
        "## Routine",
        JSON.stringify(routine),
        "",
        "Please cover:",
        "- Exercise selection and whether it suits my goals",
        "- Set and rep ranges: are they appropriate?",
        "- Exercise order and supersets",
        "- Rest periods",
        "- Missing exercises or movements to consider adding",
        "- Anything to remove or swap out",
        "- Overall rating and top 3 action items",
      ]);
    }
  );

  return server;
}
