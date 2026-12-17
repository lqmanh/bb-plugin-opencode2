import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import type { ExperimentalJobListInput } from "@opencode/client";
import {
  OpenCodeServer,
  createActiveTurn,
  sessions,
  sessionsByProviderId,
} from "../../support/host-api.js";
import { createFakeOpenCodeApi } from "../../support/opencode-client.fixture.ts";
import { createTestSession } from "../../support/session.fixture.ts";
import {
  ARCHIVED_SESSION_MESSAGE,
  createInteractionContext,
  type BackgroundTaskRecord,
  type OpenCodeRecord,
  type SessionState,
} from "../../../src/host/types.ts";
import {
  immediate,
  nextTick,
  retryWithMockTimers,
} from "../../support/async.ts";

const NO_USAGE = {
  input: 0,
  output: 0,
  reasoning: 0,
  cacheRead: 0,
  cacheWrite: 0,
};

function modelRecord(providerID: string, id: string) {
  return {
    providerID,
    id,
    name: id,
    enabled: true,
    variants: [],
    limit: { context: 128_000 },
  };
}

function registration(providerThreadId: string, cwd = "/repo") {
  return { providerThreadId, cwd, usage: NO_USAGE };
}

function backgroundTask(
  id: string,
  overrides: Partial<BackgroundTaskRecord> = {},
): BackgroundTaskRecord {
  return {
    id,
    callId: id,
    kind: "shell",
    startedAt: 0,
    settled: false,
    item: { type: "backgroundTask", familyId: id },
    interaction: createInteractionContext({
      providerTurnId: null,
      formSessionId: "",
      background: true,
    }),
    ...overrides,
  };
}

function captureBridgeDeltas() {
  const deltas: OpenCodeRecord[] = [];
  const mocked = mock.method(
    process.stdout,
    "write",
    (chunk: string | Buffer) => {
      for (const line of chunk.toString().split("\n")) {
        try {
          const message = JSON.parse(line) as OpenCodeRecord;
          if (message.method === "thread/delta")
            deltas.push(
              ...((message.params as { deltas?: OpenCodeRecord[] }).deltas ??
                []),
            );
        } catch {
          // The test runner may write non-JSON data to the same stream.
        }
      }
      return true;
    },
  );
  return { deltas, restore: () => mocked.mock.restore() };
}

function stubBackground(server: OpenCodeServer, calls: string[]) {
  Object.assign(server, {
    api: createFakeOpenCodeApi({
      session: {
        background: async ({ sessionID }: { sessionID: string }) => {
          calls.push(sessionID);
        },
      },
    }),
  });
}

function skillServer(list: () => Promise<{ data: unknown[] }>) {
  const server = new OpenCodeServer();
  server.setConfiguredSkillRoots([
    {
      id: "one",
      path: "/skills",
      skills: [{ name: "review", description: "Review changes" }],
    },
  ]);
  Object.assign(server, {
    api: createFakeOpenCodeApi({ skill: { list } }),
  });
  return server;
}

function agentServer(list: () => Promise<{ data: unknown[] }>) {
  const server = new OpenCodeServer();
  Object.assign(server, {
    api: createFakeOpenCodeApi({ agent: { list } }),
  });
  return server;
}

function modelServer(
  list: () => Promise<{ data: unknown[] }>,
  defaultModel: unknown = null,
) {
  const server = new OpenCodeServer();
  Object.assign(server, {
    api: createFakeOpenCodeApi({
      model: { list, default: async () => ({ data: defaultModel }) },
    }),
  });
  return server;
}

test("invalidates the model catalog on config.updated", async () => {
  let listCalls = 0;
  const server = modelServer(async () => {
    listCalls += 1;
    return { data: [modelRecord("opencode-go", "deepseek-v4.1-flash")] };
  });

  await retryWithMockTimers(async () => {
    await server.modelCatalog("/repo");
    const settledCalls = listCalls;
    await server.modelCatalog("/repo");
    assert.equal(listCalls, settledCalls);

    await server.handleEvent({ type: "config.updated", data: {} });
    await server.modelCatalog("/repo");

    // Clearing the settled marker forces a full settle, not a single read.
    assert.ok(listCalls - settledCalls >= 3);
  });
});

test("settles a cold model catalog before exposing it", async () => {
  const globalModels = [
    modelRecord("opencode", "seaglass-alpha-free"),
    ...Array.from({ length: 48 }, (_, index) =>
      modelRecord("opencode", `free-${index}`),
    ),
    ...Array.from({ length: 39 }, (_, index) =>
      modelRecord("opencode-go", `go-${index}`),
    ),
  ];
  const workspaceModels = Array.from({ length: 39 }, (_, index) =>
    modelRecord("opencode-go", `go-${index}`),
  );
  let listCalls = 0;
  const server = modelServer(async () => {
    listCalls += 1;
    return { data: listCalls <= 2 ? globalModels : workspaceModels };
  }, workspaceModels[0]);

  const catalog = await retryWithMockTimers(() =>
    server.modelCatalog("/repo", true),
  );

  assert.equal(catalog.models.length, 39);
  assert.equal(catalog.entries.has("opencode/seaglass-alpha-free"), false);
  assert.ok(listCalls >= 4);

  const settledCalls = listCalls;
  await retryWithMockTimers(() => server.modelCatalog("/repo", true));
  assert.equal(listCalls, settledCalls + 1);
});

test("follows checkpoint cursors even when a page is shorter than the requested limit", async () => {
  const inputs: { limit?: number; order?: string; cursor?: string }[] = [];
  const server = new OpenCodeServer();
  Object.assign(server, {
    api: createFakeOpenCodeApi({
      message: {
        list: async (input: {
          limit?: number;
          order?: string;
          cursor?: string;
        }) => {
          inputs.push(input);
          return inputs.length === 1
            ? {
                data: [{ id: "msg-1", type: "user" }],
                cursor: { next: "next" },
              }
            : {
                data: [{ id: "msg-2", type: "assistant" }],
                cursor: {},
              };
        },
      },
    }),
  });

  assert.deepEqual(await server.listSessionMessageIds("session"), [
    { id: "msg-1", type: "user" },
    { id: "msg-2", type: "assistant" },
  ]);
  assert.equal(inputs[1].limit, 200);
  assert.equal(inputs[1].cursor, "next");
  assert.equal("order" in inputs[1], false);
});

test("rewinds with the SDK session revert methods", async () => {
  const calls: string[] = [];
  const server = new OpenCodeServer();
  Object.assign(server, {
    api: createFakeOpenCodeApi({
      message: {
        list: async () => ({
          data: [
            { id: "msg_u1", type: "user" },
            { id: "msg_a1", type: "assistant" },
            { id: "msg_u2", type: "user" },
          ],
          cursor: {},
        }),
      },
      session: {
        interrupt: async () => {
          calls.push("interrupt");
        },
        revert: {
          clear: async () => {
            calls.push("clear");
          },
          stage: async (input: { messageID: string; files?: boolean }) => {
            calls.push(`stage:${input.messageID}:${input.files}`);
          },
          commit: async () => {
            calls.push("commit");
          },
        },
      },
    }),
  });

  await server.rewindSessionRetainingThrough("session", "msg_u1");
  assert.deepEqual(calls, ["interrupt", "stage:msg_u2:true", "commit"]);

  calls.length = 0;
  await server.rewindSessionRetainingThrough("session", "msg_u2");
  assert.deepEqual(calls, ["clear"]);
});

test("persists the BB thread session mapping for stateless rewinds", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "opencode2-sessions-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, "bridge-data");

  const server = new OpenCodeServer();
  server.setDataDir(dataDir);
  await server.rememberSessionRegistration("bb-thread", {
    providerThreadId: "ses_123",
    cwd: "/repo",
    usage: { input: 1, output: 2, reasoning: 3, cacheRead: 4, cacheWrite: 5 },
  });
  assert.deepEqual(await server.lookupSessionRegistration("bb-thread"), {
    providerThreadId: "ses_123",
    cwd: "/repo",
    usage: { input: 1, output: 2, reasoning: 3, cacheRead: 4, cacheWrite: 5 },
  });

  // A fresh server over the same plugin root still resolves the mapping, so a
  // restarted worker can tell an in-place rewind from a true fork.
  const restarted = new OpenCodeServer();
  restarted.setDataDir(dataDir);
  assert.equal(
    (await restarted.lookupSessionRegistration("bb-thread"))?.providerThreadId,
    "ses_123",
  );
  await restarted.forgetSessionRegistration("bb-thread");
  assert.equal(
    await restarted.lookupSessionRegistration("bb-thread"),
    undefined,
  );
});

test("resolves an MCP startup wait from mcp.status.changed", async () => {
  let status = "starting";
  let listCalls = 0;
  const server = new OpenCodeServer();
  Object.assign(server, {
    api: createFakeOpenCodeApi({
      mcp: {
        list: async () => {
          listCalls += 1;
          return { data: [{ name: "bb_tools", status: { status } }] };
        },
      },
    }),
  });

  const waiting = server.waitForMcpServer("bb_tools", "/repo", 5_000);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(listCalls, 1);

  status = "connected";
  await server.handleEvent({
    type: "mcp.status.changed",
    data: { server: "bb_tools" },
  });

  assert.equal(await waiting, true);
  assert.equal(listCalls, 2);
});

test("warns a running thread once when an MCP server needs sign-in", async (t) => {
  const output = captureBridgeDeltas();
  t.after(() => {
    sessions.clear();
    output.restore();
  });
  let status = "needs_auth";
  const listed: string[] = [];
  const server = new OpenCodeServer();
  Object.assign(server, {
    api: createFakeOpenCodeApi({
      mcp: {
        list: async ({ location }: { location: { directory: string } }) => {
          listed.push(location.directory);
          return { data: [{ name: "linear", status: { status } }] };
        },
      },
    }),
  });
  const running = createTestSession({
    bbThreadId: "thr_running",
    providerThreadId: "ses_running",
    cwd: "/repo",
    active: createActiveTurn("turn_1", "ses_running"),
  });
  sessions.clear();
  sessions.set(running.bbThreadId, running);
  const warnings = () =>
    output.deltas.filter((delta) => delta.kind === "provider.warning");
  const event = async () => {
    await server.handleEvent({
      type: "mcp.status.changed",
      data: { server: "linear" },
    });
    await immediate();
  };

  await event();
  assert.deepEqual(listed, ["/repo"]);
  assert.deepEqual(warnings(), [
    {
      kind: "provider.warning",
      summary: "MCP server linear needs sign-in",
      details: "Run `opencode mcp auth linear` to sign in.",
      mcpSignIn: { server: "linear" },
    },
  ]);

  await event();
  assert.equal(warnings().length, 1);

  status = "connected";
  await event();
  status = "needs_auth";
  await event();
  assert.equal(warnings().length, 2);

  running.active = undefined;
  await event();
  assert.deepEqual(listed, ["/repo", "/repo", "/repo", "/repo"]);
  assert.equal(warnings().length, 2);
});

test("serializes MCP registry mutations without dropping persisted entries", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "opencode2-registry-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const path = join(dataDir, "opencode2-mcp-registry.json");
  await writeFile(
    path,
    JSON.stringify({
      existing: { serverName: "bb_existing", cwd: "/existing" },
    }),
  );

  const server = new OpenCodeServer();
  server.setDataDir(dataDir);
  await Promise.all([
    server.rememberMcpRegistration("session-a", {
      serverName: "bb_a",
      cwd: "/a",
    }),
    server.rememberMcpRegistration("session-b", {
      serverName: "bb_b",
      cwd: "/b",
    }),
    server.rememberMcpRegistration("session-c", {
      serverName: "bb_c",
      cwd: "/c",
    }),
  ]);

  const stored = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(stored, {
    existing: { serverName: "bb_existing", cwd: "/existing" },
    "session-a": { serverName: "bb_a", cwd: "/a" },
    "session-b": { serverName: "bb_b", cwd: "/b" },
    "session-c": { serverName: "bb_c", cwd: "/c" },
  });

  await Promise.all([
    server.forgetMcpRegistration("session-a"),
    server.forgetMcpRegistration("session-b"),
  ]);
  const remaining = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(remaining, {
    existing: { serverName: "bb_existing", cwd: "/existing" },
    "session-c": { serverName: "bb_c", cwd: "/c" },
  });
});

test("caches the command catalog until a command.updated event", async () => {
  let calls = 0;
  const server = new OpenCodeServer();
  Object.assign(server, {
    api: createFakeOpenCodeApi({
      command: {
        list: async () => {
          calls += 1;
          return {
            data: [
              { name: "init", description: "guided setup" },
              { name: "review" },
            ],
          };
        },
      },
    }),
  });

  assert.deepEqual(await server.commands("/repo"), [
    { name: "init", description: "guided setup" },
    { name: "review", description: "" },
  ]);
  await server.commands("/repo");
  assert.equal(calls, 1);

  await server.handleEvent({ type: "command.updated", data: {} });
  await server.commands("/repo");
  assert.equal(calls, 2);
});

test("republishes agent options after agent.updated for the event location", async () => {
  const server = agentServer(async () => ({
    data: [{ id: "build" }, { id: "reviewer" }],
  }));
  const matching = createTestSession({
    bbThreadId: "thr_agent_match",
    providerThreadId: "ses_agent_match",
    cwd: "/repo",
  });
  const other = createTestSession({
    bbThreadId: "thr_agent_other",
    providerThreadId: "ses_agent_other",
    cwd: "/other",
  });
  sessions.clear();
  sessions.set(matching.bbThreadId, matching);
  sessions.set(other.bbThreadId, other);
  // The bridge notification is not under test; keep it out of the reporter.
  mock.method(process.stdout, "write", () => true);
  try {
    await server.handleEvent({
      type: "agent.updated",
      location: { directory: "/repo" },
      data: {},
    });
    await immediate();

    const options = JSON.parse(
      matching.publishedAgentOptions ?? "[]",
    ) as Array<{
      values?: Array<{ id?: string }>;
    }>;
    assert.deepEqual(
      options[0]?.values?.map((value) => value.id),
      ["build", "reviewer"],
    );
    assert.equal(other.publishedAgentOptions, undefined);
  } finally {
    mock.restoreAll();
    sessions.clear();
  }
});

test("forwards archive state and consumes its own archive event", async () => {
  const updates: Record<string, unknown>[] = [];
  const server = new OpenCodeServer();
  Object.assign(server, {
    api: createFakeOpenCodeApi({
      session: {
        update: async (input: Record<string, unknown>) => {
          updates.push(input);
        },
      },
    }),
  });
  const session = createTestSession({
    bbThreadId: "bb-archive",
    providerThreadId: "ses_archive",
  });
  sessionsByProviderId.set(session.providerThreadId, session);
  try {
    await server.setSessionArchived(session.providerThreadId, true);
    assert.deepEqual(updates, [{ sessionID: "ses_archive", archived: true }]);

    // The event caused by this plugin's own update must not look like an external
    // archive to the lifecycle handler.
    await server.handleEvent({
      type: "session.archived",
      data: { sessionID: session.providerThreadId },
    });
    assert.equal(session.terminalError, undefined);

    // Unarchiving through BB clears the externally archived state directly.
    session.terminalError = ARCHIVED_SESSION_MESSAGE;
    session.terminalKind = "archived";
    await server.setSessionArchived(session.providerThreadId, false);
    assert.equal(session.terminalError, undefined);
    assert.equal(session.terminalKind, undefined);
  } finally {
    sessionsByProviderId.delete(session.providerThreadId);
  }
});

test("backgrounds the OpenCode session for a live or persisted thread", async () => {
  const calls: string[] = [];
  const server = new OpenCodeServer();
  stubBackground(server, calls);
  sessions.clear();
  sessions.set(
    "thr_live",
    createTestSession({ bbThreadId: "thr_live", providerThreadId: "ses_live" }),
  );
  try {
    assert.deepEqual(await server.backgroundSession("thr_live"), { ok: true });
  } finally {
    sessions.clear();
  }
  assert.deepEqual(calls, ["ses_live"]);
});

test("stops running background tasks and session jobs once", async () => {
  const removed: string[] = [];
  const interrupted: string[] = [];
  const canceled: string[] = [];
  const listed: ExperimentalJobListInput[] = [];
  const listedSessions = new Set<string>();
  const closed: string[] = [];
  const server = new OpenCodeServer();
  const tasks = new Map([
    [
      "bg:shell",
      {
        id: "bg:shell",
        kind: "shell",
        shellId: "shell_1",
        settled: false,
      },
    ],
    [
      "bg:child",
      {
        id: "bg:child",
        kind: "subagent",
        childSessionId: "ses_child",
        settled: false,
      },
    ],
  ]);
  const session = createTestSession({
    providerThreadId: "ses_parent",
    backgroundTasks: tasks as unknown as Map<string, BackgroundTaskRecord>,
  });
  Object.assign(server, {
    api: createFakeOpenCodeApi({
      shell: {
        remove: async ({ id }: { id: string }) => {
          removed.push(id);
        },
      },
      session: {
        interrupt: async ({ sessionID }: { sessionID: string }) => {
          interrupted.push(sessionID);
        },
      },
      experimental: {
        session: {
          wait: async () => {},
        },
        job: {
          list: async (input: ExperimentalJobListInput) => {
            listed.push(input);
            const sessionID = input.sessionID ?? "";
            if (listedSessions.has(sessionID)) return [];
            listedSessions.add(sessionID);
            return sessionID === "ses_parent"
              ? [{ id: "image_1" }, { id: "image_code" }]
              : [{ id: "child_job" }];
          },
          cancel: async ({ id }: { id: string }) => {
            canceled.push(id);
          },
        },
      },
    }),
    eventRouter: {
      interruptBackgroundTasks: (_session: SessionState, reason: string) => {
        if ([...tasks.values()].every((task) => task.settled)) return;
        closed.push(reason);
        for (const task of tasks.values()) task.settled = true;
      },
    },
  });

  await server.stopBackgroundTasks(session);
  await server.cancelSessionJobs("ses_parent");
  await server.stopBackgroundTasks(session);
  await server.cancelSessionJobs("ses_parent");

  assert.deepEqual(removed, ["shell_1"]);
  assert.deepEqual(interrupted, ["ses_child"]);
  const listInput = (sessionID: string) => ({
    sessionID,
    status: "running",
    descendants: true,
  });
  assert.deepEqual(listed, [
    listInput("ses_child"),
    listInput("ses_child"),
    listInput("ses_parent"),
    listInput("ses_parent"),
  ]);
  assert.deepEqual(canceled, ["child_job", "image_1", "image_code"]);
  assert.deepEqual(closed, ["Thread stopped"]);
});

test("stops only the requested background task", async () => {
  const calls: string[] = [];
  const server = new OpenCodeServer();
  const tasks = new Map<string, BackgroundTaskRecord>([
    ["bg:shell", backgroundTask("bg:shell", { shellId: "shell_1" })],
    [
      "bg:child",
      backgroundTask("bg:child", {
        kind: "subagent",
        childSessionId: "ses_child",
      }),
    ],
    [
      "bg:image",
      backgroundTask("bg:image", { kind: "image", jobId: "image_1" }),
    ],
  ]);
  const session = createTestSession({
    providerThreadId: "ses_parent",
    backgroundTasks: tasks,
  });
  let childLists = 0;
  Object.assign(server, {
    api: createFakeOpenCodeApi({
      shell: {
        remove: async ({ id }: { id: string }) => {
          calls.push(`shell:${id}`);
        },
      },
      session: {
        interrupt: async ({ sessionID }: { sessionID: string }) => {
          calls.push(`child:${sessionID}`);
        },
      },
      experimental: {
        session: {
          wait: async ({ sessionID }: { sessionID: string }) => {
            calls.push(`wait:${sessionID}`);
            await nextTick();
            calls.push(`settled:${sessionID}`);
          },
        },
        job: {
          list: async (input: ExperimentalJobListInput) => {
            calls.push(`list:${input.sessionID}`);
            return input.sessionID === "ses_child" && childLists++ === 0
              ? [
                  {
                    kind: "subagent",
                    id: "nested_job",
                    childSessionID: "ses_nested",
                  },
                ]
              : [];
          },
          cancel: async ({ id }: { id: string }) => {
            calls.push(`job:${id}`);
          },
        },
      },
    }),
  });

  await server.stopBackgroundTask(session, "bg:shell");
  await server.stopBackgroundTask(session, "bg:child");
  await server.stopBackgroundTask(session, "bg:image");

  assert.deepEqual(calls, [
    "shell:shell_1",
    "list:ses_child",
    "job:nested_job",
    "wait:ses_nested",
    "settled:ses_nested",
    "child:ses_child",
    "list:ses_child",
    "wait:ses_child",
    "settled:ses_child",
    "job:image_1",
  ]);
  assert.deepEqual(
    [...tasks.values()].map((task) => task.settled),
    [true, true, true],
  );

  tasks.set("bg:nothing", backgroundTask("bg:nothing"));
  const rejected = [
    ["bg:nothing", /nothing to stop/],
    ["bg:missing", /not found or already settled/],
    ["bg:shell", /not found or already settled/],
  ] as const;
  for (const [familyId, error] of rejected)
    await assert.rejects(server.stopBackgroundTask(session, familyId), error);
});

test("a failed job list, cancel, or wait does not block stopping a task", async () => {
  const calls: string[] = [];
  const server = new OpenCodeServer();
  const tasks = new Map<string, BackgroundTaskRecord>([
    [
      "bg:child",
      backgroundTask("bg:child", {
        kind: "subagent",
        childSessionId: "ses_child",
      }),
    ],
  ]);
  const session = createTestSession({
    providerThreadId: "ses_parent",
    backgroundTasks: tasks,
  });
  let lists = 0;
  Object.assign(server, {
    api: createFakeOpenCodeApi({
      session: {
        interrupt: async ({ sessionID }: { sessionID: string }) => {
          calls.push(`child:${sessionID}`);
        },
      },
      experimental: {
        session: {
          wait: async () => {
            throw new Error("wait failed");
          },
        },
        job: {
          list: async () => {
            if (lists++ === 0)
              return [
                {
                  kind: "subagent",
                  id: "child_job",
                  childSessionID: "ses_nested",
                },
              ];
            throw new Error("list failed");
          },
          cancel: async () => {
            throw new Error("cancel failed");
          },
        },
      },
    }),
    eventRouter: {
      stopBackgroundTask: () => {
        calls.push("settled");
      },
    },
  });

  await server.stopBackgroundTask(session, "bg:child");
  assert.deepEqual(calls, ["child:ses_child", "settled"]);
});

test("backgrounds a thread from the persisted session registry", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "opencode2-background-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, "bridge-data");
  const calls: string[] = [];
  const server = new OpenCodeServer();
  server.setDataDir(dataDir);
  await server.rememberSessionRegistration(
    "thr_persisted",
    registration("ses_persisted"),
  );
  stubBackground(server, calls);

  assert.deepEqual(await server.backgroundSession("thr_persisted"), {
    ok: true,
  });
  assert.deepEqual(calls, ["ses_persisted"]);
});

test("reloads a session registered after the first host lookup", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "opencode2-late-session-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bridge = new OpenCodeServer();
  bridge.setDataDir(join(root, "bridge-data"));

  const calls: string[] = [];
  const host = new OpenCodeServer();
  host.setDataDir(join(root, "host-data"));
  stubBackground(host, calls);

  await bridge.rememberSessionRegistration(
    "thr_first",
    registration("ses_first"),
  );
  assert.deepEqual(await host.backgroundSession("thr_first"), { ok: true });

  await bridge.rememberSessionRegistration(
    "thr_second",
    registration("ses_second"),
  );
  assert.deepEqual(await host.backgroundSession("thr_second"), { ok: true });
  assert.deepEqual(calls, ["ses_first", "ses_second"]);
});

test("retries an empty native skill list with the cold catalog budget", async () => {
  // Empty until the first retry, like a cold Location.
  let calls = 0;
  const server = skillServer(async () => {
    calls += 1;
    return {
      data:
        calls === 1
          ? []
          : [{ id: "review", location: "/skills/review/SKILL.md" }],
    };
  });

  assert.equal(
    await server.nativeSkillsReady("/repo", new Set(["review"])),
    true,
  );
  assert.equal(calls, 2);
});

test("stops fast when the native skill list fails", async () => {
  let calls = 0;
  const server = skillServer(async () => {
    calls += 1;
    throw new Error("skill list failed");
  });

  assert.equal(
    await server.nativeSkillsReady("/repo", new Set(["review"])),
    false,
  );
  assert.equal(calls, 1);
});

test("retries an empty agent list once for primary agents", async () => {
  let calls = 0;
  const server = agentServer(async () => {
    calls += 1;
    return {
      data: calls === 1 ? [] : [{ id: "build" }, { id: "plan" }],
    };
  });

  assert.deepEqual(await server.primaryAgents("/repo"), [
    { id: "build" },
    { id: "plan" },
  ]);
  assert.equal(calls, 2);
});
