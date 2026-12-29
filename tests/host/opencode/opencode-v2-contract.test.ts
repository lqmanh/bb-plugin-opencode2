// Request and event shapes verified against a live OpenCode service.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  agentOptionChoice,
  alignSessionLocation,
  answerFormFields,
  dynamicToolRow,
  agentSessionOption,
  mapModel,
  metadataFileChanges,
  modelCatalogEntry,
  nativeSkillRoots,
  permissionReplyBody,
  planAgentTransition,
  planFormQuestions,
  planPermissionModeForTurn,
  promptBody,
  referenceMentions,
  resolveModelVariant,
  selectedCommandMention,
  sessionPermissionRules,
  shellExitCode,
  withoutCommandMention,
  workspacePath,
} from "../../support/host-api.js";
import { createFakeOpenCodeClient } from "../../support/opencode-client.fixture.ts";
import { encodeReferenceId } from "../../../src/shared/references.ts";

const docsReferenceItemId = `reference:${encodeReferenceId({
  hostId: "host_1",
  directory: "/repo",
  alias: "docs",
})}`;

const sessionDenyRules = [
  { action: "automation_*", resource: "*", effect: "deny" },
  { action: "opencode_session_create", resource: "*", effect: "deny" },
  { action: "opencode_session_prompt", resource: "*", effect: "deny" },
  { action: "opencode_api", resource: "POST /api/session*", effect: "deny" },
  { action: "opencode_api", resource: "PATCH /api/session*", effect: "deny" },
  { action: "opencode_api", resource: "DELETE /api/session*", effect: "deny" },
  {
    action: "opencode_api",
    resource: "* /api/experimental/automation*",
    effect: "deny",
  },
];
const alwaysDenyRules = [
  { action: "bb_opencode2_*", resource: "*", effect: "deny" },
  ...sessionDenyRules,
];

function mentionPart(
  text: string,
  mentions: Array<{
    name: string;
    source: "command" | "skill";
    start?: number;
  }>,
) {
  return {
    type: "text",
    text,
    mentions: mentions.map(({ name, source, start = 0 }) => ({
      start,
      end: start + name.length + 1,
      resource: { kind: "command", source, trigger: "/", name },
    })),
  };
}

test("accept-edits asks for everything except reads, searches, and edits", () => {
  const rules = sessionPermissionRules({
    permissionMode: "accept-edits",
    disableSubagents: false,
  });
  assert.deepEqual(rules[0], { action: "*", resource: "*", effect: "ask" });
  const matches = (pattern: string, value: string) =>
    new RegExp(
      `^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`,
    ).test(value);
  const effect = (action: string, resource = "*") =>
    // OpenCode evaluates rules in order and the last match wins.
    rules
      .filter(
        (rule) =>
          matches(rule.action, action) && matches(rule.resource, resource),
      )
      .at(-1)?.effect;
  assert.equal(effect("shell"), "ask");
  assert.equal(effect("webfetch"), "ask");
  assert.equal(effect("edit"), "allow");
  assert.equal(effect("read"), "allow");
  assert.equal(effect("read", "*.env"), "ask");
  assert.equal(effect("opencode_api", "POST /api/session/abc/prompt"), "deny");
  assert.equal(
    effect("opencode_api", "GET /api/experimental/automation"),
    "deny",
  );
  assert.notEqual(effect("opencode_api", "GET /api/session"), "deny");
});

test("full mode allows everything and auto keeps OpenCode's agent rules", () => {
  assert.deepEqual(
    sessionPermissionRules({
      permissionMode: "full",
      disableSubagents: false,
    }),
    [{ action: "*", resource: "*", effect: "allow" }, ...alwaysDenyRules],
  );
  assert.deepEqual(
    sessionPermissionRules({ permissionMode: "auto", disableSubagents: false }),
    alwaysDenyRules,
  );
});

test("plan mode keeps file edits denied under every permission mode", () => {
  for (const permissionMode of ["accept-edits", "auto", "full"]) {
    const rules = sessionPermissionRules({
      permissionMode,
      disableSubagents: false,
      planMode: true,
    });
    const edit = rules
      .filter(
        (rule) =>
          (rule.action === "edit" || rule.action === "*") &&
          rule.resource === "*",
      )
      .at(-1);
    assert.equal(edit?.effect, "deny", permissionMode);
  }
});

test("each session sees only its own BB tool server, and subagents are denied", () => {
  const rules = sessionPermissionRules({
    permissionMode: "accept-edits",
    disableSubagents: true,
    dynamicToolServer: "bb_opencode2_abc",
    dynamicToolNames: ["bb_echo"],
  });
  assert.deepEqual(rules.slice(-10), [
    { action: "bb_opencode2_*", resource: "*", effect: "deny" },
    { action: "bb_opencode2_abc_*", resource: "*", effect: "allow" },
    { action: "subagent", resource: "*", effect: "deny" },
    ...sessionDenyRules,
  ]);
});

test("permission replies send `decision`, with a message when rejecting", () => {
  assert.deepEqual(permissionReplyBody("once"), { decision: "once" });
  assert.deepEqual(permissionReplyBody("always"), { decision: "always" });
  const reject = permissionReplyBody("reject");
  assert.equal(reject.decision, "reject");
  assert.match(reject.message ?? "", /denied/);
});

test("moves a resumed or forked session into the thread's workspace", async () => {
  const moves: Array<{ sessionID: string; directory: string }> = [];
  const api = createFakeOpenCodeClient({
    session: {
      move: async (input: { sessionID: string; directory: string }) => {
        moves.push(input);
      },
    },
  });

  await alignSessionLocation(api, "ses_1", "/old", "/new");
  assert.deepEqual(moves, [{ sessionID: "ses_1", directory: "/new" }]);

  // Already in the thread's workspace, trailing slash included.
  await alignSessionLocation(api, "ses_1", "/new/", "/new");
  assert.equal(moves.length, 1);
});

const model = (variants: string[], context?: number) => ({
  providerID: "opencode",
  id: "test-model",
  name: "Test Model",
  variants: variants.map((id) => ({ id })),
  ...(context ? { limit: { context } } : {}),
});

test("maps OpenCode variants to BB reasoning levels, including aliases", () => {
  const entry = modelCatalogEntry(
    model(["thinking", "minimal", "none", "max"], 200_000),
  );
  assert.deepEqual(
    [...entry.variants],
    [
      ["none", "none"],
      ["low", "minimal"],
      ["high", "thinking"],
      ["max", "max"],
    ],
  );
  assert.equal(entry.contextWindow, 200_000);
  // A native level wins over an alias.
  assert.equal(
    modelCatalogEntry(model(["low", "minimal"])).variants.get("low"),
    "low",
  );
});

test("never sends a variant the model does not have", () => {
  const withVariants = modelCatalogEntry(model(["minimal", "high"]));
  const ref = { providerID: "opencode", id: "test-model" };
  assert.deepEqual(
    resolveModelVariant({ ...ref, variant: "low" }, withVariants),
    { ...ref, variant: "minimal" },
  );
  assert.deepEqual(
    resolveModelVariant({ ...ref, variant: "medium" }, withVariants),
    ref,
  );
  assert.deepEqual(
    resolveModelVariant(
      { ...ref, variant: "medium" },
      modelCatalogEntry(model([])),
    ),
    ref,
  );
});

test("defaults to medium effort and marks only the chosen default model", () => {
  const mapped = mapModel(model(["none", "low", "medium", "high"]), true);
  assert.equal(mapped.defaultReasoningEffort, "medium");
  assert.equal(mapped.isDefault, true);
  assert.equal(mapModel(model([]), false).isDefault, false);
  assert.deepEqual(mapModel(model([]), false).supportedReasoningEfforts, [
    { reasoningEffort: "medium", description: "Default" },
  ]);
});

test("reads shell exit codes from v2 tool metadata or content", () => {
  assert.equal(
    shellExitCode({ metadata: { status: "completed", exit: 3 } }),
    3,
  );
  assert.equal(
    shellExitCode({
      content: [
        { type: "text", text: "tick\n" },
        { type: "text", text: "Exit code: 2" },
      ],
    }),
    2,
  );
  assert.equal(
    shellExitCode({
      metadata: { status: "completed", signal: "SIGTERM" },
      content: [{ type: "text", text: "Exit code: 143 (SIGTERM)" }],
    }),
    143,
  );
  assert.equal(shellExitCode({ metadata: { status: "completed" } }), undefined);
});

test("builds file-change rows from OpenCode's edit metadata patches", () => {
  assert.deepEqual(
    metadataFileChanges(
      {
        files: [
          {
            file: "src/a.ts",
            patch: "@@ -1 +1 @@\n-a\n+b\n",
            status: "modified",
          },
          { file: "new.ts", status: "added" },
          { file: "old.ts", status: "deleted" },
          { status: "modified" },
        ],
      },
      "/repo",
    ),
    [
      { path: "src/a.ts", kind: "update", diff: "@@ -1 +1 @@\n-a\n+b\n" },
      { path: "new.ts", kind: "add" },
      { path: "old.ts", kind: "delete" },
    ],
  );
  assert.deepEqual(metadataFileChanges({ truncated: false }, "/repo"), []);
  assert.deepEqual(
    metadataFileChanges(
      {
        files: [
          {
            file: "/repo/a.ts",
            patch: "--- /repo/a.ts\n+++ /repo/a.ts\n",
            status: "modified",
          },
        ],
      },
      "/repo",
    ),
    [{ path: "a.ts", kind: "update", diff: "--- a.ts\n+++ a.ts\n" }],
  );
});

test("reports touched files relative to the workspace", () => {
  assert.equal(workspacePath("/repo", "/repo/src/a.ts"), "src/a.ts");
  assert.equal(workspacePath("/repo", "src/a.ts"), "src/a.ts");
  assert.equal(workspacePath("/repo", "/elsewhere/b.ts"), "/elsewhere/b.ts");
});

test("renders BB dynamic tool calls as the BB tool", () => {
  const presentation = {
    icon: { glyph: "Globe" },
    label: { pending: "Opening page", completed: "Opened page" },
  };
  const tools = [
    {
      name: "browser_open",
      description: "Open a page",
      inputSchema: {},
      presentation,
    },
    { name: "bb_echo", description: "Echo", inputSchema: {} },
  ];
  const row = dynamicToolRow(
    "bb_opencode2_abc",
    tools,
    "bb_opencode2_abc_browser_open",
    {
      url: "https://example.com",
    },
  );
  assert.equal(row?.item.tool, "browser_open");
  assert.deepEqual(row?.presentation, presentation);
  const echo = dynamicToolRow(
    "bb_opencode2_abc",
    tools,
    "bb_opencode2_abc_bb_echo",
    { text: "ping" },
  );
  assert.equal(echo?.item.tool, "bb_echo");
  assert.equal(echo?.presentation.title, "ping");
  assert.equal(
    dynamicToolRow("bb_opencode2_abc", tools, "shell", {}),
    undefined,
  );
});

test("derives BB skill roots from discovered skills and ignores catalog roots on request", () => {
  const base = mkdtempSync(join(tmpdir(), "oc-skills-"));
  const home = join(base, "home", ".agents", "skills");
  const repo = join(base, "repo");
  const project = join(repo, ".opencode", "skills");
  const catalog = join(
    base,
    ".bb",
    "runtime",
    "global-skills",
    "hash",
    "skills",
  );
  const writeSkill = (root: string, name: string) => {
    mkdirSync(join(root, name), { recursive: true });
    writeFileSync(join(root, name, "SKILL.md"), "---\nname: x\n---\n");
  };
  for (const [root, name] of [
    [home, "unslop"],
    [home, "grill-me"],
    [project, "local"],
    [catalog, "inline-vis"],
  ] as const)
    writeSkill(root, name);

  assert.deepEqual(
    nativeSkillRoots(
      [
        { path: "/builtin/opencode.md" },
        { path: join(home, "unslop", "SKILL.md") },
        { path: join(home, "grill-me", "SKILL.md") },
        { path: join(project, "local", "SKILL.md") },
        { path: join(base, "missing", "gone", "SKILL.md") },
        {},
      ],
      repo,
    ),
    [
      { path: home, origin: "user", shape: "skills" },
      { path: project, origin: "project", shape: "skills" },
    ],
  );
  assert.deepEqual(
    nativeSkillRoots(
      [
        { path: join(catalog, "inline-vis", "SKILL.md") },
        { path: join(home, "unslop", "SKILL.md") },
      ],
      null,
      new Set([catalog]),
    ),
    [{ path: home, origin: "user", shape: "skills" }],
  );
});

test("uses native skill mentions across BB and native catalogs", () => {
  const expected = (id: string, native: boolean) => ({
    text: `/${id} this`,
    ...(native
      ? { skills: [{ id, mention: { start: 0, end: 7, text: `/${id}` } }] }
      : {
          files: [
            { uri: `file:///tmp/bb/${id}/SKILL.md`, name: `${id}/SKILL.md` },
          ],
        }),
  });
  const cases = [
    {
      name: "skill in this plugin's catalog",
      id: "review",
      native: "/bb/catalog/review/SKILL.md",
      expected: expected("review", true),
    },
    {
      name: "colliding user skill",
      id: "review",
      native: "/user/skills/review/SKILL.md",
      expected: expected("review", false),
    },
    {
      name: "undefined native path",
      id: "review",
      native: undefined,
      expected: expected("review", false),
    },
    {
      name: "native-only skill",
      id: "unslop",
      native: "/user/skills/unslop/SKILL.md",
      configured: "bb-cli",
      expected: expected("unslop", true),
    },
  ];
  for (const scenario of cases) {
    const configured = scenario.configured ?? "review";
    assert.deepEqual(
      promptBody(
        [
          mentionPart(`/${scenario.id} this`, [
            { name: scenario.id, source: "skill" },
          ]),
        ],
        {
          configuredSkillNames: new Set([configured]),
          ...(configured === "review"
            ? {
                skillFiles: new Map([["review", "/tmp/bb/review/SKILL.md"]]),
              }
            : {}),
          nativeSkills: new Map([[scenario.id, scenario.native]]),
          nativeSkillRoots: new Set(["/bb/catalog"]),
        },
      ),
      scenario.expected,
      scenario.name,
    );
  }
});

test("offers an agent session option whenever OpenCode has a primary agent", () => {
  assert.equal(agentSessionOption([]), undefined);
  assert.deepEqual(
    agentSessionOption([
      { id: "build" },
      { id: "plan" },
      { id: "reviewer", description: "Reviews code" },
    ]),
    {
      type: "select",
      id: "agent",
      label: "Agent",
      description: "OpenCode primary agent",
      value: "build",
      values: [
        { id: "build", label: "build" },
        { id: "plan", label: "plan" },
        { id: "reviewer", label: "reviewer", description: "Reviews code" },
      ],
    },
  );
  assert.equal(
    agentSessionOption([{ id: "build" }, { id: "reviewer" }], "reviewer")
      ?.value,
    "reviewer",
  );
  // A choice that is no longer offered falls back to the default.
  assert.equal(
    agentSessionOption([{ id: "build" }, { id: "reviewer" }], "gone")?.value,
    "build",
  );
});

test("routes only currently listed slash commands and keeps other mentions", () => {
  const input = [
    mentionPart("/review /unslop this change", [
      { name: "review", source: "command" },
      { name: "unslop", source: "skill", start: 8 },
    ]),
  ];
  assert.deepEqual(selectedCommandMention(input, new Set(["review"])), {
    name: "review",
  });
  assert.equal(selectedCommandMention(input, new Set(["init"])), undefined);
  assert.deepEqual(withoutCommandMention(input, "review"), [
    mentionPart("/unslop this change", [{ name: "unslop", source: "skill" }]),
  ]);
});

const formFields = [
  { key: "name", title: "Name", type: "string", required: true },
  { key: "count", title: "Count", type: "integer", minimum: 1 },
  {
    key: "tags",
    title: "Tags",
    type: "multiselect",
    options: [
      { value: "a", label: "A" },
      { value: "b", label: "B" },
    ],
    custom: true,
  },
  { key: "active", title: "Active", type: "boolean" },
];

const freeText = (value: string) => ({ selected: [], freeText: value });

test("plans general forms only when BB can represent their schema", () => {
  const plan = planFormQuestions({
    fields: [
      ...formFields,
      { key: "mode", type: "string", default: "fast", hidden: true },
    ],
  });
  assert.ok(!("error" in plan));
  assert.equal(plan.questions.length, 4);
  assert.deepEqual(plan.hiddenAnswers, { mode: "fast" });
  assert.deepEqual(plan.questions[3], {
    id: "active",
    prompt: "Active",
    shortLabel: "Active",
    multiSelect: false,
    allowFreeText: true,
    options: [
      { value: "true", label: "Yes" },
      { value: "false", label: "No" },
    ],
  });

  const unsupported: Array<[string, Array<Record<string, unknown>>]> = [
    [
      "external field",
      [{ key: "a", type: "external", url: "https://example.com" }],
    ],
    [
      "conditional field",
      [{ key: "a", type: "string", when: [{ key: "b", op: "eq", value: 1 }] }],
    ],
    [
      "more than 10 questions",
      Array.from({ length: 11 }, (_, index) => ({
        key: `q${index}`,
        type: "string",
      })),
    ],
    [
      "more than 4 options",
      [
        {
          key: "a",
          type: "string",
          options: ["1", "2", "3", "4", "5"].map((value) => ({
            value,
            label: value,
          })),
        },
      ],
    ],
    ["hidden-only field", [{ key: "a", type: "string", hidden: true }]],
  ];
  for (const [name, fields] of unsupported)
    assert.ok("error" in planFormQuestions({ fields }), name);

  const select = planFormQuestions({
    fields: [
      {
        key: "mode",
        type: "string",
        options: [
          { value: "fast", label: "Fast" },
          { value: "slow", label: "Slow" },
        ],
      },
    ],
  });
  assert.ok(!("error" in select));
  assert.equal(select.questions[0].allowFreeText, false);
});

test("maps general form answers onto the field types", () => {
  const plan = planFormQuestions({ fields: formFields });
  assert.ok(!("error" in plan));
  const valid = {
    name: freeText("Ada"),
    count: freeText("3"),
    active: { selected: ["true"] },
    tags: { selected: ["a"], freeText: "b" },
  };
  assert.deepEqual(answerFormFields(plan.fields, plan.hiddenAnswers, valid), {
    answer: { name: "Ada", count: 3, active: true, tags: ["a", "b"] },
    summary: ["Name: Ada", "Count: 3", "Tags: a, b", "Active: Yes"],
  });
  for (const [name, answers, error] of [
    [
      "below minimum",
      { ...valid, count: freeText("0") },
      '"count" must be at least 1',
    ],
    [
      "missing required field",
      { count: freeText("3"), active: valid.active, tags: valid.tags },
      'The user left required field "name" unanswered',
    ],
  ] as const) {
    assert.deepEqual(
      answerFormFields(plan.fields, {}, answers),
      { error },
      name,
    );
  }
});

test("rejects answers that violate a form field's format", () => {
  const fields = [
    { key: "email", type: "string", format: "email" },
    { key: "site", type: "string", format: "uri" },
    { key: "day", type: "string", format: "date" },
    { key: "at", type: "string", format: "date-time" },
  ];
  for (const [name, key, value, error] of [
    ["email", "email", "nope", '"email" must be an email address'],
    ["uri", "site", "not a url", '"site" must be a URL'],
    ["date", "day", "2024-02-30", '"day" must be a date (YYYY-MM-DD)'],
    ["date-time", "at", "not a date", '"at" must be a date and time'],
  ]) {
    assert.deepEqual(
      answerFormFields(fields, {}, { [key]: freeText(value) }),
      { error },
      name,
    );
  }
  const valid = {
    email: "ada@example.com",
    site: "https://example.com",
    day: "2024-02-29",
    at: "2024-02-29T10:00:00Z",
  };
  const entries = Object.entries(valid);
  assert.deepEqual(
    answerFormFields(
      fields,
      {},
      Object.fromEntries(entries.map(([key, value]) => [key, freeText(value)])),
    ),
    {
      answer: valid,
      summary: entries.map(([key, value]) => `${key}: ${value}`),
    },
  );
});

test("keeps plan-mode edit denies when a plan turn is steered", () => {
  // The plan turn's own message sets the flag.
  assert.equal(planPermissionModeForTurn(true, true, undefined), true);
  // A steer joins the running plan turn and must keep the denies.
  assert.equal(planPermissionModeForTurn(false, false, true), true);
  // A new ordinary turn leaves plan mode.
  assert.equal(planPermissionModeForTurn(false, true, true), false);
  // A steer outside plan mode stays ordinary.
  assert.equal(planPermissionModeForTurn(false, false, undefined), false);
});

test("maps BB plan mode onto the plan agent for one turn", () => {
  const state = (
    overrides: Partial<Parameters<typeof planAgentTransition>[0]> = {},
  ) => ({
    agent: undefined,
    agentChoice: undefined,
    planMode: undefined,
    agentBeforePlan: undefined,
    ...overrides,
  });
  const steered = state({ agent: "build" });
  assert.equal(planAgentTransition(steered, true, true), "plan");
  assert.equal(steered.planMode, true);
  assert.equal(steered.agentBeforePlan, "build");
  // A steer during the plan turn does not switch back.
  assert.equal(planAgentTransition(steered, false, false), undefined);
  assert.equal(steered.planMode, true);
  // The next ordinary turn returns to the previous agent.
  assert.equal(planAgentTransition(steered, false, true), "build");
  assert.equal(steered.planMode, false);
  assert.equal(steered.agentBeforePlan, undefined);

  const chosen = state({ agent: "build", agentChoice: "reviewer" });
  assert.equal(planAgentTransition(chosen, true, true), "plan");
  chosen.agent = "plan";
  assert.equal(planAgentTransition(chosen, false, true), "reviewer");

  // A worker restart loses the in-memory plan flag but sees the plan agent.
  const restarted = state({ agent: "plan" });
  assert.equal(planAgentTransition(restarted, false, true), "build");
});

test("shows the agent a plan turn returns to", () => {
  const state = (
    overrides: Partial<Parameters<typeof agentOptionChoice>[0]> = {},
  ) => ({
    agent: "build",
    agentChoice: undefined,
    planMode: false,
    agentBeforePlan: undefined,
    ...overrides,
  });
  for (const [name, session, expected] of [
    [
      "plan turn with a chosen agent",
      state({
        agentChoice: "reviewer",
        planMode: true,
        agentBeforePlan: "build",
      }),
      "reviewer",
    ],
    [
      "plan turn without a chosen agent",
      state({ planMode: true, agentBeforePlan: "build" }),
      "build",
    ],
    [
      "ordinary turn with a chosen agent",
      state({ agent: "plan", agentChoice: "reviewer" }),
      "reviewer",
    ],
    ["ordinary turn without a chosen agent", state(), "build"],
  ] as const)
    assert.equal(agentOptionChoice(session), expected, name);
});
test("attaches owned reference mentions and leaves the rest as plain text", () => {
  const referenceFiles = new Map([
    [
      docsReferenceItemId,
      { alias: "docs", path: "/refs/docs", description: "Product docs" },
    ],
  ]);
  const mention = (pluginId: string, start = 0, end = 5) => ({
    start,
    end,
    resource: {
      kind: "plugin",
      pluginId,
      itemId: docsReferenceItemId,
      label: "docs",
    },
  });
  const input = [
    { type: "text", text: "hello" },
    {
      type: "text",
      text: " @docs and more",
      mentions: [mention("opencode2", 1, 6)],
    },
  ];
  assert.deepEqual(
    [...referenceMentions(input)],
    [
      [
        docsReferenceItemId,
        { hostId: "host_1", directory: "/repo", alias: "docs" },
      ],
    ],
  );
  assert.deepEqual(promptBody(input, { referenceFiles }).files, [
    {
      uri: "file:///refs/docs",
      name: "docs",
      description: "Product docs",
      mention: { start: 7, end: 12, text: "@docs" },
    },
  ]);
  const plain = (pluginId: string, files: Map<string, unknown>) =>
    promptBody(
      [{ type: "text", text: "@docs", mentions: [mention(pluginId)] }],
      { referenceFiles: files as never },
    );
  assert.deepEqual(
    plain("another-plugin", referenceFiles),
    { text: "@docs" },
    "another plugin's mention",
  );
  assert.deepEqual(
    plain("opencode2", new Map()),
    { text: "@docs" },
    "unresolved reference",
  );
});
