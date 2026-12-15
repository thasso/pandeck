/**
 * The box's copy of the user's gateway settings profile (Task-1652 PR1,
 * gateway client 1.19; `docs/workers.md` "Settings profile"). Inert: nothing
 * reads it for resolution yet, and nothing on the box writes the profile.
 *
 * The client link (`gatewayClientLink.ts`) owns the wire and hands this
 * mirror a port of bounded reads, the decoded `settings.events` frames, and
 * the published connections with whether their handshake named 1.19. It
 * imports nothing from `gateway/`: answers arrive decoded, and the cache is
 * checked with the link's snapshot decoder, so one set of bounds applies.
 *
 * - **Capability** is `unknown` until the first published connection, then
 *   what each published handshake says. A disconnect keeps it. An
 *   `unsupported` edge gets no settings call, no timer and no cache write.
 * - **Generations.** Each supported published connection starts one; its
 *   end, or `close()`, drops its held frames, tombstones, timer and guard.
 *   Every continuation applies only while its generation is current.
 * - **Catch-up** runs one at a time per generation, after publication: a
 *   digest when the cache is this user's, else a snapshot. A request during
 *   one is coalesced into one follow-up, snapshot over digest. A rewound or
 *   oversized digest, an incomplete, failed or timed-out read, a namespace
 *   change, a gap the digest cannot cover, or an overflow falls back to a
 *   snapshot (`docs/state-sync.md` "Resync"). A failed snapshot retries
 *   after 5 s, 30 s, 2 min, then every 5 min.
 * - **Raw guard.** At most one raw settings request per generation is
 *   unretired. A read that timed out keeps it until the edge answers or the
 *   connection ends; a due attempt waits for that.
 * - **Pushes.** Frames are held until their connection's generation has a
 *   `seq` baseline, which only a subscribe answer sets, and while a read is in
 *   flight; deletes seen meanwhile are tombstones. Events apply only above
 *   the last known revision.
 * - **Cache.** `gateway-settings.json`, 0600, holds the last complete copy,
 *   written only while `current` and `supported`. A missing, unreadable or
 *   malformed cache is no cache. Logs carry counts and codes, never a value.
 */
import { readTextIfPresent, createPrivateJsonFile } from "./privateJsonFile.ts";

/** An event as the link decoded it. */
type MirrorEvent =
  | { kind: "upsert"; id: string; revision: number; value: unknown }
  | { kind: "delete"; id: string; revision: number };

interface Snapshot {
  namespace: string;
  seq: number;
  events: MirrorEvent[];
}

interface Digest {
  namespace: string;
  seq: number;
  entries: { id: string; revision: number }[];
}

interface Items {
  namespace: string;
  events: MirrorEvent[];
}

/**
 * One bounded logical read. `answer` is `undefined` when it failed, timed
 * out or was refused (the link logs why); `retired` settles when the raw
 * request does: answered, or its connection ended.
 */
interface SettingsRead<A> {
  answer: Promise<A | undefined>;
  retired: Promise<void>;
}

interface SettingsPort<C> {
  snapshot(connection: C): SettingsRead<Snapshot>;
  digest(connection: C): SettingsRead<Digest>;
  items(connection: C, ids: string[]): SettingsRead<Items>;
  ended(connection: C): boolean;
}

type Capability = "unknown" | "supported" | "unsupported";
type MirrorState = "syncing" | "current" | "stale";
type Entry = { revision: number; value: unknown };

/** What `onChange` sees; PR2 adds the accessor with its consumer. */
interface MirrorView {
  capability: Capability;
  state: MirrorState;
  namespace: string | undefined;
  userId: string | undefined;
  entries: ReadonlyMap<string, Entry>;
}

/** At most this many unretired raw settings requests per generation (AC20). */
const SETTINGS_RAW_MAX = 1;
/** Changed ids one `settings.items` may ask for; more takes a snapshot. */
const ITEMS_MAX = 512;
/** Frames held per connection, and tombstones per read. */
const HELD_MAX = 256;
const TOMBSTONES_MAX = 1024;
/** After the nth failed snapshot; the last repeats. */
const BACKOFF_MS = [5_000, 30_000, 120_000, 300_000];
const CACHE_VERSION = 1;

type Kind = "snapshot" | "digest";
type Frame = { namespace: string; seq: number; events: MirrorEvent[] };

interface Generation<C> {
  connection: C;
  userId: string;
  /** From this generation's last subscribe answer. */
  namespace: string | undefined;
  seq: number | undefined;
  reading: boolean;
  raw: number;
  want: Kind | undefined;
  failures: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  held: Frame[];
  tombstones: Map<string, number>;
  /** An overflow dropped frames: drop more until a snapshot read starts. */
  dropping: boolean;
}

/** Frames a connection got before a generation adopted it. */
interface Pending {
  frames: Frame[];
  snapshot: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const hasKeys = (value: Record<string, unknown>, keys: string[]): boolean =>
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));

const errorCode = (err: unknown): string =>
  (err as NodeJS.ErrnoException | undefined)?.code ?? "error";

export function createGatewaySettingsMirror<C extends object>(options: {
  /** `DATA_DIR/settings/gateway-settings.json`. */
  cachePath: string;
  port: SettingsPort<C>;
  /** The link's snapshot decoder; throws on anything the wire would refuse. */
  decodeSnapshot: (json: unknown) => Snapshot;
  log: (line: string) => void;
  /** Tests only: every change of the view. */
  onChange?: (view: MirrorView) => void;
}) {
  const { port, log } = options;
  const file = createPrivateJsonFile(
    options.cachePath,
    "the gateway settings cache",
  );
  let capability: Capability = "unknown";
  let state: MirrorState = "stale";
  let namespace: string | undefined;
  let userId: string | undefined;
  let entries = new Map<string, Entry>();
  let closed = false;
  let generation: Generation<C> | undefined;
  const pending = new Map<C, Pending>();

  const changed = (): void => {
    options.onChange?.({ capability, state, namespace, userId, entries });
  };
  const setState = (next: MirrorState): void => {
    if (state === next) return;
    state = next;
    changed();
  };

  // The cache, tolerantly: anything but a valid copy starts cold.
  let text: string | undefined;
  try {
    text = readTextIfPresent(options.cachePath);
  } catch (err) {
    log(
      `the gateway settings cache is unreadable (${errorCode(err)}); starting cold`,
    );
  }
  if (text !== undefined) {
    let loaded: ReturnType<typeof parseCache>;
    try {
      loaded = parseCache(JSON.parse(text));
    } catch {
      loaded = undefined;
    }
    if (loaded) ({ namespace, userId, entries } = loaded);
    else log("the gateway settings cache is malformed; starting cold");
  }

  function parseCache(stored: unknown):
    | {
        namespace: string;
        userId: string;
        entries: Map<string, Entry>;
      }
    | undefined {
    if (
      !isRecord(stored) ||
      !hasKeys(stored, ["v", "namespace", "userId", "receivedAt", "entries"]) ||
      stored.v !== CACHE_VERSION ||
      typeof stored.userId !== "string" ||
      stored.userId === "" ||
      typeof stored.receivedAt !== "string" ||
      !Array.isArray(stored.entries)
    )
      return undefined;
    const events: unknown[] = [];
    for (const entry of stored.entries as unknown[]) {
      if (!isRecord(entry) || !hasKeys(entry, ["id", "revision", "value"]))
        return undefined;
      events.push({ kind: "upsert", ...entry });
    }
    let decoded: Snapshot;
    try {
      decoded = options.decodeSnapshot({
        namespace: stored.namespace,
        seq: 0,
        events,
      });
    } catch {
      return undefined;
    }
    const loaded = new Map<string, Entry>();
    for (const event of decoded.events)
      if (event.kind === "upsert")
        loaded.set(event.id, { revision: event.revision, value: event.value });
    return {
      namespace: decoded.namespace,
      userId: stored.userId,
      entries: loaded,
    };
  }

  const live = (gen: Generation<C>): boolean =>
    !closed && generation === gen && !port.ended(gen.connection);

  /** The last complete copy, only while current against a supported edge. */
  const persist = (gen: Generation<C>): void => {
    if (!live(gen) || state !== "current" || capability !== "supported") return;
    try {
      file.write({
        v: CACHE_VERSION,
        namespace,
        userId,
        receivedAt: new Date().toISOString(),
        entries: [...entries]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([id, entry]) => ({ id, ...entry })),
      });
    } catch (err) {
      log(`could not write the gateway settings cache (${errorCode(err)})`);
    }
  };

  const endGeneration = (): void => {
    const gen = generation;
    if (!gen) return;
    generation = undefined;
    if (gen.timer) clearTimeout(gen.timer);
    gen.timer = undefined;
    gen.held = [];
    gen.tombstones.clear();
    setState("stale");
  };

  /** Asks for a catch-up: coalesced, snapshot over digest. */
  const request = (gen: Generation<C>, kind: Kind): void => {
    gen.want =
      kind === "snapshot" || gen.want === "snapshot" ? "snapshot" : kind;
    pump(gen);
  };

  /** Starts the wanted catch-up when no read, guard or backoff holds it. */
  const pump = (gen: Generation<C>): void => {
    if (
      !live(gen) ||
      gen.reading ||
      gen.timer ||
      gen.raw >= SETTINGS_RAW_MAX ||
      gen.want === undefined
    ) {
      if (live(gen) && !gen.reading && gen.want !== undefined)
        setState("stale");
      return;
    }
    const kind = gen.want;
    gen.want = undefined;
    void catchUp(gen, kind);
  };

  /** Sends one raw read, counted against the guard until it retires. */
  const send = <A>(
    gen: Generation<C>,
    read: () => SettingsRead<A>,
  ): Promise<A | undefined> => {
    gen.raw += 1;
    const started = read();
    void started.retired.then(() => {
      gen.raw -= 1;
      pump(gen);
    });
    return started.answer;
  };

  const backOff = (gen: Generation<C>): void => {
    const delay = BACKOFF_MS[Math.min(gen.failures, BACKOFF_MS.length - 1)]!;
    gen.failures += 1;
    gen.want = "snapshot";
    gen.timer = setTimeout(() => {
      gen.timer = undefined;
      pump(gen);
    }, delay);
    gen.timer.unref?.();
    log(`settings snapshot failed; retrying in ${delay / 1000} s`);
  };

  /** The answer's events over `base`, never at or below a tombstone. */
  const withEvents = (
    gen: Generation<C>,
    base: Map<string, Entry>,
    events: MirrorEvent[],
  ): Map<string, Entry> => {
    for (const event of events) {
      const known = Math.max(
        base.get(event.id)?.revision ?? 0,
        gen.tombstones.get(event.id) ?? 0,
      );
      if (event.revision <= known) continue;
      if (event.kind === "upsert")
        base.set(event.id, { revision: event.revision, value: event.value });
      else base.delete(event.id);
    }
    return base;
  };

  const catchUp = async (gen: Generation<C>, kind: Kind): Promise<void> => {
    gen.reading = true;
    if (kind === "snapshot") gen.dropping = false;
    setState("syncing");
    let outcome: "done" | "snapshot" | "failed";
    try {
      outcome =
        kind === "digest"
          ? await digestCatchUp(gen)
          : await snapshotCatchUp(gen);
    } catch (err) {
      // Not expected; never leave the generation reading.
      log(`settings catch-up failed: ${errorCode(err)}`);
      outcome = kind === "digest" ? "snapshot" : "failed";
    }
    if (!live(gen)) return;
    gen.reading = false;
    if (outcome !== "done") {
      // A failed read drops what it held; pushes until the next read are
      // dropped too, and its snapshot covers them.
      gen.held = [];
      gen.tombstones.clear();
      setState("stale");
      if (outcome === "failed") backOff(gen);
      else request(gen, "snapshot");
      return;
    }
    // Held frames above the answer's baseline, in order; a gap or a namespace
    // change among them asks for the next catch-up.
    const held = gen.held.sort((a, b) => a.seq - b.seq);
    gen.held = [];
    gen.tombstones.clear();
    for (const frame of held) applyFrame(gen, frame, false);
    // Still current: no held frame found a gap, so this copy is complete.
    persist(gen);
    pump(gen);
  };

  /** Commits a complete answer; the caller persists it after held frames. */
  const commit = (
    gen: Generation<C>,
    answerNamespace: string,
    next: Map<string, Entry>,
  ): void => {
    namespace = answerNamespace;
    userId = gen.userId;
    entries = next;
    gen.failures = 0;
    state = "current";
    changed();
  };

  const snapshotCatchUp = async (
    gen: Generation<C>,
  ): Promise<"done" | "snapshot" | "failed"> => {
    const answer = await send(gen, () => port.snapshot(gen.connection));
    if (!live(gen)) return "done";
    if (!answer) return "failed";
    // Frames overflowed meanwhile: take another, without a backoff.
    if (gen.dropping) return "snapshot";
    gen.namespace = answer.namespace;
    gen.seq = Math.max(gen.seq ?? 0, answer.seq);
    commit(gen, answer.namespace, withEvents(gen, new Map(), answer.events));
    log(`settings current: ${entries.size} entries`);
    return "done";
  };

  const digestCatchUp = async (
    gen: Generation<C>,
  ): Promise<"done" | "snapshot"> => {
    const digest = send(gen, () => port.digest(gen.connection));
    const answer = await digest;
    if (!live(gen)) return "done";
    if (!answer || gen.dropping) return "snapshot";
    if (answer.namespace !== namespace) {
      log("the cached gateway settings are another store's; taking a snapshot");
      return "snapshot";
    }
    gen.namespace = answer.namespace;
    gen.seq = Math.max(gen.seq ?? 0, answer.seq);
    const next = new Map(entries);
    const listed = new Set<string>();
    const wanted = new Map<string, number>();
    for (const { id, revision } of answer.entries) {
      listed.add(id);
      const cached = entries.get(id)?.revision;
      // A lower revision: the store was restored or rewound.
      if (cached !== undefined && revision < cached) return "snapshot";
      if (cached === undefined || revision > cached) wanted.set(id, revision);
    }
    if (wanted.size > ITEMS_MAX) return "snapshot";
    for (const id of entries.keys()) if (!listed.has(id)) next.delete(id);
    if (wanted.size > 0) {
      // The digest answered, so its raw request has retired.
      const ids = [...wanted.keys()];
      const items = await send(gen, () => port.items(gen.connection, ids));
      if (!live(gen)) return "done";
      if (!items || gen.dropping || items.namespace !== answer.namespace)
        return "snapshot";
      const got = new Map(items.events.map((event) => [event.id, event]));
      // Every asked id, at its digest revision or later; nothing else.
      if (
        got.size !== wanted.size ||
        [...wanted].some(([id, revision]) => {
          const event = got.get(id);
          return event === undefined || event.revision < revision;
        })
      )
        return "snapshot";
      withEvents(gen, next, items.events);
    }
    commit(gen, answer.namespace, next);
    log(`settings current: ${entries.size} entries, ${wanted.size} fetched`);
    return "done";
  };

  /** One frame on a current generation that is not reading. */
  const applyFrame = (gen: Generation<C>, frame: Frame, save = true): void => {
    if (!live(gen) || gen.seq === undefined) return;
    if (frame.seq <= gen.seq) return;
    if (state !== "current") return;
    if (frame.namespace !== gen.namespace) {
      log("settings.events from another store; taking a snapshot");
      request(gen, "snapshot");
      return;
    }
    if (frame.seq !== gen.seq + 1) {
      log(`settings.events gap: expected ${gen.seq + 1}, got ${frame.seq}`);
      request(gen, "digest");
      return;
    }
    gen.seq = frame.seq;
    entries = withEvents(gen, new Map(entries), frame.events);
    changed();
    if (save) persist(gen);
  };

  /** Holds a frame while a read is in flight; an overflow takes a snapshot. */
  const hold = (gen: Generation<C>, frame: Frame): void => {
    if (gen.dropping) return;
    for (const event of frame.events)
      if (event.kind === "delete")
        gen.tombstones.set(
          event.id,
          Math.max(gen.tombstones.get(event.id) ?? 0, event.revision),
        );
    gen.held.push(frame);
    if (gen.held.length > HELD_MAX || gen.tombstones.size > TOMBSTONES_MAX) {
      log("settings.events overflowed while reading; taking a snapshot");
      gen.held = [];
      gen.tombstones.clear();
      gen.dropping = true;
      gen.want = "snapshot";
    }
  };

  return {
    /**
     * A published connection (every one, AC21): `supported` when its
     * handshake named 1.19 or later.
     */
    connected(
      connection: C,
      connectionUserId: string,
      supported: boolean,
    ): void {
      if (closed) return;
      endGeneration();
      const before = pending.get(connection);
      pending.delete(connection);
      if (capability !== (supported ? "supported" : "unsupported")) {
        capability = supported ? "supported" : "unsupported";
        log(`the gateway's settings profile: ${capability}`);
        changed();
      }
      if (!supported || port.ended(connection)) return;
      const gen: Generation<C> = {
        connection,
        userId: connectionUserId,
        namespace: undefined,
        seq: undefined,
        reading: false,
        raw: 0,
        want: undefined,
        failures: 0,
        timer: undefined,
        held: [],
        tombstones: new Map(),
        dropping: false,
      };
      generation = gen;
      const warm =
        !before?.snapshot &&
        namespace !== undefined &&
        userId === connectionUserId;
      if (!warm && namespace !== undefined && userId !== connectionUserId)
        log(
          "the cached gateway settings are another user's; taking a snapshot",
        );
      request(gen, warm ? "digest" : "snapshot");
      // Frames heard before publication wait for the answer's baseline.
      for (const frame of before?.frames ?? []) hold(gen, frame);
    },

    /** A decoded `settings.events` frame, or `undefined` if undecodable. */
    frame(connection: C, frame: Frame | undefined): void {
      if (closed || port.ended(connection)) return;
      const gen = generation;
      if (!gen || gen.connection !== connection) {
        const held = pending.get(connection) ?? { frames: [], snapshot: false };
        pending.set(connection, held);
        if (!frame || held.frames.length >= HELD_MAX) {
          held.frames = [];
          held.snapshot = true;
        } else held.frames.push(frame);
        return;
      }
      if (!frame) {
        request(gen, "snapshot");
        return;
      }
      // Not reading: applied while current, else dropped for the next read.
      if (gen.reading) hold(gen, frame);
      else applyFrame(gen, frame);
    },

    /** The connection ended, published or not. Capability stays. */
    disconnected(connection: C): void {
      pending.delete(connection);
      if (generation?.connection === connection) endGeneration();
    },

    close(): void {
      if (closed) return;
      endGeneration();
      closed = true;
      pending.clear();
    },
  };
}
