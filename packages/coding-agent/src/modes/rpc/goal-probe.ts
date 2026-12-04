import * as fs from "node:fs";

const file = process.env.GOAL_RPC_PROBE_FILE;

/** Probe only: one JSON line per goal-loop event, stamped with this process's monotonic clock. */
export function goalProbe(event: string, data: Record<string, unknown> = {}): void {
	if (!file) return;
	const line = { t: process.hrtime.bigint().toString(), side: "child", event, ...data };
	fs.appendFileSync(file, `${JSON.stringify(line)}\n`);
}
