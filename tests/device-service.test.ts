import { fixtureAgent } from "./binding-fixture.js";
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActivityInbox } from "../src/agent-inbox.js";
import { listRepoCommand } from "../src/self-service-cli.js";
import { DeviceService } from "../src/device-service.js";
import { TaskStore } from "../src/store.js";

const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();
const random = () => randomBytes(32).toString("base64url");
const base = "/connector/v2";

test("pairing is bound to an expiring one-use invitation and a GitHub numeric identity; secrets never enter storage", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "channel-device-"));
  const dbPath = join(dir, "devices.db");
  const tasks = new TaskStore(":memory:");
  let githubUserId = 99;
  let now = 1000;
  let gate: (() => Promise<void>) | undefined;
  const selection = { owner: "org", repo: "project" };
  let installationId = 56;
  let repositoryId = 12;
  let permission = "admin";
  const user = { id: 99, login: "person" };
  const githubToken = "github_user_token_fixture";
  let lastPoll: number | null = null;
  let githubCalls = 0;
  const options = {
    runtimeLastSeen: () => lastPoll,
    recentActivities: tasks.activitiesForDevice.bind(tasks),
    registry: tasks.registry,
    dbPath,
    appId: "1",
    privateKey,
    adminToken: "admin-test",
    now: () => now,
    fetchImpl: (async (url, init) => {
      githubCalls++;
      const { origin, pathname } = new URL(String(url));
      assert.equal(origin, "https://api.github.com");
      const repository = {
        id: repositoryId,
        name: "project",
        owner: { login: "org" },
      };
      const route: Record<string, unknown> = {
        "/user": { id: githubUserId },
        "/repos/org/project/installation": {
          id: installationId,
          suspended_at: null,
          events: ["issues"],
          permissions: { issues: "read", metadata: "read" },
        },
        [`/app/installations/${installationId}/access_tokens`]: {
          token: "ghs_test",
          repository_selection: "selected",
          repositories: [repository],
          permissions: { metadata: "read" },
        },
        "/user/99": user,
        "/repos/org/project/collaborators/person/permission": {
          permission,
          user,
        },
        "/repos/org/project": repository,
      };
      if (pathname === "/user") {
        assert.equal(
          new Headers(init?.headers).get("authorization"),
          "Bearer " + githubToken,
        );
        assert.equal(init?.redirect, "error");
      }
      if (pathname === "/repos/org/project" && gate) await gate();
      assert.ok(Object.hasOwn(route, pathname));
      return Response.json(route[pathname]);
    }) satisfies typeof fetch,
  };
  let device = new DeviceService(options);
  const server = createServer(async (req, res) => {
    if (!(await device.handle(req, res))) {
      res.writeHead(404);
      res.end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    device.close();
    tasks.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const post = (path: string, token: string, payload: unknown) =>
    fetch("http://127.0.0.1:" + addr.port + path, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
  const invitePath = "/admin/device-invites";
  const issue = async () => {
    const r = await post(invitePath, "admin-test", { githubUserId: 99 });
    assert.equal(r.status, 201);
    return String((await r.json()).invite);
  };
  const pair = (invite: string, deviceToken: string) =>
    post(base + "/devices/pair", githubToken, { invite, deviceToken });
  const token = random();
  assert.equal(
    (await post(invitePath, token, { githubUserId: 99 })).status,
    401,
  );
  const old = await issue();
  now += 600000;
  assert.equal((await pair(old, token)).status, 403);
  const invite = await issue();
  githubUserId = 20;
  assert.equal((await pair(invite, token)).status, 403);
  githubUserId = 99;
  const duplicate = await Promise.all([
    pair(invite, token),
    pair(invite, random()),
  ]);
  assert.deepEqual(duplicate.map((r) => r.status).sort(), [201, 403]);
  const ownToken = random();
  const ownInvite = await issue();
  const paired = await pair(ownInvite, ownToken);
  assert.equal(paired.status, 201);
  const who = await paired.json();
  assert.deepEqual(
    await (await post(base + "/devices/self", ownToken, {})).json(),
    { deviceId: who.deviceId },
  );
  assert.equal(
    (await post(base + "/devices/self", "not-the-device", {})).status,
    401,
  );
  assert.equal(
    (await post(base + "/devices/self", ownToken, { deviceId: "other" }))
      .status,
    400,
  );
  assert.deepEqual(device.authenticate(ownToken), who);
  device.close();
  device = new DeviceService(options);
  assert.deepEqual(device.authenticate(ownToken), who);
  for (const secret of [githubToken, ownToken, ownInvite])
    assert.equal(readFileSync(dbPath).includes(Buffer.from(secret)), false);
  const read = () => post(base + "/bindings/read", ownToken, selection);
  assert.deepEqual(await (await read()).json(), {
    binding: null,
    coverage: {
      runtimePoll: { status: "unbound", lastPolledAt: null },
      subscriptions: ["issues"],
      permissions: { issues: "read" },
      serverWriteProfile: null,
    },
  });
  const write = () =>
    post(base + "/bindings/apply", ownToken, {
      ...selection,
      expectedRevision: 0,
      declaration: {
        enabled: true,
        responsibleAgent: fixtureAgent,
        events: ["issues.opened"],
      },
    });
  const applied = await write();
  assert.equal(applied.status, 200);
  assert.deepEqual((await applied.json()).coverage.runtimePoll, {
    status: "never_seen",
    lastPolledAt: null,
  });
  lastPoll = now;
  assert.deepEqual((await (await read()).json()).coverage.runtimePoll, {
    status: "recent",
    lastPolledAt: lastPoll,
  });
  now += 120001;
  assert.deepEqual((await (await read()).json()).coverage.runtimePoll, {
    status: "last_seen",
    lastPolledAt: lastPoll,
  });
  const otherToken = random();
  await pair(await issue(), otherToken);
  assert.equal(
    (await post(base + "/bindings/read", otherToken, selection)).status,
    403,
  );
  const feed = (credential: string, overrides?: object) =>
    post(base + "/activities", credential, {
      ...selection,
      runtime: fixtureAgent,
      after: 0,
      limit: 25,
      ...overrides,
    });
  // A stale registration in the authenticated device's own local cache must
  // not expose the device that now holds the server-side binding.
  const origin = "http://127.0.0.1:" + addr.port,
    cfg = join(dir, "inventory.json");
  const stateFile = join(dir, "stale.db");
  const previous = device.authenticate(otherToken)!;
  writeFileSync(join(dir, "inventory-token"), otherToken, { mode: 0o600 });
  writeFileSync(
    cfg,
    JSON.stringify({
      channel: { baseUrl: origin, tokenFile: "inventory-token" },
      runtime: {
        type: "openclaw",
        agentId: fixtureAgent.id,
        baseUrl: "http://127.0.0.1:18789",
        tokenFile: "unused-model-token",
        timeoutMs: 1000,
        maxToolRounds: 2,
      },
      stateFile,
      pollIntervalMs: 1000,
      requestTimeoutMs: 5000,
    }),
  );
  const inbox = new ActivityInbox(stateFile);
  try {
    inbox.remember(origin, fixtureAgent, {
      ...selection,
      deviceId: previous.deviceId,
      repositoryId,
      installationId,
      revision: 1,
      enabled: true,
    });
  } finally {
    inbox.close();
  }
  const inventory = await listRepoCommand(selection.owner, cfg);
  assert.deepEqual(inventory.repositories, []);
  assert.equal(inventory.notCurrent, 1);
  assert.equal(inventory.unconfirmed, 0);
  const beforeFeeds = githubCalls;
  for (const [credential, overrides] of [
    [otherToken, {}],
    [ownToken, { repo: "unbound" }],
    [ownToken, { runtime: { ...fixtureAgent, id: "other-agent" } }],
    [ownToken, { runtime: { ...fixtureAgent, deepReview: false } }],
  ] as const) {
    const denied = await feed(credential, overrides);
    assert.equal(denied.status, 403);
    assert.deepEqual(await denied.json(), { error: "binding_owner" });
  }
  assert.equal(githubCalls, beforeFeeds);
  for (let i = 1; i <= 2; i++) {
    const allowed = await feed(ownToken);
    assert.equal(allowed.status, 200);
    assert.equal((await allowed.json()).activities.length, 0);
    assert.equal(githubCalls, beforeFeeds + 5 * i);
  }
  const observe = (
    installationId: number,
    repositoryId: number,
    marker: string,
  ) => {
    const binding = tasks.activeBinding(installationId, repositoryId)!;
    tasks.observe({
      input: {
        ...selection,
        installationId,
        repositoryId,
        bindingId: binding.id,
        deliveryId: randomUUID(),
        actorId: 99,
        actorLogin: "person",
        prompt: marker,
        source: { event: "issues", action: "opened" },
        target: { kind: "issue", number: 1 },
      },
      execute: false,
      reason: "observed",
    });
  };
  const assertActivity = async (
    installationId: number,
    repositoryId: number,
    marker: string,
  ) => {
    const allowed = await feed(ownToken);
    assert.equal(allowed.status, 200);
    const page = await allowed.json();
    assert.equal(
      page.bindingId,
      `${installationId}:${repositoryId}:${who.deviceId}:1`,
    );
    assert.deepEqual(
      page.activities.map((activity: { excerpt: string }) => activity.excerpt),
      [marker],
    );
  };
  observe(56, 12, "retired installation");
  tasks.registry.disableIfCurrent(
    tasks.registry.get({ installationId, repositoryId })!,
  );
  installationId = 57;
  const beforeNoCandidate = githubCalls;
  assert.equal((await feed(ownToken)).status, 403);
  assert.equal(githubCalls, beforeNoCandidate);
  assert.equal((await write()).status, 200);
  observe(57, 12, "new installation");
  await assertActivity(57, 12, "new installation");

  repositoryId = 13; // Same name and App installation, new GitHub repository ID.
  assert.equal((await feed(ownToken)).status, 403);
  assert.equal((await write()).status, 200);
  observe(57, 13, "replacement repository");
  await assertActivity(57, 13, "replacement repository");

  const current = tasks.registry.get({ installationId, repositoryId })!;
  const feedGate = Promise.withResolvers<void>();
  const releaseFeed = Promise.withResolvers<void>();
  gate = () => {
    feedGate.resolve();
    return releaseFeed.promise;
  };
  const pendingFeed = feed(ownToken);
  await feedGate.promise;
  tasks.registry.apply(
    {
      ...selection,
      installationId,
      repositoryId,
      deviceId: who.deviceId,
      administratorId: who.githubUserId,
    },
    current.revision,
    {
      enabled: true,
      responsibleAgent: fixtureAgent,
      triggerLabel: "changed",
    },
  );
  releaseFeed.resolve();
  assert.equal((await pendingFeed).status, 409);
  gate = undefined;

  permission = "read";
  assert.equal((await feed(ownToken)).status, 403);
  assert.equal(
    tasks.registry.get({ installationId: 57, repositoryId: 13 })?.enabled,
    false,
  );
  assert.equal(
    tasks.registry.get({ installationId: 57, repositoryId: 12 })?.enabled,
    true,
  );
  permission = "admin";
  const disabledCurrent = await feed(ownToken);
  assert.equal(disabledCurrent.status, 403);
  assert.deepEqual(await disabledCurrent.json(), { error: "binding_owner" });
  repositoryId = 12;
  await assertActivity(57, 12, "new installation");

  let resume!: () => void, entered!: () => void;
  const waiting = new Promise<void>((r) => (entered = r));
  gate = () => {
    entered();
    return new Promise<void>((r) => (resume = r));
  };
  const pending = write();
  await waiting;
  const revoke = () =>
    post("/admin/device-revoke", "admin-test", { deviceId: who.deviceId });
  // Fail the second database write: credential denial is already durable,
  // and the next startup must fence the binding before serving requests.
  const failure = t.mock.method(tasks.registry, "revokeDevice", () => {
    throw Error("simulated task DB failure");
  });
  assert.equal((await revoke()).status, 500);
  resume();
  assert.equal((await pending).status, 401);
  assert.equal((await read()).status, 401);
  failure.mock.restore();
  device.close();
  device = new DeviceService(options);
  assert.equal(device.authenticate(ownToken), undefined);
  assert.equal(
    tasks.registry.get({ installationId: 57, repositoryId: 12 })?.enabled,
    false,
  );
  assert.equal((await revoke()).status, 200);
});

test("device database refuses an unrelated SQLite file without changing it", () => {
  const dir = mkdtempSync(join(tmpdir(), "channel-device-layout-"));
  const dbPath = join(dir, "devices.db");
  const store = new TaskStore(":memory:");
  try {
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE unrelated(value INTEGER)");
    db.close();
    const before = readFileSync(dbPath);
    assert.throws(
      () =>
        new DeviceService({
          dbPath,
          adminToken: "admin",
          appId: "1",
          privateKey,
          registry: store.registry,
        }),
    );
    assert.deepEqual(readFileSync(dbPath), before);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
