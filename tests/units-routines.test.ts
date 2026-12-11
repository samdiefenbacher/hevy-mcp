import { describe, expect, it } from "vitest";
import { createRoutineBody, setSchema, updateRoutineBody } from "../src/routines.js";
import { kgToLb, lbToKg, round } from "../src/units.js";

describe("units", () => {
  it("converts pounds exactly the way Hevy stores them", () => {
    expect(lbToKg(135)).toBeCloseTo(61.23497, 5);
    expect(round(kgToLb(61.23497))).toBe(135);
  });
});

describe("routine bodies", () => {
  const exercise = {
    exercise_template_id: "79D0BB3A",
    sets: [{ type: "normal" as const, weight_lbs: 135, reps: 8 }],
  };

  it("converts weight_lbs to kg and fills Hevy's required fields", () => {
    const body = createRoutineBody({ title: "Push", exercises: [exercise] });
    const ex = body.routine.exercises[0];
    expect(ex.sets[0].weight_kg).toBeCloseTo(61.235, 3);
    expect(ex.rest_seconds).toBe(90);
    expect(ex.superset_id).toBeNull();
    expect(body.routine.folder_id).toBeNull();
  });

  it("never sends empty exercise notes, which Hevy rejects on update", () => {
    const body = updateRoutineBody({ title: "Push", exercises: [exercise, { ...exercise, notes: "" }] });
    expect(body.routine.exercises.map((e) => e.notes)).toEqual([" ", " "]);
  });

  it("keeps real notes, supersets and rep ranges", () => {
    const body = updateRoutineBody({
      title: "Pull",
      exercises: [
        {
          exercise_template_id: "X",
          notes: "Pause at the top",
          superset_id: 0,
          sets: [{ type: "normal", rep_range: { start: 8, end: 12 } }],
        },
      ],
    });
    const ex = body.routine.exercises[0];
    expect(ex.notes).toBe("Pause at the top");
    expect(ex.superset_id).toBe(0);
    expect(ex.sets[0]).toMatchObject({ rep_range: { start: 8, end: 12 }, weight_kg: null });
  });

  it("rejects a set with both weight_kg and weight_lbs", () => {
    expect(setSchema.safeParse({ type: "normal", weight_kg: 60, weight_lbs: 135 }).success).toBe(false);
    expect(setSchema.safeParse({ type: "normal", weight_lbs: 135 }).success).toBe(true);
  });
});
