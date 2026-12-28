import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { withRetry } from "./withRetry.js";

/**
 * Exponential backoff: retries HTTP 429/503/529 and transient network codes,
 * rethrows anything else at once, and gives up after maxAttempts.
 */

const httpError = (status: number) =>
  Object.assign(new Error(`HTTP ${status}`), { status });
const netError = (code: string) => Object.assign(new Error(code), { code });

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("withRetry", () => {
  it("returns the first success", async () => {
    expect(await withRetry(async () => 7)).toBe(7);
  });

  it.each([
    ["a 429", httpError(429)],
    ["a 503", httpError(503)],
    ["ECONNRESET", netError("ECONNRESET")],
  ])("retries %s with doubling delays", async (_c, err) => {
    const fn = vi
      .fn()
      .mockRejectedValueOnce(err)
      .mockRejectedValueOnce(err)
      .mockResolvedValue("ok");
    const p = withRetry(fn, 4, 100);
    await vi.advanceTimersByTimeAsync(99);
    expect(fn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1 + 200);
    expect(await p).toBe("ok");
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it("gives up after maxAttempts", async () => {
    const fn = vi.fn().mockRejectedValue(httpError(529));
    const p = withRetry(fn, 3, 10);
    const settled = expect(p).rejects.toThrow("HTTP 529");
    await vi.advanceTimersByTimeAsync(1000);
    await settled;
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["a 401", httpError(401)],
    ["an unknown code", netError("EACCES")],
    ["an error without code", netError("")],
    ["a plain error", new Error("bad")],
    ["a thrown string", "nope"],
  ])("does not retry %s", async (_c, err) => {
    const fn = vi.fn().mockRejectedValue(err);
    await expect(withRetry(fn)).rejects.toBe(err);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("throws the last error when maxAttempts is 0", async () => {
    await expect(withRetry(async () => 1, 0)).rejects.toBeUndefined();
  });
});
