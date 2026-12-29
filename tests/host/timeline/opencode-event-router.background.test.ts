import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { createFakeOpenCodeApi } from "../../support/opencode-client.fixture.ts";
import {
  backgroundFixture,
  backgroundTaskClose,
  backgroundTaskOpen,
  completeShell,
  delegationClose,
  emptyApi,
  imageTaskClose,
  startImageTask,
  startShellTask,
  startSubagentTask,
  subagentReport,
  usagePayload,
} from "./opencode-event-router.fixture.ts";
import { nextTick, withMockTimers } from "../../support/async.ts";
import type { OpenCodeRecord } from "../../../src/host/types.ts";

// OpenCode's not-found guards only check `_tag`.
const shellNotFound = () => ({ _tag: "ShellNotFoundError" });
const sessionNotFound = () => ({ _tag: "SessionNotFoundError" });

function shellInfo(overrides: OpenCodeRecord = {}) {
  return { id: "shell_1", status: "exited", ...overrides };
}

function childSession(overrides: OpenCodeRecord = {}) {
  return {
    id: "ses_child",
    time: { created: 1, updated: 2 },
    ...overrides,
  };
}

const shellOutput = (output: string) => ({ data: { output } });

const jobList = (jobs: OpenCodeRecord[] = []) => ({
  job: { list: async () => jobs },
});
const runningChildJob = { kind: "subagent", childSessionID: "ses_child" };

type Api = Parameters<typeof backgroundFixture>[0];

async function reconcile(
  api: Api,
  start: (
    event: ReturnType<typeof backgroundFixture>["event"],
  ) => Promise<unknown>,
) {
  const { emitted, event, router, session } = backgroundFixture(api);
  await start(event);
  await router.finish(session, "completed");
  const before = emitted.length;
  await router.reconcileBackgroundTasks(session);
  return { close: backgroundTaskClose(emitted, before) };
}

const reconcileShell = (api: Api) =>
  reconcile(api, (event) => startShellTask(event, { command: "true" }));

const reconcileSubagent = (api: Api) =>
  reconcile(api, (event) => startSubagentTask(event));

test("maps an explicit background shell to one local_bash task row", async () => {
  const { emitted, event, session } = backgroundFixture();

  await startShellTask(event, {
    command: "npm test",
    shellStarted: true,
    progress: true,
    outputFile: "/tmp/shell.out",
    success: false,
  });
  await completeShell(event, {
    via: "synthetic",
    text: "ok",
    command: "npm test",
  });

  const opens = emitted.filter(
    (delta) => delta.kind === "item.open" && delta.item.type !== "agentMessage",
  );
  assert.equal(opens.length, 1);
  assert.equal(opens[0].item.type, "backgroundTask");
  assert.equal(opens[0].item.taskType, "local_bash");
  assert.equal(opens[0].item.familyId, "bg:call_shell");
  assert.equal(opens[0].item.skipTranscript, false);
  assert.equal(opens[0].item.foreground, false);
  assert.equal(
    emitted.some((delta) => delta.item?.type === "command"),
    false,
  );

  const progress = emitted.find(
    (delta) => delta.kind === "item.progress" && delta.snapshot,
  );
  assert.equal(progress?.snapshot.outputFile, "/tmp/shell.out");
  assert.equal(progress?.snapshot.stoppable, true);
  const close = backgroundTaskClose(emitted);
  assert.equal(close?.status, "completed");
  assert.equal(close?.item.taskStatus, "completed");
  assert.equal(close?.item.summary, "ok");
  assert.equal(close?.item.outputFile, "/tmp/shell.out");
  assert.equal(close?.item.stoppable, true);
  assert.equal("providerTurnId" in (close ?? {}), false);
  assert.equal(session.backgroundTasks.get("bg:call_shell")?.settled, true);
});

test("maps a subagent call and reads child usage at its final report", async () => {
  const { emitted, event, session } = backgroundFixture();

  await startSubagentTask(event);
  await event("session.usage.updated", {
    sessionID: "ses_child",
    tokens: usagePayload(1, 2, 3, 4, 5),
  });
  await subagentReport(event, { text: "Done." });

  const open = backgroundTaskOpen(emitted);
  assert.equal(open?.item.taskType, "local_agent");
  const close = backgroundTaskClose(emitted);
  assert.equal(close?.item.summary, "Done.");
  assert.equal(close?.item.taskStatus, "completed");
  assert.equal(close?.item.usage?.totalTokens, 15);
  assert.equal(close?.item.usage?.toolUses, 0);
  assert.ok((close?.item.usage?.durationMs ?? -1) >= 0);
  assert.equal(session.backgroundTasks.get("bg:call_sub")?.settled, true);
});

test("settles a completed report whose answer quotes the running heading", async () => {
  const { emitted, event, session } = backgroundFixture();

  await startSubagentTask(event);
  await subagentReport(event, {
    state: "completed",
    text: "The log said:\n\nBackground work still running:\n- shell (shell_1): sleep 20",
  });

  const close = backgroundTaskClose(emitted);
  assert.equal(close?.status, "completed");
  assert.equal(close?.item.taskStatus, "completed");
  assert.equal(session.backgroundTasks.get("bg:call_sub")?.settled, true);
});

test("routes a nested child's permission and form to the top-level task", async () => {
  const requests: OpenCodeRecord[] = [];
  const permissionReplies: OpenCodeRecord[] = [];
  const formReplies: OpenCodeRecord[] = [];
  const api = createFakeOpenCodeApi({
    permission: {
      reply: async (input: OpenCodeRecord) => {
        permissionReplies.push(input);
      },
    },
    session: {
      form: {
        reply: async (input: OpenCodeRecord) => {
          formReplies.push(input);
        },
      },
    },
  });
  const { emitted, event, router, session } = backgroundFixture(api, {
    requestInteraction: async (_method, params) => {
      requests.push(params);
      return params.payload?.kind === "approval"
        ? { decision: "allow_once" }
        : { kind: "user_answer", answers: { name: { freeText: "Ada" } } };
    },
  });

  await startSubagentTask(event);
  await event("session.tool.progress", {
    sessionID: "ses_child",
    id: "call_grand",
    metadata: { sessionID: "ses_grand", status: "running" },
  });
  await event("permission.asked", {
    sessionID: "ses_grand",
    id: "per_1",
    action: "read",
    message: "read?",
  });
  await event("form.created", {
    sessionID: "ses_grand",
    form: {
      id: "form_1",
      metadata: { kind: "question", tool: { id: "call_q" } },
      fields: [{ key: "name", type: "string", description: "Your name" }],
    },
  });
  await nextTick();

  assert.equal(requests.length, 2);
  assert.equal(requests[0].turnId, null);
  assert.deepEqual(permissionReplies, [
    { sessionID: "ses_grand", requestID: "per_1", decision: "once" },
  ]);
  assert.equal(formReplies.length, 1);
  assert.equal(formReplies[0].sessionID, "ses_grand");
  const row = emitted.find(
    (delta) =>
      delta.key?.providerItemId === "form:form_1" &&
      delta.kind === "item.close",
  );
  assert.equal(row?.key.parentRef, "bg:call_sub");

  // The nested child's own execution must not settle the top-level task.
  await withMockTimers(async () => {
    await event("session.execution.succeeded", { sessionID: "ses_grand" });
    mock.timers.tick(5_000);
  });
  assert.equal(session.backgroundTasks.get("bg:call_sub")?.settled, false);

  await router.finish(session, "completed");
});

test("converts a running foreground shell into a background task row", async () => {
  const { emitted, event } = backgroundFixture();

  await startShellTask(event, { background: false, command: "npm test" });

  const commandClose = emitted.find(
    (delta) => delta.kind === "item.close" && delta.item.type === "command",
  );
  assert.equal(commandClose?.status, "completed");
  assert.match(
    commandClose?.item.aggregatedOutput ?? "",
    /Moved to background/,
  );
  const taskOpen = backgroundTaskOpen(emitted);
  assert.equal(taskOpen?.item.taskType, "local_bash");
  assert.equal(taskOpen?.item.familyId, "bg:call_shell");
});

test("buffers a completion that arrives before the tool success", async () => {
  const { emitted, event, session } = backgroundFixture();

  const { succeed } = await startShellTask(event, {
    command: "true",
    success: false,
  });
  await completeShell(event, { via: "synthetic", text: "ok" });
  await succeed();

  const close = backgroundTaskClose(emitted);
  assert.equal(close?.status, "completed");
  assert.equal(close?.item.summary, "ok");
  assert.equal(session.backgroundTasks.get("bg:call_shell")?.settled, true);
});

test("keeps late background completions after the spawning turn finishes", async () => {
  const { emitted, event, router, session } = backgroundFixture();

  await startShellTask(event, { command: "sleep 1" });
  await router.finish(session, "completed");
  const before = emitted.length;
  await completeShell(event, {
    via: "synthetic",
    text: "done",
    command: "sleep 1",
  });

  const close = backgroundTaskClose(emitted, before);
  assert.equal(close?.status, "completed");
  assert.equal("providerTurnId" in (close ?? {}), false);
});

test("routes a background child's permission and form after the parent turn ends", async () => {
  const requests: OpenCodeRecord[] = [];
  const permissionReplies: OpenCodeRecord[] = [];
  const formReplies: OpenCodeRecord[] = [];
  const api = createFakeOpenCodeApi({
    permission: {
      reply: async (input: OpenCodeRecord) => {
        permissionReplies.push(input);
      },
    },
    session: {
      form: {
        reply: async (input: OpenCodeRecord) => {
          formReplies.push(input);
        },
      },
    },
  });
  const { emitted, event, router, session } = backgroundFixture(api, {
    requestInteraction: async (_method, params) => {
      requests.push(params);
      return params.payload?.kind === "approval"
        ? { decision: "allow_once" }
        : { kind: "user_answer", answers: { name: { freeText: "Ada" } } };
    },
  });

  await startSubagentTask(event);
  await router.finish(session, "completed");
  await event("permission.asked", {
    sessionID: "ses_child",
    id: "per_1",
    action: "read",
    message: "read?",
  });
  await event("form.created", {
    sessionID: "ses_child",
    form: {
      id: "form_1",
      sessionID: "ses_child",
      metadata: { kind: "question", tool: { id: "call_q" } },
      fields: [{ key: "name", type: "string", description: "Your name" }],
    },
  });
  await nextTick();

  assert.equal(requests.length, 2);
  assert.deepEqual(
    requests.map((request) => request.turnId),
    [null, null],
  );
  assert.equal(requests[0].threadId, "bb-thread");
  assert.deepEqual(permissionReplies, [
    { sessionID: "ses_child", requestID: "per_1", decision: "once" },
  ]);
  assert.equal(formReplies.length, 1);
  assert.equal(formReplies[0].sessionID, "ses_child");
  const row = emitted.find(
    (delta) =>
      delta.key?.providerItemId === "form:form_1" &&
      delta.kind === "item.close",
  );
  assert.equal(row?.key.parentRef, "bg:call_sub");
  assert.equal(row?.status, "completed");
});

test("does not create a background task for a denied subagent", async () => {
  const { emitted, event } = backgroundFixture(emptyApi, undefined, {
    disableSubagents: true,
  });

  await startSubagentTask(event, { success: false });
  await event("session.tool.failed", {
    id: "call_sub",
    error: { message: "Native subagents are disabled" },
  });

  assert.equal(
    emitted.some((delta) => delta.item?.type === "backgroundTask"),
    false,
  );
  const delegation = delegationClose(emitted);
  assert.equal(delegation?.status, "failed");
  assert.match(delegation?.item.summary ?? "", /Native subagents/);
});

test("reconciles shell tasks from OpenCode status", async (t) => {
  type ShellScenario = {
    name: string;
    shell?: OpenCodeRecord;
    getError?: unknown;
    close?: string;
    task?: string;
    summary?: string;
    error?: RegExp;
  };
  const scenarios: ShellScenario[] = [
    {
      name: "exited zero",
      shell: { status: "exited", exit: 0 },
      close: "completed",
      task: "completed",
      summary: "output",
    },
    {
      name: "exited non-zero",
      shell: { status: "exited", exit: 7 },
      close: "failed",
      task: "failed",
      summary: "output",
      error: /Exited with code 7/,
    },
    {
      name: "timeout",
      shell: { status: "timeout" },
      close: "failed",
      task: "failed",
      summary: "output",
      error: /timed out/,
    },
    {
      name: "killed",
      shell: { status: "killed" },
      close: "interrupted",
      task: "stopped",
      summary: "output",
    },
    { name: "running", shell: { status: "running" } },
    { name: "get failure", getError: new Error("shell service unavailable") },
    {
      name: "missing",
      getError: shellNotFound(),
      close: "interrupted",
      task: "stopped",
      summary: "Shell is no longer available in OpenCode",
      error: /no longer available/,
    },
  ];

  for (const scenario of scenarios) {
    await t.test(scenario.name, async () => {
      const { close } = await reconcileShell(
        createFakeOpenCodeApi({
          shell: {
            get: async () => {
              if (scenario.getError) throw scenario.getError;
              return { data: shellInfo(scenario.shell ?? {}) };
            },
            output: async () => shellOutput("output"),
          },
        }),
      );

      if (!scenario.close) {
        assert.equal(close, undefined);
        return;
      }
      assert.equal(close?.status, scenario.close);
      assert.equal(close?.item?.taskStatus, scenario.task);
      assert.equal(close?.item?.summary, scenario.summary);
      if (scenario.error)
        assert.match(close?.item?.error ?? "", scenario.error);
    });
  }
});

test("reconciles subagent tasks from session state", async (t) => {
  type SubagentScenario = {
    name: string;
    get: (call: number) => OpenCodeRecord;
    active?: OpenCodeRecord;
    jobs?: OpenCodeRecord[];
    close?: string;
    task?: string;
    summary?: string | null;
    error?: RegExp;
  };
  const staleTime = { created: 1, updated: 3, busy: 3, idle: 2 };
  const scenarios: SubagentScenario[] = [
    {
      name: "succeeded outcome",
      get: () => childSession({ outcome: "succeeded" }),
      close: "completed",
      task: "completed",
      summary: null,
    },
    {
      name: "failed outcome",
      get: () => childSession({ outcome: "failed" }),
      close: "failed",
      task: "failed",
      summary: null,
      error: /Background task failed/,
    },
    {
      name: "interrupted outcome",
      get: () => childSession({ outcome: "interrupted" }),
      close: "interrupted",
      task: "stopped",
      summary: null,
    },
    {
      name: "idle child whose own subagent still runs",
      get: () => childSession({ outcome: "succeeded" }),
      jobs: [runningChildJob],
    },
    {
      name: "busy child keeps stale outcome open",
      get: () => childSession({ outcome: "succeeded", time: staleTime }),
      active: { ses_child: {} },
    },
    {
      name: "busy child later inactive",
      get: () => childSession({ outcome: "succeeded", time: staleTime }),
      active: {},
      close: "interrupted",
      task: "stopped",
      summary: "Subagent is no longer running in OpenCode",
      error: /no longer running/,
    },
    {
      name: "late outcome on re-read",
      get: (call) =>
        call === 0
          ? childSession({ time: { created: 1, updated: 3, busy: 3 } })
          : childSession({
              outcome: "succeeded",
              time: { created: 1, updated: 4, busy: 3, idle: 4 },
            }),
      active: {},
      close: "completed",
      task: "completed",
      summary: null,
    },
    {
      name: "inactive child without outcome",
      get: () => childSession(),
      active: {},
      close: "interrupted",
      task: "stopped",
      summary: "Subagent is no longer running in OpenCode",
      error: /no longer running/,
    },
    {
      name: "missing session",
      get: () => {
        throw sessionNotFound();
      },
      close: "interrupted",
      task: "stopped",
      summary: "Subagent session is no longer available in OpenCode",
      error: /no longer available/,
    },
    {
      name: "other session.get failure",
      get: () => {
        throw new Error("session service unavailable");
      },
    },
  ];

  for (const scenario of scenarios) {
    await t.test(scenario.name, async () => {
      let reads = 0;
      const { close } = await reconcileSubagent(
        createFakeOpenCodeApi({
          session: {
            get: async () => scenario.get(reads++),
            active: async () => scenario.active ?? {},
          },
          experimental: jobList(scenario.jobs),
        }),
      );

      if (!scenario.close) {
        assert.equal(close, undefined);
        return;
      }
      assert.equal(close?.status, scenario.close);
      assert.equal(close?.item?.taskStatus, scenario.task);
      assert.equal(close?.item?.summary, scenario.summary ?? undefined);
      if (scenario.error)
        assert.match(close?.item?.error ?? "", scenario.error);
    });
  }
});

test("keeps reconciling other tasks after a session.active failure", async () => {
  const api = createFakeOpenCodeApi({
    shell: {
      get: async () => {
        throw shellNotFound();
      },
    },
    session: {
      get: async () => childSession(),
      active: async () => {
        throw new Error("active failed");
      },
    },
  });
  const { emitted, event, router, session } = backgroundFixture(api);

  await startSubagentTask(event);
  await startShellTask(event, { command: "true" });
  await router.finish(session, "completed");
  const before = emitted.length;
  await router.reconcileBackgroundTasks(session);

  assert.equal(session.backgroundTasks.get("bg:call_sub")?.settled, false);
  assert.equal(session.backgroundTasks.get("bg:call_shell")?.settled, true);
  assert.equal(
    backgroundTaskClose(emitted, before)?.key?.providerItemId,
    "bg:call_shell",
  );
});

test("keeps a task open through a running report and settles on the final one", async () => {
  const { emitted, event, session } = backgroundFixture();

  await startSubagentTask(event);
  await withMockTimers(async () => {
    await event("session.execution.succeeded", { sessionID: "ses_child" });
    await subagentReport(event, { state: "running", text: "child started" });
    mock.timers.tick(1_100);
  });

  assert.equal(backgroundTaskClose(emitted), undefined);
  assert.equal(session.backgroundTasks.get("bg:call_sub")?.settled, false);

  await subagentReport(event, { text: "Done." });

  const close = backgroundTaskClose(emitted);
  assert.equal(close?.status, "completed");
  assert.equal(close?.item.summary, "Done.");
  assert.equal(session.backgroundTasks.get("bg:call_sub")?.settled, true);
});

test("opens a new task row when a follow-up job reports again", async () => {
  const { emitted, event, session } = backgroundFixture();

  await startSubagentTask(event, { callId: "call_first" });
  await subagentReport(event, { text: "First." });
  await startSubagentTask(event, {
    callId: "call_second",
    sessionID: "ses_child",
  });
  await subagentReport(event, { state: "running", text: "Second start." });
  await subagentReport(event, { text: "Second." });

  const opens = emitted.filter(
    (delta) =>
      delta.kind === "item.open" && delta.item?.type === "backgroundTask",
  );
  const closes = emitted.filter(
    (delta) =>
      delta.kind === "item.close" && delta.item?.type === "backgroundTask",
  );
  assert.deepEqual(
    opens.map((delta) => delta.key.providerItemId),
    ["bg:call_first", "bg:call_second"],
  );
  assert.deepEqual(
    closes.map((delta) => delta.key.providerItemId),
    ["bg:call_first", "bg:call_second"],
  );
  assert.equal(session.backgroundTasks.get("bg:call_first")?.settled, true);
  assert.equal(session.backgroundTasks.get("bg:call_second")?.settled, true);
});

test("settles an idle child without a report only once its job ends", async () => {
  const jobs: OpenCodeRecord[] = [runningChildJob];
  const { emitted, event, session } = backgroundFixture(
    createFakeOpenCodeApi({ experimental: jobList(jobs) }),
  );
  const goIdle = () =>
    withMockTimers(async () => {
      await event("session.execution.succeeded", { sessionID: "ses_child" });
      mock.timers.tick(1_100);
    }).then(nextTick);

  await startSubagentTask(event);
  await goIdle();
  assert.equal(backgroundTaskClose(emitted), undefined);

  jobs.length = 0;
  await goIdle();

  const close = backgroundTaskClose(emitted);
  assert.equal(close?.status, "completed");
  assert.equal(session.backgroundTasks.get("bg:call_sub")?.settled, true);
});

test("closes open task rows as interrupted when the thread stops", async () => {
  const { emitted, event, router, session } = backgroundFixture();

  await startShellTask(event, { command: "sleep 1" });
  await startImageTask(event);
  router.interruptBackgroundTasks(session, "Thread stopped");

  const close = backgroundTaskClose(emitted);
  assert.equal(close?.status, "interrupted");
  assert.equal(close?.item.taskStatus, "stopped");
  assert.equal(session.backgroundTasks.get("bg:call_shell")?.settled, true);

  const image = imageTaskClose(emitted);
  assert.equal(image?.status, "interrupted");
  assert.equal(session.backgroundTasks.get("bg:call_image")?.settled, true);
});

test("closes a background shell when OpenCode reports it exited", async () => {
  for (const scenario of [
    { name: "shell.exited", via: "shell.exited" as const, text: undefined },
    {
      name: "session.shell.ended with output",
      via: "session.shell.ended" as const,
      text: "done",
    },
  ]) {
    const { emitted, event } = backgroundFixture();
    await startShellTask(event, { command: "true" });
    await completeShell(event, { via: scenario.via, text: scenario.text });
    const close = backgroundTaskClose(emitted);
    assert.equal(close?.status, "completed", scenario.name);
    assert.equal(close?.item.taskStatus, "completed", scenario.name);
    if (scenario.text)
      assert.equal(close?.item.summary, scenario.text, scenario.name);
  }
});
