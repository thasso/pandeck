/** Real pi runtimes, fake pi.dev fetch, and no legacy default account. */
import assert from "node:assert/strict";
import { afterAll, test, vi } from "vitest";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { deferred } from "../test/fakeLoginHoldLink.ts";

const tmp = mkdtempSync(join(tmpdir(), "pi-models-fresh-install-"));
process.env.ASSISTANT_CWD = tmp;
process.env.DATA_DIR = join(tmp, "data");
// pi's offline flag disables even explicit catalog refresh. Fake fetch below
// owns every request instead, so this exercises the real configured-only path.
delete process.env.PI_OFFLINE;

let catalog: unknown[] = [];
let catalogRequests = 0;
vi.stubGlobal("fetch", (input: string | URL | Request) => {
  const url = new URL(
    typeof input === "string" || input instanceof URL ? input : input.url,
  );
  assert.equal(url.host, "pi.dev", "no credential or inference requests");
  assert.equal(url.pathname, "/api/models/providers/openai-codex");
  catalogRequests++;
  return Promise.resolve(
    new Response(JSON.stringify(catalog), {
      headers: {
        "content-type": "application/json",
        "last-modified": "Thu, 01 Jan 2099 00:00:00 GMT",
      },
    }),
  );
});

const {
  createCredentialProfile,
  deleteCredentialProfile,
  listCredentialProfiles,
  piAgentDir,
} = await import("../credentialProfiles.ts");
const { CREDENTIAL_PROFILES_ROOT } =
  await import("../credentialProfilePaths.ts");
const {
  findModel,
  findModelForProfile,
  listModels,
  listModelsForProfile,
  modelRegistry,
  modelRuntimeForProfile,
  refreshModels,
  refreshModelCatalogsInBackground,
  setOpenAiProfileLoginForTests,
  startOpenAiProfileLogin,
  subscribePickerModelsChanged,
  warmCredentialProfileModelRuntimes,
} = await import("./models.ts");
const { accountOffersModel, storedSessionModelOption } =
  await import("../harnesses/models.ts");
const { markModelUnavailable, resetModelUnavailabilityForTests } =
  await import("../harnesses/modelUnavailability.ts");

afterAll(() => {
  vi.unstubAllGlobals();
  rmSync(tmp, { recursive: true, force: true });
});

const codex = () =>
  listModels().filter((model) => model.provider === "openai-codex");
const template = modelRegistry
  .getAll()
  .find((model) => model.provider === "openai-codex");
assert.ok(template, "pi ships built-in Codex models");
const fixtureModels = (...ids: string[]) =>
  ids.map((id) => ({
    ...template,
    id,
    name: `Catalog ${id}`,
  }));
function credential(id: string, expires = Date.now() + 24 * 60 * 60_000): void {
  writeFileSync(
    join(piAgentDir(id), "auth.json"),
    JSON.stringify({
      "openai-codex": {
        type: "oauth",
        access: "fixture-access",
        refresh: "fixture-refresh",
        expires,
        accountId: "fixture-account",
      },
    }),
    { mode: 0o600 },
  );
}
const first = createCredentialProfile({
  name: "First",
  provider: "openai-codex",
});

test("fresh install retains the built-in fallback and creates no default", () => {
  assert.deepEqual(codex(), [], "an account without a login offers none");
  assert.ok(
    findModel("openai-codex", template.id),
    "display lookup retains built-ins without login",
  );
  credential(first.id);
  assert.ok(codex().some((model) => model.id === template.id));
  assert.equal(catalogRequests, 0, "the display runtime cannot fetch");
  assert.deepEqual(
    listCredentialProfiles().map((profile) => profile.id),
    [first.id],
  );
  for (const id of ["default", "claude-default"])
    assert.equal(existsSync(join(CREDENTIAL_PROFILES_ROOT, id)), false, id);
});

test("warmup restores an account's stored catalog into list, lookup and stored-session labels", async () => {
  catalog = fixtureModels("stored");
  const agentDir = piAgentDir(first.id);
  // Seed the on-disk catalog through a real, separate pi runtime, as a prior
  // server process would. Pandeck has not resolved this account's runtime yet.
  const previous = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: join(agentDir, "models.json"),
    modelsStorePath: join(agentDir, "models-store.json"),
  });
  await previous.refresh({ force: true });
  assert.equal(findModel("openai-codex", "stored"), undefined);
  const before = catalogRequests;
  await warmCredentialProfileModelRuntimes();
  assert.equal(catalogRequests, before, "warmup restores without network");
  assert.ok(codex().some((model) => model.id === "stored"));
  assert.equal(findModel("openai-codex", "stored")?.name, "Catalog stored");
  assert.equal(
    storedSessionModelOption("pi", "openai-codex", "stored")?.name,
    "Catalog stored",
  );
});

test("an expired token still contributes its catalog while its credential remains ready", async () => {
  credential(first.id, 0);
  const before = catalogRequests;
  try {
    assert.ok(codex().some((model) => model.id === "stored"));
    assert.ok(findModel("openai-codex", "stored"));
    assert.ok(
      (await listModelsForProfile(first.id)).some(
        (model) => model.id === "stored",
      ),
    );
    assert.equal(
      catalogRequests,
      before,
      "readiness rechecks do not fetch or renew",
    );
  } finally {
    credential(first.id);
  }
});

test("manual and background refreshes publish account-only models without restart", async () => {
  catalog = fixtureModels("manual");
  const refreshed = await refreshModels();
  assert.equal(refreshed.error, undefined);
  assert.ok(refreshed.models.some((model) => model.id === "manual"));
  assert.equal(findModel("openai-codex", "stored"), undefined);

  let notifications = 0;
  const stop = subscribePickerModelsChanged(() => {
    notifications++;
  });
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now + 5 * 60 * 60_000);
  try {
    catalog = fixtureModels("background");
    const before = catalogRequests;
    await refreshModelCatalogsInBackground();
    assert.equal(catalogRequests, before + 1);
    assert.equal(
      notifications,
      1,
      "the existing projection comparison detects the addition",
    );
    assert.ok(findModel("openai-codex", "background"));
    assert.ok(codex().some((model) => model.id === "background"));
    await refreshModelCatalogsInBackground();
    assert.equal(notifications, 1, "unchanged projection does not notify");
  } finally {
    clock.mockRestore();
    stop();
  }
});

test("two signed-in account catalogs form a deduplicated display union, not run authority", async () => {
  catalog = fixtureModels("shared", "first-only");
  await (await modelRuntimeForProfile(first.id)).refresh({ force: true });
  const second = createCredentialProfile({
    name: "Second",
    provider: "openai-codex",
  });
  credential(second.id);
  catalog = fixtureModels("shared", "second-only");
  const runtime = await modelRuntimeForProfile(second.id);
  await runtime.refresh({ force: true });
  const ids = codex().map((model) => model.id);
  assert.equal(ids.filter((id) => id === "shared").length, 1);
  for (const id of ["first-only", "second-only", template.id])
    assert.ok(ids.includes(id), id);
  assert.ok(findModel("openai-codex", "second-only"));
  assert.equal(
    storedSessionModelOption("pi", "openai-codex", "second-only")?.name,
    "Catalog second-only",
  );
  assert.equal(
    await findModelForProfile(second.id, "openai-codex", "first-only"),
    undefined,
  );
  assert.equal(
    await accountOffersModel(second.id, "openai-codex", "first-only"),
    false,
  );
  assert.equal(
    await accountOffersModel(first.id, "openai-codex", "first-only"),
    true,
  );
  markModelUnavailable(first.id, "openai-codex", "first-only");
  assert.equal(
    await accountOffersModel(first.id, "openai-codex", "first-only"),
    false,
  );
  assert.ok(
    findModel("openai-codex", "first-only"),
    "refusals stay per-account",
  );
  resetModelUnavailabilityForTests();

  const compatible = createCredentialProfile({
    name: "Compatible",
    provider: "openai-compatible",
  });
  assert.equal(
    await findModelForProfile(compatible.id, "openai-codex", "first-only"),
    undefined,
  );
  deleteCredentialProfile(compatible.id);

  // The supported SDK logout removes the actual credential store entry. No
  // watcher or application logout API is needed to make the next read correct.
  await runtime.logout("openai-codex");
  assert.equal(findModel("openai-codex", "second-only"), undefined);
  assert.ok(!codex().some((model) => model.id === "second-only"));
  assert.ok(
    (await listModelsForProfile(first.id)).some(
      (model) => model.id === "first-only",
    ),
  );
  deleteCredentialProfile(second.id);
});

test("deleting the last signed-in account removes its models and notifies", () => {
  let notifications = 0;
  const stop = subscribePickerModelsChanged(() => {
    notifications++;
  });
  deleteCredentialProfile(first.id);
  stop();
  assert.equal(notifications, 1);
  assert.deepEqual(codex(), []);
  assert.equal(findModel("openai-codex", "first-only"), undefined);
  assert.equal(
    storedSessionModelOption("pi", "openai-codex", "first-only"),
    undefined,
  );
  assert.ok(
    findModel("openai-codex", template.id),
    "the built-in lookup fallback remains",
  );
});

test("login refresh adds its fetched catalog to the picker and notifies", async () => {
  const account = createCredentialProfile({
    name: "Login",
    provider: "openai-codex",
  });
  catalog = fixtureModels("login-only");
  const changed = deferred<void>();
  const settled = deferred<string>();
  const stop = subscribePickerModelsChanged(() => {
    if (findModel("openai-codex", "login-only")) changed.resolve();
  });
  setOpenAiProfileLoginForTests(async () => {
    credential(account.id);
  });
  try {
    assert.equal(
      startOpenAiProfileLogin(account.id, {
        device() {},
        settled(outcome) {
          settled.resolve(outcome);
        },
      }),
      true,
    );
    assert.equal(await settled.promise, "ready");
    await changed.promise;
    assert.ok(codex().some((model) => model.id === "login-only"));
  } finally {
    stop();
    setOpenAiProfileLoginForTests(null);
    deleteCredentialProfile(account.id);
  }
});

test("a runtime resolved after deletion cannot restore the account's catalog", async () => {
  const account = createCredentialProfile({
    name: "Deleted while warming",
    provider: "openai-codex",
  });
  credential(account.id);
  catalog = fixtureModels("deleted-before-resolution");
  const original = ModelRuntime.create.bind(ModelRuntime);
  const arrived = deferred<void>();
  const release = deferred<void>();
  const create = vi
    .spyOn(ModelRuntime, "create")
    .mockImplementationOnce(async (options) => {
      const runtime = await original(options);
      await runtime.refresh({ force: true });
      arrived.resolve();
      await release.promise;
      return runtime;
    });
  const warming = modelRuntimeForProfile(account.id);
  try {
    await arrived.promise;
    deleteCredentialProfile(account.id);
    release.resolve();
    await warming;
    assert.equal(
      findModel("openai-codex", "deleted-before-resolution"),
      undefined,
    );
    assert.deepEqual(codex(), []);
  } finally {
    release.resolve();
    await warming;
    create.mockRestore();
  }
});

test("a rejected runtime creation can be retried", async () => {
  const account = createCredentialProfile({
    name: "Retry",
    provider: "openai-codex",
  });
  const create = vi
    .spyOn(ModelRuntime, "create")
    .mockRejectedValueOnce(new Error("fixture creation failed"));
  try {
    await assert.rejects(
      modelRuntimeForProfile(account.id),
      /fixture creation failed/,
    );
    await modelRuntimeForProfile(account.id);
    assert.equal(create.mock.calls.length, 2);
  } finally {
    create.mockRestore();
    deleteCredentialProfile(account.id);
  }
});
