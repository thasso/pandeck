/**
 * The box's copy of the user's gateway settings profile (Task-1652, gateway
 * client 1.19; `docs/workers.md` "Settings profile"). Shared settings resolve
 * from it while the profile is initialized (`gatewaySettingsResolution.ts`,
 * `docs/settings.md` "Gateway client mode: shared settings"), through
 * `view()`, `subscribe()`, `writeFence()` and `awaitRevisions()`.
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
 * - **Baseline.** Only a committed subscribe answer sets the generation's
 *   namespace and `seq`. Within one namespace `seq` never moves backwards; an
 *   answer of another namespace starts that namespace's own baseline and
 *   replaces the copy, its tombstones and the cache whole. Pushes and items
 *   answers never switch the namespace or lower the baseline.
 * - **Pushes.** Frames are held until their connection's generation has a
 *   `seq` baseline and while a read is in flight; deletes seen meanwhile are tombstones of their namespace. A frame
 *   of another namespace takes a snapshot whatever its `seq`. Events apply
 *   only above the last known revision of the same namespace.
 * - **Current** means complete: an answer is committed, announced and cached
 *   only after every held frame applied in order, with no gap, no other
 *   namespace and no follow-up wanted. Otherwise the last copy stays.
 * - **Cache.** `gateway-settings.json`, 0600, holds the last complete copy,
 *   written only while `current` and `supported`. A missing, unreadable or
 *   malformed cache is no cache. Logs carry counts and codes, never a value.
 * - **View** (Task-1652 PR3). Besides the copy, `view()` carries `generation`
 *   (the serial a write fence names), `receivedAt` (when the last complete
 *   copy was taken: loaded with the cache, advanced whenever one is
 *   persisted) and `appliedRevision`: the highest revision the copy is known
 *   to include in its namespace for its user. A committed snapshot sets it to
 *   its highest entry or applied held-frame revision; a committed digest and
 *   every applied frame (deletes included) only raise it. Held frames count
 *   only once committed; discarded ones never do. `awaitRevisions` counts an
 *   id absent from the copy as echoed once `appliedRevision` reaches it, so a
 *   deleted id confirms too; a snapshot that lost a delete's revision can
 *   still wait to the bound.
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

/** What `view()` and `onChange` see. */
interface MirrorView {
  capability: Capability;
  state: MirrorState;
  namespace: string | undefined;
  /** The user whose copy this is. */
  userId: string | undefined;
  /** The user of the last published connection; unset before the first. */
  connectedUserId: string | undefined;
  entries: ReadonlyMap<string, Entry>;
  /** The generation serial a write fence taken now would name. */
  generation: number;
  /** When the last complete copy was taken, if one ever was. */
  receivedAt: string | undefined;
  /** The highest revision the copy is known to include. */
  appliedRevision: number;
}

/**
 * Where a write was sent: its echo counts only in this namespace, for this
 * user, within this generation.
 */
interface WriteFence {
  namespace: string;
  userId: string;
  generation: number;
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
/**
 * A complete read answer, committed only after the held frames drain. `seq`
 * is the baseline it would establish (`baseline()`).
 */
type Answer = {
  namespace: string;
  seq: number;
  entries: Map<string, Entry>;
  note: string;
};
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
  /** Held deletes' revisions by namespace, then id. */
  tombstones: Map<string, Map<string, number>>;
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

const highestRevision = (map: ReadonlyMap<string, Entry>): number => {
  let highest = 0;
  for (const { revision } of map.values())
    highest = Math.max(highest, revision);
  return highest;
};

const highestEventRevision = (frame: Frame): number =>
  frame.events.reduce((highest, event) => Math.max(highest, event.revision), 0);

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
  let receivedAt: string | undefined;
  let appliedRevision = 0;
  let connectedUserId: string | undefined;
  let closed = false;
  let generation: Generation<C> | undefined;
  /** Counts generations started and ended: a fence names one. */
  let generationSerial = 0;
  const pending = new Map<C, Pending>();
  const listeners = new Set<() => void>();
  /** Echo waits, each rechecked after every change and generation end. */
  const waiters = new Set<() => void>();

  const view = (): MirrorView => ({
    capability,
    state,
    namespace,
    userId,
    connectedUserId,
    entries,
    generation: generationSerial,
    receivedAt,
    appliedRevision,
  });
  const checkWaiters = (): void => {
    for (const check of [...waiters]) check();
  };
  /** One notification: the test hook, then every subscriber, then waits. */
  const changed = (): void => {
    options.onChange?.(view());
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch (err) {
        log(`a settings listener failed: ${errorCode(err)}`);
      }
    }
    checkWaiters();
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
    if (loaded) {
      ({ namespace, userId, entries, receivedAt } = loaded);
      appliedRevision = highestRevision(entries);
    } else log("the gateway settings cache is malformed; starting cold");
  }

  function parseCache(stored: unknown):
    | {
        namespace: string;
        userId: string;
        entries: Map<string, Entry>;
        receivedAt: string;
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
      receivedAt: stored.receivedAt,
    };
  }

  const live = (gen: Generation<C>): boolean =>
    !closed && generation === gen && !port.ended(gen.connection);

  /** The last complete copy, only while current against a supported edge. */
  const persist = (gen: Generation<C>): void => {
    if (!live(gen) || state !== "current" || capability !== "supported") return;
    // The time of the last complete copy on disk: kept until this one is.
    const at = new Date().toISOString();
    try {
      file.write({
        v: CACHE_VERSION,
        namespace,
        userId,
        receivedAt: at,
        entries: [...entries]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([id, entry]) => ({ id, ...entry })),
      });
      receivedAt = at;
    } catch (err) {
      log(`could not write the gateway settings cache (${errorCode(err)})`);
    }
  };

  const endGeneration = (): void => {
    const gen = generation;
    if (!gen) return;
    generation = undefined;
    generationSerial += 1;
    if (gen.timer) clearTimeout(gen.timer);
    gen.timer = undefined;
    gen.held = [];
    gen.tombstones.clear();
    setState("stale");
    checkWaiters();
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

  /**
   * `events` over `base`, each only above the last known revision; with
   * `tombstones`, never at or below a held delete of the same namespace.
   */
  const withEvents = (
    base: Map<string, Entry>,
    events: MirrorEvent[],
    tombstones?: ReadonlyMap<string, number>,
  ): Map<string, Entry> => {
    for (const event of events) {
      const known = Math.max(
        base.get(event.id)?.revision ?? 0,
        tombstones?.get(event.id) ?? 0,
      );
      if (event.revision <= known) continue;
      if (event.kind === "upsert")
        base.set(event.id, { revision: event.revision, value: event.value });
      else base.delete(event.id);
    }
    return base;
  };

  /**
   * Where `frame` leaves a baseline in `namespace` at `seq`: applied,
   * skipped as already covered, or the catch-up it needs. The namespace
   * comes first: another store's `seq` says nothing about this one's.
   */
  const follows = (
    frame: Frame,
    namespace: string,
    seq: number,
  ): "apply" | "skip" | Kind => {
    if (frame.namespace !== namespace) {
      log("settings.events from another store; taking a snapshot");
      return "snapshot";
    }
    if (frame.seq <= seq) return "skip";
    if (frame.seq !== seq + 1) {
      log(`settings.events gap: expected ${seq + 1}, got ${frame.seq}`);
      return "digest";
    }
    return "apply";
  };

  /**
   * The baseline a subscribe answer establishes: never backwards within the
   * generation's namespace; another namespace starts at its own `seq`.
   */
  const baseline = (
    gen: Generation<C>,
    answer: { namespace: string; seq: number },
  ): number =>
    gen.namespace === answer.namespace
      ? Math.max(gen.seq ?? 0, answer.seq)
      : answer.seq;

  const catchUp = async (gen: Generation<C>, kind: Kind): Promise<void> => {
    gen.reading = true;
    if (kind === "snapshot") gen.dropping = false;
    setState("syncing");
    let outcome: Answer | "snapshot" | "failed" | undefined;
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
    if (!live(gen) || outcome === undefined) return;
    gen.reading = false;
    const held = gen.held.sort((a, b) => a.seq - b.seq);
    gen.held = [];
    gen.tombstones.clear();
    if (typeof outcome === "string") {
      // A failed read drops what it held; pushes until the next read are
      // dropped too, and its snapshot covers them.
      setState("stale");
      if (outcome === "failed") backOff(gen);
      else request(gen, "snapshot");
      return;
    }
    gen.failures = 0;
    const answer = outcome;
    // Held frames above the answer's baseline, in order, onto the answer.
    // Any other namespace (checked first, whatever its seq), any gap, or a
    // follow-up already wanted (an undecodable frame) leaves the last copy.
    let follow: Kind | undefined;
    let seq = answer.seq;
    let answered = highestRevision(answer.entries);
    const foreign = held.find((frame) => frame.namespace !== answer.namespace);
    if (foreign) follow = follows(foreign, answer.namespace, seq) as Kind;
    else
      for (const frame of held) {
        const step = follows(frame, answer.namespace, seq);
        if (step === "skip") continue;
        if (step !== "apply") {
          follow = step;
          break;
        }
        seq = frame.seq;
        withEvents(answer.entries, frame.events);
        answered = Math.max(answered, highestEventRevision(frame));
      }
    if (follow) {
      // A digest needs this user's copy in the answer's namespace.
      const warm = namespace === answer.namespace && userId === gen.userId;
      request(gen, follow === "digest" && warm ? "digest" : "snapshot");
      return;
    }
    if (gen.want !== undefined) {
      pump(gen);
      return;
    }
    // A digest only adds to this copy's evidence; a snapshot is the evidence.
    const same = namespace === answer.namespace && userId === gen.userId;
    appliedRevision =
      kind === "digest" && same
        ? Math.max(appliedRevision, answered)
        : answered;
    gen.namespace = answer.namespace;
    gen.seq = seq;
    namespace = answer.namespace;
    userId = gen.userId;
    entries = answer.entries;
    state = "current";
    changed();
    log(answer.note);
    persist(gen);
  };

  const snapshotCatchUp = async (
    gen: Generation<C>,
  ): Promise<Answer | "snapshot" | "failed" | undefined> => {
    const answer = await send(gen, () => port.snapshot(gen.connection));
    if (!live(gen)) return undefined;
    if (!answer) return "failed";
    // Frames overflowed meanwhile: take another, without a backoff.
    if (gen.dropping) return "snapshot";
    const next = withEvents(
      new Map(),
      answer.events,
      gen.tombstones.get(answer.namespace),
    );
    return {
      namespace: answer.namespace,
      seq: baseline(gen, answer),
      entries: next,
      note: `settings current: ${next.size} entries`,
    };
  };

  const digestCatchUp = async (
    gen: Generation<C>,
  ): Promise<Answer | "snapshot" | undefined> => {
    const digest = send(gen, () => port.digest(gen.connection));
    const answer = await digest;
    if (!live(gen)) return undefined;
    if (!answer || gen.dropping) return "snapshot";
    if (answer.namespace !== namespace) {
      log("the cached gateway settings are another store's; taking a snapshot");
      return "snapshot";
    }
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
      if (!live(gen)) return undefined;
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
      withEvents(next, items.events, gen.tombstones.get(answer.namespace));
    }
    return {
      namespace: answer.namespace,
      seq: baseline(gen, answer),
      entries: next,
      note: `settings current: ${next.size} entries, ${wanted.size} fetched`,
    };
  };

  /**
   * One frame on a generation that is not reading: applied while current.
   * Another namespace asks for a snapshot even while stale, whatever its seq.
   */
  const applyFrame = (gen: Generation<C>, frame: Frame): void => {
    if (!live(gen) || gen.seq === undefined || gen.namespace === undefined)
      return;
    if (state !== "current" && frame.namespace === gen.namespace) return;
    const step = follows(frame, gen.namespace, gen.seq);
    if (step === "skip") return;
    if (step !== "apply") {
      request(gen, step);
      return;
    }
    gen.seq = frame.seq;
    entries = withEvents(new Map(entries), frame.events);
    appliedRevision = Math.max(appliedRevision, highestEventRevision(frame));
    changed();
    persist(gen);
  };

  /** Holds a frame while a read is in flight; an overflow takes a snapshot. */
  const hold = (gen: Generation<C>, frame: Frame): void => {
    if (gen.dropping) return;
    for (const event of frame.events) {
      if (event.kind !== "delete") continue;
      let scoped = gen.tombstones.get(frame.namespace);
      if (!scoped) gen.tombstones.set(frame.namespace, (scoped = new Map()));
      scoped.set(event.id, Math.max(scoped.get(event.id) ?? 0, event.revision));
    }
    gen.held.push(frame);
    let tombstones = 0;
    for (const scoped of gen.tombstones.values()) tombstones += scoped.size;
    if (gen.held.length > HELD_MAX || tombstones > TOMBSTONES_MAX) {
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
      // The user and the capability change in one step and one notification,
      // so no reader sees the new user with the old notification state.
      let notify = connectedUserId !== connectionUserId;
      connectedUserId = connectionUserId;
      if (capability !== (supported ? "supported" : "unsupported")) {
        capability = supported ? "supported" : "unsupported";
        log(`the gateway's settings profile: ${capability}`);
        notify = true;
      }
      if (notify) changed();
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
      generationSerial += 1;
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
      listeners.clear();
    },

    /** The copy as resolution reads it; the map is never mutated in place. */
    view,

    /** Called after every change of the view, in the step that made it. */
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    /**
     * The connection a settings write may go to now, with the fence its echo
     * is checked against: only while current against a supported edge.
     */
    writeFence(): { connection: C; fence: WriteFence } | undefined {
      const gen = generation;
      if (
        !gen ||
        !live(gen) ||
        state !== "current" ||
        capability !== "supported" ||
        namespace === undefined ||
        userId !== gen.userId
      )
        return undefined;
      return {
        connection: gen.connection,
        fence: { namespace, userId: gen.userId, generation: generationSerial },
      };
    },

    /**
     * Whether the copy reaches every `{id, revision}` within `ms`, in the
     * fence's namespace, user and generation. A generation end, another
     * namespace or another user answers `false` at once, as does `close()`.
     */
    awaitRevisions(
      fence: WriteFence,
      revisions: readonly { id: string; revision: number }[],
      ms: number,
    ): Promise<boolean> {
      return new Promise((resolve) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const done = (applied: boolean): void => {
          waiters.delete(check);
          if (timer) clearTimeout(timer);
          resolve(applied);
        };
        function check(): void {
          if (
            closed ||
            fence.generation !== generationSerial ||
            fence.namespace !== namespace ||
            fence.userId !== userId ||
            fence.userId !== connectedUserId
          ) {
            done(false);
            return;
          }
          // An id the copy lacks was deleted at or below `appliedRevision`.
          if (
            revisions.every(({ id, revision }) => {
              const entry = entries.get(id);
              return entry
                ? entry.revision >= revision
                : appliedRevision >= revision;
            })
          )
            done(true);
        }
        waiters.add(check);
        check();
        if (!waiters.has(check)) return;
        timer = setTimeout(() => done(false), ms);
        timer.unref?.();
      });
    },
  };
}
