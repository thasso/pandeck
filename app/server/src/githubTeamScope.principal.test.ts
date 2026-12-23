/**
 * A Team-field refusal is remembered for whoever ANSWERED it. Through the
 * gateway the login can change between asking and answering; another
 * account's refusal must not hide this one's teams for an hour.
 */
import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";

const hoisted = vi.hoisted(() => ({ graphql: vi.fn() }));
vi.mock("./githubClient.ts", async (importActual) => ({
  ...(await importActual<typeof import("./githubClient.ts")>()),
  githubGraphql: hoisted.graphql,
}));

import { GithubGraphqlError, type GithubTokenConfig } from "./githubClient.ts";
import {
  githubGraphqlWithTeams,
  resetGithubTeamScopeForTests,
} from "./githubTeamScope.ts";

const refusal =
  "Your token has not been granted the required scopes to execute this query. The 'slug' field requires one of the following scopes: ['read:org', 'read:discussion'], but your token has only been granted the: ['repo'] scopes.";

const asked = (teams: boolean) => (teams ? "with-teams" : "team-free");
const config = (token: string): GithubTokenConfig => ({
  token,
  apiBaseUrl: "https://api.github.com",
});

afterEach(() => {
  resetGithubTeamScopeForTests();
  hoisted.graphql.mockReset();
});

test("a refusal answered as another principal is remembered for that one only", async () => {
  // Asked as A, answered (refused) as B: B's token lacks the scope.
  hoisted.graphql.mockImplementation(async (_config, query: string) => {
    if (query === "with-teams")
      throw new GithubGraphqlError("refused", [refusal], {
        complete: true,
        principal: "token-b",
      });
    return { ok: true };
  });

  const first = await githubGraphqlWithTeams(config("token-a"), asked, {});
  assert.equal(first.teams, false);

  hoisted.graphql.mockClear();
  // A is asked with teams again: the refusal was not its own.
  await githubGraphqlWithTeams(config("token-a"), asked, {});
  assert.equal(hoisted.graphql.mock.calls[0]![1], "with-teams");

  hoisted.graphql.mockClear();
  // B goes straight to the team-free document.
  const b = await githubGraphqlWithTeams(config("token-b"), asked, {});
  assert.equal(b.teams, false);
  assert.deepEqual(
    hoisted.graphql.mock.calls.map((call) => call[1]),
    ["team-free"],
  );
});

test("a refusal with no answering principal is not remembered", async () => {
  hoisted.graphql.mockImplementation(async (_config, query: string) => {
    if (query === "with-teams")
      throw new GithubGraphqlError("refused", [refusal], { complete: true });
    return { ok: true };
  });

  await githubGraphqlWithTeams(config("token-a"), asked, {});
  hoisted.graphql.mockClear();
  await githubGraphqlWithTeams(config("token-a"), asked, {});

  assert.equal(hoisted.graphql.mock.calls[0]![1], "with-teams");
});

test("a stateless config's refusal is not remembered for other stateless configs", async () => {
  hoisted.graphql.mockImplementation(async (_config, query: string) => {
    if (query === "with-teams")
      throw new GithubGraphqlError("refused", [refusal], {
        complete: true,
        principal: "stateless",
      });
    return { ok: true };
  });
  const stateless = { ...config("token-s"), stateless: true as const };

  await githubGraphqlWithTeams(stateless, asked, {});
  hoisted.graphql.mockClear();
  await githubGraphqlWithTeams(stateless, asked, {});

  assert.equal(hoisted.graphql.mock.calls[0]![1], "with-teams");
});
