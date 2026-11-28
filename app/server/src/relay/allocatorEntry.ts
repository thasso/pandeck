/**
 * `relay.js`'s first import (Task-1447 D28): for the long-running `run`, the
 * allocator guard (`allocatorGuard.ts`) before any other module of the entry
 * evaluates, so nothing is open or running when it re-executes. Every other
 * command, `git-credential` included, is short-lived and starts as it is.
 */
import { ensureAllocatorSetting } from "./allocatorGuard.ts";

if (process.argv[2] === "run") ensureAllocatorSetting();
