import fs from "fs/promises";
import os from "os";
import path from "path";

// ---------------------------------------------------------------------------
// Context persistence
// ---------------------------------------------------------------------------

export interface UserContext {
  goals?: string;
  experience_level?: string;
  equipment?: string[];
  injuries?: string;
  schedule?: string;
  preferences?: string;
  notes?: string;
  updated_at?: string;
}

export function defaultContextPath(): string {
  if (process.env.HEVY_CONTEXT_PATH) return process.env.HEVY_CONTEXT_PATH;
  return path.join(os.homedir(), ".hevy-mcp", "context.json");
}

export class ContextStore {
  constructor(private readonly filePath: string = defaultContextPath()) {}

  async read(): Promise<UserContext> {
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, "utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw err;
    }
    try {
      return JSON.parse(raw) as UserContext;
    } catch {
      // Don't silently treat a corrupt file as empty: the next save would wipe it.
      throw new Error(`Saved context at ${this.filePath} is not valid JSON. Fix or delete the file.`);
    }
  }

  /** Merge fields into the saved context. An empty string clears a field. */
  async merge(incoming: Partial<UserContext>): Promise<UserContext> {
    const merged: UserContext = { ...(await this.read()) };
    for (const [key, value] of Object.entries(incoming) as Array<[keyof UserContext, unknown]>) {
      if (value === undefined) continue;
      if (value === "" || (Array.isArray(value) && value.length === 0)) delete merged[key];
      else (merged as Record<string, unknown>)[key] = value;
    }
    merged.updated_at = new Date().toISOString();
    await this.write(merged);
    return merged;
  }

  private async write(ctx: UserContext): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    // Write then rename so a crash mid-write can't leave a half-written file.
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(ctx, null, 2));
    await fs.rename(tmp, this.filePath);
  }
}

export function formatContext(ctx: UserContext): string {
  const lines = [
    ctx.goals && `Goals: ${ctx.goals}`,
    ctx.experience_level && `Experience level: ${ctx.experience_level}`,
    ctx.equipment?.length && `Equipment: ${ctx.equipment.join(", ")}`,
    ctx.injuries && `Injuries/limitations: ${ctx.injuries}`,
    ctx.schedule && `Schedule: ${ctx.schedule}`,
    ctx.preferences && `Preferences: ${ctx.preferences}`,
    ctx.notes && `Notes: ${ctx.notes}`,
    ctx.updated_at && `Last updated: ${ctx.updated_at}`,
  ].filter(Boolean);
  return lines.length ? lines.join("\n") : "No context saved yet.";
}
