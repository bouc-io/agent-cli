import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * SSE subscription: the bearer is injected through eventsource's fetch hook,
 * each named event reaches its handler, unnamed messages are routed by their
 * `type`, bad JSON is ignored, and a terminal event closes the stream.
 */

const sse = vi.hoisted(() => ({ last: null as unknown }));

vi.mock("eventsource", () => {
  class FakeEventSource {
    listeners: Record<string, (e: { data: string }) => void> = {};
    onmessage: ((e: { data: string }) => void) | null = null;
    onerror: ((e: unknown) => void) | null = null;
    close = vi.fn();
    constructor(
      public url: string,
      public init: { fetch: (i: string, o?: RequestInit) => Promise<Response> },
    ) {
      sse.last = this;
    }
    addEventListener(type: string, fn: (e: { data: string }) => void) {
      this.listeners[type] = fn;
    }
    emit(type: string, data: unknown) {
      this.listeners[type]({
        data: typeof data === "string" ? data : JSON.stringify(data),
      });
    }
  }
  return { EventSource: FakeEventSource };
});
vi.mock("../config/auth.js", () => ({
  getStoredToken: vi.fn(async () => "tok"),
}));
vi.mock("./client.js", () => ({ getServerUrl: () => "https://api" }));

const { subscribeToStream } = await import("./stream.js");

type Fake = {
  url: string;
  init: { fetch: (i: string, o?: RequestInit) => Promise<Response> };
  emit: (type: string, data: unknown) => void;
  onmessage: (e: { data: string }) => void;
  onerror: (e: unknown) => void;
  close: ReturnType<typeof vi.fn>;
};

const EVENTS = {
  "run.status": "onRunStatus",
  "plan.created": "onPlanCreated",
  "step.reasoning": "onStepReasoning",
  "tool.call": "onToolCall",
  "tool.result": "onToolResult",
  "tool.client_call": "onClientToolCall",
  "message.created": "onMessageCreated",
  "run.completed": "onRunCompleted",
  "run.failed": "onRunFailed",
  "run.cancelled": "onRunCancelled",
} as const;

function handlers() {
  return Object.fromEntries(
    [...Object.values(EVENTS), "onError", "onDone"].map((h) => [h, vi.fn()]),
  ) as Record<string, ReturnType<typeof vi.fn>>;
}

let h: ReturnType<typeof handlers>;
let es: Fake;

beforeEach(async () => {
  h = handlers();
  await subscribeToStream("/v1/runs/r1/stream", h);
  es = sse.last as Fake;
});

describe("subscribeToStream", () => {
  it("opens the stream URL and injects the bearer through fetch", async () => {
    expect(es.url).toBe("https://api/v1/runs/r1/stream");
    const fetchMock = vi.fn().mockResolvedValue(new Response(""));
    vi.stubGlobal("fetch", fetchMock);
    await es.init.fetch("u", { headers: { Accept: "text/event-stream" } });
    await es.init.fetch("u");
    expect(fetchMock.mock.calls[0][1].headers).toEqual({
      Accept: "text/event-stream",
      Authorization: "Bearer tok",
    });
    expect(fetchMock.mock.calls[1][1].headers).toEqual({
      Authorization: "Bearer tok",
    });
    vi.unstubAllGlobals();
  });

  it.each(Object.entries(EVENTS))("routes %s to %s", (event, handler) => {
    es.emit(event, { x: 1 });
    expect(h[handler]).toHaveBeenCalledWith({ x: 1 });
    const terminal = event.startsWith("run.") && event !== "run.status";
    expect(es.close).toHaveBeenCalledTimes(terminal ? 1 : 0);
    expect(h.onDone).toHaveBeenCalledTimes(terminal ? 1 : 0);
  });

  it("ignores a named event with bad JSON", () => {
    es.emit("tool.call", "{nope");
    expect(h.onToolCall).not.toHaveBeenCalled();
  });

  it("routes an unnamed message by its type, and ignores the rest", () => {
    es.onmessage({
      data: JSON.stringify({ type: "run.status", status: "running" }),
    });
    expect(h.onRunStatus).toHaveBeenCalledWith({
      type: "run.status",
      status: "running",
    });
    es.onmessage({ data: JSON.stringify({ no: "type" }) });
    es.onmessage({ data: "not json" });
    expect(h.onRunStatus).toHaveBeenCalledTimes(1);
  });

  it("reports stream errors", () => {
    es.onerror({ type: "error" });
    expect(h.onError.mock.calls[0][0].message).toBe(
      'SSE error: {"type":"error"}',
    );
  });

  it("works with no handlers at all", async () => {
    await subscribeToStream("/s", {});
    const bare = sse.last as Fake;
    for (const event of Object.keys(EVENTS)) bare.emit(event, {});
    bare.onerror({});
  });
});
