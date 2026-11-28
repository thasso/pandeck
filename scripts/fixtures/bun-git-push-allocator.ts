/**
 * D28/D34: the measured roles' first work. `bun-git-push.ts` imports this
 * module before any other, so no other module's top-level code (a socket, a
 * file, a timer or a log) runs before the guard: each role calls the very
 * function `gateway-edge.js` and `relay.js run` call, re-executing itself in
 * place with `MIMALLOC_PURGE_DELAY=0` as the shipping entries do. The two
 * guard modules import nothing.
 */
import { ensureAllocatorSetting as ensureEdgeAllocator } from "../../app/server/src/gatewayEdgeAllocator.ts";
import { ensureAllocatorSetting as ensureRelayAllocator } from "../../app/server/src/relay/allocatorGuard.ts";

if (process.argv[2] === "edge") ensureEdgeAllocator();
else if (process.argv[2] === "relay") ensureRelayAllocator();
