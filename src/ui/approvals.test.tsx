import React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { render } from "ink-testing-library";
import { BashApprovalView } from "./components/BashApprovalView.js";
import { FileEditApprovalView } from "./components/FileEditApprovalView.js";
import { WriteFileApprovalView } from "./components/WriteFileApprovalView.js";
import { FileDeleteApprovalView } from "./components/FileDeleteApprovalView.js";
import { FileMoveApprovalView } from "./components/FileMoveApprovalView.js";
import { WebFetchApprovalView } from "./components/WebFetchApprovalView.js";

/**
 * Every approval view: y approves, n or Esc rejects, silence auto-rejects when
 * the countdown runs out, and a decision is final (later keys are ignored).
 */

const tick = () => new Promise((r) => setTimeout(r, 20));
const ESC = "\u001B";

type Handlers = { onApprove: () => void; onReject: (r: string) => void };
const VIEWS: Array<{
  name: string;
  view: (h: Handlers & { timeoutSeconds?: number }) => React.ReactElement;
  shows: string[];
  rejected: string;
  timedOut: string;
}> = [
  {
    name: "bash",
    view: (h) => <BashApprovalView command="ls -la" cwd="/tmp" {...h} />,
    shows: ["$ ls -la", "cwd: /tmp"],
    rejected: "User rejected command execution",
    timedOut: "Approval timed out — command not executed",
  },
  {
    name: "file edit",
    view: (h) => (
      <FileEditApprovalView
        path="a.ts"
        oldString="old"
        newString="new"
        {...h}
      />
    ),
    shows: ["a.ts", "- old", "+ new"],
    rejected: "User rejected file edit",
    timedOut: "Approval timed out — edit not applied",
  },
  {
    name: "write file",
    view: (h) => (
      <WriteFileApprovalView
        path="/nonexistent/x.txt"
        content="hello"
        createDirs
        {...h}
      />
    ),
    shows: ["x.txt", "hello", "(create dirs)"],
    rejected: "User rejected file write",
    timedOut: "Approval timed out — file not written",
  },
  {
    name: "file delete",
    view: (h) => <FileDeleteApprovalView path="old.log" recursive {...h} />,
    shows: ["old.log"],
    rejected: "User rejected file deletion",
    timedOut: "Approval timed out — file not deleted",
  },
  {
    name: "file move",
    view: (h) => (
      <FileMoveApprovalView source="a.txt" destination="b.txt" {...h} />
    ),
    shows: ["a.txt", "b.txt"],
    rejected: "User rejected file move",
    timedOut: "Approval timed out — file not moved",
  },
  {
    name: "web fetch",
    view: (h) => (
      <WebFetchApprovalView
        url="https://x.test/page?q=1"
        maxChars={500}
        {...h}
      />
    ),
    shows: ["host: x.test", "https://x.test/page?q=1", "max chars: 500"],
    rejected: "User rejected web fetch",
    timedOut: "Approval timed out — URL not fetched",
  },
];

afterEach(() => {
  vi.useRealTimers();
});

function mount(v: (typeof VIEWS)[number], timeoutSeconds?: number) {
  const onApprove = vi.fn();
  const onReject = vi.fn();
  const r = render(v.view({ onApprove, onReject, timeoutSeconds }));
  return { ...r, onApprove, onReject };
}

describe.each(VIEWS)("$name approval", (v) => {
  it("shows what it is asking about", async () => {
    const { lastFrame, unmount } = mount(v);
    await tick();
    for (const s of v.shows) expect(lastFrame()).toContain(s);
    unmount();
  });

  it("approves on y, then ignores further keys", async () => {
    const { stdin, onApprove, onReject, unmount } = mount(v);
    await tick();
    stdin.write("y");
    await tick();
    stdin.write("n");
    await tick();
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onReject).not.toHaveBeenCalled();
    unmount();
  });

  it.each([
    ["N", "N"],
    ["Esc", ESC],
  ])("rejects on %s", async (_k, key) => {
    const { stdin, onApprove, onReject, unmount } = mount(v);
    await tick();
    stdin.write(key);
    await tick();
    expect(onReject).toHaveBeenCalledWith(v.rejected);
    expect(onApprove).not.toHaveBeenCalled();
    unmount();
  });

  it("auto-rejects when the countdown runs out", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { onReject, lastFrame, unmount } = mount(v, 2);
    await tick();
    expect(lastFrame()).toContain("2s");
    vi.advanceTimersByTime(2000);
    await tick();
    expect(onReject).toHaveBeenCalledWith(v.timedOut);
    unmount();
  });
});

describe("web fetch details", () => {
  it("shows the URL as given, without a host when it does not parse", async () => {
    const { lastFrame, unmount } = render(
      <WebFetchApprovalView
        url="not a url"
        onApprove={vi.fn()}
        onReject={vi.fn()}
      />,
    );
    await tick();
    expect(lastFrame()).toContain("url: not a url");
    expect(lastFrame()).not.toContain("host:");
    expect(lastFrame()).not.toContain("max chars");
    unmount();
  });
});

describe("previews", () => {
  it("truncates a long edit on both sides", async () => {
    const many = Array.from({ length: 15 }, (_, i) => `line${i}`).join("\n");
    const { lastFrame, unmount } = render(
      <FileEditApprovalView
        path="a"
        oldString={many}
        newString={many}
        onApprove={vi.fn()}
        onReject={vi.fn()}
      />,
    );
    await tick();
    expect(lastFrame()?.match(/\(3 more lines\)/g)).toHaveLength(2);
    unmount();
  });

  it("says when a write replaces an existing file, and truncates the preview", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-cli-ui-"));
    const file = path.join(dir, "f.txt");
    fs.writeFileSync(file, "a\nb\nc");
    const content = Array.from({ length: 14 }, (_, i) => `n${i}`).join("\n");
    const { lastFrame, unmount } = render(
      <WriteFileApprovalView
        path={file}
        content={content}
        onApprove={vi.fn()}
        onReject={vi.fn()}
      />,
    );
    await vi.waitFor(() =>
      expect(lastFrame()).toContain(
        "replaces existing file — 3 lines → 14 lines",
      ),
    );
    expect(lastFrame()).toContain("(2 more lines)");
    unmount();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("marks a write to a new file", async () => {
    const { lastFrame, unmount } = render(
      <WriteFileApprovalView
        path="/nonexistent/new.txt"
        content="x"
        onApprove={vi.fn()}
        onReject={vi.fn()}
      />,
    );
    await vi.waitFor(() => expect(lastFrame()).toContain("(new file)"));
    unmount();
  });
});
