import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * grep_files (ripgrep first, grep when rg is missing, exit 1 meaning "no
 * matches") and process_list (ps output parsed and filtered), with
 * child_process.execFile replaced.
 */

type Reply = { stdout?: string; error?: { code: string | number } };
const exec = vi.hoisted(() => ({
  replies: {} as Record<string, Reply>,
  calls: [] as Array<{ cmd: string; args: string[] }>,
}));

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return {
    ...actual,
    execFile: (
      cmd: string,
      args: string[],
      _opts: unknown,
      cb: (err: unknown, out?: { stdout: string; stderr: string }) => void,
    ) => {
      exec.calls.push({ cmd, args });
      const reply = exec.replies[cmd] ?? { stdout: "" };
      if (reply.error) cb(Object.assign(new Error("exec"), reply.error));
      else cb(null, { stdout: reply.stdout ?? "", stderr: "" });
    },
  };
});

// HOME for the credential filter: ~/.config/agent-cli must never show up in results.
const home = vi.hoisted(() => ({ dir: process.cwd() }));
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  const homedir = () => home.dir;
  return { ...actual, homedir, default: { ...actual, homedir } };
});

const { GrepFilesTool } = await import("./grepExecutor.js");
const { ProcessListTool } = await import("./processExecutor.js");

beforeEach(() => {
  exec.replies = {};
  exec.calls = [];
});

describe("grep_files", () => {
  it("parses ripgrep matches and skips context and separators", async () => {
    exec.replies.rg = {
      stdout: [
        "src/a.ts:12:const x = 1;",
        "--",
        "src/a.ts-13-context line",
        "src/b.ts:notanumber:x",
        "",
        "src/c.ts:3:a:b",
      ].join("\n"),
    };
    const r = await GrepFilesTool.execute({
      pattern: "x",
      path: "src",
      case_insensitive: true,
      include_glob: "*.ts",
      context_lines: 1,
    });
    expect(r.output.matches).toEqual([
      { file: "src/a.ts", line: 12, content: "const x = 1;" },
      { file: "src/c.ts", line: 3, content: "a:b" },
    ]);
    expect(exec.calls[0].args).toEqual([
      "--line-number",
      "--no-heading",
      "--color=never",
      "--ignore-case",
      "--glob",
      "*.ts",
      "--context",
      "1",
      "-m",
      "200",
      "--",
      "x",
      "src",
    ]);
  });

  it("treats rg exit 1 as no matches", async () => {
    exec.replies.rg = { error: { code: 1 } };
    const r = await GrepFilesTool.execute({ pattern: "x" });
    expect(r).toMatchObject({ success: true, output: { count: 0, path: "." } });
  });

  it("rethrows any other rg failure", async () => {
    exec.replies.rg = { error: { code: 2 } };
    await expect(GrepFilesTool.execute({ pattern: "(" })).rejects.toThrow();
  });

  it("falls back to grep when rg is not installed, and truncates", async () => {
    exec.replies.rg = { error: { code: "ENOENT" } };
    exec.replies.grep = { stdout: "f:1:a\nf:2:b\nf:3:c\n" };
    const r = await GrepFilesTool.execute({
      pattern: "x",
      case_insensitive: true,
      include_glob: "*.md",
      context_lines: 2,
      max_results: 2,
    });
    expect(r.output).toMatchObject({ count: 2, truncated: true });
    expect(exec.calls[1].args).toEqual([
      "-rn",
      "-i",
      "--include",
      "*.md",
      "-C2",
      "--color=never",
      "-m",
      "2",
      "--",
      "x",
      ".",
    ]);
  });

  it("refuses a path outside the working directory without running anything", async () => {
    for (const path of ["..", "/etc"]) {
      const r = await GrepFilesTool.execute({ pattern: "x", path });
      expect(r).toMatchObject({
        success: false,
        output: { path, matches: [], count: 0 },
      });
      expect(r.error).toMatch(/outside the working directory/);
    }
    expect(exec.calls).toHaveLength(0);
  });

  it("drops matches inside agent-cli's config directory", async () => {
    exec.replies.rg = {
      stdout: [
        ".config/agent-cli/tokens.json:1:refresh_token",
        ".config/agent-cli-notes.md:1:refresh_token",
        "src/a.ts:2:refresh_token",
      ].join("\n"),
    };
    const r = await GrepFilesTool.execute({ pattern: "refresh_token" });
    expect(
      (r.output.matches as Array<{ file: string }>).map((m) => m.file),
    ).toEqual([".config/agent-cli-notes.md", "src/a.ts"]);
  });

  it("treats grep exit 1 as no matches, and rethrows other grep failures", async () => {
    exec.replies.rg = { error: { code: "ENOENT" } };
    exec.replies.grep = { error: { code: 1 } };
    expect((await GrepFilesTool.execute({ pattern: "x" })).output.count).toBe(
      0,
    );
    exec.replies.grep = { error: { code: 2 } };
    await expect(GrepFilesTool.execute({ pattern: "x" })).rejects.toThrow();
  });
});

describe("process_list", () => {
  const PS = [
    "  101  1.5  0.3 node node server.js --port 3000",
    "  202  0.0  0.1 zsh -zsh",
    "  bad  x y z",
    "  303 short",
    "",
  ].join("\n");

  it("parses ps output", async () => {
    exec.replies.ps = { stdout: PS };
    const r = await ProcessListTool.execute({});
    expect(r.output.processes).toEqual([
      {
        pid: 101,
        cpu: 1.5,
        mem: 0.3,
        name: "node",
        command: "node node server.js --port 3000",
      },
      { pid: 202, cpu: 0, mem: 0.1, name: "zsh", command: "zsh -zsh" },
    ]);
    expect(r.output.filter).toBeNull();
  });

  it("filters by name or command, case-insensitively", async () => {
    exec.replies.ps = { stdout: PS };
    expect(
      (await ProcessListTool.execute({ filter: "ZSH" })).output.count,
    ).toBe(1);
    expect(
      (await ProcessListTool.execute({ filter: "PORT 3000" })).output.count,
    ).toBe(1);
  });

  it("reports a ps failure", async () => {
    exec.replies.ps = { error: { code: "ENOENT" } };
    const r = await ProcessListTool.execute({});
    expect(r).toMatchObject({ success: false, output: { count: 0 } });
  });
});
