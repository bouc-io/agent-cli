import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  afterAll,
} from "vitest";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import crypto from "node:crypto";
import type { Config } from "./config.js";

/**
 * Auth: token storage (0600 file, AGENT_TOKEN override), JWT payload decoding,
 * silent refresh, and the Authorization Code + PKCE login flow, driven against
 * its real local callback server with the browser and token endpoint faked.
 */

const home = await vi.hoisted(async () =>
  (await import("../test/tmpHome.js")).makeTmpHome(),
);
const browser = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  const homedir = () => home.dir;
  return { ...actual, homedir, default: { ...actual, homedir } };
});
vi.mock("open", () => ({ default: browser.open }));

const auth = await import("./auth.js");

const TOKEN_FILE = path.join(home.dir, ".config", "agent-cli", "tokens.json");
const jwt = (payload: object) =>
  `h.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.s`;

function config(over: Partial<Config["auth"]> = {}): Config {
  return {
    server: { url: "https://agent", allowSelfSignedCerts: false },
    api: { url: "https://api" },
    auth: {
      loginUrl: "https://sso/auth",
      tokenUrl: "https://sso/token",
      clientId: "agent-cli",
      callbackPort: 0,
      staticToken: null,
      ...over,
    },
    defaults: {
      assignmentId: null,
      createNewAssignmentOnStart: true,
      assignmentTitlePrefix: "CLI",
    },
    ui: {
      streamingEnabled: true,
      showPlanSteps: true,
      markdownRendering: true,
    },
  };
}

const savedToken = process.env.AGENT_TOKEN;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  delete process.env.AGENT_TOKEN;
  await auth.clearTokens();
  browser.open.mockReset().mockResolvedValue(undefined);
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
afterAll(() => {
  if (savedToken !== undefined) process.env.AGENT_TOKEN = savedToken;
  home.cleanup();
});

describe("token storage", () => {
  it("stores tokens in a 0600 file and clears them", async () => {
    expect(await auth.getStoredToken()).toBeNull();
    await auth.setStoredToken("acc", "ref");
    expect(await auth.getStoredToken()).toBe("acc");
    expect(await auth.getRefreshToken()).toBe("ref");
    expect(fs.statSync(TOKEN_FILE).mode & 0o777).toBe(0o600);

    await auth.clearTokens();
    await auth.clearTokens(); // already gone: no error
    expect(await auth.getRefreshToken()).toBeNull();
  });

  it("prefers AGENT_TOKEN over the file", async () => {
    await auth.setStoredToken("acc", "ref");
    process.env.AGENT_TOKEN = "static";
    expect(await auth.getStoredToken()).toBe("static");
  });

  it("names the expired-session error", () => {
    const e = new auth.AuthExpiredError();
    expect(e.name).toBe("AuthExpiredError");
    expect(e.message).toMatch(/\/login/);
  });
});

describe("JWT helpers", () => {
  it("decodes the payload, unpadded base64url included", () => {
    expect(auth.decodeJwtPayload(jwt({ sub: "s", n: 1 }))).toEqual({
      sub: "s",
      n: 1,
    });
  });

  it.each(["", "one-part", "a.!!!.c"])(
    "returns {} for an undecodable token (%s)",
    (t) => {
      expect(auth.decodeJwtPayload(t)).toEqual({});
    },
  );

  it("picks preferred_username, then sub, then unknown", () => {
    expect(
      auth.getUsernameFromToken(jwt({ preferred_username: "pi", sub: "s" })),
    ).toBe("pi");
    expect(auth.getUsernameFromToken(jwt({ sub: "s" }))).toBe("s");
    expect(auth.getUsernameFromToken("x")).toBe("unknown");
  });
});

describe("refreshAccessToken", () => {
  it("returns null without a refresh token or a token URL", async () => {
    expect(await auth.refreshAccessToken(config())).toBeNull();
    await auth.setStoredToken("a", "r");
    expect(await auth.refreshAccessToken(config({ tokenUrl: "" }))).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("exchanges the refresh token and stores the new pair", async () => {
    await auth.setStoredToken("old", "r1");
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({ access_token: "new", refresh_token: "r2" }),
      ),
    );

    expect(await auth.refreshAccessToken(config())).toBe("new");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://sso/token");
    expect(String(init.body)).toBe(
      "grant_type=refresh_token&client_id=agent-cli&refresh_token=r1",
    );
    expect(await auth.getRefreshToken()).toBe("r2");
  });

  it.each([
    ["a rejected refresh", () => new Response("no", { status: 400 })],
    [
      "a network error",
      () => {
        throw new Error("down");
      },
    ],
  ])("returns null on %s", async (_c, reply) => {
    await auth.setStoredToken("a", "r");
    fetchMock.mockImplementation(async () => reply());
    expect(await auth.refreshAccessToken(config())).toBeNull();
  });
});

describe("performLogin", () => {
  async function freePort(): Promise<number> {
    const srv = net.createServer();
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as net.AddressInfo).port;
    await new Promise((r) => srv.close(r));
    return port;
  }

  /** GET a path on the callback server; resolves with status and body. */
  function hit(port: number, p: string) {
    return new Promise<{ status: number; body: string }>((resolve, reject) => {
      http
        .get({ host: "127.0.0.1", port, path: p }, (res) => {
          let body = "";
          res.on("data", (c) => (body += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
        })
        .on("error", reject);
    });
  }

  /** Start a login, wait until the browser would open, return the auth URL. */
  async function start(port: number) {
    const opened = new Promise<URL>((resolve) =>
      browser.open.mockImplementation(async (u: string) => resolve(new URL(u))),
    );
    const login = auth.performLogin(config({ callbackPort: port }));
    login.catch(() => undefined);
    return { login, authUrl: await opened };
  }

  it("refuses without login and token URLs", async () => {
    await expect(auth.performLogin(config({ loginUrl: "" }))).rejects.toThrow(
      /AGENT_LOGIN_URL and AGENT_TOKEN_URL/,
    );
  });

  it("completes the PKCE flow and stores the tokens", async () => {
    const port = await freePort();
    const { login, authUrl } = await start(port);
    const q = authUrl.searchParams;
    expect(q.get("response_type")).toBe("code");
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("redirect_uri")).toBe(`http://localhost:${port}/callback`);

    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          access_token: jwt({ preferred_username: "pi" }),
          refresh_token: "r",
        }),
      ),
    );
    expect((await hit(port, "/elsewhere")).status).toBe(404);
    const res = await hit(port, `/callback?code=c1&state=${q.get("state")}`);

    expect(res.status).toBe(200);
    expect(res.body).toContain("<strong>pi</strong>");
    expect(await login).toMatchObject({ username: "pi", refreshToken: "r" });

    // The verifier sent with the code hashes to the challenge sent to the browser.
    const body = new URLSearchParams(String(fetchMock.mock.calls[0][1].body));
    expect(body.get("code")).toBe("c1");
    const challenge = crypto
      .createHash("sha256")
      .update(body.get("code_verifier") ?? "")
      .digest("base64url");
    expect(challenge).toBe(q.get("code_challenge"));
    expect(await auth.getRefreshToken()).toBe("r");
  });

  it("rejects an OAuth error from the provider", async () => {
    const port = await freePort();
    const { login } = await start(port);
    const res = await hit(port, "/callback?error=access_denied");
    expect(res.status).toBe(400);
    await expect(login).rejects.toThrow("OAuth error: access_denied");
  });

  it("rejects a callback with the wrong state", async () => {
    const port = await freePort();
    const { login } = await start(port);
    await hit(port, "/callback?code=c&state=forged");
    await expect(login).rejects.toThrow("Invalid state");
  });

  it("rejects a failed token exchange", async () => {
    const port = await freePort();
    const { login, authUrl } = await start(port);
    fetchMock.mockResolvedValue(new Response("bad client", { status: 401 }));
    const res = await hit(
      port,
      `/callback?code=c&state=${authUrl.searchParams.get("state")}`,
    );
    expect(res.status).toBe(500);
    await expect(login).rejects.toThrow(/Token exchange failed \(HTTP 401\)/);
  });

  it("prints the URL when the browser cannot be opened", async () => {
    const port = await freePort();
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const printed = new Promise<void>((r) => err.mockImplementation(() => r()));
    browser.open.mockRejectedValue(new Error("no browser"));
    const login = auth.performLogin(config({ callbackPort: port }));
    login.catch(() => undefined);
    await printed;
    expect(String(err.mock.calls[0][0])).toContain("https://sso/auth?");
    await hit(port, "/callback?error=x");
    err.mockRestore();
  });

  it("rejects when the callback port is taken", async () => {
    const blocker = net.createServer();
    await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", r));
    const port = (blocker.address() as net.AddressInfo).port;
    await expect(
      auth.performLogin(config({ callbackPort: port })),
    ).rejects.toThrow(/EADDRINUSE/);
    blocker.close();
  });

  it("times out after five minutes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const port = await freePort();
    const login = auth.performLogin(config({ callbackPort: port }));
    const settled = expect(login).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    await settled;
  });
});
