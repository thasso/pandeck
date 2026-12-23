/**
 * The pure per-account alias rule (`docs/agent-harnesses.md`, models port):
 * which concrete Claude id an alias, pin and stored pin run on one listing.
 */
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { COMPANY, PRIVATE, Y, Z } from "../test/claudeListings.ts";
import {
  ClaudeModelGrants,
  claudeAliasCandidates,
  resolveClaudeSdkModel,
} from "./modelResolution.ts";
import {
  claudeAliasModels,
  claudeSdkModel,
  claudeSdkModelId,
  noteClaudeModelIds,
  resetSeenClaudeVersionsForTests,
} from "./modelSettings.ts";

const set = (ids: readonly string[]): ReadonlySet<string> => new Set(ids);

test("a known account runs the first candidate it lists", () => {
  assert.equal(
    resolveClaudeSdkModel("fable", set(COMPANY)),
    "claude-fable-5-2",
  );
  assert.equal(
    resolveClaudeSdkModel("mythos", set(COMPANY)),
    "claude-mythos-5-2",
  );
  assert.equal(
    resolveClaudeSdkModel(
      "mythos",
      set(COMPANY.filter((id) => id !== "claude-mythos-5-2")),
    ),
    "claude-mythos-5-1",
  );
  assert.equal(resolveClaudeSdkModel("mythos", set(PRIVATE)), undefined);
  assert.equal(resolveClaudeSdkModel("fable", set(Y)), "claude-fable-5-1");
  assert.equal(resolveClaudeSdkModel("fable", set(Z)), undefined);
  assert.equal(resolveClaudeSdkModel("opus", set(Z)), "claude-opus-5-5");
});

test("an unknown account runs the newest candidate of an alias offered without a listing", () => {
  assert.equal(resolveClaudeSdkModel("fable", undefined), "claude-fable-5-2");
  assert.equal(resolveClaudeSdkModel("opus", undefined), "claude-opus-5-6");
  assert.equal(resolveClaudeSdkModel("mythos", undefined), undefined);
});

test("a pin on a known account runs only when the account lists it", () => {
  assert.equal(
    resolveClaudeSdkModel("fable", set(Y), "claude-fable-5-2"),
    undefined,
  );
  assert.equal(
    resolveClaudeSdkModel("fable", set(Y), "claude-fable-5-1"),
    "claude-fable-5-1",
  );
  assert.equal(
    resolveClaudeSdkModel(
      "opus",
      set(COMPANY),
      "claude-opus-5",
      "claude-opus-5",
    ),
    "claude-opus-5",
  );
});

test("a pin on an unknown account runs when it is a candidate, never mythos", () => {
  assert.equal(
    resolveClaudeSdkModel("fable", undefined, "claude-fable-5-1"),
    "claude-fable-5-1",
  );
  assert.equal(
    resolveClaudeSdkModel("mythos", undefined, "claude-mythos-5-2"),
    undefined,
  );
});

test("an unknown account keeps exactly the session's own stored legacy pin", () => {
  assert.equal(
    resolveClaudeSdkModel("opus", undefined, "claude-opus-5", "claude-opus-5"),
    "claude-opus-5",
  );
  // A new pin (no stored one) is not a candidate, so it is refused.
  assert.equal(
    resolveClaudeSdkModel("opus", undefined, "claude-opus-5"),
    undefined,
  );
  assert.equal(
    resolveClaudeSdkModel("opus", undefined, "claude-opus-5", "claude-opus-4"),
    undefined,
  );
});

test("a stored pair whose pin is mythos or another family is refused on an unknown account", () => {
  assert.equal(
    resolveClaudeSdkModel(
      "opus",
      undefined,
      "claude-mythos-5-1",
      "claude-mythos-5-1",
    ),
    undefined,
  );
  assert.equal(
    resolveClaudeSdkModel("fable", undefined, "claude-opus-5", "claude-opus-5"),
    undefined,
  );
});

describe("refused ids (Task-1483)", () => {
  const refused = (...ids: string[]) => new Set(ids);

  test("an alias skips a refused candidate on a known and an unknown account", () => {
    assert.equal(
      resolveClaudeSdkModel(
        "fable",
        set(COMPANY),
        undefined,
        undefined,
        refused("claude-fable-5-2"),
      ),
      "claude-fable-5-1",
    );
    assert.equal(
      resolveClaudeSdkModel(
        "fable",
        undefined,
        undefined,
        undefined,
        refused("claude-fable-5-2"),
      ),
      "claude-fable-5-1",
    );
    // A refusal of an id the alias does not run changes nothing.
    assert.equal(
      resolveClaudeSdkModel(
        "fable",
        set(COMPANY),
        undefined,
        undefined,
        refused("claude-sonnet-5-5"),
      ),
      "claude-fable-5-2",
    );
  });

  test("every candidate refused: the alias is not offered", () => {
    const all = refused("claude-fable-5-2", "claude-fable-5-1");
    assert.equal(
      resolveClaudeSdkModel("fable", set(COMPANY), undefined, undefined, all),
      undefined,
    );
    assert.equal(
      resolveClaudeSdkModel("fable", undefined, undefined, undefined, all),
      undefined,
    );
  });

  test.each([
    ["known", set(COMPANY)],
    ["unknown", undefined],
  ] as const)("a refused pin is never repointed (%s account)", (_, listed) => {
    const marks = refused("claude-fable-5-2");
    assert.equal(
      resolveClaudeSdkModel(
        "fable",
        listed,
        "claude-fable-5-2",
        undefined,
        marks,
      ),
      undefined,
    );
    assert.equal(
      resolveClaudeSdkModel(
        "fable",
        listed,
        "claude-fable-5-1",
        undefined,
        marks,
      ),
      "claude-fable-5-1",
    );
  });

  test("a refused legacy persisted pin lacks; unrefused it still runs (D1-legacy)", () => {
    assert.equal(
      resolveClaudeSdkModel(
        "opus",
        undefined,
        "claude-opus-5",
        "claude-opus-5",
        refused("claude-opus-5"),
      ),
      undefined,
    );
    assert.equal(
      resolveClaudeSdkModel(
        "opus",
        undefined,
        "claude-opus-5",
        "claude-opus-5",
        refused("claude-opus-5-5"),
      ),
      "claude-opus-5",
    );
  });

  test("mythos stays not offered on an unknown account", () => {
    assert.equal(
      resolveClaudeSdkModel(
        "mythos",
        undefined,
        undefined,
        undefined,
        refused("claude-mythos-5-2"),
      ),
      undefined,
    );
    assert.equal(
      resolveClaudeSdkModel(
        "mythos",
        set(COMPANY),
        undefined,
        undefined,
        refused("claude-mythos-5-2"),
      ),
      "claude-mythos-5-1",
    );
  });
});

test("grants resolve as an unknown account, except that a gated alias runs exactly what they name", () => {
  const grants = (ids: readonly string[]) => new ClaudeModelGrants(set(ids));
  const generic = grants([
    "claude-opus-5-5",
    "claude-fable-5-2",
    "claude-sonnet-5-5",
    "claude-haiku-5-5",
  ]);
  const entitled = grants([...COMPANY]);
  // A gated alias: only granted candidates, newest first, pins exactly.
  assert.equal(resolveClaudeSdkModel("mythos", entitled), "claude-mythos-5-2");
  assert.equal(
    resolveClaudeSdkModel("mythos", grants(["claude-mythos-5-1"])),
    "claude-mythos-5-1",
  );
  assert.equal(resolveClaudeSdkModel("mythos", generic), undefined);
  assert.equal(
    resolveClaudeSdkModel("mythos", entitled, "claude-mythos-5-1"),
    "claude-mythos-5-1",
  );
  assert.equal(
    resolveClaudeSdkModel(
      "mythos",
      grants(["claude-mythos-5-2"]),
      "claude-mythos-5-1",
    ),
    undefined,
  );
  // An older id of the gated alias runs when granted, as a listing runs it.
  assert.equal(
    resolveClaudeSdkModel(
      "mythos",
      grants(["claude-mythos-5", "claude-mythos-5-2"]),
      "claude-mythos-5",
    ),
    "claude-mythos-5",
  );
  // Ungated aliases never narrow to what the rows name: as unknown.
  assert.equal(resolveClaudeSdkModel("fable", generic), "claude-fable-5-2");
  assert.equal(
    resolveClaudeSdkModel("fable", generic, "claude-fable-5-1"),
    "claude-fable-5-1",
  );
  // A session's own stored legacy pin still runs, as on an unknown account…
  assert.equal(
    resolveClaudeSdkModel("opus", generic, "claude-opus-5", "claude-opus-5"),
    "claude-opus-5",
  );
  // …but a new legacy pin and a gated pin under another alias do not.
  assert.equal(
    resolveClaudeSdkModel("opus", generic, "claude-opus-5"),
    undefined,
  );
  assert.equal(
    resolveClaudeSdkModel("opus", entitled, "claude-mythos-5-2"),
    undefined,
  );
});

test("a refused granted id never runs: the gated alias falls back to its next granted candidate", () => {
  const granted = new ClaudeModelGrants(
    set(["claude-opus-5-5", "claude-mythos-5-2", "claude-mythos-5-1"]),
  );
  const refused = new Set(["claude-mythos-5-2"]);
  assert.equal(
    resolveClaudeSdkModel("mythos", granted, undefined, undefined, refused),
    "claude-mythos-5-1",
  );
  assert.equal(
    resolveClaudeSdkModel(
      "mythos",
      granted,
      "claude-mythos-5-2",
      undefined,
      refused,
    ),
    undefined,
  );
  assert.equal(
    resolveClaudeSdkModel(
      "mythos",
      new ClaudeModelGrants(set(["claude-mythos-5-2"])),
      undefined,
      undefined,
      refused,
    ),
    undefined,
  );
});

describe("versions", () => {
  test("an alias follows the newest version of its family a listing names, from its oldest candidate up", () => {
    const listed = set([
      "claude-opus-4-1",
      "claude-opus-5-5",
      "claude-opus-5-6",
      "claude-opus-5-7",
      "claude-opus-5-7-20261201",
    ]);
    assert.equal(resolveClaudeSdkModel("opus", listed), "claude-opus-5-7");
    assert.deepEqual(claudeAliasCandidates(claudeSdkModel("opus"), listed), [
      "claude-opus-5-7",
      "claude-opus-5-6",
      "claude-opus-5-5",
    ]);
    // A refused newest falls back to the next listed version.
    assert.equal(
      resolveClaudeSdkModel(
        "opus",
        listed,
        undefined,
        undefined,
        set(["claude-opus-5-7"]),
      ),
      "claude-opus-5-6",
    );
  });

  test("the version fixed in Settings runs first, where the account runs it", () => {
    const listed = set(["claude-opus-5-5", "claude-opus-5-6"]);
    const run = (evidence: ReadonlySet<string> | undefined, refused?: string) =>
      resolveClaudeSdkModel(
        "opus",
        evidence,
        undefined,
        undefined,
        refused ? set([refused]) : undefined,
        "claude-opus-5-5",
      );
    assert.equal(run(listed), "claude-opus-5-5");
    assert.equal(run(undefined), "claude-opus-5-5");
    // Not listed or refused: the newest instead, never nothing.
    assert.equal(run(set(["claude-opus-5-6"])), "claude-opus-5-6");
    assert.equal(run(listed, "claude-opus-5-5"), "claude-opus-5-6");
  });

  test("an exact version pins itself: it runs where it is listed, or as a curated candidate", () => {
    const listed = set(["claude-opus-5-5", "claude-opus-5-6"]);
    assert.equal(
      resolveClaudeSdkModel("claude-opus-5-5", listed),
      "claude-opus-5-5",
    );
    assert.equal(
      resolveClaudeSdkModel("claude-opus-5-5", set(["claude-opus-5-6"])),
      undefined,
      "never moves to another version",
    );
    assert.equal(
      resolveClaudeSdkModel("claude-opus-5-5", undefined),
      "claude-opus-5-5",
    );
    assert.equal(
      resolveClaudeSdkModel("claude-opus-4-1", undefined),
      undefined,
    );
    assert.equal(
      resolveClaudeSdkModel(
        "claude-opus-5-5",
        listed,
        undefined,
        undefined,
        set(["claude-opus-5-5"]),
      ),
      undefined,
      "a refused version is not offered",
    );
    // The Settings choice never moves an exact version either.
    assert.equal(
      resolveClaudeSdkModel(
        "claude-opus-5-6",
        listed,
        undefined,
        undefined,
        undefined,
        "claude-opus-5-5",
      ),
      "claude-opus-5-6",
    );
  });

  test("a family only a listing names becomes an alias that runs where it is listed", () => {
    resetSeenClaudeVersionsForTests();
    try {
      noteClaudeModelIds([
        "claude-opus-5-6",
        "claude-lyra-6",
        "claude-lyra-6-1",
      ]);
      assert.deepEqual(
        claudeAliasModels().map((model) => model.id),
        ["opus", "sonnet", "haiku", "fable", "mythos", "lyra"],
      );
      assert.equal(claudeSdkModel("lyra").name, "Lyra");
      assert.equal(
        resolveClaudeSdkModel(
          "lyra",
          set(["claude-lyra-6", "claude-lyra-6-1"]),
        ),
        "claude-lyra-6-1",
      );
      assert.equal(resolveClaudeSdkModel("lyra", undefined), undefined);
      assert.equal(resolveClaudeSdkModel("lyra", set(COMPANY)), undefined);
    } finally {
      resetSeenClaudeVersionsForTests();
    }
  });

  test("a restored family no listing named since boot runs nowhere until one does, never as Sonnet", () => {
    resetSeenClaudeVersionsForTests();
    try {
      assert.equal(claudeSdkModel("lyra").id, "lyra");
      assert.equal(claudeSdkModel("claude-lyra-6").id, "lyra");
      assert.equal(resolveClaudeSdkModel("lyra", undefined), undefined);
      assert.equal(resolveClaudeSdkModel("lyra", set(COMPANY)), undefined);
      assert.equal(
        resolveClaudeSdkModel("claude-lyra-6", undefined),
        undefined,
      );
      // The account's listing, once read, names it.
      assert.equal(
        resolveClaudeSdkModel("lyra", set([...COMPANY, "claude-lyra-6"])),
        "claude-lyra-6",
      );
      // Arbitrary configuration input still means Sonnet.
      assert.equal(claudeSdkModel(undefined).id, "sonnet");
      assert.equal(claudeSdkModel("Not a model").id, "sonnet");
    } finally {
      resetSeenClaudeVersionsForTests();
    }
  });

  test("an exact version's account-free id is the version itself", () => {
    assert.equal(claudeSdkModelId("claude-opus-5-5"), "claude-opus-5-5");
    assert.equal(
      claudeSdkModelId("opus"),
      claudeSdkModel("opus").sdkModelIds[0],
    );
  });
});
