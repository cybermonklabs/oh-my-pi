// Fork measurement extension (INFRA-8609, scratch). Configured by environment:
//   FORK_OUT       JSON-lines file for every record
//   FORK_FILL_GIB  written memory to hold, in GiB (once per process)
//   FORK_BLOCK_MS  control: hold the main thread this long at the first tool call
// Records:
//   filled  {gib, chunks, ms}            after every page of the buffers is written
//   gap     {at, ms}                     a 1 ms timer of the main thread fired late: `ms` past its due time, `at` its
//                                        due time (epoch ms); only gaps over 2 ms
//   call    {tool, id, start, end, ms}   a tool execution, from tool_execution_start to tool_execution_end (epoch ms)
import * as fs from "node:fs";

const now = () => performance.timeOrigin + performance.now();

/** The part of the extension API this probe uses; both programs' `ExtensionAPI` have it. */
interface ToolEvent {
	toolCallId: string;
	toolName: string;
	isError?: boolean;
}
interface ProbeApi {
	on(event: "tool_execution_start" | "tool_execution_end", handler: (event: ToolEvent) => void): void;
}

export default function forkProbe(pi: ProbeApi) {
	const out = process.env.FORK_OUT;
	if (!out) return;
	const write = (r: Record<string, unknown>) =>
		fs.appendFileSync(out, `${JSON.stringify({ pid: process.pid, at_write: now(), ...r })}\n`);

	// The first instance in this process fills and times; later instances (subagents) only time their tool calls.
	let first = false;
	try {
		fs.closeSync(fs.openSync(`${out}.owner.${process.pid}`, "wx"));
		first = true;
	} catch {}
	if (first) {
		const gib = Number(process.env.FORK_FILL_GIB || "0");
		const keep: Buffer[] = [];
		Object.assign(globalThis, { __forkFill: keep });
		const chunkBytes = 256 * 1024 * 1024;
		let left = Math.round(gib * 1024 * 1024 * 1024);
		const t0 = now();
		while (left > 0) {
			const n = Math.min(chunkBytes, left);
			// Not zero: every byte of every page is written, so each page is a private anonymous page of its own.
			const b = Buffer.allocUnsafeSlow(n);
			b.fill(0x5a ^ (keep.length & 0xff) | 1);
			keep.push(b);
			left -= n;
		}
		write({ kind: "filled", gib, chunks: keep.length, ms: now() - t0 });
		let last = now();
		setInterval(() => {
			const t = now();
			const late = t - last - 1;
			if (late > 2) write({ kind: "gap", at: last + 1, ms: late });
			last = t;
		}, 1);
	}

	// Control: FORK_BLOCK_MS holds the main thread that long at the first tool call, which the timer must report.
	let block = Number(process.env.FORK_BLOCK_MS || "0");
	const starts = new Map<string, number>();
	pi.on("tool_execution_start", e => {
		starts.set(e.toolCallId, now());
		if (first && block > 0) {
			const until = now() + block;
			block = 0;
			while (now() < until) {}
		}
	});
	pi.on("tool_execution_end", e => {
		const end = now();
		const start = starts.get(e.toolCallId);
		starts.delete(e.toolCallId);
		if (start !== undefined) write({ kind: "call", tool: e.toolName, id: e.toolCallId, start, end, ms: end - start, error: e.isError });
	});
}
