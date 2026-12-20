import React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render } from "ink-testing-library";
import { PlanBlock } from "./components/PlanBlock.js";
import { ToolCallRow } from "./components/ToolCallRow.js";
import { StatusBar } from "./components/StatusBar.js";
import { AssistantMessage } from "./components/AssistantMessage.js";
import { MessageList } from "./components/MessageList.js";
import { StreamView } from "./components/StreamView.js";
import { BashRunningView } from "./components/BashRunningView.js";
import { Prompt } from "./components/Prompt.js";
import { AskUserView } from "./components/AskUserView.js";
import type { StreamEvent } from "./hooks/useStream.js";

/** The display components, plus the two interactive inputs (Prompt, AskUserView). */

const tick = () => new Promise((r) => setTimeout(r, 20));
const frame = (el: React.ReactElement) => {
  const r = render(el);
  const f = r.lastFrame() ?? "";
  r.unmount();
  return f;
};
const KEY = {
  up: "\u001B[A",
  down: "\u001B[B",
  enter: "\r",
  backspace: "\u007F",
  esc: "\u001B",
};

afterEach(() => {
  vi.useRealTimers();
});

describe("display components", () => {
  it("PlanBlock lists steps with their tool intent", () => {
    const f = frame(
      <PlanBlock
        goal="find the time"
        steps={[
          { id: 1, description: "look it up", tool_intent: "time_date" },
          { id: 2, description: "answer" },
        ]}
      />,
    );
    expect(f).toContain("Plan: find the time");
    expect(f).toContain("1. look it up [time_date]");
    expect(f).toContain("2. answer");
  });

  it("ToolCallRow shows a spinner, then the outcome", () => {
    expect(frame(<ToolCallRow toolName="web_search" />)).toContain(
      "web_search",
    );
    expect(
      frame(
        <ToolCallRow
          toolName="a"
          result={{ success: true, outputSummary: "ok" }}
        />,
      ),
    ).toContain("✓ a — ok");
    expect(
      frame(
        <ToolCallRow
          toolName="b"
          result={{ success: false, outputSummary: "no" }}
        />,
      ),
    ).toContain("✗ b — no");
  });

  it("StatusBar shows server, user and run stats, or a spinner while running", () => {
    const idle = frame(
      <StatusBar
        serverUrl="https://api"
        username="pi"
        isStreaming={false}
        lastRunStats={{ tokensUsed: 1500, costUsd: 0.01234 }}
      />,
    );
    expect(idle).toContain("https://api · @pi");
    expect(idle).toContain("↑ 1.5k tokens · $0.0123");
    const busy = frame(
      <StatusBar serverUrl="s" isStreaming lastRunStats={{ tokensUsed: 10 }} />,
    );
    expect(busy).toContain("running");
    expect(busy).not.toContain("tokens");
  });

  it("AssistantMessage renders markdown", () => {
    expect(frame(<AssistantMessage content="**hi**" />)).toContain("hi");
  });

  it("MessageList labels each role, or says there is nothing yet", () => {
    expect(frame(<MessageList messages={[]} />)).toContain("No messages yet.");
    const f = frame(
      <MessageList
        messages={[
          {
            id: "1",
            role: "user",
            content: "question",
            created_at: "2026-12-01T10:00:00Z",
          },
          {
            id: "2",
            role: "assistant",
            content: "answer",
            created_at: "2026-12-01T10:00:01Z",
          },
        ]}
      />,
    );
    expect(f).toContain("▸ You");
    expect(f).toContain("● Assistant");
    expect(f).toContain("answer");
  });

  it("BashRunningView keeps only the last 20 lines", () => {
    const lines = Array.from({ length: 25 }, (_, i) => `out${i}`);
    const f = frame(<BashRunningView command="make" lines={lines} />);
    expect(f).toContain("$ make");
    expect(f).toContain("(5 earlier lines hidden)");
    expect(f).toContain("out24");
    expect(f).not.toContain("out4\n");
    expect(frame(<BashRunningView command="true" lines={[]} />)).toContain(
      "Running command",
    );
  });
});

describe("StreamView", () => {
  it("renders nothing without events", () => {
    expect(frame(<StreamView events={[]} />)).toBe("");
  });

  it("orders prompt, plan, tool rows (matched to results) and answers", () => {
    const events: StreamEvent[] = [
      { kind: "message.created", role: "user", content: "what time?" },
      {
        kind: "plan.created",
        goal: "tell time",
        steps: [{ id: 1, description: "s" }],
      },
      { kind: "tool.call", tool_name: "clock", args: {} },
      { kind: "tool.call", tool_name: "clock", args: {} },
      {
        kind: "tool.result",
        tool_name: "clock",
        success: true,
        output_summary: "noon",
      },
      {
        kind: "tool.result",
        tool_name: "orphan",
        success: true,
        output_summary: "x",
      },
      { kind: "message.created", role: "system", content: "hidden" },
      { kind: "message.created", role: "assistant", content: "It is noon." },
      { kind: "run.failed", run_id: "r", error: "late failure" },
    ];
    const f = frame(<StreamView events={events} />);
    expect(f).toContain("▸ You what time?");
    expect(f).toContain("Plan: tell time");
    expect(f).toContain("✓ clock — noon");
    expect(f).toContain("It is noon.");
    expect(f).toContain("✗ Run failed: late failure");
    expect(f).not.toContain("hidden");
    expect(f).not.toContain("orphan");
  });
});

describe("Prompt", () => {
  it("submits trimmed input, edits with backspace, and cycles history", async () => {
    const onSubmit = vi.fn();
    const { stdin, lastFrame, unmount } = render(
      <Prompt onSubmit={onSubmit} />,
    );
    await tick();
    for (const k of ["a", "b", "c", KEY.backspace, KEY.enter]) {
      stdin.write(k);
      await tick();
    }
    stdin.write(KEY.enter); // empty: ignored
    await tick();
    for (const k of ["s", "e", "c", "o", "n", "d", KEY.enter, "d", "r"]) {
      stdin.write(k);
      await tick();
    }
    expect(onSubmit.mock.calls).toEqual([["ab"], ["second"]]);

    stdin.write(KEY.up);
    await tick();
    expect(lastFrame()).toContain("second");
    stdin.write(KEY.up);
    await tick();
    expect(lastFrame()).toContain("ab");
    stdin.write(KEY.down);
    await tick();
    expect(lastFrame()).toContain("second");
    stdin.write(KEY.down);
    await tick();
    expect(lastFrame()).toContain("> dr");
    stdin.write(KEY.down); // no history position: ignored
    await tick();
    unmount();
  });

  it("ignores up with no history, and all keys while disabled", async () => {
    const onSubmit = vi.fn();
    const r = render(<Prompt onSubmit={onSubmit} prefix="$ " />);
    await tick();
    r.stdin.write(KEY.up);
    await tick();
    r.stdin.write("\u0003"); // ctrl+c is left to Ink
    await tick();
    r.unmount();

    const d = render(<Prompt onSubmit={onSubmit} isDisabled />);
    await tick();
    d.stdin.write("x");
    d.stdin.write(KEY.enter);
    await tick();
    expect(d.lastFrame()).not.toContain("x");
    expect(onSubmit).not.toHaveBeenCalled();
    d.unmount();
  });
});

describe("AskUserView", () => {
  function mount(options?: string[], timeoutSeconds?: number) {
    const onAnswer = vi.fn();
    const onReject = vi.fn();
    const r = render(
      <AskUserView
        question="Pick one?"
        options={options}
        timeoutSeconds={timeoutSeconds}
        onAnswer={onAnswer}
        onReject={onReject}
      />,
    );
    return { ...r, onAnswer, onReject };
  }

  it("answers with the numbered option, ignoring out-of-range numbers", async () => {
    const { stdin, lastFrame, onAnswer, unmount } = mount(["red", "blue"]);
    await tick();
    expect(lastFrame()).toContain("[2] blue");
    stdin.write("9");
    await tick();
    stdin.write("2");
    await tick();
    stdin.write("1");
    await tick();
    expect(onAnswer.mock.calls).toEqual([["blue"]]);
    unmount();
  });

  it("takes a free-text answer, ignoring an empty one", async () => {
    const { stdin, onAnswer, unmount } = mount();
    await tick();
    for (const k of [KEY.enter, "o", "k", "x", KEY.backspace, KEY.enter]) {
      stdin.write(k);
      await tick();
    }
    expect(onAnswer.mock.calls).toEqual([["ok"]]);
    unmount();
  });

  it("is dismissed with Esc", async () => {
    const { stdin, onReject, unmount } = mount();
    await tick();
    stdin.write(KEY.esc);
    await tick();
    expect(onReject).toHaveBeenCalledWith("User dismissed question");
    unmount();
  });

  it("times out", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { onReject, unmount } = mount(["a"], 1);
    await tick();
    vi.advanceTimersByTime(1000);
    await tick();
    expect(onReject).toHaveBeenCalledWith(
      "Question timed out — no answer provided",
    );
    unmount();
  });
});
