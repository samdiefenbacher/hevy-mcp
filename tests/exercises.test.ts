import { describe, expect, it, vi } from "vitest";
import { ExerciseTemplate, HistorySet, TemplateCache, searchTemplates, summarizeHistory } from "../src/exercises.js";

const catalog: ExerciseTemplate[] = [
  { id: "1", title: "Bench Press (Barbell)", primary_muscle_group: "chest", secondary_muscle_groups: ["triceps"], equipment: "barbell" },
  { id: "2", title: "Incline Bench Press (Dumbbell)", primary_muscle_group: "chest", secondary_muscle_groups: ["shoulders"], equipment: "dumbbell" },
  { id: "3", title: "Lat Pulldown (Cable)", primary_muscle_group: "lats", secondary_muscle_groups: ["biceps"], equipment: "machine" },
  { id: "4", title: "Bicep Curl (Cable)", primary_muscle_group: "biceps", secondary_muscle_groups: [], equipment: "machine" },
  { id: "5", title: "Single Arm Triceps Pushdown", primary_muscle_group: "triceps", secondary_muscle_groups: [], equipment: "machine", is_custom: true },
];

describe("searchTemplates", () => {
  it("ranks an exact or prefix title match first", () => {
    expect(searchTemplates(catalog, { query: "bench press" }).map((t) => t.id)).toEqual(["1", "2"]);
  });

  it("matches words in any order, ignoring punctuation", () => {
    expect(searchTemplates(catalog, { query: "dumbbell incline" })[0].id).toBe("2");
  });

  it("filters by muscle group, including secondary muscles", () => {
    expect(searchTemplates(catalog, { muscle: "biceps" }).map((t) => t.id).sort()).toEqual(["3", "4"]);
  });

  it("combines query, equipment and custom filters", () => {
    expect(searchTemplates(catalog, { query: "curl", equipment: "machine" }).map((t) => t.id)).toEqual(["4"]);
    expect(searchTemplates(catalog, { customOnly: true }).map((t) => t.id)).toEqual(["5"]);
  });

  it("treats cable as equipment even though Hevy files it under machine", () => {
    expect(searchTemplates(catalog, { muscle: "lats", equipment: "cable" }).map((t) => t.id)).toEqual(["3"]);
  });

  it("returns nothing when a word doesn't match", () => {
    expect(searchTemplates(catalog, { query: "squat" })).toEqual([]);
  });
});

describe("TemplateCache", () => {
  it("loads once, shares an in-flight load, and refreshes after the TTL", async () => {
    let now = 0;
    const load = vi.fn(async () => catalog);
    const cache = new TemplateCache(load, 1000, () => now);
    await Promise.all([cache.all(), cache.all()]);
    expect(load).toHaveBeenCalledTimes(1);
    now = 500;
    await cache.all();
    expect(load).toHaveBeenCalledTimes(1);
    now = 1500;
    await cache.all();
    expect(load).toHaveBeenCalledTimes(2);
  });
});

describe("summarizeHistory", () => {
  const set = (workout: string, start: string, weight: number, reps: number, type = "normal"): HistorySet => ({
    workout_id: workout,
    workout_title: "Legs",
    workout_start_time: start,
    weight_kg: weight,
    reps,
    set_type: type,
  });

  const history = [
    set("b", "2026-12-08T22:00:00+00:00", 40, 10, "warmup"),
    set("b", "2026-12-08T22:00:00+00:00", 100, 8),
    set("b", "2026-12-08T22:00:00+00:00", 100, 10),
    set("a", "2026-12-01T22:00:00+00:00", 90, 10),
    set("a", "2026-12-01T22:00:00+00:00", 95, 6),
  ];

  it("returns one row per workout, newest first, without warm-ups", () => {
    const sessions = summarizeHistory(history);
    expect(sessions.map((s) => s.workout_id)).toEqual(["b", "a"]);
    expect(sessions[0].working_sets).toBe(2);
    expect(sessions[0].total_reps).toBe(18);
    expect(sessions[0].volume_kg).toBe(1800);
  });

  it("picks the heaviest set as the top set, breaking ties on reps", () => {
    const [latest, earlier] = summarizeHistory(history);
    expect(latest.top_set).toMatchObject({ weight_kg: 100, reps: 10 });
    expect(earlier.top_set).toMatchObject({ weight_kg: 95, reps: 6 });
  });

  it("estimates 1RM with Epley and converts to pounds", () => {
    const [latest] = summarizeHistory(history);
    expect(latest.est_1rm_kg).toBeCloseTo(133.3, 1); // 100 × (1 + 10/30)
    expect(latest.est_1rm_lb).toBeCloseTo(293.9, 1);
  });

  it("ignores sets above 12 reps for the 1RM estimate", () => {
    const [s] = summarizeHistory([set("c", "2026-12-02T10:00:00Z", 50, 20)]);
    expect(s.est_1rm_kg).toBeNull();
    expect(s.top_set).toMatchObject({ weight_kg: 50, reps: 20 });
  });
});
