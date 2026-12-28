import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { StreamHandlers } from "./api/stream.js";
import type { Config } from "./config/config.js";

/**
 * Headless mode: refuses without a token, creates a session and a message,
 * prints the stream, auto-runs read-only client tools, auto-answers or rejects
 * the rest, and exits 0 on completion or 1 on any failure.
 */

const deps = vi.hoisted(() => ({
  getStoredToken: vi.fn(),
  initClient: vi.fn(),
  postToolResult: vi.fn(),
  createAssignment: vi.fn(),
  createMessage: vi.fn(),
  subscribeToStream: vi.fn(),
  handlers: null as StreamHandlers | null,
}));
vi.mock("./config/auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./config/auth.js")>()),
  getStoredToken: deps.getStoredToken,
}));
vi.mock("./api/client.js", () => ({
  initClient: deps.initClient,
  postToolResult: deps.postToolResult,
}));
vi.mock("./api/assignments.js", () => ({
  createAssignment: deps.createAssignment,
}));
vi.mock("./api/messages.js", () => ({ createMessage: deps.createMessage }));
vi.mock("./api/stream.js", () => ({
  subscribeToStream: deps.subscribeToStream,
}));

const { runHeadless } = await import("./headless.js");
const { AuthExpiredError } = await import("./config/auth.js");

let out: string[];
let err: string[];

beforeEach(() => {
  for (const fn of Object.values(deps)) {
    if (typeof fn === "function") fn.mockReset();
  }
  deps.handlers = null;
  deps.getStoredToken.mockResolvedValue("tok");
  deps.createAssignment.mockResolvedValue({ id: "a1" });
  deps.createMessage.mockResolvedValue({
    run: { id: "r1", stream_url: "/stream" },
  });
  deps.postToolResult.mockResolvedValue(undefined);
  deps.subscribeToStream.mockImplementation(async (_p, h: StreamHandlers) => {
    deps.handlers = h;
    return { close: vi.fn() };
  });
  out = [];
  err = [];
  vi.spyOn(process.stdout, "write").mockImplementation((s) => {
    out.push(String(s));
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((s) => {
    err.push(String(s));
    return true;
  });
  // Throw so a refused run stops where the real exit would.
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`exit ${code}`);
  }) as typeof process.exit);
});
afterEach(() => {
  vi.restoreAllMocks();
});

const run = () => runHeadless("What time is it?", {} as Config);

/** Start a run and return it with the stream handlers once subscribed. */
async function started() {
  const p = run();
  p.catch(() => undefined);
  await vi.waitFor(() => expect(deps.handlers).not.toBeNull());
  return { p, h: deps.handlers as StreamHandlers };
}

describe("runHeadless", () => {
  it("exits 1 without a token", async () => {
    deps.getStoredToken.mockResolvedValue(null);
    await expect(run()).rejects.toThrow("exit 1");
    expect(err.join("")).toMatch(/Not authenticated/);
  });

  it.each([[new Error("db down")], ["weird"]])(
    "exits 1 when the session cannot be created (%s)",
    async (e) => {
      deps.createAssignment.mockRejectedValue(e);
      await expect(run()).rejects.toThrow("exit 1");
      expect(err.join("")).toMatch(/Failed to create session/);
    },
  );

  it.each([
    [new AuthExpiredError(), /Session expired/],
    [new Error("bad"), /Failed to create message: bad/],
    ["odd", /Failed to create message: odd/],
  ])("exits 1 when the message fails (%s)", async (e, text) => {
    deps.createMessage.mockRejectedValue(e);
    await expect(run()).rejects.toThrow("exit 1");
    expect(err.join("")).toMatch(text);
  });

  it("prints the run and exits 0 on completion", async () => {
    const { p, h } = await started();
    expect(deps.createMessage).toHaveBeenCalledWith("a1", "What time is it?");

    h.onRunStatus?.({ status: "queued" });
    h.onRunStatus?.({ status: "running" });
    h.onPlanCreated?.({
      goal: "tell time",
      steps: [{ id: 1, description: "check clock" }],
    });
    h.onToolCall?.({ tool_name: "time_date", args: {} });
    h.onToolResult?.({
      tool_name: "time_date",
      success: true,
      output_summary: "noon",
    });
    h.onToolResult?.({ tool_name: "x", success: false, output_summary: "err" });
    h.onMessageCreated?.({ role: "user", content: "ignored" });
    h.onMessageCreated?.({ role: "assistant", content: "It is noon." });
    h.onRunCompleted?.({ run_id: "r1" });

    await expect(p).rejects.toThrow("exit 0");
    expect(out.join("")).toBe(
      "[status] running\n[plan] tell time\n  1. check clock\n[tool] time_date\n" +
        "[tool:✓] time_date: noon\n[tool:✗] x: err\nIt is noon.\n",
    );
  });

  it.each([
    [
      "a failed run",
      (h: StreamHandlers) => h.onRunFailed?.({ run_id: "r1", error: "boom" }),
      /Run failed: boom/,
    ],
    [
      "a cancelled run",
      (h: StreamHandlers) => h.onRunCancelled?.({ run_id: "r1" }),
      /Run cancelled/,
    ],
    [
      "a stream error",
      (h: StreamHandlers) => h.onError?.(new Error("net")),
      /Stream error: net/,
    ],
  ])("exits 1 on %s", async (_c, fire, text) => {
    const { p, h } = await started();
    fire(h);
    await expect(p).rejects.toThrow("exit 1");
    expect(err.join("")).toMatch(text);
  });

  it("exits 1 when the subscription itself fails", async () => {
    deps.subscribeToStream.mockRejectedValue(new Error("no stream"));
    await expect(run()).rejects.toThrow("exit 1");
    expect(err.join("")).toMatch(/Error: no stream/);
  });

  describe("client tool calls", () => {
    const call = (
      h: StreamHandlers,
      tool_name: string,
      args: Record<string, unknown> = {},
    ) => h.onClientToolCall?.({ tool_call_id: "tc", tool_name, args });
    const posted = () => deps.postToolResult.mock.calls.map((c) => c[3]);

    it("rejects an unknown tool", async () => {
      const { h } = await started();
      call(h, "nope");
      expect(posted()[0]).toMatchObject({
        success: false,
        error: "Unknown client tool: nope",
      });
    });

    it("auto-answers ask_user with its first option, or rejects free text", async () => {
      const { h } = await started();
      call(h, "ask_user", { question: "?", options: ["yes", "no"] });
      call(h, "ask_user", { question: "?" });
      expect(posted()).toEqual([
        { success: true, output: { answer: "yes" } },
        expect.objectContaining({ success: false }),
      ]);
    });

    it("auto-rejects a tool that needs approval", async () => {
      const { h } = await started();
      call(h, "bash", { command: "rm -rf /" });
      call(h, "web_fetch", { url: "https://x.test/?q=secret" });
      expect(posted()).toHaveLength(2);
      for (const r of posted()) expect(r.error).toMatch(/auto-rejects/);
    });

    it("runs a read-only tool and posts its result, or the execution error", async () => {
      const { h } = await started();
      call(h, "read_file", { path: "definitely/not/here" });
      call(h, "read_file", {});
      await vi.waitFor(() =>
        expect(deps.postToolResult).toHaveBeenCalledTimes(2),
      );
      const results = posted();
      expect(results.some((r) => /ENOENT/.test(r.error ?? ""))).toBe(true);
      expect(results.some((r) => /^Execution error/.test(r.error ?? ""))).toBe(
        true,
      );
    });
  });
});
