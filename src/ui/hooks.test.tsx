import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render } from "ink-testing-library";
import type { StreamHandlers } from "../api/stream.js";
import type { UseStreamResult } from "./hooks/useStream.js";
import type { UseAssignmentResult } from "./hooks/useAssignment.js";

/**
 * useAssignment (session creation and its error) and useStream (events
 * accumulated per turn, client tool calls, run stats, stop, clear, and
 * subscription failures), each rendered in a minimal Ink harness.
 */

const deps = vi.hoisted(() => ({
  createAssignment: vi.fn(),
  subscribeToStream: vi.fn(),
  handlers: [] as StreamHandlers[],
  close: vi.fn(),
}));
vi.mock("../api/assignments.js", () => ({
  createAssignment: deps.createAssignment,
}));
vi.mock("../api/stream.js", () => ({
  subscribeToStream: deps.subscribeToStream,
}));

const { useAssignment } = await import("./hooks/useAssignment.js");
const { useStream } = await import("./hooks/useStream.js");

function harness<T>(useHook: () => T) {
  const box = { current: null as T | null };
  function Probe() {
    box.current = useHook();
    return null;
  }
  const r = render(<Probe />);
  return { get: () => box.current as T, unmount: r.unmount };
}

beforeEach(() => {
  deps.createAssignment.mockReset();
  deps.close.mockReset();
  deps.handlers = [];
  deps.subscribeToStream.mockReset().mockImplementation(async (_p, h) => {
    deps.handlers.push(h);
    return { close: deps.close };
  });
});

describe("useAssignment", () => {
  it("creates a session", async () => {
    deps.createAssignment.mockResolvedValue({ id: "a1" });
    const h = harness<UseAssignmentResult>(useAssignment);
    await h.get().newSession();
    await vi.waitFor(() => expect(h.get().assignment?.id).toBe("a1"));
    expect(h.get().isLoading).toBe(false);
    expect(deps.createAssignment.mock.calls[0][0]).toMatch(/^CLI /);
    h.unmount();
  });

  it.each([[new Error("down")], ["weird"]])(
    "reports a failure (%s)",
    async (e) => {
      deps.createAssignment.mockRejectedValue(e);
      const h = harness<UseAssignmentResult>(useAssignment);
      await h.get().newSession();
      await vi.waitFor(() =>
        expect(h.get().error).toBe(e instanceof Error ? "down" : "weird"),
      );
      h.unmount();
    },
  );
});

describe("useStream", () => {
  async function streaming(userText?: string) {
    const h = harness<UseStreamResult>(useStream);
    h.get().startStream("/s", "a1", "r1", userText);
    await vi.waitFor(() => expect(deps.handlers).toHaveLength(1));
    return h;
  }

  it("accumulates events for the turn and finishes on done", async () => {
    const h = await streaming("hello");
    const s = deps.handlers[0];
    s.onRunStatus?.({ status: "running" });
    s.onPlanCreated?.({ goal: "g", steps: [] });
    s.onStepReasoning?.({ step_index: 0, summary: "think" });
    s.onToolCall?.({ tool_name: "t", args: {} });
    s.onToolResult?.({ tool_name: "t", success: true, output_summary: "ok" });
    s.onMessageCreated?.({ role: "assistant", content: "hi" });
    s.onRunCompleted?.({ run_id: "r1", tokens_used: 100, cost_usd: 0.5 });
    s.onDone?.();

    await vi.waitFor(() => expect(h.get().isStreaming).toBe(false));
    expect(h.get().streamEvents.map((e) => e.kind)).toEqual([
      "message.created",
      "run.status",
      "plan.created",
      "step.reasoning",
      "tool.call",
      "tool.result",
      "message.created",
      "run.completed",
    ]);
    expect(h.get().lastRunStats).toEqual({ tokensUsed: 100, costUsd: 0.5 });
    expect(h.get().activeRunId).toBeNull();
    h.unmount();
  });

  it("archives the previous turn when a new one starts, and clears both", async () => {
    const h = await streaming("first");
    deps.handlers[0].onRunFailed?.({ run_id: "r1", error: "x" });
    deps.handlers[0].onRunCompleted?.({ run_id: "r1" });
    await vi.waitFor(() => expect(h.get().streamEvents).toHaveLength(3));
    expect(h.get().lastRunStats).toBeNull();

    h.get().startStream("/s2", "a1", "r2");
    await vi.waitFor(() => expect(h.get().turns).toHaveLength(1));
    expect(deps.close).toHaveBeenCalled();
    expect(h.get().streamEvents).toEqual([]);

    h.get().clearEvents();
    await vi.waitFor(() => expect(h.get().turns).toHaveLength(0));
    h.unmount();
  });

  it("surfaces a client tool call until it is cleared", async () => {
    const h = await streaming();
    deps.handlers[0].onClientToolCall?.({
      tool_call_id: "tc",
      tool_name: "bash",
      args: { command: "ls" },
    });
    await vi.waitFor(() =>
      expect(h.get().pendingClientTool).toEqual({
        assignmentId: "a1",
        runId: "r1",
        toolCallId: "tc",
        toolName: "bash",
        args: { command: "ls" },
      }),
    );
    h.get().clearPendingClientTool();
    await vi.waitFor(() => expect(h.get().pendingClientTool).toBeNull());
    h.unmount();
  });

  it("records stream errors, cancellation and stop", async () => {
    const h = await streaming();
    deps.handlers[0].onError?.(new Error("net"));
    deps.handlers[0].onRunCancelled?.({ run_id: "r1" });
    await vi.waitFor(() => expect(h.get().streamError).toBe("net"));
    h.get().stopStream();
    await vi.waitFor(() => expect(h.get().isStreaming).toBe(false));
    expect(deps.close).toHaveBeenCalled();
    h.unmount();
  });

  it.each([[new Error("refused")], ["odd"]])(
    "reports a failed subscription (%s)",
    async (e) => {
      deps.subscribeToStream.mockRejectedValue(e);
      const h = harness<UseStreamResult>(useStream);
      h.get().startStream("/s", "a1", "r1");
      await vi.waitFor(() =>
        expect(h.get().streamError).toBe(
          e instanceof Error ? "refused" : "odd",
        ),
      );
      expect(h.get().isStreaming).toBe(false);
      h.unmount();
    },
  );
});
