import { describe, it, expect, vi, afterEach } from "vitest";

/** Markdown rendering for the terminal, and the stderr JSON logger. */

describe("renderMarkdown", () => {
  it("renders to ANSI text without a trailing newline", async () => {
    const { renderMarkdown } = await import("./markdown.js");
    const out = renderMarkdown("# Title\n\nsome **bold** text");
    expect(out).toContain("Title");
    expect(out).toContain("bold");
    expect(out.endsWith("\n")).toBe(false);
  });

  it("falls back to the raw text when marked fails or goes async", async () => {
    vi.resetModules();
    const result = { value: "async" as unknown };
    vi.doMock("marked", () => ({
      marked: Object.assign(
        () => {
          if (result.value === "throw") throw new Error("bad");
          return Promise.resolve("x");
        },
        { setOptions: () => undefined },
      ),
    }));
    const { renderMarkdown } = await import("./markdown.js");
    expect(renderMarkdown("raw")).toBe("raw");
    result.value = "throw";
    expect(renderMarkdown("raw2")).toBe("raw2");
    vi.doUnmock("marked");
  });
});

describe("createLogger", () => {
  const savedLevel = process.env.LOG_LEVEL;
  const savedTTY = process.stdout.isTTY;

  afterEach(() => {
    vi.restoreAllMocks();
    if (savedLevel === undefined) delete process.env.LOG_LEVEL;
    else process.env.LOG_LEVEL = savedLevel;
    process.stdout.isTTY = savedTTY;
  });

  async function load(level: string, tty: boolean) {
    process.env.LOG_LEVEL = level;
    process.stdout.isTTY = tty;
    vi.resetModules();
    const write = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    const { createLogger } = await import("./logger.js");
    return { log: createLogger("test"), write };
  }

  it("writes structured JSON lines at or above the level", async () => {
    const { log, write } = await load("info", false);
    log.debug("hidden");
    log.info("shown", { request_id: "r1" });
    log.warn("w");
    log.error("e");
    expect(write).toHaveBeenCalledTimes(3);
    const entry = JSON.parse(String(write.mock.calls[0][0]));
    expect(entry).toMatchObject({
      level: "info",
      agent: "agent-cli",
      component: "test",
      message: "shown",
      request_id: "r1",
    });
    expect(entry.timestamp).toMatch(/Z$/);
  });

  it("raises the floor to warn in an interactive terminal", async () => {
    const { log, write } = await load("debug", true);
    log.info("quiet");
    log.warn("loud");
    expect(write).toHaveBeenCalledTimes(1);
  });
});
