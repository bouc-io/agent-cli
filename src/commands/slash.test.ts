import { describe, it, expect, vi, beforeEach } from "vitest";
import type { SlashContext } from "./slash.js";

/**
 * Slash commands, each through its SlashContext callbacks, with the API and
 * auth modules replaced.
 */

const deps = vi.hoisted(() => ({
  listMessages: vi.fn(),
  cancelRun: vi.fn(),
  apiGet: vi.fn(),
  performLogin: vi.fn(),
  clearTokens: vi.fn(),
  getStoredToken: vi.fn(),
}));
vi.mock("../api/messages.js", () => ({ listMessages: deps.listMessages }));
vi.mock("../api/runs.js", () => ({ cancelRun: deps.cancelRun }));
vi.mock("../api/client.js", () => ({ apiGet: deps.apiGet }));
vi.mock("../config/auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/auth.js")>()),
  performLogin: deps.performLogin,
  clearTokens: deps.clearTokens,
  getStoredToken: deps.getStoredToken,
}));

const { handleSlashCommand } = await import("./slash.js");

const jwt = (payload: object) =>
  `h.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.s`;

function context(over: Partial<SlashContext> = {}): SlashContext {
  return {
    config: {} as SlashContext["config"],
    assignment: { id: "a1" } as SlashContext["assignment"],
    activeRunId: "r1",
    stopStream: vi.fn(),
    newSession: vi.fn(async () => undefined),
    onStatusMessage: vi.fn(),
    onHistory: vi.fn(),
    onUsernameChange: vi.fn(),
    exit: vi.fn(),
    ...over,
  };
}

beforeEach(() => {
  for (const fn of Object.values(deps)) fn.mockReset();
});

describe("handleSlashCommand", () => {
  it("/login runs the browser flow and reports the user", async () => {
    deps.performLogin.mockResolvedValue({ username: "pi" });
    const ctx = context();
    expect(await handleSlashCommand("/LOGIN", ctx)).toEqual({
      message: "✓ Logged in as: pi",
    });
    expect(ctx.onStatusMessage).toHaveBeenCalled();
    expect(ctx.onUsernameChange).toHaveBeenCalledWith("pi");
  });

  it("/logout clears the tokens", async () => {
    const ctx = context();
    const r = await handleSlashCommand("/logout", ctx);
    expect(deps.clearTokens).toHaveBeenCalled();
    expect(ctx.onUsernameChange).toHaveBeenCalledWith(undefined);
    expect(r.message).toMatch(/Logged out/);
  });

  describe("/debug-token", () => {
    it("asks for a login without a token", async () => {
      deps.getStoredToken.mockResolvedValue(null);
      expect(
        (await handleSlashCommand("/debug-token", context())).message,
      ).toMatch(/No token stored/);
    });

    it.each([
      [
        { aud: ["oauth2-proxy", "boucio-api"], exp: 1 },
        "✓ aud includes",
        "oauth2-proxy, boucio-api",
      ],
      [
        { aud: "boucio-api", preferred_username: "pi", iss: "i" },
        "✗ aud does NOT",
        "boucio-api",
      ],
      [{}, "✗ aud does NOT", "none"],
    ])("decodes the claims (%o)", async (claims, verdict, aud) => {
      deps.getStoredToken.mockResolvedValue(jwt(claims));
      const msg =
        (await handleSlashCommand("/debug-token", context())).message ?? "";
      expect(msg).toContain(verdict);
      expect(msg).toContain(`[${aud}]`);
    });
  });

  it("/help lists the commands", async () => {
    expect((await handleSlashCommand("/help", context())).message).toContain(
      "/debug-token",
    );
  });

  it("/clear clears the screen", async () => {
    const write = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    expect(await handleSlashCommand("/clear", context())).toEqual({});
    expect(write).toHaveBeenCalledWith("\x1Bc");
    write.mockRestore();
  });

  describe("/history", () => {
    it("needs a session", async () => {
      expect(
        (await handleSlashCommand("/history", context({ assignment: null })))
          .message,
      ).toBe("No active session.");
    });

    it("loads the last n messages in chronological order", async () => {
      deps.listMessages.mockResolvedValue({
        data: [
          {
            id: "2",
            role: "assistant",
            content: "b",
            created_at: "t2",
            metadata: {},
          },
          {
            id: "1",
            role: "user",
            content: "a",
            created_at: "t1",
            metadata: {},
          },
        ],
      });
      const ctx = context();
      await handleSlashCommand("/history 5", ctx);
      expect(deps.listMessages).toHaveBeenCalledWith("a1", 5);
      expect(ctx.onHistory).toHaveBeenCalledWith([
        { id: "1", role: "user", content: "a", created_at: "t1" },
        { id: "2", role: "assistant", content: "b", created_at: "t2" },
      ]);

      deps.listMessages.mockResolvedValue({ data: [] });
      await handleSlashCommand("/history", ctx);
      expect(deps.listMessages).toHaveBeenLastCalledWith("a1", 20);
    });
  });

  it("/new starts a session", async () => {
    const ctx = context();
    expect((await handleSlashCommand("/new", ctx)).message).toMatch(
      /New session/,
    );
    expect(ctx.newSession).toHaveBeenCalled();
  });

  describe("/tools", () => {
    it("lists client tools and the enabled server tools", async () => {
      deps.apiGet.mockResolvedValue({
        data: [
          { name: "web_search", description: "Search the web", enabled: true },
          {
            name: "local_thing",
            description: "x".repeat(80),
            enabled: true,
            requires_client_execution: true,
          },
          { name: "off", description: "disabled", enabled: false },
        ],
      });
      const msg = (await handleSlashCommand("/tools", context())).message ?? "";
      expect(deps.apiGet).toHaveBeenCalledWith("/v1/tools");
      expect(msg).toMatch(/Client tools \(\d+\):/);
      expect(msg).toContain("[approval]");
      expect(msg).toContain("Server tools (2):");
      expect(msg).toContain("[local]");
      expect(msg).toContain("…");
      expect(msg).not.toContain("disabled");
    });

    it("still lists client tools when the server is unreachable", async () => {
      deps.apiGet.mockRejectedValue(new Error("offline"));
      expect((await handleSlashCommand("/tools", context())).message).toContain(
        "server tools unavailable",
      );
    });
  });

  it("/status reports each service", async () => {
    deps.apiGet.mockResolvedValue({
      status: "degraded",
      services: {
        db: { status: "ok" },
        llm: { status: "down", message: "timeout" },
        cache: { status: "healthy" },
      },
    });
    const msg = (await handleSlashCommand("/status", context())).message;
    expect(msg).toBe(
      "Status: degraded\n  ✓ db: ok\n  ✗ llm: down — timeout\n  ✓ cache: healthy",
    );
    deps.apiGet.mockResolvedValue({ status: "ok" });
    expect((await handleSlashCommand("/status", context())).message).toBe(
      "Status: ok",
    );
  });

  describe("/cancel", () => {
    it("stops the stream and cancels the run", async () => {
      const ctx = context();
      expect((await handleSlashCommand("/cancel", ctx)).message).toMatch(
        /Cancel requested/,
      );
      expect(ctx.stopStream).toHaveBeenCalled();
      expect(deps.cancelRun).toHaveBeenCalledWith("a1", "r1");
    });

    it("needs an active run and a session", async () => {
      expect(
        (await handleSlashCommand("/cancel", context({ activeRunId: null })))
          .message,
      ).toBe("No active run to cancel.");
      expect(
        (await handleSlashCommand("/cancel", context({ assignment: null })))
          .message,
      ).toBe("No active session.");
    });
  });

  it.each(["/exit", "/quit"])("%s exits", async (cmd) => {
    const ctx = context();
    expect(await handleSlashCommand(`  ${cmd}  `, ctx)).toEqual({});
    expect(ctx.exit).toHaveBeenCalled();
  });

  it("answers an unknown command", async () => {
    expect((await handleSlashCommand("/nope", context())).message).toMatch(
      /Unknown command: \/nope/,
    );
  });
});
