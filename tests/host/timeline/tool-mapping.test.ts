import assert from "node:assert/strict";
import test from "node:test";
import {
  approvalPermissionReply,
  automaticPermissionReply,
  backgroundTaskDescription,
  backgroundTaskItem,
  backgroundTaskKey,
  backgroundTaskTaskType,
  backgroundTaskUsage,
  forkBoundaryRetainingThrough,
  isManualCompactionTurn,
  itemKeyForOpenItem,
  LOCAL_AGENT_TASK_TYPE,
  manualCompactionOutcomeDeltas,
  manualCompactionStartDeltas,
  MAX_TIMELINE_DELTA_BYTES,
  nextMessageIdAfterCheckpoint,
  parseBackgroundCompletion,
  promptBody,
  providerFailureDeltas,
  revertTargetRetainingThrough,
  steerAcceptedDelta,
  timelineDeltasForEmission,
  toolFailureError,
  toolRow,
  touchedPaths,
} from "../../support/host-api.js";

test("bounds multi-megabyte tool input and output before serializing a BB timeline delta", () => {
  const huge = `start-${"x".repeat(4 * 1024 * 1024)}-end`;
  const [delta] = timelineDeltasForEmission([
    {
      kind: "item.close",
      key: { providerItemId: "call_1", channel: "tool" },
      status: "completed",
      resultText: huge,
      item: {
        type: "tool",
        tool: "write",
        args: {
          path: "src/large.ts",
          content: huge,
          ...Object.fromEntries(
            Array.from({ length: 8 }, (_, index) => [`extra_${index}`, huge]),
          ),
        },
        result: huge,
      },
      providerTurnId: "turn_1",
    },
  ]);
  const serialized = JSON.stringify(delta);
  const item = delta.item as { args: { content: string }; result: string };

  assert.ok(Buffer.byteLength(serialized) <= MAX_TIMELINE_DELTA_BYTES);
  assert.match(item.args.content, /\[truncated /);
  assert.match(item.result, /\[truncated /);
  assert.match(item.result, /start-/);
  assert.match(item.result, /-end/);
});

test("keeps channel-qualified keys when unfinished items are closed", () => {
  assert.deepEqual(itemKeyForOpenItem("message_1", { type: "agentMessage" }), {
    providerItemId: "message_1",
    channel: "agentMessage",
  });
  assert.deepEqual(itemKeyForOpenItem("reasoning_1", { type: "reasoning" }), {
    providerItemId: "reasoning_1",
    channel: "reasoningText",
  });
  assert.deepEqual(itemKeyForOpenItem("tool_1", { type: "command" }), {
    providerItemId: "tool_1",
    channel: "tool",
  });
});

test("projects provider failures as a visible error followed by a failed turn boundary", () => {
  assert.deepEqual(
    providerFailureDeltas({
      providerTurnId: "turn_1",
      error: "This model requires 18+ age confirmation.",
      providerCheckpointId: "msg_1",
    }),
    [
      {
        kind: "provider.error",
        message: "This model requires 18+ age confirmation.",
        providerTurnId: "turn_1",
        settlesTurn: true,
      },
      {
        kind: "turn.boundary",
        status: "failed",
        error: { message: "This model requires 18+ age confirmation." },
        providerCheckpointId: "msg_1",
        providerTurnId: "turn_1",
      },
    ],
  );
});

test("maps OpenCode file reads to BB's native read row", () => {
  assert.equal(
    toolRow("read", { path: "README.md" }, "/repo").item.type,
    "fileRead",
  );
});

test("maps a read of a directory to BB's native file-list row", () => {
  assert.equal(toolRow("read", { path: "." }, "/tmp").item.type, "search");
});

test("maps OpenCode searches and commands to native BB rows", () => {
  for (const [tool, mode] of [
    ["grep", "content"],
    ["glob", "path"],
  ])
    assert.deepEqual(
      toolRow(tool, { pattern: "needle", path: "src" }, "/repo").item,
      { type: "search", mode, query: "needle", path: "src" },
    );
  assert.equal(
    toolRow("shell", { command: "pnpm test" }, "/repo").item.type,
    "command",
  );
});

test("maps OpenCode todos to BB plan steps, titled by the current one", () => {
  const todos = ["completed", "pending", "in_progress", "cancelled"].map(
    (status) => ({ content: `${status} step`, status }),
  );
  const row = toolRow("todowrite", { todos }, "/repo");
  assert.deepEqual(row.item, {
    type: "planSteps",
    steps: [
      { step: "completed step", status: "completed" },
      { step: "pending step", status: "pending" },
      { step: "in_progress step", status: "active" },
    ],
  });
  assert.equal(row.presentation?.title, "in_progress step");
});

test("extracts touched files from write/edit/patch inputs", () => {
  // OpenCode's write tool uses `path`, and step.ended carries no file list,
  // so the bridge records touches from tool input instead.
  assert.deepEqual(
    touchedPaths("write", { path: "/tmp/a.txt", content: "hi" }),
    ["/tmp/a.txt"],
  );
  assert.deepEqual(touchedPaths("edit", { path: "src/b.ts" }), ["src/b.ts"]);
  assert.deepEqual(
    touchedPaths("patch", {
      patchText: "*** Update File: src/a.ts\n*** Add File: src/b.ts\n",
    }),
    ["src/a.ts", "src/b.ts"],
  );
  assert.deepEqual(touchedPaths("read", { path: "README.md" }), []);
  assert.deepEqual(touchedPaths("shell", { command: "ls" }), []);
});

test("surfaces the subagent warning on failure", () => {
  assert.match(
    toolFailureError("subagent", true, "Permission denied"),
    /Native subagents/,
  );
  assert.match(
    toolFailureError("subagent", true, "Permission denied"),
    /Permission denied/,
  );
  assert.match(
    toolFailureError("subagent", true, undefined),
    /Native subagents/,
  );
  assert.equal(toolFailureError("shell", true, "boom"), "boom");
});

test("maps every BB permission mode to the matching OpenCode reply behavior", () => {
  assert.equal(
    automaticPermissionReply("accept-edits", false, "shell"),
    undefined,
  );
  assert.equal(automaticPermissionReply("auto", false, "shell"), "once");
  assert.equal(automaticPermissionReply("full", false, "shell"), "always");
  assert.equal(approvalPermissionReply("allow_once"), "once");
  assert.equal(approvalPermissionReply("allow_for_session"), "always");
  assert.equal(approvalPermissionReply("deny"), "reject");
});

test("rejects native subagent permission requests before every automatic mode", () => {
  for (const permissionMode of ["accept-edits", "auto", "full"] as const) {
    assert.equal(
      automaticPermissionReply(permissionMode, true, "subagent"),
      "reject",
    );
  }
});

test("forwards BB skill mentions to OpenCode's native skill API shape", () => {
  const body = promptBody([
    {
      type: "text",
      text: "/review this",
      mentions: [
        {
          start: 0,
          end: 7,
          resource: {
            kind: "command",
            label: "review",
            name: "review",
            origin: "user",
            source: "skill",
            trigger: "/",
            argumentHint: null,
          },
        },
      ],
    },
  ]);
  assert.deepEqual(body.skills, [
    { id: "review", mention: { start: 0, end: 7, text: "/review" } },
  ]);
});

test("falls back to the configured BB skill file when OpenCode has not discovered it", () => {
  const body = promptBody(
    [
      {
        type: "text",
        text: "/review this",
        mentions: [
          {
            start: 0,
            end: 7,
            resource: {
              kind: "command",
              label: "review",
              name: "review",
              origin: "user",
              source: "skill",
              trigger: "/",
              argumentHint: null,
            },
          },
        ],
      },
    ],
    {
      nativeSkills: new Map([["other", undefined]]),
      skillFiles: new Map([["review", "/tmp/bb-skills/review/SKILL.md"]]),
    },
  );
  assert.deepEqual(body.files, [
    { uri: "file:///tmp/bb-skills/review/SKILL.md", name: "review/SKILL.md" },
  ]);
  assert.equal(body.skills, undefined);
});

test("recognizes only BB's standalone built-in compact command", () => {
  const standalone = [
    {
      type: "text",
      text: "/compact",
      mentions: [
        {
          start: 0,
          end: 8,
          resource: {
            kind: "command",
            label: "compact",
            name: "compact",
            origin: "builtin",
            source: "command",
            trigger: "/",
            argumentHint: null,
          },
        },
      ],
    },
  ];
  assert.equal(isManualCompactionTurn(standalone), true);
  assert.equal(
    isManualCompactionTurn([{ ...standalone[0], text: "/compact please" }]),
    false,
  );
  assert.equal(
    isManualCompactionTurn([
      { ...standalone[0] },
      { type: "localFile", path: "/tmp/a.txt" },
    ]),
    false,
  );
});

test("constructs a complete BB compaction turn", () => {
  assert.deepEqual(
    manualCompactionStartDeltas("request_1", "turn_1", "msg_456").map(
      (delta) => delta.kind,
    ),
    ["turn.open", "input.accepted", "item.open"],
  );
  const completed = manualCompactionOutcomeDeltas({
    providerTurnId: "turn_1",
    messageId: "msg_456",
    status: "completed",
  });
  assert.deepEqual(
    completed.map((delta) => delta.kind),
    ["item.close", "context.compacted", "turn.boundary"],
  );
  const failed = manualCompactionOutcomeDeltas({
    providerTurnId: "turn_1",
    messageId: "msg_456",
    status: "failed",
    error: "no context",
  });
  assert.deepEqual(
    failed.map((delta) => delta.kind),
    ["item.close", "turn.boundary"],
  );
  assert.deepEqual(failed.at(-1), {
    kind: "turn.boundary",
    status: "failed",
    error: { message: "no context" },
    providerTurnId: "turn_1",
  });
});

test("retains through a checkpoint by acting on the following turn", () => {
  const messages = [
    { id: "msg_u1", type: "user" },
    { id: "msg_a1", type: "assistant" },
    { id: "msg_u2", type: "user" },
    { id: "msg_a2", type: "assistant" },
  ];
  // User checkpoints retain the whole turn, including the assistant reply.
  assert.equal(nextMessageIdAfterCheckpoint(messages, "msg_u1"), "msg_u2");
  assert.equal(nextMessageIdAfterCheckpoint(messages, "msg_u2"), undefined);
  assert.equal(nextMessageIdAfterCheckpoint(messages, "msg_a2"), undefined);
  assert.equal(
    nextMessageIdAfterCheckpoint(messages, "msg_missing"),
    undefined,
  );
  assert.deepEqual(forkBoundaryRetainingThrough(messages, "msg_u1"), {
    before: "msg_u2",
  });
  assert.deepEqual(forkBoundaryRetainingThrough(messages, "msg_u2"), {});
  assert.deepEqual(forkBoundaryRetainingThrough(messages, "msg_a2"), {});
  assert.deepEqual(forkBoundaryRetainingThrough(messages, undefined), {});
  assert.deepEqual(forkBoundaryRetainingThrough(messages, "msg_missing"), {
    before: "msg_missing",
  });
  assert.equal(revertTargetRetainingThrough(messages, "msg_u1"), "msg_u2");
  assert.equal(revertTargetRetainingThrough(messages, "msg_u2"), undefined);
  assert.equal(revertTargetRetainingThrough(messages, "msg_a2"), undefined);
  assert.equal(
    revertTargetRetainingThrough(messages, "msg_missing"),
    "msg_missing",
  );
});

test("confirms steered input so BB clears Steer pending", () => {
  assert.deepEqual(steerAcceptedDelta("client_1", "turn_1"), {
    kind: "input.accepted",
    clientRequestId: "client_1",
    providerTurnId: "turn_1",
  });
});

test("maps background shells and subagents to visible task rows", () => {
  const shell = backgroundTaskItem({
    familyId: backgroundTaskKey("call_shell"),
    taskType: backgroundTaskTaskType("shell"),
    description: backgroundTaskDescription("shell", { command: "npm test" }),
    outputFile: "/tmp/shell.out",
  });
  assert.deepEqual(shell, {
    type: "backgroundTask",
    familyId: "bg:call_shell",
    taskType: "local_bash",
    description: "npm test",
    status: "pending",
    taskStatus: "running",
    skipTranscript: false,
    foreground: false,
    outputFile: "/tmp/shell.out",
  });

  const agent = backgroundTaskItem({
    familyId: backgroundTaskKey("call_agent"),
    taskType: backgroundTaskTaskType("subagent"),
    description: backgroundTaskDescription("subagent", {
      agent: "explore",
      description: "List files",
    }),
  });
  assert.equal(agent.taskType, LOCAL_AGENT_TASK_TYPE);
  assert.equal(agent.description, "explore: List files");
  assert.equal(agent.skipTranscript, false);
  assert.equal(agent.foreground, false);
  assert.equal("outputFile" in agent, false);
});

test("parses background completion reports", () => {
  // OpenCode does not escape attributes, so a command may contain `>`.
  const shellText =
    '<background-result kind="shell" id="job_1" state="completed" command="npm test 2>&1">\nok\n</background-result>';
  assert.deepEqual(
    parseBackgroundCompletion({
      text: shellText,
      metadata: {
        source: "shell",
        shellID: "shell_1",
        jobID: "job_1",
        state: "completed",
        exit: 0,
      },
    }),
    {
      kind: "shell",
      id: "shell_1",
      state: "completed",
      text: "ok",
      exit: 0,
    },
  );

  assert.deepEqual(
    parseBackgroundCompletion({
      text: '<background-result kind="subagent" sessionID="ses_child" state="error" description="List files">\nboom\n</background-result>',
      metadata: { source: "subagent", childID: "ses_child" },
    }),
    {
      kind: "subagent",
      id: "ses_child",
      state: "error",
      text: "boom",
    },
  );

  assert.deepEqual(
    parseBackgroundCompletion({
      text: '<background-result kind="subagent" sessionID="ses_child" state="running" description="List files">\nstarted\n</background-result>',
      metadata: {
        source: "subagent",
        childID: "ses_child",
        state: "completed",
      },
    }),
    {
      kind: "subagent",
      id: "ses_child",
      state: "running",
      text: "started",
    },
  );

  assert.deepEqual(
    parseBackgroundCompletion({
      text: `<background-result kind="subagent" sessionID="ses_child" state="completed" description="Compare a > b">\nThe shell said:\n${shellText}\n</background-result>`,
      metadata: {
        source: "subagent",
        childID: "ses_child",
        agent: "subagent",
        state: "completed",
      },
    }),
    {
      kind: "subagent",
      id: "ses_child",
      state: "completed",
      text: `The shell said:\n${shellText}`,
    },
  );

  assert.equal(parseBackgroundCompletion({ text: "plain" }), undefined);
});

test("parses image generation completion reports", () => {
  const completed = [
    {
      body: "Image request finished. Saved image: /tmp/cat.png (mock/image).",
      stem: "/tmp/cat",
      paths: ["/tmp/cat.png"],
    },
    {
      body: "Image request finished. Saved 2 images: /tmp/cat, big (1).png, /tmp/cat, big (1)-1.jpg (mock/image).\nUse the read tool on these paths to view the images.",
      stem: "/tmp/cat, big (1)",
      paths: ["/tmp/cat, big (1).png", "/tmp/cat, big (1)-1.jpg"],
    },
    {
      body: "Saved 2 of 3 images: /tmp/dog, old (2).png, /tmp/dog, old (2)-1.jpg (mock/image); stopped at /tmp/dog, old (2)-2.png: disk full.\nNote: Image 2 of 3 was withheld.\nUse the read tool on the saved paths to view the images.",
      stem: "/tmp/dog, old (2)",
      paths: ["/tmp/dog, old (2).png", "/tmp/dog, old (2)-1.jpg"],
    },
    {
      body: "Image request finished. Saved 2 images: /tmp/one.png, /tmp/two.png (mock/image).\nUse the read tool on these paths to view the images.",
      stem: "/tmp/one",
      paths: ["/tmp/one.png"],
    },
  ];
  for (const { body, stem, paths } of completed) {
    assert.deepEqual(
      parseBackgroundCompletion({
        text: `<background-result kind="image" id="image_1" state="completed">\n${body}\n</background-result>`,
        metadata: {
          source: "generate_image",
          jobID: "image_1",
          state: "completed",
          path: stem,
        },
      }),
      {
        kind: "image",
        id: "image_1",
        state: "completed",
        text: body,
        paths,
        stem,
      },
    );
  }

  assert.deepEqual(
    parseBackgroundCompletion({
      text: '<background-result kind="image" id="image_2" state="error">\nImage request failed for /tmp/dog: rate limited\n</background-result>',
      metadata: {
        source: "generate_image",
        jobID: "image_2",
        state: "error",
        path: "/tmp/dog",
      },
    }),
    {
      kind: "image",
      id: "image_2",
      state: "error",
      text: "Image request failed for /tmp/dog: rate limited",
      stem: "/tmp/dog",
    },
  );
});

test("emits backgroundTask usage only when all three fields are available", () => {
  assert.equal(backgroundTaskUsage(undefined, 100, 200), undefined);
  assert.deepEqual(
    backgroundTaskUsage(
      { input: 1, output: 2, reasoning: 3, cacheRead: 4, cacheWrite: 5 },
      100,
      250,
    ),
    { totalTokens: 15, toolUses: 0, durationMs: 150 },
  );
  assert.deepEqual(
    backgroundTaskUsage(
      { input: 1, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      250,
      100,
    ),
    { totalTokens: 1, toolUses: 0, durationMs: 0 },
  );
});
