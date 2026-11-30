/** Real pi: a legacy Default OpenAI remains the sole Codex display source. */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, test, vi } from "vitest";
import { seedLegacyDefaultAccounts } from "../test/legacyDefaultAccounts.ts";

let catalog: unknown[] = [];
let catalogRequests = 0;
vi.stubGlobal("fetch", (input: string | URL | Request) => {
  const url = new URL(
    typeof input === "string" || input instanceof URL ? input : input.url,
  );
  assert.equal(url.host, "pi.dev");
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
afterAll(() => vi.unstubAllGlobals());

await seedLegacyDefaultAccounts({ claude: false });
const { createCredentialProfile, piAgentDir } =
  await import("../credentialProfiles.ts");
function credential(id: string): void {
  writeFileSync(
    join(piAgentDir(id), "auth.json"),
    JSON.stringify({
      "openai-codex": {
        type: "oauth",
        access: "fixture-access",
        refresh: "fixture-refresh",
        expires: Date.now() + 24 * 60 * 60_000,
        accountId: "fixture-account",
      },
    }),
  );
}
credential("default");
const {
  findModel,
  listModels,
  listModelsForProfile,
  modelRegistry,
  modelRuntimeForProfile,
} = await import("./models.ts");
const { storedSessionModelOption } = await import("../harnesses/models.ts");
const template = modelRegistry
  .getAll()
  .find((model) => model.provider === "openai-codex");
assert.ok(template);

test("legacy display uses only the default catalog, not the other signed-in account's", async () => {
  const other = createCredentialProfile({
    name: "Other",
    provider: "openai-codex",
  });
  credential(other.id);
  catalog = [
    { ...template, id: "default-only", name: "Default catalog model" },
  ];
  await (await modelRuntimeForProfile("default")).refresh({ force: true });
  catalog = [{ ...template, id: "other-only", name: "Other catalog model" }];
  await (await modelRuntimeForProfile(other.id)).refresh({ force: true });
  assert.equal(catalogRequests, 2);
  assert.ok(
    (await listModelsForProfile(other.id)).some(
      (model) => model.id === "other-only",
    ),
  );
  const ids = listModels()
    .filter((model) => model.provider === "openai-codex")
    .map((model) => model.id);
  assert.ok(ids.includes("default-only"));
  assert.ok(ids.includes(template.id));
  assert.ok(!ids.includes("other-only"));
  assert.equal(
    findModel("openai-codex", "default-only")?.name,
    "Default catalog model",
  );
  assert.equal(
    storedSessionModelOption("pi", "openai-codex", "default-only")?.name,
    "Default catalog model",
  );
  assert.equal(findModel("openai-codex", "other-only"), undefined);
  assert.equal(
    storedSessionModelOption("pi", "openai-codex", "other-only"),
    undefined,
  );
});
