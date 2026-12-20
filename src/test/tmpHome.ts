import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Test-only: a throwaway HOME for modules that resolve ~/.config/agent-cli at load
 * time (config.ts, auth.ts). Tests mock `node:os` so `homedir()` points here, and
 * remove it afterwards. Excluded from the build and from coverage.
 */
export function makeTmpHome(): { dir: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-cli-test-"));
  return {
    dir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}
