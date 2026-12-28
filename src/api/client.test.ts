import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Config } from "../config/config.js";

/**
 * The API client: bearer headers from the stored token, an explicit error when
 * oauth2-proxy answers with an HTML login page, backoff on 429/503/529 (honouring
 * Retry-After), one silent refresh on 401, and error bodies mapped to ApiError.
 */

const tokens = vi.hoisted(() => ({
  getStoredToken: vi.fn(),
  refreshAccessToken: vi.fn(),
}));
vi.mock("../config/auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/auth.js")>()),
  ...tokens,
}));

/** A fresh module per test: the client keeps its config in module state. */
async function load(selfSigned = false) {
  vi.resetModules();
  const client = await import("./client.js");
  client.initClient({
    server: { url: "https://agent", allowSelfSignedCerts: selfSigned },
    api: { url: "https://api" },
  } as Config);
  return client;
}

const json = (
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
) =>
  new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  tokens.getStoredToken.mockReset().mockResolvedValue("tok");
  tokens.refreshAccessToken.mockReset();
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(Math, "random").mockReturnValue(0);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("setup", () => {
  it("refuses before initClient()", async () => {
    vi.resetModules();
    const client = await import("./client.js");
    expect(() => client.getServerUrl()).toThrow(/initClient/);
  });

  it("exposes the API URL and the self-signed flag", async () => {
    const client = await load(true);
    expect(client.getServerUrl()).toBe("https://api");
    expect(client.getAllowSelfSigned()).toBe(true);
  });

  it("passes the permissive agent when self-signed certs are allowed", async () => {
    const client = await load(true);
    fetchMock.mockResolvedValue(json({}));
    await client.apiGet("/x");
    expect(fetchMock.mock.calls[0][1].agent).toBeDefined();
  });

  it("throws AuthExpiredError without a token", async () => {
    const client = await load();
    tokens.getStoredToken.mockResolvedValue(null);
    await expect(client.apiPost("/x")).rejects.toThrow(/Session expired/);
  });
});

describe("verbs", () => {
  it("GET sends the bearer and parses JSON", async () => {
    const client = await load();
    fetchMock.mockResolvedValue(json({ ok: 1 }));
    expect(await client.apiGet("/v1/a")).toEqual({ ok: 1 });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api/v1/a");
    expect(init.method).toBe("GET");
    expect(init.headers.Authorization).toBe("Bearer tok");
  });

  it("POST serialises the body, and answers undefined on 204", async () => {
    const client = await load();
    fetchMock
      .mockResolvedValueOnce(json({ id: 1 }, 201))
      .mockResolvedValueOnce(json(null, 204));
    expect(await client.apiPost("/a", { t: 1 })).toEqual({ id: 1 });
    expect(fetchMock.mock.calls[0][1].body).toBe('{"t":1}');
    expect(await client.apiPost("/a")).toBeUndefined();
    expect(fetchMock.mock.calls[1][1].body).toBeUndefined();
  });

  it("PATCH and DELETE", async () => {
    const client = await load();
    fetchMock
      .mockResolvedValueOnce(json({ p: 1 }))
      .mockResolvedValueOnce(json({ p: 2 }))
      .mockResolvedValueOnce(json(null, 204));
    expect(await client.apiPatch("/a", { x: 1 })).toEqual({ p: 1 });
    expect(await client.apiPatch("/a")).toEqual({ p: 2 });
    await client.apiDelete("/a");
    expect(fetchMock.mock.calls.map((c) => c[1].method)).toEqual([
      "PATCH",
      "PATCH",
      "DELETE",
    ]);
  });

  it("posts a tool result, with the error only when there is one", async () => {
    const client = await load();
    fetchMock.mockResolvedValue(json(null, 204));
    await client.postToolResult("a1", "r1", "tc1", {
      success: true,
      output: 5,
    });
    await client.postToolResult("a1", "r1", "tc2", {
      success: false,
      output: null,
      error: "boom",
    });
    expect(fetchMock.mock.calls[0][0]).toBe(
      "https://api/v1/assignments/a1/runs/r1/tool-results",
    );
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      tool_call_id: "tc1",
      output: 5,
    });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).error).toBe("boom");
  });
});

describe("errors", () => {
  it.each([
    [
      "a structured error",
      json({ error: { code: "NOT_FOUND", message: "gone" } }, 404),
      { status: 404, code: "NOT_FOUND", message: "gone" },
    ],
    [
      "a string error",
      json({ error: "nope" }, 400),
      { status: 400, code: "UNKNOWN", message: "HTTP 400 " },
    ],
    [
      "a non-JSON body",
      new Response("plain failure", { status: 500 }),
      { status: 500, code: "UNKNOWN", message: "HTTP 500 : plain failure" },
    ],
    [
      "an empty body",
      new Response("", { status: 502 }),
      { status: 502, code: "UNKNOWN", message: "HTTP 502 " },
    ],
  ])("maps %s to ApiError", async (_c, reply, expected) => {
    const client = await load();
    fetchMock.mockResolvedValue(reply);
    const err = await client.apiPost("/x").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(client.ApiError);
    expect(err).toMatchObject(expected);
  });

  it("explains an HTML answer (oauth2-proxy login page)", async () => {
    const client = await load();
    fetchMock.mockResolvedValue(
      new Response("<html/>", { headers: { "content-type": "text/html" } }),
    );
    await expect(client.apiDelete("/x")).rejects.toMatchObject({
      code: "UNEXPECTED_HTML",
    });
  });

  it("refreshes once on 401 and retries with the new token", async () => {
    const client = await load();
    tokens.refreshAccessToken.mockResolvedValue("fresh");
    fetchMock
      .mockResolvedValueOnce(json({}, 401))
      .mockResolvedValueOnce(json({ ok: true }));
    expect(await client.apiPatch("/x")).toEqual({ ok: true });
    expect(fetchMock.mock.calls[1][1].headers.Authorization).toBe(
      "Bearer fresh",
    );
  });

  it("gives up when the refresh fails, and does not loop on a second 401", async () => {
    const client = await load();
    tokens.refreshAccessToken.mockResolvedValueOnce(null);
    fetchMock.mockResolvedValue(json({}, 401));
    await expect(client.apiPost("/x")).rejects.toThrow(/Session expired/);

    tokens.refreshAccessToken.mockResolvedValueOnce("fresh");
    await expect(client.apiPost("/x")).rejects.toMatchObject({ status: 401 });
    expect(tokens.refreshAccessToken).toHaveBeenCalledTimes(2);
  });

  it("backs off on 429, honouring Retry-After", async () => {
    vi.useFakeTimers();
    const client = await load();
    fetchMock
      .mockResolvedValueOnce(json({}, 429, { "retry-after": "2" }))
      .mockResolvedValueOnce(json({}, 503))
      .mockResolvedValueOnce(json({ ok: 1 }));
    const p = client.apiPost("/x");
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1 + 1000);
    expect(await p).toEqual({ ok: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("stops backing off after four retries", async () => {
    vi.useFakeTimers();
    const client = await load();
    fetchMock.mockImplementation(async () => json({}, 529));
    const p = client.apiPost("/x");
    const settled = expect(p).rejects.toMatchObject({ status: 529 });
    await vi.advanceTimersByTimeAsync(60_000);
    await settled;
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });
});
