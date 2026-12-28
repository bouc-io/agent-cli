import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render } from "ink-testing-library";
import type { PendingClientTool, StreamEvent } from "./hooks/useStream.js";

/**
 * The interactive app, with its two hooks replaced by state the test controls:
 * start-up (logged out, logged in, failures), prompt submission, slash commands,
 * auto-run read-only tools, and the approval view chosen for each tool, with the
 * decision posted back as the tool result.
 */

const s = vi.hoisted(() => ({
  assignment: null as { id: string } | null,
  sessionLoading: false,
  sessionError: null as string | null,
  newSession: vi.fn(),
  streamEvents: [] as StreamEvent[],
  turns: [] as StreamEvent[][],
  isStreaming: false,
  streamError: null as string | null,
  pending: null as PendingClientTool | null,
  startStream: vi.fn(),
  stopStream: vi.fn(),
  clearEvents: vi.fn(),
  clearPending: vi.fn(),
  getStoredToken: vi.fn(),
  createMessage: vi.fn(),
  postToolResult: vi.fn(),
  initClient: vi.fn(),
  handleSlashCommand: vi.fn(),
}));

vi.mock("./hooks/useAssignment.js", () => ({
  useAssignment: () => ({
    assignment: s.assignment,
    isLoading: s.sessionLoading,
    error: s.sessionError,
    newSession: s.newSession,
  }),
}));
vi.mock("./hooks/useStream.js", () => ({
  useStream: () => ({
    streamEvents: s.streamEvents,
    turns: s.turns,
    isStreaming: s.isStreaming,
    activeRunId: null,
    streamError: s.streamError,
    lastRunStats: null,
    startStream: s.startStream,
    stopStream: s.stopStream,
    clearEvents: s.clearEvents,
    pendingClientTool: s.pending,
    clearPendingClientTool: s.clearPending,
  }),
}));
vi.mock("../api/messages.js", () => ({ createMessage: s.createMessage }));
vi.mock("../api/client.js", () => ({
  initClient: s.initClient,
  postToolResult: s.postToolResult,
}));
vi.mock("../config/config.js", () => ({
  loadConfig: () => ({ server: { url: "https://agent.test" } }),
}));
vi.mock("../config/auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/auth.js")>()),
  getStoredToken: s.getStoredToken,
}));
vi.mock("../commands/slash.js", () => ({
  handleSlashCommand: s.handleSlashCommand,
}));

const { App } = await import("./components/App.js");
const { AuthExpiredError } = await import("../config/auth.js");

const tick = () => new Promise((r) => setTimeout(r, 30));
const jwt = (payload: object) =>
  `h.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.s`;

beforeEach(() => {
  Object.assign(s, {
    assignment: { id: "a1" },
    sessionLoading: false,
    sessionError: null,
    streamEvents: [],
    turns: [],
    isStreaming: false,
    streamError: null,
    pending: null,
  });
  for (const fn of [
    s.newSession,
    s.startStream,
    s.stopStream,
    s.clearEvents,
    s.createMessage,
    s.postToolResult,
    s.initClient,
    s.handleSlashCommand,
  ]) {
    fn.mockReset();
  }
  s.clearPending.mockReset().mockImplementation(() => {
    s.pending = null;
  });
  s.getStoredToken
    .mockReset()
    .mockResolvedValue(jwt({ preferred_username: "pi" }));
  s.postToolResult.mockResolvedValue(undefined);
  s.handleSlashCommand.mockResolvedValue({});
});

async function mount() {
  const r = render(<App />);
  await tick();
  return r;
}

async function type(stdin: { write: (s: string) => void }, text: string) {
  for (const ch of text) {
    stdin.write(ch);
    await tick();
  }
  stdin.write("\r");
  await tick();
}

const pending = (toolName: string, args: Record<string, unknown>) => {
  s.pending = {
    assignmentId: "a1",
    runId: "r1",
    toolCallId: "tc",
    toolName,
    args,
  };
};
const lastResult = () => s.postToolResult.mock.calls.at(-1)?.[3];

describe("start-up", () => {
  it("shows the user and starts a session", async () => {
    const { lastFrame, unmount } = await mount();
    expect(s.initClient).toHaveBeenCalled();
    expect(s.newSession).toHaveBeenCalled();
    expect(lastFrame()).toContain("https://agent.test · @pi");
    unmount();
  });

  it.each([
    [
      "no token",
      () => s.getStoredToken.mockResolvedValue(null),
      "Not logged in",
    ],
    [
      "an expired session",
      () => s.getStoredToken.mockRejectedValue(new AuthExpiredError()),
      "Session expired",
    ],
    [
      "a failure",
      () => s.getStoredToken.mockRejectedValue(new Error("boom")),
      "boom",
    ],
    ["a thrown string", () => s.getStoredToken.mockRejectedValue("odd"), "odd"],
  ])("reports %s", async (_c, arrange, text) => {
    arrange();
    const { lastFrame, unmount } = await mount();
    expect(lastFrame()).toContain(text);
    unmount();
  });

  it("shows loading, session errors, history, past turns and stream errors", async () => {
    Object.assign(s, {
      sessionLoading: true,
      sessionError: "no db",
      turns: [
        [{ kind: "message.created", role: "assistant", content: "earlier" }],
      ],
      streamError: "dropped",
    });
    const { lastFrame, unmount } = await mount();
    const f = lastFrame();
    expect(f).toContain("Starting session…");
    expect(f).toContain("Session error: no db");
    expect(f).toContain("earlier");
    expect(f).toContain("Stream error: dropped");
    unmount();
  });
});

describe("prompt", () => {
  it("sends a message and starts its stream", async () => {
    s.createMessage.mockResolvedValue({ run: { id: "r9", stream_url: "/st" } });
    const { stdin, unmount } = await mount();
    await type(stdin, "hi");
    expect(s.createMessage).toHaveBeenCalledWith("a1", "hi");
    expect(s.startStream).toHaveBeenCalledWith("/st", "a1", "r9", "hi");
    unmount();
  });

  it.each([
    ["an expired session", new AuthExpiredError(), "Session expired"],
    ["a failure", new Error("503"), "Failed to send message: 503"],
    ["a thrown string", "odd", "Failed to send message: odd"],
  ])("reports %s when sending", async (_c, err, text) => {
    s.createMessage.mockRejectedValue(err);
    const { stdin, lastFrame, unmount } = await mount();
    await type(stdin, "hi");
    expect(lastFrame()).toContain(text);
    unmount();
  });

  it("waits for the session", async () => {
    s.assignment = null;
    const { stdin, lastFrame, unmount } = await mount();
    await type(stdin, "hi");
    expect(lastFrame()).toContain("Session not ready yet");
    unmount();
  });
});

describe("slash commands", () => {
  it("runs the command and shows its message and history", async () => {
    s.handleSlashCommand.mockImplementation(async (_t, ctx) => {
      ctx.onHistory([
        {
          id: "1",
          role: "user",
          content: "old q",
          created_at: "2026-12-01T00:00:00Z",
        },
      ]);
      return { message: "done!" };
    });
    const { stdin, lastFrame, unmount } = await mount();
    await type(stdin, "/history");
    expect(s.clearEvents).toHaveBeenCalled();
    expect(lastFrame()).toContain("done!");
    expect(lastFrame()).toContain("old q");
    unmount();
  });

  it("starts a session after /login when there was none", async () => {
    s.assignment = null;
    s.getStoredToken.mockResolvedValue(null);
    const { stdin, unmount } = await mount();
    s.newSession.mockClear();
    await type(stdin, "/login");
    expect(s.newSession).toHaveBeenCalledTimes(1);
    unmount();
  });

  it.each([
    [new AuthExpiredError(), "Session expired"],
    [new Error("nope"), "Error: nope"],
    ["odd", "Error: odd"],
  ])("reports a failing command (%s)", async (err, text) => {
    s.handleSlashCommand.mockRejectedValue(err);
    const { stdin, lastFrame, unmount } = await mount();
    await type(stdin, "/status");
    expect(lastFrame()).toContain(text);
    unmount();
  });
});

describe("client tools", () => {
  it("auto-runs a read-only tool and posts its result", async () => {
    pending("read_file", { path: "definitely/not/here" });
    const { unmount } = await mount();
    await vi.waitFor(() => expect(s.postToolResult).toHaveBeenCalled());
    expect(s.clearPending).toHaveBeenCalled();
    expect(lastResult().error).toMatch(/ENOENT/);
    unmount();
  });

  it("posts an execution error for invalid read-only tool arguments", async () => {
    pending("read_file", {});
    const { unmount } = await mount();
    await vi.waitFor(() =>
      expect(lastResult()?.error).toMatch(/^Execution error/),
    );
    unmount();
  });

  it("rejects an unknown tool at once, without an approval view", async () => {
    pending("no_such_tool", { anything: 1 });
    const { lastFrame, unmount } = await mount();
    await vi.waitFor(() => expect(s.postToolResult).toHaveBeenCalled());
    expect(s.clearPending).toHaveBeenCalled();
    expect(lastResult()).toEqual({
      success: false,
      output: {},
      error: "Unknown client tool: no_such_tool",
    });
    expect(lastFrame()).not.toContain("no_such_tool");
    unmount();
  });

  it("runs an approved bash command, streaming its output", async () => {
    pending("bash", { command: "echo approved", cwd: "/tmp" });
    const { stdin, lastFrame, unmount } = await mount();
    expect(lastFrame()).toContain("$ echo approved");
    stdin.write("y");
    await vi.waitFor(() => expect(s.postToolResult).toHaveBeenCalled());
    expect(lastResult()).toMatchObject({
      success: true,
      output: { stdout: "approved\n" },
    });
    unmount();
  });

  it("posts the rejection reason when the user declines", async () => {
    pending("file_delete", { path: "x" });
    const { stdin, unmount } = await mount();
    stdin.write("n");
    await tick();
    expect(lastResult()).toEqual({
      success: false,
      output: {},
      error: "User rejected file deletion",
    });
    unmount();
  });

  it("posts an execution error when approved arguments are invalid", async () => {
    pending("file_move", { source: "a" });
    const { stdin, unmount } = await mount();
    stdin.write("y");
    await vi.waitFor(() =>
      expect(lastResult()?.error).toMatch(/^Execution error/),
    );
    unmount();
  });

  it("resolves write_file argument aliases", async () => {
    pending("write_file", {
      file_path: "/nonexistent/dir/f.txt",
      text: "body",
    });
    const { stdin, lastFrame, unmount } = await mount();
    await tick();
    expect(lastFrame()).toContain("f.txt");
    expect(lastFrame()).toContain("body");
    stdin.write("y");
    await vi.waitFor(() => expect(s.postToolResult).toHaveBeenCalled());
    expect(lastResult().error).toMatch(/ENOENT/);
    unmount();
  });

  it("posts the user's answer to ask_user", async () => {
    pending("ask_user", { question: "Which?", options: ["left", "right"] });
    const { stdin, unmount } = await mount();
    stdin.write("2");
    await tick();
    expect(lastResult()).toEqual({
      success: true,
      output: { answer: "right" },
    });
    unmount();
  });

  it.each([
    ["file_edit", { path: "e.ts", old_string: "a", new_string: "b" }, "e.ts"],
    [
      "str_replace_file",
      { path: "s.ts", old_string: "a", new_string: "b" },
      "s.ts",
    ],
    ["file_move", { source: "from.txt", destination: "to.txt" }, "to.txt"],
    ["web_fetch", { url: "https://x.test/?q=1" }, "https://x.test/?q=1"],
  ])("shows the %s approval view", async (tool, args, text) => {
    pending(tool, args);
    const { lastFrame, unmount } = await mount();
    expect(lastFrame()).toContain(text);
    unmount();
  });
});
