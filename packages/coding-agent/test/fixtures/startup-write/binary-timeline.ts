import * as fs from "node:fs";
import * as path from "node:path";
import { isMissing, parseProbeJsonl } from "./evidence";

/** Read synchronously at HTTP arrival, before reading either the request body or backing store. */
export function captureBinaryArrival(out: string): { at: number; observedHost: Record<string, unknown> } {
	const at = Date.now();
	let host: Record<string, unknown>[];
	try {
		host = parseProbeJsonl(fs.readFileSync(path.join(out, "timeline.jsonl"), "utf8"));
	} catch (error) {
		if (!isMissing(error)) throw error;
		host = [];
	}
	host.sort((a, b) => Number(a.sequence) - Number(b.sequence));
	return {
		at,
		observedHost: {
			sequence: host.at(-1)?.sequence,
			receiptState: host.findLast(event => event.receiptState !== undefined)?.receiptState,
			sessionId: host.findLast(event => typeof event.sessionId === "string")?.sessionId,
			barrierInstalled: host.some(event => event.event === "barrier_installed") ? true : undefined,
		},
	};
}

async function readTimeline(file: string): Promise<string> {
	try {
		return await Bun.file(file).text();
	} catch (error) {
		if (!isMissing(error)) throw error;
		return "";
	}
}

/** Time-sorted presentation only. Causal state stays in each recorder event's observedHost snapshot. */
export async function mergeBinaryTimelines(out: string): Promise<void> {
	const hostFile = path.join(out, "timeline.jsonl");
	const rawHost = await readTimeline(hostFile);
	const host = parseProbeJsonl(rawHost);
	const recorded = parseProbeJsonl(await readTimeline(path.join(out, "recorder.jsonl")));
	await Bun.write(path.join(out, "timeline-host.jsonl"), rawHost);
	const merged = [
		...recorded.map((event, index) => ({ event, key: [Number(event.at), 0, index] })),
		...host.map((event, index) => ({ event, key: [Number(event.at), 1, index] })),
	]
		.sort((a, b) => a.key[0] - b.key[0] || a.key[1] - b.key[1] || a.key[2] - b.key[2])
		.map(({ event }, index) => ({ ...event, sourceSequence: event.sequence, sequence: index + 1 }));
	await Bun.write(hostFile, merged.map(event => `${JSON.stringify(event)}\n`).join(""));
}
