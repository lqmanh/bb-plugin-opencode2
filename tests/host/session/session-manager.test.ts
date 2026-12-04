import assert from "node:assert/strict";
import test, { mock } from "node:test";
import type { OpenCodeModelCatalog } from "../../../src/host/opencode/opencode-server.ts";
import type { ModelRef } from "../../../src/host/types.ts";
import { retryWithMockTimers } from "../../support/async.ts";
import {
  ensureSessionModel,
  modelCatalogEntry,
  OpenCodeServer,
} from "../../support/host-api.js";
import { createFakeOpenCodeApi } from "../../support/opencode-client.fixture.ts";
import { createTestSession } from "../../support/session.fixture.ts";

function catalog(
  models: {
    providerID: string;
    id: string;
    context?: number;
    variants?: string[];
  }[] = [],
): OpenCodeModelCatalog {
  const records = models.map((model) => ({
    providerID: model.providerID,
    id: model.id,
    limit: { context: model.context ?? 1_000 },
    variants: (model.variants ?? []).map((id) => ({ id })),
  }));
  return {
    models: records,
    entries: new Map(
      records.map((model) => {
        const entry = modelCatalogEntry(model);
        return [entry.id, entry] as const;
      }),
    ),
  };
}

function modelApi(switches: unknown[]) {
  return createFakeOpenCodeApi({
    session: {
      switchModel: async (input: unknown) => {
        switches.push(input);
      },
    },
  });
}

const SEAGLASS: ModelRef = {
  providerID: "opencode",
  id: "seaglass-alpha-free",
  variant: "max",
};

test("reloads a cached miss even when the session already has the model", async (t) => {
  t.after(() => mock.restoreAll());
  const desired = { providerID: "opencode-go", id: "deepseek-v4.1-flash" };
  const session = createTestSession({ cwd: "/repo", model: desired });
  const switches: unknown[] = [];
  const catalogCalls: boolean[] = [];

  mock.method(OpenCodeServer.prototype, "lookupModel", async () => undefined);
  mock.method(
    OpenCodeServer.prototype,
    "modelCatalog",
    async (_cwd: string, fresh?: boolean) => {
      catalogCalls.push(fresh === true);
      return catalog([{ ...desired, context: 1_000_000 }]);
    },
  );
  mock.method(OpenCodeServer.prototype, "api", modelApi(switches));

  await ensureSessionModel(session, desired);

  assert.deepEqual(catalogCalls, [true]);
  assert.equal(switches.length, 0);
  assert.equal(session.contextWindow, 1_000_000);
});

test("rejects a missing model from a present provider without switching", async (t) => {
  t.after(() => mock.restoreAll());
  const session = createTestSession({ cwd: "/repo", model: SEAGLASS });
  const switches: unknown[] = [];

  mock.method(OpenCodeServer.prototype, "lookupModel", async () => undefined);
  mock.method(OpenCodeServer.prototype, "modelCatalog", async () =>
    catalog([{ providerID: "opencode", id: "another-model" }]),
  );
  mock.method(OpenCodeServer.prototype, "api", modelApi(switches));

  await assert.rejects(
    ensureSessionModel(session, SEAGLASS),
    /opencode\/seaglass-alpha-free is not available in this workspace/,
  );
  assert.equal(switches.length, 0);
  assert.deepEqual(session.model, SEAGLASS);
});

test("fails after the absent-provider retry budget", async (t) => {
  t.after(() => mock.restoreAll());
  const session = createTestSession({ cwd: "/repo", model: SEAGLASS });
  const switches: unknown[] = [];
  let calls = 0;

  mock.method(OpenCodeServer.prototype, "lookupModel", async () => undefined);
  mock.method(OpenCodeServer.prototype, "modelCatalog", async () => {
    calls += 1;
    return catalog();
  });
  mock.method(OpenCodeServer.prototype, "api", modelApi(switches));

  await assert.rejects(
    retryWithMockTimers(() => ensureSessionModel(session, SEAGLASS)),
    /opencode\/seaglass-alpha-free is not available in this workspace/,
  );
  assert.equal(calls, 2);
  assert.equal(switches.length, 0);
});

test("retries an absent provider before switching", async (t) => {
  t.after(() => mock.restoreAll());
  const desired = { providerID: "opencode-go", id: "deepseek-v4.1-flash" };
  const session = createTestSession({ cwd: "/repo" });
  const switches: unknown[] = [];
  let calls = 0;

  mock.method(OpenCodeServer.prototype, "modelCatalog", async () => {
    calls += 1;
    return calls === 1
      ? catalog()
      : catalog([{ ...desired, context: 1_000_000 }]);
  });
  mock.method(OpenCodeServer.prototype, "api", modelApi(switches));

  await retryWithMockTimers(() => ensureSessionModel(session, desired));

  assert.equal(calls, 2);
  assert.equal(switches.length, 1);
  assert.deepEqual(session.model, desired);
});

test("a forced missing model clears local state without switching", async (t) => {
  t.after(() => mock.restoreAll());
  const session = createTestSession({
    cwd: "/repo",
    model: SEAGLASS,
    contextWindow: 1_000_000,
  });
  const switches: unknown[] = [];

  mock.method(OpenCodeServer.prototype, "modelCatalog", async () => catalog());
  mock.method(OpenCodeServer.prototype, "api", modelApi(switches));

  await ensureSessionModel(session, SEAGLASS, true);

  assert.equal(switches.length, 0);
  assert.equal(session.model, undefined);
  assert.equal(session.contextWindow, undefined);
});

test("switches to a valid model", async (t) => {
  t.after(() => mock.restoreAll());
  const desired = {
    providerID: "opencode-go",
    id: "deepseek-v4.1-flash",
    variant: "max",
  };
  const session = createTestSession({ cwd: "/repo" });
  const switches: unknown[] = [];

  mock.method(OpenCodeServer.prototype, "modelCatalog", async () =>
    catalog([
      {
        providerID: "opencode-go",
        id: "deepseek-v4.1-flash",
        variants: ["max"],
        context: 1_000_000,
      },
    ]),
  );
  mock.method(OpenCodeServer.prototype, "api", modelApi(switches));

  await ensureSessionModel(session, desired);

  assert.equal(switches.length, 1);
  assert.deepEqual(session.model, desired);
  assert.equal(session.contextWindow, 1_000_000);
});
