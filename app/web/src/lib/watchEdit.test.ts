/**
 * A Watch's edit form as data (`docs/watches.md`, Managing Watches): what it
 * shows, what counts as a change, and what survives every ordering of the
 * detail read, the save's acknowledgement and the user's typing.
 *   cd app/web && pnpm exec vitest run src/lib/watchEdit.test.ts
 */
import { beforeEach, describe, expect, it } from "vitest";
import type { WatchDetail } from "@assistant/shared/watches";
import { failed, loading, ready } from "./loadState.ts";
import {
  EMPTY_WATCH_EDIT,
  editWatchField,
  reconcileWatchEdit,
  watchBaseline,
  watchChanges,
  watchEditSent,
  type WatchEditModel,
  type WatchSaveOutcome,
} from "./watchEdit.ts";
import { localDateTimeValue, type WatchDraft } from "./watches.ts";

const EXPIRY = new Date(2027, 0, 2, 3, 4).getTime();

function detail(version: number, over: Partial<WatchDetail> = {}): WatchDetail {
  return {
    id: "w1",
    version,
    name: "QA",
    frequency: "once",
    source: {
      kind: "jiraComment",
      site: "fake.atlassian.net",
      issueKey: "TEST-1",
      issueId: "1",
      start: { kind: "now" },
    },
    prompt: "Assess it.",
    history: [],
    ...over,
  };
}

const pending = (requestId: string): WatchSaveOutcome => ({
  requestId,
  load: loading(),
});
const applied = (requestId: string, version: number): WatchSaveOutcome => ({
  requestId,
  load: ready(true),
  savedVersion: version,
});
const refused = (requestId: string): WatchSaveOutcome => ({
  requestId,
  load: failed("This Watch changed since you opened it."),
});

/** One form, driven the way the page drives it: reconcile, then act. */
let model: WatchEditModel;
let read: WatchDetail | null;
let outcome: WatchSaveOutcome | undefined;
let nextRequest = 0;
beforeEach(() => {
  model = EMPTY_WATCH_EDIT;
  read = null;
  outcome = undefined;
  nextRequest = 0;
});
function arrive(detailRead: WatchDetail | null, save = outcome) {
  read = detailRead;
  outcome = save;
  model = reconcileWatchEdit(model, read, outcome);
}
const baseline = () => watchBaseline(model, read)!;
function type<K extends keyof WatchDraft>(field: K, value: WatchDraft[K]) {
  arrive(read);
  model = editWatchField(model, baseline(), field, value);
}
function save() {
  arrive(read);
  const changes = watchChanges(model, baseline());
  const requestId = `r${++nextRequest}`;
  const update = { version: model.version, edit: changes };
  model = watchEditSent(model, baseline(), requestId, changes);
  outcome = pending(requestId);
  return { requestId, ...update };
}
const shown = (): WatchDraft => ({ ...baseline().values, ...model.draft });
const changes = () => watchChanges(model, baseline());

describe("what counts as a change", () => {
  it("compares as the server normalizes, but shows the raw input", () => {
    arrive(detail(3));
    type("name", "  QA ");
    type("prompt", "Assess it.\n");
    expect(changes()).toEqual({});
    expect(shown()).toMatchObject({ name: "  QA ", prompt: "Assess it.\n" });
    // The server collapses inner whitespace in names, not in prompts.
    type("name", "Q  A");
    expect(changes()).toEqual({ name: "Q  A" });
    type("name", "QA");
    type("frequency", "continuous");
    expect(changes()).toEqual({ frequency: "continuous" });
  });

  it("keeps a trailing space or newline while the next word is typed", () => {
    arrive(detail(3));
    type("prompt", "Assess it. ");
    expect(shown().prompt).toBe("Assess it. ");
    type("prompt", "Assess it. Next");
    expect(shown().prompt).toBe("Assess it. Next");
    type("name", "QA\n");
    type("name", "QA\nreply");
    expect(changes()).toEqual({ prompt: "Assess it. Next", name: "QA\nreply" });
  });
});

describe("a change made while a save is pending", () => {
  // Each field, changed back to the value it had before the save sent it.
  const reversals: {
    [K in keyof WatchDraft]: [WatchDraft[K], WatchDraft[K]];
  } = {
    name: ["QA reply", "QA"],
    prompt: ["First edit", "Assess it."],
    frequency: ["continuous", "once"],
    expiry: [localDateTimeValue(EXPIRY), ""],
  };
  for (const field of Object.keys(reversals) as (keyof WatchDraft)[]) {
    const [sentValue, back] = reversals[field];
    const savedV3 = detail(3, {
      [field === "expiry" ? "expiresAtMs" : field]:
        field === "expiry" ? EXPIRY : sentValue,
    });

    it(`keeps ${field} changed back when the acknowledgement comes first`, () => {
      arrive(detail(2));
      type(field, sentValue);
      const first = save();
      expect(first).toMatchObject({ version: 2, edit: { [field]: sentValue } });
      type(field, back);
      arrive(detail(2), applied(first.requestId, 3));
      expect(shown()[field]).toBe(back);
      expect(changes()).toEqual({ [field]: back });
      arrive(savedV3);
      expect(shown()[field]).toBe(back);
      expect(save()).toMatchObject({ version: 3, edit: { [field]: back } });
    });

    it(`keeps ${field} changed back when the read comes first`, () => {
      arrive(detail(2));
      type(field, sentValue);
      const first = save();
      type(field, back);
      arrive(savedV3);
      expect(shown()[field]).toBe(back);
      arrive(savedV3, applied(first.requestId, 3));
      expect(changes()).toEqual({ [field]: back });
      expect(save()).toMatchObject({ version: 3, edit: { [field]: back } });
    });

    it(`keeps ${field} changed back when the save is unconfirmed`, () => {
      arrive(detail(2));
      type(field, sentValue);
      const first = save();
      type(field, back);
      arrive(detail(2), {
        requestId: first.requestId,
        load: failed("No confirmation received."),
        unconfirmed: true,
      });
      // A read of the old version doesn't resolve the outcome either.
      expect(shown()[field]).toBe(back);
      arrive(savedV3);
      expect(shown()[field]).toBe(back);
      expect(changes()).toEqual({ [field]: back });
      expect(model.version).toBe(2);
    });
  }

  for (const order of ["refusal first", "read first"] as const)
    it(`keeps the user's changes when the save is refused, ${order}`, () => {
      arrive(detail(2));
      type("prompt", "First edit");
      type("frequency", "continuous");
      const first = save();
      type("prompt", "Assess it.");
      type("name", "QA reply");
      const theirs = detail(3, { prompt: "Theirs" });
      if (order === "refusal first") {
        arrive(detail(2), refused(first.requestId));
        arrive(theirs);
      } else {
        arrive(theirs);
        arrive(theirs, refused(first.requestId));
      }
      // The run setting and name stay; the prompt put back before the
      // refusal was no change, so the newer version's shows.
      expect(shown()).toMatchObject({
        prompt: "Theirs",
        name: "QA reply",
        frequency: "continuous",
      });
      expect(changes()).toEqual({ name: "QA reply", frequency: "continuous" });
      // Made against version 2; never quietly moved onto someone else's 3.
      expect(model.version).toBe(2);
      expect(baseline().version).toBe(3);
    });

  it("drops a field left as sent, typed or not, once applied", () => {
    arrive(detail(2));
    type("name", "QA reply");
    const first = save();
    type("prompt", "Newer ask.");
    arrive(detail(2), applied(first.requestId, 3));
    expect(changes()).toEqual({ prompt: "Newer ask." });
    expect(shown().name).toBe("QA reply");
    arrive(detail(3, { name: "QA reply" }));
    expect(changes()).toEqual({ prompt: "Newer ask." });
    expect(model.version).toBe(3);
  });
});

describe("the saved settings across saves", () => {
  it("keeps what each applied save made while the read lags or fails", () => {
    arrive(detail(2));
    type("prompt", "First edit");
    const first = save();
    // The re-read for version 3 failed; the page still holds version 2.
    arrive(detail(2), applied(first.requestId, 3));
    expect(baseline()).toMatchObject({
      version: 3,
      values: { prompt: "First edit" },
    });
    type("name", "  Second  name ");
    const second = save();
    expect(second).toMatchObject({
      version: 3,
      edit: { name: "  Second  name " },
    });
    arrive(detail(2), applied(second.requestId, 4));
    expect(baseline()).toEqual({
      version: 4,
      values: {
        name: "Second name",
        prompt: "First edit",
        frequency: "once",
        expiry: "",
      },
    });
    expect(changes()).toEqual({});
    // A partial catch-up to 3 doesn't step back.
    arrive(detail(3, { prompt: "First edit" }));
    expect(baseline().version).toBe(4);
    expect(shown()).toMatchObject({
      name: "Second name",
      prompt: "First edit",
    });
    arrive(detail(4, { prompt: "First edit", name: "Second name" }));
    expect(baseline().version).toBe(4);
    expect(model.acked).toBeNull();
  });

  it("names its own version, never a later edit from elsewhere", () => {
    arrive(detail(2));
    type("prompt", "First edit");
    const first = save();
    arrive(detail(2), applied(first.requestId, 3));
    type("name", "Mine");
    // Someone else saved version 4 before this form's next save.
    arrive(detail(4, { prompt: "First edit", frequency: "continuous" }));
    expect(model.version).toBe(3);
    expect(changes()).toEqual({ name: "Mine" });
    expect(save()).toMatchObject({ version: 3 });
  });

  it("lets an edit from elsewhere replace untouched values but not the user's text", () => {
    arrive(detail(2));
    // Touched but no change: a trailing space in the name, a retyped prompt.
    type("name", "QA ");
    type("prompt", "Assess it.");
    arrive(detail(3, { prompt: "Theirs" }));
    // The prompt they replaced shows theirs; the name keeps its space.
    expect(shown()).toMatchObject({ prompt: "Theirs", name: "QA " });
    expect(changes()).toEqual({});
  });
});
