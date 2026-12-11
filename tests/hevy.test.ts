import { describe, expect, it, vi } from "vitest";
import { HevyApiError, HevyClient, retryAfterMs, seg } from "../src/hevy.js";

const res = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });

function client(responses: Array<Response | Error>) {
  const fetchImpl = vi.fn(async () => {
    const next = responses.shift();
    if (!next) throw new Error("no more responses");
    if (next instanceof Error) throw next;
    return next;
  });
  const sleep = vi.fn(async () => {});
  const c = new HevyClient({ apiKey: "k", fetchImpl: fetchImpl as unknown as typeof fetch, sleep });
  return { c, fetchImpl, sleep };
}

describe("HevyClient", () => {
  it("sends the API key and builds query strings without empty values", async () => {
    const { c, fetchImpl } = client([res(200, { ok: true })]);
    await c.get("/v1/workouts", { page: 2, pageSize: 5, since: undefined });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.hevyapp.com/v1/workouts?page=2&pageSize=5");
    expect((init.headers as Record<string, string>)["api-key"]).toBe("k");
  });

  it("encodes IDs so they can't escape their endpoint", () => {
    expect(seg("../user/info")).toBe("..%2Fuser%2Finfo");
  });

  it("retries 429 using Retry-After, then succeeds", async () => {
    const { c, sleep } = client([res(429, "slow down", { "retry-after": "2" }), res(200, { ok: 1 })]);
    await expect(c.get("/v1/workouts")).resolves.toEqual({ ok: 1 });
    expect(sleep).toHaveBeenCalledWith(2000);
  });

  it("retries 5xx on reads but not on creates", async () => {
    const read = client([res(503, "down"), res(200, { ok: 1 })]);
    await expect(read.c.get("/v1/routines")).resolves.toEqual({ ok: 1 });

    const write = client([res(503, "down"), res(200, { ok: 1 })]);
    await expect(write.c.request("POST", "/v1/routines", { body: {} })).rejects.toBeInstanceOf(HevyApiError);
    expect(write.fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("gives up after maxRetries and surfaces the API's message", async () => {
    const { c, fetchImpl } = client([res(500, "a"), res(500, "b"), res(500, "c"), res(500, "boom")]);
    await expect(c.get("/v1/x")).rejects.toThrow("Hevy API error 500: boom");
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it("explains a missing API key", async () => {
    const fetchImpl = vi.fn();
    const c = new HevyClient({ apiKey: () => "", fetchImpl: fetchImpl as unknown as typeof fetch });
    await expect(c.get("/v1/user/info")).rejects.toThrow("HEVY_API_KEY");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("pages until page_count and stops early when asked", async () => {
    const pages = [
      res(200, { page_count: 3, workouts: [{ n: 1 }, { n: 2 }] }),
      res(200, { page_count: 3, workouts: [{ n: 3 }] }),
      res(200, { page_count: 3, workouts: [{ n: 4 }] }),
    ];
    const all = client([...pages.map((p) => p.clone())]);
    expect(await all.c.getAllPages("/v1/workouts", "workouts")).toHaveLength(4);

    const early = client(pages);
    const items = await early.c.getAllPages<{ n: number }>("/v1/workouts", "workouts", {
      stopWhen: (page) => page.some((w) => w.n === 2),
    });
    expect(items.map((w) => w.n)).toEqual([1, 2]);
    expect(early.fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("treats a 404 on the first page as an empty collection", async () => {
    const { c } = client([res(404, "Not found")]);
    await expect(c.getAllPages("/v1/body_measurements", "body_measurements")).resolves.toEqual([]);
  });
});

describe("retryAfterMs", () => {
  it("reads seconds and caps long waits", () => {
    expect(retryAfterMs("3")).toBe(3000);
    expect(retryAfterMs("999")).toBe(30_000);
    expect(retryAfterMs(null)).toBeUndefined();
  });
});
