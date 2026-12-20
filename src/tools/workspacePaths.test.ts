import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";

/**
 * The read-only tools' path guard, against real temp directories: a working directory,
 * a sibling outside it, and a HOME whose ~/.config/agent-cli is off limits. Symlinks
 * are resolved before the check, so a link cannot lead out.
 */

const home = vi.hoisted(() => ({ dir: "" }));
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  const homedir = () => home.dir;
  return { ...actual, homedir, default: { ...actual, homedir } };
});

const { resolveInWorkspace, assertRelativeGlob, isWithin, WorkspacePathError } =
  await import("./workspacePaths.js");

let base: string;
let root: string;
let outside: string;

beforeEach(() => {
  // realpath: on macOS the temp dir is itself a symlink (/var -> /private/var).
  base = fs.realpathSync(
    fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "agent-cli-ws-")),
  );
  root = path.join(base, "work");
  outside = path.join(base, "work-other");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(root, "src", "a.ts"), "a");
  fs.writeFileSync(path.join(outside, "secret"), "s");
  home.dir = path.join(base, "home");
  vi.spyOn(process, "cwd").mockReturnValue(root);
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(base, { recursive: true, force: true });
});

const refused = async (p: string) => {
  const err = await resolveInWorkspace(p).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(WorkspacePathError);
  return (err as Error).message;
};

describe("resolveInWorkspace", () => {
  it.each([
    ["a relative path", "src/a.ts", "src/a.ts"],
    ["an absolute path inside", "ABS:src/a.ts", "src/a.ts"],
    ["the working directory itself", ".", ""],
    ["a missing file inside", "src/new/later.ts", "src/new/later.ts"],
    ["a file whose name starts with ..", "..notes", "..notes"],
  ])("accepts %s", async (_c, input, expected) => {
    const p = input.startsWith("ABS:")
      ? path.join(root, input.slice(4))
      : input;
    expect(await resolveInWorkspace(p)).toBe(path.join(root, expected));
  });

  it.each([
    ["a parent path", "../work-other/secret"],
    ["a sibling sharing the prefix", "ABS:work-other/secret"],
    ["an absolute path elsewhere", "/etc/hosts"],
    ["a path that climbs back out", "src/../../work-other/secret"],
  ])("refuses %s", async (_c, input) => {
    const p = input.startsWith("ABS:")
      ? path.join(base, input.slice(4))
      : input;
    expect(await refused(p)).toMatch(/outside the working directory/);
  });

  it("refuses a symlink that leads out, and accepts one that stays in", async () => {
    fs.symlinkSync(path.join(outside, "secret"), path.join(root, "out-link"));
    fs.symlinkSync(outside, path.join(root, "out-dir"));
    fs.symlinkSync(path.join(root, "src"), path.join(root, "in-dir"));
    expect(await refused("out-link")).toMatch(/outside/);
    expect(await refused("out-dir/secret")).toMatch(/outside/);
    expect(await refused("out-dir/missing")).toMatch(/outside/);
    expect(await resolveInWorkspace("in-dir/a.ts")).toBe(
      path.join(root, "in-dir", "a.ts"),
    );
  });

  it("refuses agent-cli's config directory, even from the home directory", async () => {
    const config = path.join(home.dir, ".config", "agent-cli");
    fs.mkdirSync(config, { recursive: true });
    fs.writeFileSync(path.join(config, "tokens.json"), "{}");
    vi.mocked(process.cwd).mockReturnValue(home.dir);
    expect(await refused(".config/agent-cli/tokens.json")).toMatch(
      /credentials/,
    );
    expect(await refused(".config/agent-cli")).toMatch(/credentials/);
    // Through a link too.
    fs.symlinkSync(config, path.join(home.dir, "cfg"));
    expect(await refused("cfg/tokens.json")).toMatch(/credentials/);
    expect(await resolveInWorkspace(".config")).toBe(
      path.join(home.dir, ".config"),
    );
  });
});

describe("assertRelativeGlob", () => {
  it.each(["*.ts", "src/**/*.ts", "**/a..b.ts", "{src,test}/*", ".env*"])(
    "accepts %s",
    (pattern) => expect(() => assertRelativeGlob(pattern)).not.toThrow(),
  );

  it.each(["/etc/*", "~/.ssh/*", "../*", "src/../../*", "{..,src}/*", ".."])(
    "refuses %s",
    (pattern) =>
      expect(() => assertRelativeGlob(pattern)).toThrow(WorkspacePathError),
  );
});

describe("isWithin", () => {
  it("compares whole path segments", () => {
    expect(isWithin("/a/b", "/a/b")).toBe(true);
    expect(isWithin("/a/b", "/a/b/c")).toBe(true);
    expect(isWithin("/a/b", "/a/bc")).toBe(false);
    expect(isWithin("/a/b", "/a")).toBe(false);
  });
});
