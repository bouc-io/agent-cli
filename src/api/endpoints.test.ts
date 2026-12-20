import { describe, it, expect, vi, beforeEach } from "vitest";

/** The thin endpoint wrappers: each one maps to one path and verb. */

const client = vi.hoisted(() => ({
  apiGet: vi.fn(),
  apiPost: vi.fn(),
  apiDelete: vi.fn(),
}));
vi.mock("./client.js", () => client);

const assignments = await import("./assignments.js");
const messages = await import("./messages.js");
const runs = await import("./runs.js");

beforeEach(() => {
  for (const fn of Object.values(client)) fn.mockReset().mockResolvedValue("r");
});

describe("endpoints", () => {
  it.each([
    [
      "listAssignments",
      () => assignments.listAssignments(),
      "apiGet",
      ["/v1/assignments?page=1&limit=20&sort=updated_at&order=desc"],
    ],
    [
      "createAssignment",
      () => assignments.createAssignment("T"),
      "apiPost",
      ["/v1/assignments", { title: "T" }],
    ],
    [
      "getAssignment",
      () => assignments.getAssignment("a1"),
      "apiGet",
      ["/v1/assignments/a1"],
    ],
    [
      "updateAssignment",
      () => assignments.updateAssignment("a1", "T2"),
      "apiPost",
      ["/v1/assignments/a1", { title: "T2" }],
    ],
    [
      "archiveAssignment",
      () => assignments.archiveAssignment("a1"),
      "apiPost",
      ["/v1/assignments/a1/archive"],
    ],
    [
      "deleteAssignment",
      () => assignments.deleteAssignment("a1"),
      "apiDelete",
      ["/v1/assignments/a1"],
    ],
    [
      "createMessage",
      () => messages.createMessage("a1", "hi"),
      "apiPost",
      [
        "/v1/assignments/a1/messages",
        { content: "hi", options: { client_type: "cli" } },
      ],
    ],
    [
      "listMessages",
      () => messages.listMessages("a1", 5),
      "apiGet",
      ["/v1/assignments/a1/messages?limit=5&sort=created_at&order=desc"],
    ],
    [
      "cancelRun",
      () => runs.cancelRun("a1", "r1"),
      "apiPost",
      ["/v1/assignments/a1/runs/r1/cancel"],
    ],
  ] as const)("%s", async (_n, call, verb, args) => {
    await call();
    expect(client[verb]).toHaveBeenCalledWith(...args);
  });
});
