/**
 * V1 (Task-1610): the edge-owned compatible accounts' lane, publication
 * fence, removal dominance (R3), fill fence and key record, against a fake
 * vault whose calls a test can hold.
 */
import assert from "node:assert/strict";
import { test } from "vitest";
import { COMPAT_FAILURES } from "./clientMethods.ts";
import {
  MAX_WAITING,
  createCompatAccounts,
  decodeCompatKeys,
  editedCompatEndpoint,
  encodeCompatKeys,
  pruneCompatKeys,
  type CompatKeys,
} from "./compatAccounts.ts";
import {
  EMPTY_COMPAT_ENDPOINT,
  MAX_COMPAT_ACCOUNTS_PER_USER,
} from "./compatEndpoint.ts";
import { COMPAT_KEYLESS, createCompatUpstream } from "./compatUpstream.ts";
import { ProfileRegistry, type EndpointProfile } from "./profiles.ts";
import type { IntegrationRecord, IntegrationWrite } from "./vaultPort.ts";

const KEY = "sk-compat-test-0123456789";
const OTHER_KEY = "sk-compat-other-9876543210";
const THIRD_KEY = "sk-c-0000000000";

interface Held {
  release(): void;
}

/** A vault record per user; any call can be held until released. */
function fakeVault() {
  const records = new Map<string, string>();
  const calls: string[] = [];
  let state: "open" | "locked" | "unavailable" = "open";
  const holds: Array<{ what: string; arrived: (held: Held) => void }> = [];
  const gate = async (what: string): Promise<void> => {
    calls.push(what);
    const at = holds.findIndex((hold) => hold.what === what);
    if (at === -1) return;
    const [hold] = holds.splice(at, 1);
    await new Promise<void>((resolve) => hold!.arrived({ release: resolve }));
  };
  const write = (): IntegrationWrite | undefined =>
    state === "locked"
      ? { ok: false, locked: true }
      : state === "unavailable"
        ? { ok: false, unavailable: true }
        : undefined;
  return {
    records,
    calls,
    setState(next: typeof state) {
      state = next;
    },
    /** The next call named `what` ("get u1", "put u1") waits for release. */
    hold(what: string): Promise<Held> {
      return new Promise((arrived) => holds.push({ what, arrived }));
    },
    keys(userId: string): CompatKeys | undefined {
      const text = records.get(userId);
      return text === undefined ? undefined : decodeCompatKeys(text);
    },
    port: {
      async integrationGet(userId: string): Promise<IntegrationRecord> {
        await gate(`get ${userId}`);
        if (state === "locked") return { ok: false, locked: true };
        if (state === "unavailable") return { ok: false, unavailable: true };
        const text = records.get(userId);
        return text === undefined
          ? { ok: false, absent: true }
          : { ok: true, credential: text };
      },
      async integrationPut(
        userId: string,
        _integration: string,
        credential: string,
      ): Promise<IntegrationWrite> {
        await gate(`put ${userId}`);
        const refused = write();
        if (refused) return refused;
        records.set(userId, credential);
        return { ok: true };
      },
      async integrationClear(userId: string): Promise<IntegrationWrite> {
        await gate(`clear ${userId}`);
        const refused = write();
        if (refused) return refused;
        records.delete(userId);
        return { ok: true };
      },
    },
  };
}

function fixture() {
  const vault = fakeVault();
  const profiles = new ProfileRegistry();
  const owners = new Map<string, string>();
  const compat = createCompatUpstream();
  const logs: string[] = [];
  let next = 0;
  const accounts = createCompatAccounts({
    vault: vault.port,
    profiles,
    ownerOf: (id) => owners.get(id),
    accountsOf: (userId) =>
      [...owners].filter(([, owner]) => owner === userId).map(([id]) => id),
    putAccount: (userId, profile) => {
      profiles.upsert(profile);
      owners.set(profile.id, userId);
    },
    compat,
    log: (line) => logs.push(line),
    newAccountId: () =>
      `openai-compatible-${(next++).toString(16).padStart(12, "0")}`,
  });
  /** What `userOperations.removeAccount` does before `removed`. */
  const remove = (userId: string, id: string): void => {
    profiles.remove(id);
    owners.delete(id);
    accounts.removed(userId, id);
  };
  const endpoint = (id: string) =>
    (profiles.get(id) as EndpointProfile | undefined)?.endpoint;
  return { vault, profiles, owners, compat, logs, accounts, remove, endpoint };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    return (err as { code: string }).code;
  }
  assert.fail("expected a refusal");
}

test("F004: edge normalization publishes parseable metadata and invalid saves change nothing", async () => {
  const f = fixture();
  const id = await f.accounts.save("u1", {
    name: "Normalized",
    baseUrl: "https://a.test/v1/ / /",
    apiKey: KEY,
  });
  assert.equal(f.endpoint(id)?.baseUrl, "https://a.test/v1");
  const { parseProfile } = await import("./profiles.ts");
  assert.ok(parseProfile(f.profiles.get(id)));
  const before = JSON.stringify(f.profiles.get(id));
  const keys = f.vault.records.get("u1");
  await assert.rejects(
    f.accounts.save("u1", {
      accountId: id,
      baseUrl: "https://a.test/v1?bad=1",
      apiKey: OTHER_KEY,
    }),
  );
  assert.equal(JSON.stringify(f.profiles.get(id)), before);
  assert.equal(f.vault.records.get("u1"), keys);
  assert.equal(f.owners.get(id), "u1");
});

test("a create publishes an empty endpoint; an edit stores the key in the vault only", async () => {
  const f = fixture();
  const id = await f.accounts.save("u1", { name: " Local " });
  assert.equal(f.profiles.get(id)?.name, "Local");
  assert.deepEqual(f.endpoint(id), {
    ...EMPTY_COMPAT_ENDPOINT,
    models: [],
    revision: 1,
  });
  assert.equal(f.vault.calls.length, 0, "no key, no vault call");

  await f.accounts.save("u1", {
    accountId: id,
    baseUrl: "https://llm.example.test/v1/",
    apiKey: ` ${KEY} `,
    thinkingFormat: "openai",
  });
  const e = f.endpoint(id)!;
  assert.equal(e.baseUrl, "https://llm.example.test/v1");
  assert.equal(e.apiKeyConfigured, true);
  assert.equal(e.thinkingFormat, "openai");
  assert.equal(e.revision, 2);
  assert.deepEqual(f.vault.keys("u1"), {
    [id]: { origin: "https://llm.example.test", apiKey: KEY },
  });
  assert.ok(!JSON.stringify(f.profiles.get(id)).includes(KEY));
  assert.equal(f.accounts.list("u1")[0]?.endpoint.apiKeyConfigured, true);
  assert.ok(!JSON.stringify(f.accounts.list("u1")).includes(KEY));
  assert.deepEqual(f.accounts.list("u2"), []);
  for (const line of f.logs) assert.ok(!line.includes(KEY));
});

test("edit rules: a new origin drops the key, a new URL clears models, models only for their revision", () => {
  const current = {
    baseUrl: "https://a.example.test/v1",
    apiKeyConfigured: true,
    thinkingFormat: "none" as const,
    models: [
      {
        id: "m",
        name: "m",
        input: ["text" as const],
        contextWindow: 1,
        maxTokens: 1,
        reasoning: false,
      },
    ],
    revision: 4,
  };
  const samePath = editedCompatEndpoint(current, {
    baseUrl: "https://a.example.test/v2",
  });
  assert.equal(samePath.key, undefined, "same origin keeps the key");
  assert.deepEqual(samePath.endpoint.models, []);
  const moved = editedCompatEndpoint(current, {
    baseUrl: "https://b.example.test/v1",
  });
  assert.equal(moved.key, "drop");
  assert.equal(moved.endpoint.apiKeyConfigured, false);
  const movedWithKey = editedCompatEndpoint(current, {
    baseUrl: "https://b.example.test/v1",
    apiKey: KEY,
  });
  assert.deepEqual(movedWithKey.key, {
    set: KEY,
    origin: "https://b.example.test",
  });
  assert.equal(
    editedCompatEndpoint(current, { clearApiKey: true }).key,
    "drop",
  );
  assert.throws(
    () =>
      editedCompatEndpoint(current, { models: { forRevision: 3, list: [] } }),
    { code: "compat_stale" },
  );
  assert.throws(
    () =>
      editedCompatEndpoint(current, {
        baseUrl: "https://a.example.test/v3",
        models: { forRevision: 4, list: [] },
      }),
    { code: "compat_stale" },
  );
  assert.throws(() => editedCompatEndpoint(current, { baseUrl: "ftp://x" }), {
    code: "compat_invalid_url",
    message: COMPAT_FAILURES.compat_invalid_url,
  });
  assert.throws(() => editedCompatEndpoint(current, { apiKey: "two words" }), {
    code: "compat_invalid_key",
  });
  const found = editedCompatEndpoint(current, {
    models: { forRevision: 4, list: [] },
  });
  assert.equal(found.endpoint.revision, 5);
});

test("only the owner edits; a user's limit holds at create and again at the fence", async () => {
  const f = fixture();
  const id = await f.accounts.save("u1", { name: "Mine" });
  assert.equal(
    await refusal(
      f.accounts.save("u2", {
        accountId: id,
        baseUrl: "https://x.example.test",
      }),
    ),
    "unknown_account",
  );
  for (let i = 1; i < MAX_COMPAT_ACCOUNTS_PER_USER; i++)
    await f.accounts.save("u1", { name: `A${i}` });
  assert.equal(
    await refusal(f.accounts.save("u1", { name: "one more" })),
    "limit_reached",
  );
  assert.equal(f.accounts.list("u1").length, MAX_COMPAT_ACCOUNTS_PER_USER);
  // Another user's limit is their own.
  await f.accounts.save("u2", { name: "Theirs" });
});

test("R3: a removal while the save's vault put is held is never undone; the cleanup prunes the key", async () => {
  const f = fixture();
  const id = await f.accounts.save("u1", { name: "Doomed" });
  const kept = await f.accounts.save("u1", {
    name: "Kept",
    baseUrl: "https://k.example.test",
    apiKey: OTHER_KEY,
  });

  const held = f.vault.hold("put u1");
  const saving = f.accounts.save("u1", {
    accountId: id,
    baseUrl: "https://llm.example.test/v1",
    apiKey: KEY,
  });
  const put = await held;
  // The removal runs at once, outside the lane, while the put is held.
  f.remove("u1", id);
  assert.equal(f.profiles.get(id), undefined);
  put.release();
  assert.equal(await refusal(saving), "unknown_account");
  await settle();
  await settle();
  assert.equal(f.profiles.get(id), undefined, "not resurrected");
  assert.equal(f.owners.get(id), undefined);
  assert.deepEqual(
    f.accounts.list("u1").map((a) => a.id),
    [kept],
  );
  // The cleanup ran after the save and pruned its entry; the other stays.
  assert.deepEqual(Object.keys(f.vault.keys("u1") ?? {}), [kept]);
});

test("an endpoint save keeps name and enabled changed during the vault write", async () => {
  const f = fixture();
  const id = await f.accounts.save("u1", { name: "Before" });
  const revision = f.endpoint(id)!.revision;
  const held = f.vault.hold("put u1");
  const saving = f.accounts.save("u1", {
    accountId: id,
    baseUrl: "https://llm.example.test/v1",
    apiKey: KEY,
  });
  const put = await held;
  f.profiles.upsert({ ...f.profiles.get(id)!, name: "After", enabled: false });
  put.release();
  assert.equal(await saving, id);
  const [account] = f.accounts.list("u1");
  assert.equal(account?.name, "After");
  assert.equal(account?.enabled, false);
  assert.equal(account?.endpoint.baseUrl, "https://llm.example.test/v1");
  assert.equal(account?.endpoint.revision, revision + 1);
});

test("R3: removing the last keyed account clears the record", async () => {
  const f = fixture();
  const id = await f.accounts.save("u1", { name: "Only" });
  await f.accounts.save("u1", {
    accountId: id,
    baseUrl: "https://llm.example.test",
    apiKey: KEY,
  });
  f.remove("u1", id);
  await settle();
  await settle();
  assert.equal(f.vault.records.has("u1"), false);
  assert.ok(f.vault.calls.includes("clear u1"));
});

test("the lane runs one at a time and refuses past MAX_WAITING", async () => {
  const f = fixture();
  const id = await f.accounts.save("u1", { name: "A" });
  const held = f.vault.hold("get u1");
  const first = f.accounts.save("u1", {
    accountId: id,
    apiKey: KEY,
    baseUrl: "https://a.example.test",
  });
  const gate = await held;
  const waiting = Array.from({ length: MAX_WAITING }, (_, i) =>
    f.accounts.save("u1", {
      accountId: id,
      thinkingFormat: i % 2 ? "openai" : "none",
    }),
  );
  assert.equal(
    await refusal(f.accounts.save("u1", { name: "B" })),
    "integration_busy",
  );
  // Another user's lane is independent.
  await f.accounts.save("u2", { name: "C" });
  gate.release();
  await first;
  await Promise.all(waiting);
  assert.equal(f.endpoint(id)?.revision, 2 + MAX_WAITING);
  // The lane drained: a new save is accepted.
  await f.accounts.save("u1", { name: "B" });
});

test("a locked or unavailable vault refuses a key save and publishes nothing", async () => {
  const f = fixture();
  const id = await f.accounts.save("u1", { name: "A" });
  f.vault.setState("locked");
  assert.equal(
    await refusal(
      f.accounts.save("u1", {
        accountId: id,
        apiKey: KEY,
        baseUrl: "https://a.example.test",
      }),
    ),
    "vault_locked",
  );
  f.vault.setState("unavailable");
  assert.equal(
    await refusal(
      f.accounts.save("u1", {
        accountId: id,
        apiKey: KEY,
        baseUrl: "https://a.example.test",
      }),
    ),
    "vault_unavailable",
  );
  assert.equal(f.endpoint(id)?.revision, 1);
  // A save with no key change never needs the vault.
  await f.accounts.save("u1", { accountId: id, thinkingFormat: "openai" });
  assert.equal(f.endpoint(id)?.revision, 2);
});

test("a malformed record reads as none, is logged without content and replaced on write", async () => {
  const f = fixture();
  const id = await f.accounts.save("u1", { name: "A" });
  f.vault.records.set("u1", `{"kind":"other","secret":"${OTHER_KEY}"}`);
  await f.accounts.save("u1", {
    accountId: id,
    apiKey: KEY,
    baseUrl: "https://a.example.test",
  });
  assert.deepEqual(Object.keys(f.vault.keys("u1") ?? {}), [id]);
  assert.ok(f.logs.some((line) => line.includes("malformed")));
  for (const line of f.logs) assert.ok(!line.includes(OTHER_KEY));
});

test("key record codec: bounded, exact kind, prune keeps only owned ids", () => {
  const keys = { a: { origin: "https://a.test", apiKey: KEY } };
  assert.deepEqual(decodeCompatKeys(encodeCompatKeys(keys)), keys);
  assert.equal(decodeCompatKeys("not json"), undefined);
  assert.equal(
    decodeCompatKeys(JSON.stringify({ kind: "x", v: 1, keys })),
    undefined,
  );
  assert.deepEqual(
    pruneCompatKeys({ ...keys, b: keys.a }, (id) => id === "b"),
    { b: keys.a },
  );
});

test("fill publishes the pair for its origin only, and keyless as the placeholder", async () => {
  const f = fixture();
  const id = await f.accounts.save("u1", { name: "A" });
  assert.equal(await f.accounts.fill(id), "absent", "no base URL yet");
  await f.accounts.save("u1", {
    accountId: id,
    baseUrl: "http://127.0.0.1:9/v1",
  });
  assert.equal(await f.accounts.fill(id), "filled");
  assert.equal(f.compat.current(id)?.apiKey, COMPAT_KEYLESS);
  await f.accounts.save("u1", { accountId: id, apiKey: KEY });
  assert.equal(f.compat.current(id), undefined, "a save invalidates");
  assert.equal(await f.accounts.fill(id), "filled");
  assert.equal(f.compat.current(id)?.apiKey, KEY);
  // A record entry for another origin never fills.
  f.vault.records.set(
    "u1",
    encodeCompatKeys({ [id]: { origin: "https://evil.test", apiKey: KEY } }),
  );
  f.compat.invalidate(id);
  assert.equal(await f.accounts.fill(id), "absent");
  assert.equal(f.compat.current(id), undefined);
  f.vault.setState("locked");
  assert.equal(await f.accounts.fill(id), "locked");
  f.vault.setState("unavailable");
  assert.equal(await f.accounts.fill(id), "unavailable");
  assert.equal(await f.accounts.fill("openai-compatible-none"), "absent");
});

test("fill fence: an edit or removal during the vault read publishes nothing; fills are single-flight", async () => {
  const f = fixture();
  const id = await f.accounts.save("u1", { name: "A" });
  await f.accounts.save("u1", {
    accountId: id,
    baseUrl: "https://a.example.test/v1",
    apiKey: KEY,
  });

  let held = f.vault.hold("get u1");
  const racing = f.accounts.fill(id);
  assert.equal(f.accounts.fill(id), racing, "one flight per generation");
  const gate = await held;
  await f.accounts.save("u1", { accountId: id, thinkingFormat: "openai" });
  gate.release();
  assert.equal(await racing, "absent");
  assert.equal(f.compat.current(id), undefined);

  held = f.vault.hold("get u1");
  const removing = f.accounts.fill(id);
  const gate2 = await held;
  f.remove("u1", id);
  gate2.release();
  assert.equal(await removing, "absent");
  assert.equal(f.compat.current(id), undefined);
});

test("the publication fence refuses a revision bumped during the vault write and publishes nothing", async () => {
  const f = fixture();
  const id = await f.accounts.save("u1", { name: "A" });
  const held = f.vault.hold("put u1");
  const saving = f.accounts.save("u1", {
    accountId: id,
    baseUrl: "https://a.example.test/v1",
    apiKey: KEY,
  });
  const put = await held;
  // Defensive: only a write outside the lane could do this.
  const profile = f.profiles.get(id) as EndpointProfile;
  f.profiles.upsert({
    ...profile,
    endpoint: { ...profile.endpoint!, revision: 7 },
  });
  put.release();
  assert.equal(await refusal(saving), "compat_stale");
  assert.equal(f.endpoint(id)?.revision, 7);
  assert.equal(f.endpoint(id)?.baseUrl, "");
});

test("lane: two accounts' saves and a removal queued together all land; the record holds exactly the survivors", async () => {
  const f = fixture();
  const a = await f.accounts.save("u1", { name: "A" });
  const b = await f.accounts.save("u1", { name: "B" });
  const c = await f.accounts.save("u1", {
    name: "C",
    baseUrl: "https://c.example.test",
    apiKey: THIRD_KEY,
  });
  const held = f.vault.hold("get u1");
  const saves = [
    f.accounts.save("u1", {
      accountId: a,
      baseUrl: "https://a.example.test",
      apiKey: KEY,
    }),
    f.accounts.save("u1", {
      accountId: b,
      baseUrl: "https://b.example.test",
      apiKey: OTHER_KEY,
    }),
  ];
  f.remove("u1", c);
  (await held).release();
  await Promise.all(saves);
  await settle();
  await settle();
  assert.deepEqual(Object.keys(f.vault.keys("u1") ?? {}).sort(), [a, b].sort());
  assert.equal(f.vault.keys("u1")?.[a]?.apiKey, KEY);
  assert.equal(f.vault.keys("u1")?.[b]?.apiKey, OTHER_KEY);
});

test("lane: a removal on a full lane stays removed; the next write prunes its key", async () => {
  const f = fixture();
  const a = await f.accounts.save("u1", { name: "A" });
  const c = await f.accounts.save("u1", {
    name: "C",
    baseUrl: "https://c.example.test",
    apiKey: THIRD_KEY,
  });
  const held = f.vault.hold("get u1");
  const running = f.accounts.save("u1", {
    accountId: a,
    thinkingFormat: "openai",
    apiKey: KEY,
    baseUrl: "https://a.example.test",
  });
  const gate = await held;
  const waiting = Array.from({ length: MAX_WAITING }, () =>
    f.accounts.save("u1", { accountId: a, thinkingFormat: "none" }),
  );
  f.remove("u1", c);
  assert.ok(f.logs.some((line) => line.includes("left to the next write")));
  assert.equal(f.profiles.get(c), undefined);
  gate.release();
  await running;
  await Promise.all(waiting);
  // The running save's own write already pruned the unowned entry.
  assert.deepEqual(Object.keys(f.vault.keys("u1") ?? {}), [a]);
});

test("after a removal no fill publishes the account's pair", async () => {
  const f = fixture();
  const id = await f.accounts.save("u1", {
    name: "A",
    baseUrl: "https://a.example.test",
    apiKey: KEY,
  });
  assert.equal(await f.accounts.fill(id), "filled");
  f.remove("u1", id);
  assert.equal(f.compat.current(id), undefined);
  assert.equal(await f.accounts.fill(id), "absent");
  assert.equal(f.compat.current(id), undefined);
});

test("fill after a key rotation during a held read uses the new key", async () => {
  const f = fixture();
  const id = await f.accounts.save("u1", {
    name: "A",
    baseUrl: "https://a.example.test",
    apiKey: KEY,
  });
  const held = f.vault.hold("get u1");
  const racing = f.accounts.fill(id);
  const gate = await held;
  // The rotation's own read and write run while the fill's read is held.
  await f.accounts.save("u1", { accountId: id, apiKey: OTHER_KEY });
  gate.release();
  assert.equal(await racing, "absent");
  assert.equal(f.compat.current(id), undefined);
  assert.equal(await f.accounts.fill(id), "filled");
  assert.equal(f.compat.current(id)?.apiKey, OTHER_KEY);
});
