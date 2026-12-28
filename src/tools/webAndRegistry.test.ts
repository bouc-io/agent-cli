import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { WebFetchTool } from "./webFetchExecutor.js";
import { AskUserTool } from "./askUserTool.js";
import { getClientTool, isClientTool, listClientTools } from "./registry.js";

/**
 * web_fetch (HTML stripped to text, truncation, HTTP and network failures),
 * ask_user outside the interactive UI, and the tool registry with its alias.
 */

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("web_fetch", () => {
  it("strips HTML, scripts and styles, and decodes entities", async () => {
    fetchMock.mockResolvedValue(
      new Response(
        "<html><style>p{}</style><script>x()</script><p>A &amp; B &lt;c&gt; &quot;d&quot; &#39;e&#39;&nbsp;f</p>\n\n\n\n<p>g</p></html>",
        { headers: { "content-type": "text/html; charset=utf-8" } },
      ),
    );
    const r = await WebFetchTool.execute({ url: "https://x.test" });
    expect(r.output.content).toBe(`A & B <c> "d" 'e' f \n\n g`);
    expect(r.output.truncated).toBe(false);
    expect(fetchMock.mock.calls[0][1].headers["User-Agent"]).toMatch(
      /agent-cli/,
    );
  });

  it("keeps plain text as is, and truncates to max_chars", async () => {
    fetchMock.mockResolvedValue(
      new Response("<b>raw</b> text", {
        headers: { "content-type": "text/plain" },
      }),
    );
    const r = await WebFetchTool.execute({
      url: "https://x.test",
      max_chars: 6,
    });
    expect(r.output).toMatchObject({
      content: "<b>raw",
      truncated: true,
      chars: 6,
    });
  });

  it("works without a content type", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      headers: new Headers(),
      text: async () => "body",
    });
    const r = await WebFetchTool.execute({ url: "https://x.test" });
    expect(r.output).toMatchObject({ content: "body", content_type: "" });
  });

  it("reports an HTTP error and a network error", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response("", { status: 404, statusText: "Not Found" }),
    );
    expect(await WebFetchTool.execute({ url: "https://x.test" })).toMatchObject(
      {
        success: false,
        error: "HTTP 404 Not Found",
      },
    );
    fetchMock.mockRejectedValueOnce(new Error("ENOTFOUND"));
    expect((await WebFetchTool.execute({ url: "https://x.test" })).error).toBe(
      "ENOTFOUND",
    );
    fetchMock.mockRejectedValueOnce("odd");
    expect((await WebFetchTool.execute({ url: "https://x.test" })).error).toBe(
      "odd",
    );
  });

  it("requires a URL", () => {
    expect(WebFetchTool.inputSchema.safeParse({ url: "nope" }).success).toBe(
      false,
    );
  });
});

describe("ask_user", () => {
  it("cannot run outside the interactive UI", async () => {
    const r = await AskUserTool.execute({ question: "?" });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/interactive UI/);
  });
});

describe("registry", () => {
  it("knows every tool, plus the str_replace_file alias", () => {
    expect(isClientTool("bash")).toBe(true);
    expect(isClientTool("nope")).toBe(false);
    expect(getClientTool("str_replace_file")?.name).toBe("str_replace_file");
    expect(getClientTool("str_replace_file")?.execute).toBe(
      getClientTool("file_edit")?.execute,
    );
  });

  it("lists each tool once, aliases folded into their canonical tool", () => {
    const names = listClientTools().map((t) => t.name);
    expect(names).not.toContain("str_replace_file");
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual(
      expect.arrayContaining([
        "bash",
        "read_file",
        "write_file",
        "glob_files",
        "list_dir",
        "grep_files",
        "file_edit",
        "web_fetch",
        "file_delete",
        "file_move",
        "process_list",
        "ask_user",
      ]),
    );
  });

  it("asks before web_fetch: a URL can carry data out", () => {
    expect(getClientTool("web_fetch")).toMatchObject({
      requiresApproval: true,
      isReadOnly: false,
    });
  });

  it("marks only read-only tools as auto-executable", () => {
    for (const tool of listClientTools()) {
      expect(tool.isReadOnly).toBe(!tool.requiresApproval);
    }
  });
});
