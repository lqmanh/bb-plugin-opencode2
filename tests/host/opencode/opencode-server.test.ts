import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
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
import { subagentReport } from "../timeline/opencode-event-router.fixture.ts";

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

type StopJob = { id: string; kind?: string; childSessionID?: string };

function stopApi(
  options: {
    jobs?: (input: ExperimentalJobListInput, call: number) => StopJob[];
    failWait?: boolean;
    failCancel?: boolean;
  } = {},
) {
  const calls: string[] = [];
  const listed: ExperimentalJobListInput[] = [];
  let listCalls = 0;
  const api = createFakeOpenCodeApi({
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
          if (options.failWait) throw new Error("wait failed");
          await nextTick();
          calls.push(`settled:${sessionID}`);
        },
      },
      job: {
        list: async (input: ExperimentalJobListInput) => {
          calls.push(`list:${input.sessionID}`);
          listed.push(input);
          return options.jobs?.(input, listCalls++) ?? [];
        },
        cancel: async ({ id, quiet }: { id: string; quiet?: boolean }) => {
          calls.push(`job:${id}${quiet ? ":quiet" : ""}`);
          if (options.failCancel) throw new Error("cancel failed");
        },
      },
    },
  });
  return { api, calls, listed };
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
    modelRecord("opencode", "free-1"),
  ];
  const workspaceModels = [modelRecord("opencode-go", "go-1")];
  let listCalls = 0;
  const server = modelServer(async () => {
    listCalls += 1;
    return { data: listCalls <= 2 ? globalModels : workspaceModels };
  }, workspaceModels[0]);

  const catalog = await retryWithMockTimers(() =>
    server.modelCatalog("/repo", true),
  );

  assert.equal(catalog.models.length, 1);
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
  const entry = {
    providerThreadId: "ses_123",
    cwd: "/repo",
    usage: { input: 1, output: 2, reasoning: 3, cacheRead: 4, cacheWrite: 5 },
  };

  const server = new OpenCodeServer();
  server.setDataDir(dataDir);
  await server.rememberSessionRegistration("bb-thread", entry);
  assert.deepEqual(await server.lookupSessionRegistration("bb-thread"), entry);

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
    active: createActiveTurn("turn_1"),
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

test("keeps a thread's events in order without holding up other threads", async (t) => {
  const output = captureBridgeDeltas();
  t.after(() => {
    sessionsByProviderId.clear();
    output.restore();
  });
  let finishDiff!: (files: OpenCodeRecord[]) => void;
  const server = new OpenCodeServer();
  Object.assign(server, {
    api: createFakeOpenCodeApi({
      session: {
        diff: () =>
          new Promise((resolve) => {
            finishDiff = resolve;
          }),
      },
    }),
  });
  for (const id of ["ses_a", "ses_b"])
    sessionsByProviderId.set(
      id,
      createTestSession({
        bbThreadId: `thr_${id}`,
        providerThreadId: id,
        active: {
          ...createActiveTurn(`turn_${id}`),
          promptIds: new Set([`msg_${id}`]),
          inputDelivered: true,
        },
      }),
    );
  const titles = () =>
    output.deltas.flatMap((delta) =>
      delta.kind === "thread.name" ? [delta.name] : [],
    );
  const rename = (sessionID: string, title: string) =>
    server.dispatchEvent({
      type: "session.renamed",
      data: { sessionID, title },
    });

  server.dispatchEvent({
    type: "session.execution.succeeded",
    data: { sessionID: "ses_a" },
  });
  rename("ses_a", "after the turn");
  rename("ses_b", "other thread");
  await immediate();
  assert.deepEqual(titles(), ["other thread"]);

  finishDiff([]);
  await immediate();
  assert.deepEqual(titles(), ["other thread", "after the turn"]);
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
    assert.equal(session.terminal, undefined);

    // Unarchiving through BB clears the externally archived state directly.
    session.terminal = {
      kind: "archived",
      message: ARCHIVED_SESSION_MESSAGE,
    };
    await server.setSessionArchived(session.providerThreadId, false);
    assert.equal(session.terminal, undefined);
  } finally {
    sessionsByProviderId.delete(session.providerThreadId);
  }
});

test("backgrounds a live, persisted, or late-registered session", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "opencode2-background-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const calls: string[] = [];
  const bridge = new OpenCodeServer();
  bridge.setDataDir(join(root, "bridge-data"));
  const host = new OpenCodeServer();
  host.setDataDir(join(root, "host-data"));
  stubBackground(host, calls);
  sessions.clear();
  sessions.set(
    "thr_live",
    createTestSession({ bbThreadId: "thr_live", providerThreadId: "ses_live" }),
  );
  try {
    assert.deepEqual(await host.backgroundSession("thr_live"), { ok: true });
  } finally {
    sessions.clear();
  }
  assert.deepEqual(calls, ["ses_live"]);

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
  assert.deepEqual(calls, ["ses_live", "ses_first", "ses_second"]);
});

test("stops running background tasks and session jobs once", async () => {
  const closed: string[] = [];
  const tasks = new Map<string, BackgroundTaskRecord>([
    ["bg:shell", backgroundTask("bg:shell", { shellId: "shell_1" })],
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
  const listedSessions = new Set<string>();
  const { api, calls, listed } = stopApi({
    jobs: (input) => {
      const sessionID = input.sessionID ?? "";
      if (listedSessions.has(sessionID)) return [];
      listedSessions.add(sessionID);
      return sessionID === "ses_parent"
        ? [{ id: "image_1" }, { id: "image_code" }]
        : [{ id: "child_job" }];
    },
  });
  const server = new OpenCodeServer();
  Object.assign(server, {
    api,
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
  const afterFirst = calls.length;
  await server.stopBackgroundTasks(session);
  assert.equal(calls.length, afterFirst);
  await server.cancelSessionJobs("ses_parent");

  const only = (prefix: string) =>
    calls.filter((call) => call.startsWith(prefix));
  assert.deepEqual(only("shell:"), ["shell:shell_1"]);
  assert.deepEqual(only("child:"), ["child:ses_child"]);
  assert.deepEqual(only("job:"), [
    "job:child_job:quiet",
    "job:image_1:quiet",
    "job:image_code:quiet",
  ]);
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
  assert.deepEqual(closed, ["Thread stopped"]);
});

test("stops only the requested background task", async () => {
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
  const { api, calls } = stopApi({
    jobs: (input) =>
      input.sessionID === "ses_child" && childLists++ === 0
        ? [
            {
              kind: "subagent",
              id: "nested_job",
              childSessionID: "ses_nested",
            },
          ]
        : [],
  });
  const server = new OpenCodeServer();
  Object.assign(server, { api });

  await server.stopBackgroundTask(session, "bg:shell");
  await server.stopBackgroundTask(session, "bg:child");
  await server.stopBackgroundTask(session, "bg:image");

  assert.deepEqual(calls, [
    "shell:shell_1",
    "list:ses_child",
    "job:nested_job:quiet",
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

test("a child that reports completed while being stopped closes as stopped", async () => {
  const task = backgroundTask("bg:child", {
    kind: "subagent",
    childSessionId: "ses_child",
  });
  const session = createTestSession({
    providerThreadId: "ses_parent",
    backgroundTasks: new Map([[task.id, task]]),
  });
  const server = new OpenCodeServer();
  const { api } = stopApi();
  const report = () =>
    subagentReport((type, data) =>
      server["eventRouter"].handleEvent({
        type,
        data: { sessionID: "ses_parent", ...data },
      }),
    );
  Object.assign(server, { api, cancelSessionJobs: report });
  sessionsByProviderId.set("ses_parent", session);
  const { deltas, restore } = captureBridgeDeltas();
  try {
    await server.stopBackgroundTask(session, task.id);
  } finally {
    restore();
    sessionsByProviderId.delete("ses_parent");
  }

  const closes = deltas.filter((delta) => delta.kind === "item.close");
  assert.deepEqual(
    closes.map((delta) => delta.item?.taskStatus),
    ["stopped"],
  );
});

test("a failed job list, cancel, or wait does not block stopping a task", async () => {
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
  const { api, calls } = stopApi({
    jobs: () => {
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
    failWait: true,
    failCancel: true,
  });
  const server = new OpenCodeServer();
  Object.assign(server, {
    api,
    eventRouter: {
      stopBackgroundTask: () => {
        calls.push("settled");
      },
    },
  });

  await server.stopBackgroundTask(session, "bg:child");
  assert.deepEqual(calls, [
    "list:ses_child",
    "job:child_job:quiet",
    "wait:ses_nested",
    "child:ses_child",
    "list:ses_child",
    "wait:ses_child",
    "settled",
  ]);
});

test("retries an empty native skill list with the cold catalog budget", async () => {
  // Empty until the first retry, like a cold Location.
  let calls = 0;
  const server = skillServer(async () => {
    calls += 1;
    return {
      data:
        calls === 1 ? [] : [{ id: "review", path: "/skills/review/SKILL.md" }],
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
