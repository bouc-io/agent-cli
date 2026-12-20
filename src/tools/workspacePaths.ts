import { realpath } from "node:fs/promises";
import os from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";

/**
 * Path guard for the read-only tools (read_file, list_dir, glob_files, grep_files).
 *
 * Those tools run without asking the user, and what they read goes to the server and
 * the model. So they are confined to the working directory the CLI was started in, and
 * never touch agent-cli's own config directory, which holds the OAuth tokens. Anything
 * else goes through `bash`, which asks the user first.
 *
 * Paths are compared after resolving symlinks, so a link inside the working directory
 * cannot lead out of it.
 */

export class WorkspacePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkspacePathError";
  }
}

/** realpath, except that a missing tail is kept as written under its nearest real parent. */
async function realpathLenient(p: string): Promise<string> {
  try {
    return await realpath(p);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
    const parent = dirname(p);
    if (parent === p) return p;
    return join(await realpathLenient(parent), basename(p));
  }
}

/** True when `child` is `parent` or lies below it (both absolute and normalised). */
export function isWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

/**
 * A test for "inside agent-cli's config directory" (config.json, tokens.json), matching
 * the directory both as written and resolved. Compares paths as given, without
 * resolving them: for listings that do not follow symlinks.
 */
export async function credentialMatcher(): Promise<
  (absPath: string) => boolean
> {
  const dir = join(os.homedir(), ".config", "agent-cli");
  const dirs = [...new Set([dir, await realpathLenient(dir)])];
  return (absPath) => dirs.some((d) => isWithin(d, absPath));
}

/** True when an absolute path, or what it resolves to, is in agent-cli's config directory. */
export async function isCredentialPath(absPath: string): Promise<boolean> {
  const inside = await credentialMatcher();
  return inside(absPath) || inside(await realpathLenient(absPath));
}

/**
 * Resolves `p` against the working directory and returns the absolute path, or throws
 * WorkspacePathError when it lies outside the working directory or inside agent-cli's
 * config directory.
 */
export async function resolveInWorkspace(p: string): Promise<string> {
  const root = await realpathLenient(process.cwd());
  const absolute = resolve(process.cwd(), p);
  const real = await realpathLenient(absolute);
  if (!isWithin(root, real)) {
    throw new WorkspacePathError(
      `${p} is outside the working directory (${root}). Read-only tools only read ` +
        "inside it; use bash, which asks the user first, for anything else.",
    );
  }
  if (await isCredentialPath(absolute)) {
    throw new WorkspacePathError(
      `${p} is inside agent-cli's config directory, which holds its credentials.`,
    );
  }
  return absolute;
}

/**
 * Throws WorkspacePathError for a glob pattern that could reach outside its base
 * directory: an absolute or home-relative pattern, or one with a `..` segment
 * (including inside braces, such as `{..,src}/**`).
 */
export function assertRelativeGlob(pattern: string): void {
  if (
    isAbsolute(pattern) ||
    pattern.startsWith("~") ||
    /(^|[/\\{,])\.\.($|[/\\},])/.test(pattern)
  ) {
    throw new WorkspacePathError(
      `${pattern} could match outside the working directory: use a relative ` +
        "pattern without '..' segments.",
    );
  }
}
