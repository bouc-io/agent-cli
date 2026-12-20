import { describe, it, expect, vi } from "vitest";
import os from "node:os";
import { BashTool } from "./bashExecutor.js";

/**
 * The bash tool, on a real `sh`: stdout streamed through onProgress, stderr
 * captured, the exit code mapped to success, a spawn failure reported, and a
 * timeout that terminates the command.
 */

describe("bash", () => {
  it("streams stdout and succeeds on exit 0", async () => {
    const onProgress = vi.fn();
    const r = await BashTool.execute(
      { command: "printf one; printf two >&2", cwd: os.tmpdir() },
      { onProgress },
    );
    expect(r).toEqual({
      success: true,
      output: {
        stdout: "one",
        stderr: "two",
        exit_code: 0,
        command: "printf one; printf two >&2",
      },
      error: undefined,
    });
    expect(onProgress).toHaveBeenCalledWith("one");
  });

  it("fails with the exit code", async () => {
    const r = await BashTool.execute({ command: "exit 3" });
    expect(r.success).toBe(false);
    expect(r.output.exit_code).toBe(3);
    expect(r.error).toBe("Command exited with code 3");
  });

  it("reports a spawn failure", async () => {
    const r = await BashTool.execute({
      command: "true",
      cwd: "/definitely/not/here",
    });
    expect(r.success).toBe(false);
    expect(r.output.exit_code).toBe(-1);
    expect(r.error).toMatch(/ENOENT/);
  });

  // `; :` stops the shell from exec-ing `sleep` in its place (macOS `sh`
  // does, dash on Linux does not), so `sleep` is always a child of `sh` and
  // only a signal to the whole process group stops it.
  it("terminates a command that outlives its timeout, children included", async () => {
    const started = Date.now();
    const r = await BashTool.execute({
      command: "sleep 30; :",
      timeout_ms: 50,
    });
    expect(r.success).toBe(false);
    expect(r.error).toBe("Command timed out after 50ms");
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("validates its input", () => {
    expect(BashTool.inputSchema.safeParse({ command: "" }).success).toBe(false);
    expect(BashTool.requiresApproval).toBe(true);
  });
});
