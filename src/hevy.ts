// ---------------------------------------------------------------------------
// Hevy API client
// ---------------------------------------------------------------------------

export const HEVY_API_BASE = "https://api.hevyapp.com";

export class HevyApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: string
  ) {
    super(`Hevy API error ${status}: ${body}`);
    this.name = "HevyApiError";
  }
}

export interface HevyClientOptions {
  apiKey: string | (() => string);
  baseUrl?: string;
  /** Per-request timeout in ms (default 20s). */
  timeoutMs?: number;
  /** Retries for 429 and 5xx responses and network errors (default 3). */
  maxRetries?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

type Query = Record<string, string | number | undefined | null>;

/** Encode one path segment so IDs can't escape their endpoint (e.g. "../user/info"). */
export function seg(value: string | number): string {
  return encodeURIComponent(String(value));
}

export class HevyClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly options: HevyClientOptions) {
    this.baseUrl = options.baseUrl ?? HEVY_API_BASE;
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.maxRetries = options.maxRetries ?? 3;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  private apiKey(): string {
    const key = typeof this.options.apiKey === "function" ? this.options.apiKey() : this.options.apiKey;
    if (!key) throw new Error("HEVY_API_KEY environment variable is required");
    return key;
  }

  url(path: string, query?: Query): string {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined && v !== null && v !== "") params.set(k, String(v));
    }
    const qs = params.toString();
    return `${this.baseUrl}${path}${qs ? `?${qs}` : ""}`;
  }

  async request<T = unknown>(
    method: "GET" | "POST" | "PUT",
    path: string,
    { query, body }: { query?: Query; body?: unknown } = {}
  ): Promise<T> {
    const url = this.url(path, query);
    const apiKey = this.apiKey();
    // Only retry writes on 429, where Hevy rejected the request before doing anything.
    const idempotent = method !== "POST";
    let attempt = 0;

    for (;;) {
      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method,
          headers: { "api-key": apiKey, "Content-Type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        if (idempotent && attempt < this.maxRetries) {
          await this.sleep(backoff(attempt++));
          continue;
        }
        const reason = err instanceof Error ? err.message : String(err);
        throw new Error(`Could not reach the Hevy API (${method} ${path}): ${reason}`);
      }

      if (response.ok) {
        const text = await response.text();
        return (text ? JSON.parse(text) : {}) as T;
      }

      const retryable = response.status === 429 || (idempotent && response.status >= 500);
      if (retryable && attempt < this.maxRetries) {
        await this.sleep(retryAfterMs(response.headers.get("retry-after")) ?? backoff(attempt));
        attempt++;
        continue;
      }
      throw new HevyApiError(response.status, await response.text());
    }
  }

  get<T = unknown>(path: string, query?: Query) {
    return this.request<T>("GET", path, { query });
  }

  /**
   * Fetch pages until the last page, `maxPages`, or until `stopWhen` says the
   * rest are not needed (e.g. workouts older than a cutoff, since Hevy returns
   * newest first).
   */
  async getAllPages<T>(
    path: string,
    itemKey: string,
    { maxPages = 20, pageSize = 10, query, stopWhen }: {
      maxPages?: number;
      pageSize?: number;
      query?: Query;
      stopWhen?: (pageItems: T[]) => boolean;
    } = {}
  ): Promise<T[]> {
    const all: T[] = [];
    for (let page = 1; page <= maxPages; page++) {
      let data: Record<string, unknown>;
      try {
        data = await this.get<Record<string, unknown>>(path, { ...query, page, pageSize });
      } catch (err) {
        // Hevy answers 404 for a page past the end of an empty collection.
        if (err instanceof HevyApiError && err.status === 404 && page === 1) return all;
        throw err;
      }
      const items = (data[itemKey] as T[] | undefined) ?? [];
      all.push(...items);
      const pageCount = (data.page_count as number | undefined) ?? 1;
      if (page >= pageCount || items.length === 0) break;
      if (stopWhen?.(items)) break;
    }
    return all;
  }
}

export function backoff(attempt: number): number {
  return Math.min(500 * 2 ** attempt, 8_000);
}

export function retryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.min(Math.max(seconds, 0) * 1000, 30_000);
  const date = Date.parse(header);
  if (Number.isFinite(date)) return Math.min(Math.max(date - Date.now(), 0), 30_000);
  return undefined;
}
