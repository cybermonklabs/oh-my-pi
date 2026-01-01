// Child for bash-trace-r7.test.ts: runs `eval` over <evals> distinct strings in one shell process, traced or not, and
// reports how much its memory grew over the run, read while the trace is still held: resident memory on stdout, and
// glibc's heap in use, which the native shell and trace allocate from, as malloc_stats() prints it on stderr between
// `@@MARK <label>` and `@@END <label>` lines (labels `before` and `after`).
// argv: <evals> <traced|untraced>
import { dlopen } from "bun:ffi";
import * as fs from "node:fs";
import * as os from "node:os";
import { RunTrace, Shell } from "@oh-my-pi/pi-natives";

const libc = dlopen("libc.so.6", { malloc_stats: { args: [], returns: "void" } });
const evals = Number(process.argv[2]);
const traced = process.argv[3] === "traced";
const residentKiB = (): number => {
	const match = fs.readFileSync("/proc/self/status", "utf8").match(/^VmRSS:\s+(\d+) kB$/m);
	if (!match) throw new Error("UNKNOWN: /proc/self/status has no VmRSS line");
	return Number(match[1]);
};
const heapStats = (label: string) => {
	fs.writeSync(2, `\n@@MARK ${label}\n`);
	libc.symbols.malloc_stats();
	fs.writeSync(2, `\n@@END ${label}\n`);
};
const command = `i=0; while [ $i -lt ${evals} ]; do eval ": $i"; i=$((i+1)); done`;
Bun.gc(true);
const before = residentKiB();
heapStats("before");
const trace = traced ? new RunTrace(command) : undefined;
const { exitCode } = await new Shell().run({ command, cwd: os.tmpdir(), ...(trace ? { trace } : {}) }, () => {});
Bun.gc(true);
const grownKiB = residentKiB() - before;
heapStats("after");
// The snapshot is read only now, so the trace is held while the memory is read.
const snapshot = trace ? (JSON.parse(trace.snapshot()) as { units: unknown[]; unitsDropped?: string }) : undefined;
await Bun.write(
	Bun.stdout,
	`${JSON.stringify({ exitCode, grownKiB, units: snapshot?.units.length, dropped: snapshot?.unitsDropped })}\n`,
);
// The shell may keep worker threads alive; the report is written.
process.exit(0);
