import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";

/**
 * Config: defaults, then ~/.config/agent-cli/config.json, then environment
 * variables (which always win); AGENT_API_URL falls back to AGENT_SERVER_URL.
 */

const home = await vi.hoisted(async () =>
  (await import("../test/tmpHome.js")).makeTmpHome(),
);
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  const homedir = () => home.dir;
  return { ...actual, homedir, default: { ...actual, homedir } };
});

const { loadConfig, saveConfig, savePartialConfig } =
  await import("./config.js");

const FILE = path.join(home.dir, ".config", "agent-cli", "config.json");
const ENV = [
  "AGENT_SERVER_URL",
  "AGENT_API_URL",
  "AGENT_ALLOW_SELF_SIGNED",
  "AGENT_LOGIN_URL",
  "AGENT_TOKEN_URL",
  "AGENT_OAUTH_CLIENT_ID",
  "AGENT_CALLBACK_PORT",
  "AGENT_TOKEN",
  "AGENT_ASSIGNMENT_ID",
];
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));

beforeEach(() => {
  for (const k of ENV) delete process.env[k];
  fs.rmSync(FILE, { force: true });
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  home.cleanup();
});

describe("loadConfig", () => {
  it("returns the defaults without a file or env", () => {
    const c = loadConfig();
    expect(c.server).toEqual({
      url: "https://agent.pik8s.internal",
      allowSelfSignedCerts: false,
    });
    expect(c.auth.clientId).toBe("agent-cli");
    expect(c.auth.callbackPort).toBe(8899);
    expect(c.defaults.createNewAssignmentOnStart).toBe(true);
  });

  it("merges the file over the defaults and ignores a corrupt file", () => {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify({ ui: { showPlanSteps: false } }));
    const c = loadConfig();
    expect(c.ui).toEqual({
      streamingEnabled: true,
      showPlanSteps: false,
      markdownRendering: true,
    });

    fs.writeFileSync(FILE, "{not json");
    expect(loadConfig().ui.showPlanSteps).toBe(true);
  });

  it("applies every env override", () => {
    Object.assign(process.env, {
      AGENT_SERVER_URL: "https://agent.x",
      AGENT_API_URL: "https://api.x",
      AGENT_ALLOW_SELF_SIGNED: "true",
      AGENT_LOGIN_URL: "https://sso/auth",
      AGENT_TOKEN_URL: "https://sso/token",
      AGENT_OAUTH_CLIENT_ID: "cli2",
      AGENT_CALLBACK_PORT: "9000",
      AGENT_TOKEN: "static",
      AGENT_ASSIGNMENT_ID: "a1",
    });
    const c = loadConfig();
    expect(c.server).toEqual({
      url: "https://agent.x",
      allowSelfSignedCerts: true,
    });
    expect(c.api.url).toBe("https://api.x");
    expect(c.auth).toEqual({
      loginUrl: "https://sso/auth",
      tokenUrl: "https://sso/token",
      clientId: "cli2",
      callbackPort: 9000,
      staticToken: "static",
    });
    expect(c.defaults.assignmentId).toBe("a1");
  });

  it("keeps the API URL on the server URL when only AGENT_SERVER_URL is set", () => {
    process.env.AGENT_SERVER_URL = "http://localhost:3000";
    process.env.AGENT_ALLOW_SELF_SIGNED = "false";
    const c = loadConfig();
    expect(c.api.url).toBe("http://localhost:3000");
    expect(c.server.allowSelfSignedCerts).toBe(false);
  });
});

describe("saveConfig / savePartialConfig", () => {
  it("writes the file and merges a partial update into it", () => {
    saveConfig(loadConfig());
    expect(JSON.parse(fs.readFileSync(FILE, "utf8")).auth.clientId).toBe(
      "agent-cli",
    );

    savePartialConfig({
      defaults: {
        assignmentId: "a9",
      } as unknown as ReturnType<typeof loadConfig>["defaults"],
    });
    const c = loadConfig();
    expect(c.defaults.assignmentId).toBe("a9");
    expect(c.defaults.assignmentTitlePrefix).toBe("CLI Session");
  });

  it("wraps a write failure", () => {
    const spy = vi.spyOn(fs, "writeFileSync").mockImplementation(() => {
      throw new Error("EROFS");
    });
    expect(() => saveConfig(loadConfig())).toThrow(
      "Failed to save config: EROFS",
    );
    spy.mockImplementation(() => {
      throw "weird";
    });
    expect(() => saveConfig(loadConfig())).toThrow(
      "Failed to save config: weird",
    );
    spy.mockRestore();
  });
});
