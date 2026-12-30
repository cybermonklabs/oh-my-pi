/**
 * Entry of the base-memory probe (test/fixtures/base-memory-probe.ts, child of test/task/base-memory.test.ts): records
 * `RssAnon` before the probe's static imports run, then loads the probe, which reports it as `phases.preImport`.
 */
import { readFileSync } from "node:fs";

const match = /^RssAnon:\s+(\d+) kB$/m.exec(readFileSync("/proc/self/status", "utf8"));
Reflect.set(globalThis, "__baseMemoryPre", { rssAnon: match ? Number(match[1]) * 1024 : null });
// Dynamic on purpose: a static import of the probe would evaluate it, and its imports, before the reading above.
await import("./base-memory-probe");
