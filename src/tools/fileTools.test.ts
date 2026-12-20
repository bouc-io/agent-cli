import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * The file tools against a real temp directory: read, write (with and without
 * parent creation), glob, list, exact-unique edit, delete, and move (including
 * the copy+unlink fallback across filesystems). Each reports failures as a
 * result rather than throwing.
 */

const fsFault = vi.hoisted(() => ({ renameCode: "" }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rename: async (a: string, b: string) => {
      if (fsFault.renameCode) {
        throw Object.assign(new Error(fsFault.renameCode), {
          code: fsFault.renameCode,
        });
      }
      return actual.rename(a, b);
    },
  };
});

const { ReadFileTool, WriteFileTool, GlobFilesTool, ListDirTool } =
  await import("./fileSystemExecutors.js");
const { FileEditTool } = await import("./fileEditExecutor.js");
const { FileDeleteTool, FileMoveTool } =
  await import("./fileManagementExecutors.js");

let dir: string;
const p = (...parts: string[]) => path.join(dir, ...parts);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-cli-tools-"));
  fsFault.renameCode = "";
  // The read-only tools only read inside the working directory: make it the temp dir.
  vi.spyOn(process, "cwd").mockReturnValue(dir);
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("read_file", () => {
  it("returns the content and size", async () => {
    fs.writeFileSync(p("a.txt"), "hello");
    const r = await ReadFileTool.execute({ path: p("a.txt") });
    expect(r).toEqual({
      success: true,
      output: {
        path: p("a.txt"),
        content: "hello",
        size_bytes: 5,
        encoding: "utf8",
      },
    });
  });

  it("reports a missing file", async () => {
    const r = await ReadFileTool.execute({
      path: p("nope"),
      encoding: "latin1",
    });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/ENOENT/);
    expect(r.output.encoding).toBe("latin1");
  });

  it("refuses a file outside the working directory, also through a link", async () => {
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "agent-cli-out-"));
    try {
      fs.writeFileSync(path.join(elsewhere, "secret"), "s");
      fs.symlinkSync(path.join(elsewhere, "secret"), p("link"));
      for (const target of [path.join(elsewhere, "secret"), "../x", "link"]) {
        const r = await ReadFileTool.execute({ path: target });
        expect(r.success).toBe(false);
        expect(r.error).toMatch(/outside the working directory/);
        expect(r.output.content).toBe("");
      }
    } finally {
      fs.rmSync(elsewhere, { recursive: true, force: true });
    }
  });
});

describe("write_file", () => {
  it("writes, creating parent directories on request", async () => {
    const r = await WriteFileTool.execute({
      path: p("x", "y", "f.txt"),
      content: "abc",
      create_dirs: true,
    });
    expect(r.output).toEqual({ path: p("x", "y", "f.txt"), bytes_written: 3 });
    expect(fs.readFileSync(p("x", "y", "f.txt"), "utf8")).toBe("abc");
  });

  it("fails without the parent directory", async () => {
    const r = await WriteFileTool.execute({
      path: p("no", "f.txt"),
      content: "",
    });
    expect(r.success).toBe(false);
    expect(r.output.bytes_written).toBe(0);
  });
});

describe("glob_files", () => {
  it("matches dotfiles too, relative to cwd", async () => {
    fs.writeFileSync(p("a.ts"), "");
    fs.writeFileSync(p(".b.ts"), "");
    fs.writeFileSync(p("c.md"), "");
    const r = await GlobFilesTool.execute({ pattern: "*.ts", cwd: dir });
    expect((r.output.matches as string[]).sort()).toEqual([".b.ts", "a.ts"]);
    expect(r.output.count).toBe(2);
  });

  it("defaults to the process cwd, and reports a bad pattern", async () => {
    const ok = await GlobFilesTool.execute({ pattern: "package.json" });
    expect(ok.output.cwd).toBe(process.cwd());
    // fast-glob refuses a non-string pattern; the tool turns that into a result.
    const bad = await GlobFilesTool.execute({
      pattern: 42 as unknown as string,
      cwd: dir,
    });
    expect(bad.success).toBe(false);
    expect(bad.output.matches).toEqual([]);
  });

  it("refuses patterns and a cwd that reach outside, and skips linked directories", async () => {
    for (const input of [
      { pattern: "../*" },
      { pattern: "/etc/*" },
      { pattern: "*", cwd: ".." },
    ]) {
      const r = await GlobFilesTool.execute(input);
      expect(r.success).toBe(false);
      expect(r.error).toMatch(/outside the working directory/);
    }
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "agent-cli-out-"));
    try {
      fs.writeFileSync(path.join(elsewhere, "secret.ts"), "");
      fs.symlinkSync(elsewhere, p("linked"));
      fs.writeFileSync(p("mine.ts"), "");
      const r = await GlobFilesTool.execute({ pattern: "**/*.ts" });
      expect(r.output.matches).toEqual(["mine.ts"]);
    } finally {
      fs.rmSync(elsewhere, { recursive: true, force: true });
    }
  });
});

describe("list_dir", () => {
  it("lists files and directories, hiding dotfiles unless asked", async () => {
    fs.writeFileSync(p("f.txt"), "1234");
    fs.writeFileSync(p(".hidden"), "");
    fs.mkdirSync(p("sub"));

    const r = await ListDirTool.execute({ path: dir });
    const byName = Object.fromEntries(
      (
        r.output.entries as Array<{
          name: string;
          type: string;
          size_bytes: number;
        }>
      ).map((e) => [e.name, e]),
    );
    expect(Object.keys(byName).sort()).toEqual(["f.txt", "sub"]);
    expect(byName["f.txt"]).toMatchObject({ type: "file", size_bytes: 4 });
    expect(byName.sub).toMatchObject({ type: "directory", size_bytes: 0 });

    const all = await ListDirTool.execute({ path: dir, show_hidden: true });
    expect(all.output.count).toBe(3);
  });

  it("reports a missing directory", async () => {
    const r = await ListDirTool.execute({ path: p("nope") });
    expect(r.success).toBe(false);
    expect(r.output.entries).toEqual([]);
  });

  it("refuses a directory outside the working directory", async () => {
    const r = await ListDirTool.execute({ path: os.tmpdir() });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/outside the working directory/);
    expect(r.output.entries).toEqual([]);
  });
});

describe("file_edit", () => {
  beforeEach(() => {
    fs.writeFileSync(p("e.txt"), "alpha beta alpha gamma");
  });

  it("replaces a unique match", async () => {
    const r = await FileEditTool.execute({
      path: p("e.txt"),
      old_string: "beta",
      new_string: "BETA",
    });
    expect(r.success).toBe(true);
    expect(fs.readFileSync(p("e.txt"), "utf8")).toBe("alpha BETA alpha gamma");
  });

  it.each([
    ["no match", "delta", /not found/],
    ["two matches", "alpha", /matches 2 locations/],
  ])("refuses %s and leaves the file alone", async (_c, old_string, error) => {
    const r = await FileEditTool.execute({
      path: p("e.txt"),
      old_string,
      new_string: "x",
    });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(error);
    expect(fs.readFileSync(p("e.txt"), "utf8")).toBe("alpha beta alpha gamma");
  });

  it("reports a missing file", async () => {
    const r = await FileEditTool.execute({
      path: p("nope"),
      old_string: "a",
      new_string: "b",
    });
    expect(r.error).toMatch(/ENOENT/);
  });
});

describe("file_delete", () => {
  it("deletes a file", async () => {
    fs.writeFileSync(p("d.txt"), "");
    const r = await FileDeleteTool.execute({ path: p("d.txt") });
    expect(r.output.type).toBe("file");
    expect(fs.existsSync(p("d.txt"))).toBe(false);
  });

  it("deletes a directory only when recursive", async () => {
    fs.mkdirSync(p("dir"));
    fs.writeFileSync(p("dir", "f"), "");
    expect((await FileDeleteTool.execute({ path: p("dir") })).success).toBe(
      false,
    );
    const r = await FileDeleteTool.execute({ path: p("dir"), recursive: true });
    expect(r.output.type).toBe("directory");
    expect(fs.existsSync(p("dir"))).toBe(false);
  });
});

describe("file_move", () => {
  it("renames", async () => {
    fs.writeFileSync(p("a"), "x");
    const r = await FileMoveTool.execute({
      source: p("a"),
      destination: p("b"),
    });
    expect(r.success).toBe(true);
    expect(fs.readFileSync(p("b"), "utf8")).toBe("x");
  });

  it("copies then unlinks across filesystems (EXDEV)", async () => {
    fs.writeFileSync(p("a"), "x");
    fsFault.renameCode = "EXDEV";
    const r = await FileMoveTool.execute({
      source: p("a"),
      destination: p("b"),
    });
    expect(r.success).toBe(true);
    expect(fs.existsSync(p("a"))).toBe(false);
    expect(fs.readFileSync(p("b"), "utf8")).toBe("x");
  });

  it("reports a failed copy fallback", async () => {
    fsFault.renameCode = "EXDEV";
    const r = await FileMoveTool.execute({
      source: p("nope"),
      destination: p("b"),
    });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/ENOENT/);
  });

  it("reports any other rename failure", async () => {
    const r = await FileMoveTool.execute({
      source: p("nope"),
      destination: p("b"),
    });
    expect(r.success).toBe(false);
  });
});
