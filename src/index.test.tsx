import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * The entrypoint: --prompt runs headless, --no-interactive without a prompt
 * exits 1, otherwise the Ink app renders and its exit maps to the process exit
 * code. AGENT_ALLOW_SELF_SIGNED relaxes TLS for every fetch.
 */

const deps = vi.hoisted(() => ({
  render: vi.fn(),
  runHeadless: vi.fn(),
  config: { marker: "config" },
}));
vi.mock("dotenv/config", () => ({}));
vi.mock("ink", () => ({ render: deps.render }));
vi.mock("./ui/components/App.js", () => ({ App: () => null }));
vi.mock("./headless.js", () => ({ runHeadless: deps.runHeadless }));
vi.mock("./config/config.js", () => ({ loadConfig: () => deps.config }));
// The real `program` is a module singleton that refuses its options twice, and the
// mock module is cached across re-imports, so `program` delegates to a fresh
// Command that boot() creates for each run.
const cli = vi.hoisted(() => ({ program: null as object | null }));
vi.mock("commander", async (importOriginal) => {
  const actual = await importOriginal<typeof import("commander")>();
  const program = new Proxy(
    {},
    {
      get: (_t, key) => {
        const target = cli.program as Record<string | symbol, unknown>;
        const value = target[key];
        return typeof value === "function" ? value.bind(target) : value;
      },
    },
  );
  return { ...actual, program };
});

const argv = process.argv;
const tls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
const selfSigned = process.env.AGENT_ALLOW_SELF_SIGNED;
let exit: ReturnType<typeof vi.spyOn>;

async function boot(...args: string[]) {
  process.argv = ["node", "agent-cli", ...args];
  const { Command } =
    await vi.importActual<typeof import("commander")>("commander");
  cli.program = new Command();
  vi.resetModules();
  await import("./index.js");
}

beforeEach(() => {
  deps.render.mockReset();
  deps.runHeadless.mockReset().mockResolvedValue(undefined);
  delete process.env.AGENT_ALLOW_SELF_SIGNED;
  delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  exit = vi
    .spyOn(process, "exit")
    .mockImplementation((() => undefined) as typeof process.exit);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(() => {
  vi.restoreAllMocks();
  process.argv = argv;
  if (tls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  else process.env.NODE_TLS_REJECT_UNAUTHORIZED = tls;
  if (selfSigned === undefined) delete process.env.AGENT_ALLOW_SELF_SIGNED;
  else process.env.AGENT_ALLOW_SELF_SIGNED = selfSigned;
});

describe("index", () => {
  it("runs a --prompt headless", async () => {
    await boot("--prompt", "hi");
    expect(deps.runHeadless).toHaveBeenCalledWith("hi", deps.config);
    expect(deps.render).not.toHaveBeenCalled();
  });

  it("refuses --no-interactive without a prompt", async () => {
    await boot("--no-interactive");
    expect(exit).toHaveBeenCalledWith(1);
  });

  it.each([
    ["exits 0 when the app exits", () => Promise.resolve(), 0],
    ["exits 1 when the app fails", () => Promise.reject(new Error("x")), 1],
  ])("renders the interactive app and %s", async (_c, waitUntilExit, code) => {
    deps.render.mockReturnValue({ waitUntilExit });
    await boot();
    expect(deps.render).toHaveBeenCalledWith(expect.anything(), {
      exitOnCtrlC: true,
    });
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(code));
  });

  it("relaxes TLS when self-signed certificates are allowed", async () => {
    process.env.AGENT_ALLOW_SELF_SIGNED = "true";
    await boot("--prompt", "x");
    expect(process.env.NODE_TLS_REJECT_UNAUTHORIZED).toBe("0");
  });
});
