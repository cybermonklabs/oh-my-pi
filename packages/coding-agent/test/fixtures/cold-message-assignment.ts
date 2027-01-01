/**
 * Run as `bun <this-file> <dir>`, not under `bun test`, where a cold entry refuses a direct write to its `message`.
 * Assigns a new message to the reply `a1` of `<dir>/session.jsonl` and prints, as JSON, what a full rewrite then writes
 * for a session opened with cold entries, for one opened whole, and for a cold one whose entry is made whole after the
 * assignment, what a copy of the cold entry holds, what the entry's prompt-cache counters read after the assignment,
 * and what the message the assignment replaced reads once the entry is made whole.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { isBunTestRuntime, setAgentDir } from "@oh-my-pi/pi-utils";
import { coldEntryForPersistence, copyColdEntry, hydrateColdEntry, isColdEntry } from "../../src/session/cold-entries";
import { assistantCacheTokens } from "../../src/session/cold-message";
import type { SessionEntry, SessionMessageEntry } from "../../src/session/session-entries";
import { SessionManager } from "../../src/session/session-manager";
import { FileSessionStorage } from "../../src/session/session-storage";

if (isBunTestRuntime()) throw new Error("Run this fixture outside the test runtime (unset PI_TEST_RUNTIME)");
const dir = Bun.argv[2] ?? "";
if (!dir) throw new Error("Usage: bun cold-message-assignment.ts <dir>");
setAgentDir(path.join(dir, "agent"));

const replacement = () => ({
	role: "assistant",
	content: [{ type: "text", text: "replaced in place" }],
	api: "anthropic-messages",
	provider: "anthropic",
	model: "claude-sonnet-4-5",
	usage: {
		input: 5,
		output: 6,
		cacheRead: 70,
		cacheWrite: 80,
		totalTokens: 161,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "stop",
	timestamp: 9,
});

/**
 * Opens a copy of the session in `name`, assigns `a1` its replacement, runs `after` on it and the message the
 * assignment replaced, and closes the session. `cold` tells whether `a1` was cold before the assignment, `coldAfter`
 * whether it still is.
 */
async function assigned<T>(
	name: string,
	coldStore: boolean,
	after: (entry: SessionMessageEntry, manager: SessionManager, file: string, replaced: object) => Promise<T>,
): Promise<T & { cold: boolean; coldAfter: boolean }> {
	const file = path.join(dir, name, "session.jsonl");
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.copyFileSync(path.join(dir, "session.jsonl"), file);
	const manager = await SessionManager.open(file, undefined, new FileSessionStorage(), {
		suppressBreadcrumb: true,
		coldStore,
	});
	try {
		const entry = manager.getEntry("a1");
		if (entry?.type !== "message") throw new Error("Expected the reply a1");
		const cold = isColdEntry(entry);
		const replaced = entry.message;
		if (!Reflect.set(entry, "message", replacement())) throw new Error("The assignment was refused");
		const coldAfter = isColdEntry(entry);
		return { ...(await after(entry, manager, file, replaced)), cold, coldAfter };
	} finally {
		await manager.close();
	}
}

/** The session file once a full rewrite wrote it. */
async function rewrite(_entry: SessionEntry, manager: SessionManager, file: string): Promise<{ text: string }> {
	await manager.rewriteEntries();
	return { text: fs.readFileSync(file, "utf8") };
}

const cold = await assigned("cold", true, rewrite);
const whole = await assigned("whole", false, rewrite);
const hydrated = await assigned("hydrated", true, (entry, manager, file) => {
	hydrateColdEntry(entry);
	return rewrite(entry, manager, file);
});
// An entry the assignment made whole has no record left to copy over.
const copied = await assigned("copied", true, async entry => {
	if (!isColdEntry(entry)) return {};
	const copy = copyColdEntry(entry);
	const persisted = coldEntryForPersistence(copy);
	if (copy.type !== "message" || entry.type !== "message") throw new Error("Expected message entries");
	if (persisted && persisted.type !== "message") throw new Error("Expected a message entry to persist");
	return {
		message: copy.message,
		sameObject: copy.message === entry.message,
		persisted: persisted?.message,
	};
});
// The marks of the reply answer for the assigned message, not the replaced one.
const counters = await assigned("counters", true, async entry => ({ counters: assistantCacheTokens(entry) }));
// The replaced message reads the record it was made over, also once the entry is made whole.
const left = await assigned("left", true, async (entry, _manager, _file, replaced) => {
	const before = Reflect.get(replaced, "content");
	hydrateColdEntry(entry);
	return { before, after: Reflect.get(replaced, "content"), whole: !isColdEntry(entry) };
});
process.stdout.write(JSON.stringify({ cold, whole, hydrated, copied, counters, left }));
