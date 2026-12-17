import assert from "node:assert/strict";
import test, { mock } from "node:test";
import type { OpenCodeClient } from "@opencode/client";
import {
  createFakePluginHost,
  makeHostResponse,
  type ExperimentalFakeHostRpcCall,
} from "@get-bb/plugin-sdk/testing";
import { createFakeOpenCodeClient } from "../support/opencode-client.fixture.ts";
import plugin from "../../src/server/index.ts";
import {
  drainRetries,
  retryWithMockTimers,
  withMockTimers,
} from "../support/async.ts";
import {
  aggregateUsageSnapshots,
  getProviderUsage,
  listProviderUsage,
  providerUsageAggregate,
  usageSourceStatus,
} from "../../src/host/opencode/opencode-usage.ts";
import {
  parseUsageResourceId,
  providerUsageRpcContract,
  usageResourceFromSnapshot,
  usageResourceId,
  usageResources,
  type ProviderUsageResourcePayload,
} from "../../src/server/provider-usage.ts";
import {
  OPENCODE_PROVIDER_ID,
  type UsageErrorCode,
  type UsageSnapshot,
} from "../../src/shared/settings-contract.ts";

type RpcCall = {
  rpcID: string;
  method: string;
  location?: { directory?: string };
  input?: unknown;
};

const providers = [
  {
    providerID: "anthropic",
    providerName: "Anthropic",
    accountLabel: "a@example.com",
    accountKey: "anthropic:a",
  },
  { providerID: "openai", providerName: "OpenAI", accountKey: null },
];

const usagePlugin = {
  id: "opencode-usage",
  source: { type: "package", target: "opencode-usage", version: "1.2.3" },
  features: { rpc: true },
  state: { status: "active" },
};

const readyStatus = {
  status: "ready" as const,
  statusMessage: null,
  installedVersion: "2.3.0",
  latestVersion: "2.3.0",
  minimumSupportedVersion: "2.3.0",
  loginCommand: "opencode2 auth login",
};

const rpcNotRegistered = {
  type: "rpc.unavailable",
  message: "RPC is unavailable: opencode-usage",
};

type FakeApiOptions = {
  plugins?: unknown[] | ((call: number) => unknown[]);
  pluginError?: unknown;
  output?: unknown;
  rpcError?: unknown | ((call: number) => unknown);
};

function fakeApi(options: FakeApiOptions): {
  api: () => Promise<OpenCodeClient>;
  pluginCalls: unknown[];
  rpcCalls: RpcCall[];
} {
  const pluginCalls: unknown[] = [];
  const rpcCalls: RpcCall[] = [];
  const client = createFakeOpenCodeClient({
    plugin: {
      list: async (input: unknown) => {
        const call = pluginCalls.length;
        pluginCalls.push(input);
        if (options.pluginError !== undefined) throw options.pluginError;
        const plugins =
          typeof options.plugins === "function"
            ? options.plugins(call)
            : (options.plugins ?? []);
        return { data: plugins };
      },
    },
    rpc: {
      call: async (input: RpcCall) => {
        const call = rpcCalls.length;
        rpcCalls.push(input);
        const error =
          typeof options.rpcError === "function"
            ? options.rpcError(call)
            : options.rpcError;
        if (error !== undefined) throw error;
        return { output: options.output };
      },
    },
  });
  return { api: async () => client, pluginCalls, rpcCalls };
}

function sourceStatus(options: FakeApiOptions, cwd = "/repo") {
  return usageSourceStatus(fakeApi(options).api, cwd);
}

function snapshot(overrides: Partial<UsageSnapshot> = {}): UsageSnapshot {
  return {
    providerID: "anthropic",
    providerName: "Anthropic",
    accountLabel: "a@example.com",
    accountKey: "anthropic:a",
    fetchedAt: 1234,
    windows: [
      {
        id: "rolling",
        label: "5h",
        percent: 42,
        resetsAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    ...overrides,
  };
}

function usageError(code: UsageErrorCode, message: string): UsageSnapshot {
  return snapshot({ error: { code, message } });
}

test("lists providers without fetching quota and reports unusable plugins", async () => {
  const list = fakeApi({ output: { providers } });

  assert.deepEqual(await listProviderUsage(list.api, "/repo"), {
    available: true,
    providers,
  });
  assert.deepEqual(list.rpcCalls, [
    {
      rpcID: "opencode-usage",
      method: "list",
      location: { directory: "/repo" },
      input: {},
    },
  ]);

  const failed = fakeApi({ rpcError: new Error("rpc unavailable") });
  assert.equal((await listProviderUsage(failed.api, "/repo")).available, false);
});

test("reports the opencode-usage source status", async () => {
  const cwd = "/usage-status";
  const active = fakeApi({ plugins: [usagePlugin], output: { providers } });
  assert.deepEqual(await usageSourceStatus(active.api, cwd), {
    status: "active",
    source: "opencode-usage",
    version: "1.2.3",
    providerCount: 2,
  });
  assert.deepEqual(active.pluginCalls, [{ location: { directory: cwd } }]);

  assert.deepEqual(
    await sourceStatus(
      { plugins: [usagePlugin], output: { providers: [] } },
      cwd,
    ),
    {
      status: "no_accounts",
      source: "opencode-usage",
      version: "1.2.3",
      providerCount: 0,
    },
  );

  assert.deepEqual(
    await sourceStatus(
      {
        plugins: [
          {
            source: { type: "local", path: "/tmp/opencode-usage" },
            features: { server: true },
            state: { status: "active" },
          },
        ],
        output: { providers },
      },
      cwd,
    ),
    {
      status: "active",
      source: "/tmp/opencode-usage",
      providerCount: 2,
    },
  );
});

test("reports not installed when the usage plugin is missing or has another id", () =>
  retryWithMockTimers(async () => {
    const missing = fakeApi({ output: { providers } });
    assert.deepEqual(await usageSourceStatus(missing.api, "/usage-missing"), {
      status: "not_installed",
      providerCount: 0,
    });
    assert.ok(missing.pluginCalls.length > 1);
    assert.equal(missing.rpcCalls.length, 0);

    const plugins = [
      {
        id: "custom-usage",
        source: { type: "local", path: "/tmp/custom-usage" },
        features: { server: true },
        state: { status: "active" },
      },
    ];
    const settings = fakeApi({ plugins, output: { providers } });
    assert.deepEqual(await usageSourceStatus(settings.api, "/usage-custom"), {
      status: "not_installed",
      providerCount: 0,
    });
    assert.equal(settings.rpcCalls.length, 0);
    const provider = fakeApi({ plugins, output: { providers } });
    assert.deepEqual(await listProviderUsage(provider.api, "/usage-custom"), {
      available: true,
      providers,
    });
  }));

test("retries a cold plugin list until the usage plugin appears", async () => {
  const api = fakeApi({
    plugins: (call) => (call === 0 ? [] : [usagePlugin]),
    output: { providers },
  });
  assert.partialDeepStrictEqual(
    await retryWithMockTimers(() =>
      usageSourceStatus(api.api, "/usage-cold-plugin"),
    ),
    { status: "active", providerCount: 2 },
  );
  assert.equal(api.pluginCalls.length, 2);
  assert.equal(api.rpcCalls.length, 1);
});

test("does not retry a failed plugin list or invalid RPC result", async () => {
  const cases: Array<{
    name: string;
    options: FakeApiOptions;
    pluginCalls: number;
    rpcCalls: number;
    error: RegExp;
  }> = [
    {
      name: "plugin list failed",
      options: { pluginError: new Error("plugin list failed") },
      pluginCalls: 1,
      rpcCalls: 0,
      error: /plugin list failed/,
    },
    {
      name: "invalid payload",
      options: { plugins: [usagePlugin], output: { invalid: true } },
      pluginCalls: 1,
      rpcCalls: 1,
      error: /invalid response/,
    },
    {
      name: "untyped failure",
      options: {
        plugins: [usagePlugin],
        rpcError: new Error("fetch failed"),
      },
      pluginCalls: 1,
      rpcCalls: 1,
      error: /fetch failed/,
    },
  ];
  for (const scenario of cases) {
    const api = fakeApi(scenario.options);
    const result = await usageSourceStatus(api.api, "/usage-no-retry");
    assert.equal(result.status, "unavailable", scenario.name);
    assert.match(result.error ?? "", scenario.error, scenario.name);
    assert.equal(api.pluginCalls.length, scenario.pluginCalls, scenario.name);
    assert.equal(api.rpcCalls.length, scenario.rpcCalls, scenario.name);
  }
});

test("matches id-less failed entries by source and prefers active", async () => {
  const failed = {
    source: { type: "package", target: "opencode-usage@0.5.14" },
    features: { rpc: true },
    state: { status: "failed", error: "usage plugin crashed" },
  };
  const active = fakeApi({
    plugins: [failed, usagePlugin],
    output: { providers },
  });
  assert.partialDeepStrictEqual(
    await usageSourceStatus(active.api, "/usage-active-wins"),
    { status: "active", providerCount: 2 },
  );

  const failedOnly = fakeApi({ plugins: [failed] });
  assert.partialDeepStrictEqual(
    await usageSourceStatus(failedOnly.api, "/usage-failed"),
    { status: "unavailable", error: "usage plugin crashed" },
  );
  assert.equal(failedOnly.rpcCalls.length, 0);
});

test("retries a cold rpc.unavailable for provider usage", async () => {
  const api = fakeApi({
    output: { providers },
    rpcError: (call: number) => (call === 0 ? rpcNotRegistered : undefined),
  });
  assert.deepEqual(
    await retryWithMockTimers(() =>
      listProviderUsage(api.api, "/usage-rpc-cold"),
    ),
    { available: true, providers },
  );
  assert.equal(api.rpcCalls.length, 2);
});

test("suppresses retries per cwd for 5 minutes", () =>
  withMockTimers(async () => {
    const cwd = "/usage-retry-cache";
    const first = fakeApi({ rpcError: rpcNotRegistered });
    assert.deepEqual(await drainRetries(listProviderUsage(first.api, cwd)), {
      available: false,
      providers: [],
      error: "opencode-usage.list failed: RPC is unavailable: opencode-usage",
    });
    assert.ok(first.rpcCalls.length > 1);

    // The bridge usage path shares the suppression.
    const bridge = fakeApi({ rpcError: rpcNotRegistered });
    assert.deepEqual(await providerUsageAggregate(bridge.api, cwd), {
      supported: false,
    });
    assert.equal(bridge.rpcCalls.length, 1);

    mock.timers.tick(5 * 60_000 + 1);
    const refreshed = fakeApi({ rpcError: rpcNotRegistered });
    assert.deepEqual(
      await drainRetries(providerUsageAggregate(refreshed.api, cwd)),
      {
        supported: false,
      },
    );
    assert.ok(refreshed.rpcCalls.length > 1);
  }));

test("loads the skills plugin status when native skills is enabled", async () => {
  const skills = {
    status: "active" as const,
    packageSpec:
      "github:lqmanh/bb-plugin-opencode2#v1.6.0::path:opencode-bb-skills",
    version: "1.6.0",
    locationsDir:
      "/data/plugins/opencode2/runtime/opencode-bb-skills/locations",
  };
  const usage = { status: "not_installed" as const, providerCount: 0 };
  const { harness, hostCalls } = await loadProviderWithSkills(skills);

  assert.deepEqual(await harness.callRpc("getStatus", {}), {
    hosts: [
      {
        hostId: "host_1",
        hostName: "Host One",
        status: readyStatus,
        skills,
        usage,
      },
    ],
  });
  assert.ok(hostCalls.some((call) => call.method === "nativeSkills/status"));
});

test("reports a rejected skills status call", async () => {
  const { harness } = await loadProviderWithSkills(
    new Error("skills host failed"),
  );
  const result = (await harness.callRpc("getStatus", {})) as {
    hosts: Array<{ skills: unknown }>;
  };
  assert.deepEqual(result.hosts[0]?.skills, {
    status: "failed",
    error: "skills host failed",
  });
});

test("gets one snapshot, propagates bypassCache, and rejects unusable responses", async () => {
  const get = fakeApi({ output: { providers: [snapshot()] } });

  assert.deepEqual(
    await getProviderUsage(get.api, "anthropic", {
      bypassCache: true,
      cwd: "/repo",
    }),
    snapshot(),
  );
  assert.deepEqual(get.rpcCalls[0].input, {
    providerID: "anthropic",
    bypassCache: true,
  });

  const invalid = fakeApi({
    output: { providers: [{ providerID: "anthropic" }] },
  });
  await assert.rejects(
    getProviderUsage(invalid.api, "anthropic"),
    /invalid response/,
  );

  const missing = fakeApi({ output: { providers: [snapshot()] } });
  await assert.rejects(
    getProviderUsage(missing.api, "openai"),
    /no longer available/,
  );
});

test("aggregates provider usage for all provider states", async () => {
  const states = [
    { name: "no providers", snapshots: [], expected: { supported: false } },
    {
      name: "healthy provider with a failed one",
      snapshots: [snapshot(), usageError("failed", "quota endpoint failed")],
      expected: {
        supported: true,
        usage: {
          status: "ok",
          accountEmail: null,
          planLabel: "OpenCode",
          windows: [
            {
              label: "Anthropic · 5h",
              usedPercent: 42,
              resetsAt: "2026-01-01T00:00:00.000Z",
            },
          ],
        },
      },
    },
    {
      name: "expired",
      snapshots: [usageError("expired", "expired")],
      expected: { supported: true, usage: { status: "expired" } },
    },
    {
      name: "unavailable",
      snapshots: [usageError("unavailable", "logged out")],
      expected: { supported: true, usage: { status: "unauthenticated" } },
    },
    {
      name: "mixed failures",
      snapshots: [
        usageError("failed", "one"),
        usageError("unavailable", "two"),
      ],
      expected: {
        supported: true,
        usage: {
          status: "error",
          accountEmail: null,
          planLabel: "OpenCode",
          message: "one; two",
        },
      },
    },
  ];
  for (const scenario of states)
    assert.deepEqual(
      aggregateUsageSnapshots(scenario.snapshots),
      scenario.expected,
      scenario.name,
    );

  const success = fakeApi({ output: { providers: [snapshot()] } });
  assert.equal((await providerUsageAggregate(success.api)).supported, true);
  assert.deepEqual(success.rpcCalls[0].input, {});
  const unavailable = fakeApi({ rpcError: true });
  assert.deepEqual(await providerUsageAggregate(unavailable.api), {
    supported: false,
  });
});

test("maps listed providers to shared resources with round-trippable ids", () => {
  assert.deepEqual(Object.keys(providerUsageRpcContract), [
    "provider-usage.v1.listResources",
    "provider-usage.v1.getResource",
  ]);

  const resources = usageResources([
    { hostId: "host_1", usage: { available: false, providers: [] } },
    { hostId: "host_2", usage: { available: true, providers } },
  ]);

  assert.deepEqual(resources, [
    {
      id: usageResourceId("host_2", "anthropic"),
      providerId: OPENCODE_PROVIDER_ID,
      label: "Anthropic",
      accountKey: "anthropic:a",
      scope: { kind: "shared" },
    },
    {
      id: usageResourceId("host_2", "openai"),
      providerId: OPENCODE_PROVIDER_ID,
      label: "OpenAI",
      accountKey: null,
      scope: { kind: "shared" },
    },
  ]);

  const id = usageResourceId("host_2", "anthropic");
  assert.deepEqual(parseUsageResourceId(id), {
    hostId: "host_2",
    providerID: "anthropic",
  });
  assert.equal(parseUsageResourceId("not json"), undefined);
  assert.equal(parseUsageResourceId(JSON.stringify(["host_2"])), undefined);
});

test("maps snapshots to source usage windows and errors", () => {
  const windows = [
    ["5h label", "rolling", "5h", "five-hour"],
    ["1w label", "weekly", "1w", "weekly"],
    ["1mo custom", "monthly", "1mo", "custom"],
    ["2w label overrides weekly id", "weekly", "2w", "custom"],
    ["2h label overrides rolling id", "rolling", "2h", "custom"],
    ["1d label overrides rolling id", "rolling", "1d", "daily"],
  ] as const;
  const resource = usageResourceFromSnapshot(
    snapshot({
      windows: windows.map(([, id, label], index) => ({
        id,
        label,
        percent: index + 1,
        resetsAt: `2026-01-0${index + 1}T00:00:00.000Z`,
      })),
    }),
  );

  assert.equal(resource.accountKey, "anthropic:a");
  assert.equal(resource.observedAt, 1234);
  assert.equal(resource.usage.status, "ok");
  if (resource.usage.status !== "ok") return;
  assert.equal(resource.usage.planLabel, "a@example.com");
  for (const [index, [name, id, label, kind]] of windows.entries()) {
    assert.deepEqual(
      resource.usage.windows[index],
      {
        kind,
        id,
        label,
        usedPercent: index + 1,
        resetsAt: `2026-01-0${index + 1}T00:00:00.000Z`,
        model: null,
        cost: null,
      },
      name,
    );
  }

  const errorUsage = (status: string, message?: string) => ({
    status,
    plan: null,
    accountEmail: null,
    planLabel: "a@example.com",
    ...(message ? { message } : {}),
  });
  for (const [name, code, message, usage] of [
    ["expired", "expired", "expired", errorUsage("expired")],
    ["unavailable", "unavailable", "logged out", errorUsage("unauthenticated")],
    ["failed", "failed", "quota failed", errorUsage("error", "quota failed")],
  ] as const) {
    assert.deepEqual(
      usageResourceFromSnapshot(usageError(code, message)),
      {
        accountKey: "anthropic:a",
        observedAt: null,
        usage,
      },
      name,
    );
  }
});

async function loadProvider(
  respond: (call: ExperimentalFakeHostRpcCall) => unknown,
  settings: Record<string, boolean> = {},
) {
  const hostCalls: ExperimentalFakeHostRpcCall[] = [];
  const fake = createFakePluginHost({
    pluginId: "opencode2",
    settings,
    experimental_callHostRpc: async (call) => {
      hostCalls.push(call);
      return respond(call);
    },
  });
  fake.harness.sdk.stub("hosts.list", async () => [
    makeHostResponse({ id: "host_1", name: "Host One", status: "connected" }),
  ]);
  await plugin(fake.bb);
  return { harness: fake.harness, hostCalls };
}

async function loadProviderWithSkills(skills: unknown) {
  return loadProvider(
    (call) => {
      switch (call.method) {
        case "getStatus":
          return readyStatus;
        case "usage/status":
          return { status: "not_installed", providerCount: 0 };
        case "nativeSkills/status":
          if (skills instanceof Error) throw skills;
          return skills;
        default:
          assert.fail(`Unexpected method ${call.method}`);
      }
    },
    { nativeSkills: true },
  );
}

test("serves usage through the registered RPCs", async () => {
  const usage = {
    status: "active" as const,
    source: "opencode-usage",
    version: "0.4.0",
    providerCount: 2,
  };
  const { harness, hostCalls } = await loadProvider((call) => {
    if (call.hostId === "host_missing") throw new Error("host is gone");
    switch (call.method) {
      case "usage/list":
        return { available: true, providers };
      case "usage/get":
        return snapshot();
      case "getStatus":
        return readyStatus;
      case "usage/status":
        return usage;
      default:
        assert.fail(`Unexpected method ${call.method}`);
    }
  });

  assert.equal(
    harness.registrations.providerRegistrations[0]?.maintenance?.usage,
    true,
  );
  const list = (await harness.callRpc(
    "provider-usage.v1.listResources",
    {},
  )) as {
    label?: string;
    resources: Array<{ id: string }>;
  };
  assert.equal(list.label, "OpenCode v2");
  assert.deepEqual(
    list.resources.map((resource) => resource.id),
    [
      usageResourceId("host_1", "anthropic"),
      usageResourceId("host_1", "openai"),
    ],
  );
  assert.equal(hostCalls[0]?.hostId, "host_1");
  assert.deepEqual(hostCalls[0]?.input, {});

  const resource = (await harness.callRpc("provider-usage.v1.getResource", {
    resourceId: usageResourceId("host_1", "anthropic"),
    refresh: true,
  })) as ProviderUsageResourcePayload;
  assert.equal(resource.usage.status, "ok");
  assert.deepEqual(hostCalls[1]?.input, {
    providerID: "anthropic",
    bypassCache: true,
  });

  await assert.rejects(
    harness.callRpc("provider-usage.v1.getResource", {
      resourceId: usageResourceId("host_missing", "anthropic"),
      refresh: false,
    }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, "not_found");
      assert.match((error as Error).message, /host is gone/);
      return true;
    },
  );

  assert.deepEqual(await harness.callRpc("getStatus", {}), {
    hosts: [
      {
        hostId: "host_1",
        hostName: "Host One",
        status: readyStatus,
        skills: { status: "off" },
        usage,
      },
    ],
  });
  assert.equal(
    hostCalls.some((call) => call.method === "nativeSkills/status"),
    false,
  );

  const unavailable = await loadProvider(() => ({
    available: false,
    providers: [],
  }));
  assert.deepEqual(
    await unavailable.harness.callRpc("provider-usage.v1.listResources", {}),
    { resources: [] },
  );
});
