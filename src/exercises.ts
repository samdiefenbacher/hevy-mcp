import { kgToLb, round } from "./units.js";

// ---------------------------------------------------------------------------
// Exercise templates: search
// ---------------------------------------------------------------------------

export interface ExerciseTemplate {
  id: string;
  title: string;
  type?: string;
  primary_muscle_group?: string;
  secondary_muscle_groups?: string[];
  equipment?: string;
  is_custom?: boolean;
}

const normalize = (s: string) =>
  s
    .toLowerCase()
    .replace(/[()]/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/**
 * Rank templates against a free-text query: every query word must appear in
 * the title, muscle groups or equipment. Exact and prefix title matches rank
 * first, then title matches, then muscle/equipment-only matches.
 */
export function searchTemplates(
  templates: ExerciseTemplate[],
  { query, muscle, equipment, customOnly, limit = 20 }: {
    query?: string;
    muscle?: string;
    equipment?: string;
    customOnly?: boolean;
    limit?: number;
  }
): ExerciseTemplate[] {
  const words = normalize(query ?? "").split(" ").filter(Boolean);
  const q = words.join(" ");
  const m = muscle ? normalize(muscle) : null;
  const eq = equipment ? normalize(equipment) : null;

  const scored: Array<{ t: ExerciseTemplate; score: number }> = [];
  for (const t of templates) {
    if (customOnly && !t.is_custom) continue;
    const muscles = [t.primary_muscle_group ?? "", ...(t.secondary_muscle_groups ?? [])].map(normalize);
    if (m && !muscles.some((g) => g.includes(m))) continue;
    const title = normalize(t.title);
    // Hevy files cable exercises under "machine" with "(Cable)" in the name.
    if (eq && !normalize(t.equipment ?? "").includes(eq) && !title.split(" ").includes(eq)) continue;

    const haystack = `${title} ${muscles.join(" ")} ${normalize(t.equipment ?? "")}`;
    if (!words.every((w) => haystack.includes(w))) continue;

    let score = 0;
    if (q) {
      if (title === q) score = 100;
      else if (title.startsWith(q)) score = 80;
      else if (title.includes(q)) score = 60;
      else if (words.every((w) => title.includes(w))) score = 40;
      else score = 10;
      score -= Math.min(title.length, 40) / 10; // prefer shorter, more specific titles
    }
    if (m && normalize(t.primary_muscle_group ?? "").includes(m)) score += 5;
    scored.push({ t, score });
  }

  return scored
    .sort((a, b) => b.score - a.score || a.t.title.localeCompare(b.t.title))
    .slice(0, limit)
    .map(({ t }) => t);
}

/** Keep the exercise catalog in memory; it is ~5 pages and rarely changes. */
export class TemplateCache {
  private templates: ExerciseTemplate[] | null = null;
  private loadedAt = 0;
  private pending: Promise<ExerciseTemplate[]> | null = null;

  constructor(
    private readonly load: () => Promise<ExerciseTemplate[]>,
    private readonly ttlMs = 6 * 60 * 60 * 1000,
    private readonly now: () => number = Date.now
  ) {}

  async all(forceRefresh = false): Promise<ExerciseTemplate[]> {
    const fresh = this.templates && this.now() - this.loadedAt < this.ttlMs;
    if (fresh && !forceRefresh) return this.templates!;
    this.pending ??= this.load()
      .then((t) => {
        this.templates = t;
        this.loadedAt = this.now();
        return t;
      })
      .finally(() => {
        this.pending = null;
      });
    return this.pending;
  }

  /** Forget the catalog, e.g. after creating a custom exercise. */
  invalidate(): void {
    this.templates = null;
  }
}

// ---------------------------------------------------------------------------
// Exercise history: one row per session instead of one per set
// ---------------------------------------------------------------------------

export interface HistorySet {
  workout_id: string;
  workout_title?: string;
  workout_start_time: string;
  weight_kg: number | null;
  reps: number | null;
  distance_meters?: number | null;
  duration_seconds?: number | null;
  rpe?: number | null;
  set_type?: string;
}

/** Epley estimate; only meaningful for sets of roughly 1–12 reps. */
export function estimateOneRepMaxKg(weightKg: number, reps: number): number {
  if (reps <= 1) return weightKg;
  return weightKg * (1 + reps / 30);
}

export interface SessionSummary {
  date: string;
  workout_id: string;
  workout_title?: string;
  working_sets: number;
  top_set: { weight_kg: number; weight_lb: number; reps: number } | null;
  est_1rm_kg: number | null;
  est_1rm_lb: number | null;
  volume_kg: number;
  volume_lb: number;
  total_reps: number;
  best_duration_seconds: number | null;
  best_distance_meters: number | null;
}

/**
 * Collapse per-set history into one row per workout, newest first. Warm-up
 * sets are left out. The top set is the heaviest set (ties go to more reps).
 */
export function summarizeHistory(sets: HistorySet[]): SessionSummary[] {
  const byWorkout = new Map<string, HistorySet[]>();
  for (const s of sets) {
    if (s.set_type === "warmup") continue;
    const list = byWorkout.get(s.workout_id) ?? [];
    list.push(s);
    byWorkout.set(s.workout_id, list);
  }

  const sessions: Array<SessionSummary & { start: string }> = [];
  for (const [workoutId, list] of byWorkout) {
    let top: HistorySet | null = null;
    let best1rm = 0;
    let volume = 0;
    let reps = 0;
    let bestDuration: number | null = null;
    let bestDistance: number | null = null;
    for (const s of list) {
      const w = s.weight_kg ?? 0;
      const r = s.reps ?? 0;
      volume += w * r;
      reps += r;
      if (w > 0 && r > 0) {
        if (!top || w > (top.weight_kg ?? 0) || (w === top.weight_kg && r > (top.reps ?? 0))) top = s;
        if (r <= 12) best1rm = Math.max(best1rm, estimateOneRepMaxKg(w, r));
      }
      if (s.duration_seconds) bestDuration = Math.max(bestDuration ?? 0, s.duration_seconds);
      if (s.distance_meters) bestDistance = Math.max(bestDistance ?? 0, s.distance_meters);
    }
    sessions.push({
      start: list[0].workout_start_time,
      date: list[0].workout_start_time.slice(0, 10),
      workout_id: workoutId,
      workout_title: list[0].workout_title,
      working_sets: list.length,
      top_set: top
        ? { weight_kg: round(top.weight_kg!, 2), weight_lb: round(kgToLb(top.weight_kg!)), reps: top.reps! }
        : null,
      est_1rm_kg: best1rm ? round(best1rm, 1) : null,
      est_1rm_lb: best1rm ? round(kgToLb(best1rm)) : null,
      volume_kg: round(volume),
      volume_lb: round(kgToLb(volume)),
      total_reps: reps,
      best_duration_seconds: bestDuration,
      best_distance_meters: bestDistance,
    });
  }

  return sessions
    .sort((a, b) => Date.parse(b.start) - Date.parse(a.start))
    .map(({ start: _start, ...session }) => session);
}
