import { z } from "zod";
import { lbToKg } from "./units.js";

// ---------------------------------------------------------------------------
// Routine input schemas and request bodies
// ---------------------------------------------------------------------------

export const setSchema = z
  .object({
    type: z.enum(["warmup", "normal", "failure", "dropset"]).describe("Set type"),
    weight_kg: z.number().nonnegative().optional().describe("Target weight in kg"),
    weight_lbs: z
      .number()
      .nonnegative()
      .optional()
      .describe("Target weight in pounds. Converted to kg exactly; use instead of weight_kg for people who log in lbs."),
    reps: z.number().int().nonnegative().optional(),
    distance_meters: z.number().nonnegative().optional(),
    duration_seconds: z.number().nonnegative().optional(),
    rep_range: z
      .object({ start: z.number().int().nonnegative(), end: z.number().int().nonnegative() })
      .optional()
      .describe("Target rep range, e.g. { start: 8, end: 12 }"),
  })
  .refine((s) => s.weight_kg === undefined || s.weight_lbs === undefined, {
    message: "Give weight_kg or weight_lbs, not both",
  });

export const exerciseSchema = z.object({
  exercise_template_id: z.string().min(1).describe("From search_exercise_templates or get_exercise_templates"),
  notes: z.string().optional(),
  rest_seconds: z.number().int().nonnegative().optional().describe("Rest between sets (default 90)"),
  superset_id: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe("Exercises that share a superset_id are done as a superset"),
  sets: z.array(setSchema).min(1),
});

export type SetInput = z.infer<typeof setSchema>;
export type ExerciseInput = z.infer<typeof exerciseSchema>;

// Hevy rejects a routine update when an exercise's notes are empty, so a
// single space stands in for "no notes".
const EMPTY_NOTES = " ";

function setBody(s: SetInput) {
  const weight = s.weight_lbs !== undefined ? lbToKg(s.weight_lbs) : s.weight_kg;
  return {
    type: s.type,
    weight_kg: weight ?? null,
    reps: s.reps ?? null,
    distance_meters: s.distance_meters ?? null,
    duration_seconds: s.duration_seconds ?? null,
    ...(s.rep_range ? { rep_range: s.rep_range } : {}),
  };
}

function exerciseBody(ex: ExerciseInput) {
  return {
    exercise_template_id: ex.exercise_template_id,
    superset_id: ex.superset_id ?? null,
    rest_seconds: ex.rest_seconds ?? 90,
    notes: ex.notes?.trim() ? ex.notes : EMPTY_NOTES,
    sets: ex.sets.map(setBody),
  };
}

export function createRoutineBody(input: {
  title: string;
  notes?: string;
  folder_id?: number;
  exercises: ExerciseInput[];
}) {
  return {
    routine: {
      title: input.title,
      notes: input.notes ?? "",
      folder_id: input.folder_id ?? null,
      exercises: input.exercises.map(exerciseBody),
    },
  };
}

export function updateRoutineBody(input: { title: string; notes?: string; exercises: ExerciseInput[] }) {
  return {
    routine: {
      title: input.title,
      notes: input.notes ?? null,
      exercises: input.exercises.map(exerciseBody),
    },
  };
}
