/**
 * Fixtures for the tests of a session's first resume record built across event-loop turns: carry rules for two
 * test-only `custom_message` types whose key costs about a millisecond of work, so that a session of a few hundred such
 * entries builds its record from every entry for far longer than one slice of the event loop, without a large file;
 * the text of such a session; its stored entries; and a watch of the event loop's longest gap. The carry rules' keys
 * run only inside a record's build (`carryOf`), so the types slow nothing else, and no other test writes them.
 */
import { registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import type { CompactionEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";

/** The custom-message type whose newest entry a record carries, and whose carry key costs {@link SLOW_KEY_MS}. */
export const SLOW_TYPE = "test.resume-record-yield.slow";
/** The custom-message type every entry of which a record carries, and whose carry key costs {@link SLOW_KEY_MS}. */
export const EVERY_TYPE = "test.resume-record-yield.every";
/** The work, in milliseconds, of one ask of the key of an entry of either type. */
export const SLOW_KEY_MS = 1;

// The real clock: fake timers and a mocked `performance.now()` must not stop the work from ending.
function work(ms: number): void {
	const end = Bun.nanoseconds() + ms * 1e6;
	while (Bun.nanoseconds() < end) {}
}

/** Run once, from inside the next ask of the key of an entry of either type: a place inside a record's build. */
export const slowKeyHook: { once?: () => void } = {};

for (const [type, rule] of [
	[SLOW_TYPE, "newest"],
	[EVERY_TYPE, "all"],
] as const) {
	registerCarryRule(type, {
		rule,
		key: () => {
			const hook = slowKeyHook.once;
			slowKeyHook.once = undefined;
			hook?.();
			work(SLOW_KEY_MS);
			return "slow";
		},
	});
}

/** A session's text and the ids a test names. */
export interface SlowSession {
	readonly text: string;
	/** The entry the compaction keeps from: every entry before it lies before the cut. */
	readonly keptId: string;
	/** The entries of {@link SLOW_TYPE}, all before the cut, in file order. */
	readonly slowIds: readonly string[];
}

const START = Date.parse("2026-12-01T00:00:00.000Z");

/**
 * The text of session `sessionId`: `slow` entries of `type` ({@link SLOW_TYPE} by default), then a kept user turn and
 * its answer.
 */
export function slowSessionText(sessionId: string, cwd: string, slow: number, type = SLOW_TYPE): SlowSession {
	const lines: unknown[] = [
		{ type: "session", version: 3, id: sessionId, timestamp: new Date(START).toISOString(), cwd },
	];
	const slowIds: string[] = [];
	let parentId: string | null = null;
	const push = (entry: Record<string, unknown>) => {
		const at = lines.length;
		lines.push({ ...entry, parentId, timestamp: new Date(START + at * 1000).toISOString() });
		parentId = entry.id as string;
	};
	for (let index = 0; index < slow; index++) {
		const id = `slow${index.toString(16).padStart(4, "0")}`;
		slowIds.push(id);
		push({ type: "custom_message", id, customType: type, content: `slow note ${index}`, display: false });
	}
	const keptId = "kept0001";
	push({ type: "message", id: keptId, message: { role: "user", content: "kept turn", timestamp: START + 1 } });
	push({
		type: "message",
		id: "answ0001",
		message: {
			role: "assistant",
			content: [{ type: "text", text: "kept answer" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: {
				input: 10,
				output: 2,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 12,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: START + 2,
		},
	});
	return { text: `${lines.map(line => JSON.stringify(line)).join("\n")}\n`, keptId, slowIds };
}

const USAGE = {
	input: 10,
	output: 2,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 12,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const HINDSIGHT_SCOPE = JSON.stringify(["https://hindsight.example", "omp", "bank-a"]);
const codes = (text: string) => Array.from(text, char => char.charCodeAt(0));

/**
 * The text of session `sessionId` whose entries each stepped bound reads: models of two roles, a thinking level and a
 * notebook revision; then `turns` turns, each a question, a tool call and its result, an answer with usage, a side
 * call, and a Hindsight `last-turn` retain (its pending record, then its marker); then a kept user turn. Ids are 8 hex
 * digits, as the usage origins pack them.
 */
export function boundsSessionText(sessionId: string, cwd: string, turns: number): { text: string; keptId: string } {
	const lines: unknown[] = [
		{ type: "session", version: 3, id: sessionId, timestamp: new Date(START).toISOString(), cwd },
	];
	let parentId: string | null = null;
	const push = (entry: Record<string, unknown>): string => {
		const at = lines.length;
		const id = at.toString(16).padStart(8, "0");
		lines.push({ ...entry, id, parentId, timestamp: new Date(START + at * 1000).toISOString() });
		parentId = id;
		return id;
	};
	const reply = { api: "anthropic-messages", provider: "anthropic", model: "claude-sonnet-4-5", usage: USAGE };
	push({ type: "model_change", model: "anthropic/claude-sonnet-4-5" });
	push({ type: "model_change", model: "anthropic/claude-haiku-4-5", role: "smol" });
	push({ type: "thinking_level_change", thinkingLevel: "high" });
	push({ type: "custom", customType: "experimental_context_notes", data: { version: 1, text: "the notebook" } });
	for (let turn = 0; turn < turns; turn++) {
		const time = START + turn * 10_000;
		const first = push({ type: "message", message: { role: "user", content: `question ${turn}`, timestamp: time } });
		const call = `call-${turn}`;
		push({
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: call, name: "read", arguments: { path: `/project/file-${turn}.ts` } }],
				...reply,
				stopReason: "toolUse",
				timestamp: time + 1,
			},
		});
		push({
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: call,
				toolName: "read",
				content: [{ type: "text", text: `result ${turn}` }],
				isError: false,
				timestamp: time + 2,
			},
		});
		const last = push({
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "text", text: `answer ${turn}` }],
				...reply,
				stopReason: "stop",
				timestamp: time + 3,
			},
		});
		push({ type: "model_usage", purpose: "title", role: "smol", ...reply, stopReason: "stop" });
		push({
			type: "custom",
			customType: "hindsight_retain_pending",
			data: {
				version: 1,
				scopeCodes: codes(HINDSIGHT_SCOPE),
				firstEntryCodes: codes(first),
				lastEntryCodes: codes(last),
				transcriptParts: [`question ${turn}\nanswer ${turn}`],
				documentTime: time + 3,
				sourceTime: time + 3,
				sessionIdCodes: codes(sessionId),
			},
		});
		push({
			type: "custom",
			customType: "hindsight_retain",
			data: {
				version: 1,
				scope: HINDSIGHT_SCOPE,
				lastEntryId: last,
				scopeCodes: codes(HINDSIGHT_SCOPE),
				lastEntryCodes: codes(last),
				documentTime: time + 3,
			},
		});
	}
	const keptId = push({
		type: "message",
		message: { role: "user", content: "kept turn", timestamp: START + turns * 10_000 },
	});
	return { text: `${lines.map(line => JSON.stringify(line)).join("\n")}\n`, keptId };
}

/** The entries a session file's text stores, in order; the header and a title slot are left out. */
export function storedEntries(text: string): SessionEntry[] {
	const records = text
		.split("\n")
		.filter(line => line.trim() !== "")
		.map(line => JSON.parse(line) as { id?: unknown; type?: unknown });
	return records.filter(record => typeof record.id === "string" && record.type !== "session") as SessionEntry[];
}

/** The compaction `id` as `text` stores it; fails where the text does not hold it. */
export function storedCompaction(text: string, id: string): CompactionEntry {
	const entry = storedEntries(text).find(candidate => candidate.id === id);
	if (entry?.type !== "compaction") throw new Error(`Expected the stored compaction ${id}`);
	return entry;
}

/**
 * Watches the event loop from now: `stop()` gives the longest time, in milliseconds, between two turns of a 2 ms timer.
 * A real timer on purpose: what is measured is whether real timers get a turn while a build runs.
 */
export function watchEventLoop(): { stop(): number } {
	let last = performance.now();
	let longest = 0;
	const timer = setInterval(() => {
		const now = performance.now();
		longest = Math.max(longest, now - last);
		last = now;
	}, 2);
	return {
		stop() {
			clearInterval(timer);
			return Math.max(longest, performance.now() - last);
		},
	};
}
