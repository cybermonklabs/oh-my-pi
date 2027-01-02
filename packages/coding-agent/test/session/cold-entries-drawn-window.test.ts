/**
 * Contract: `keepDisplayWindowWhole` keeps whole the messages of the window a chat draws of the full transcript
 * (the newest stored messages before the collapsed transcript's start) while they are in it: each whose whole size
 * fits `DISPLAY_WINDOW_MAX_RECORD_BYTES`, at most `DISPLAY_WINDOW_MESSAGE_FACTOR` times the window's count and
 * `DISPLAY_WINDOW_MAX_BYTES` together, the newest first. It sends each back to the store once it leaves the window or
 * the window is switched off. It changes where an entry lives, never what a context build or a transcript build
 * returns, and an edit in place of a message inside the window is kept.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import {
	DISPLAY_WINDOW_MAX_BYTES,
	DISPLAY_WINDOW_MAX_RECORD_BYTES,
	DISPLAY_WINDOW_MESSAGE_FACTOR,
} from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { displayWindowStart } from "@oh-my-pi/pi-coding-agent/session/session-context";
import {
	CURRENT_SESSION_VERSION,
	type SessionEntry,
	type SessionHeader,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

/** Larger than any value an entry before the cut keeps in memory. */
const BODY = "x".repeat(4096);
const TIMESTAMP = "2026-01-01T00:00:00.000Z";
/** Over the largest record the window keeps whole. */
const HUGE = "y".repeat(DISPLAY_WINDOW_MAX_RECORD_BYTES + 1024);

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-20250514",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 2,
	};
}

function user(text: string) {
	return { role: "user" as const, content: [{ type: "text" as const, text }], timestamp: 1 };
}

function message(id: string, parentId: string | null, body: object): object {
	return { type: "message", id, parentId, timestamp: TIMESTAMP, message: body };
}

/**
 * Turns `u1 a1` to `u30 a30`, and after `a26` a compaction that keeps `u26` on (the cut). `u23` is too large for the
 * window. A window of 8 messages before `u26` starts at `u22`; one of 4 at `u24`.
 */
function session(): object[] {
	const entries: object[] = [];
	let parentId: string | null = null;
	for (let turn = 1; turn <= 30; turn++) {
		const prompt = turn === 23 ? `u23 ${HUGE}` : `u${turn} ${BODY}`;
		entries.push(
			message(`u${turn}`, parentId, user(prompt)),
			message(`a${turn}`, `u${turn}`, assistant(`a${turn} ${BODY}`)),
		);
		parentId = `a${turn}`;
		if (turn === 26) {
			entries.push({
				type: "compaction",
				id: "c26",
				parentId,
				timestamp: TIMESTAMP,
				summary: `c26 ${BODY}`,
				firstKeptEntryId: "u26",
				tokensBefore: 1000,
				details: { notes: [`c26 ${BODY}`] },
			});
			parentId = "c26";
		}
	}
	return entries;
}

/** A session file of its own holding `entries`. */
async function sessionFile(entries: object[] = session()): Promise<string> {
	const dir = TempDir.createSync("@omp-cold-drawn-window-");
	cleanups.push(() => dir.removeSync());
	const file = path.join(dir.path(), "session.jsonl");
	const header: SessionHeader = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: path.basename(dir.path()),
		timestamp: TIMESTAMP,
		cwd: dir.path(),
	};
	await Bun.write(file, [header, ...entries].map(line => `${JSON.stringify(line)}\n`).join(""));
	return file;
}

async function opened(entries: object[] = session()): Promise<SessionManager> {
	const file = await sessionFile(entries);
	const manager = await SessionManager.open(file, undefined, new FileSessionStorage(), { suppressBreadcrumb: true });
	cleanups.push(() => manager.close());
	return manager;
}

/** The ids of `ids` whose entries are cold in `manager`. */
function coldOf(manager: SessionManager, ids: string[]): string[] {
	const byId = new Map(manager.getEntries().map(entry => [entry.id, entry]));
	return ids.filter(id => isColdEntry(byId.get(id)!));
}

const BEFORE_CUT = ["u20", "a20", "u21", "a21", "u22", "a22", "u23", "a23", "u24", "a24", "u25", "a25"];

function transcript(manager: SessionManager, historyMessages: number) {
	return manager.buildSessionContext({
		transcript: true,
		collapseCompactedHistory: false,
		transcriptHistoryMessages: historyMessages,
	}).messages;
}

/** `u1`, then replies `a1` to `a40` with no prompt between them, and after `a38` a compaction that keeps `a36` on. */
function oneLongRun(): object[] {
	const entries: object[] = [message("u1", null, user(`u1 ${BODY}`))];
	let parentId = "u1";
	for (let reply = 1; reply <= 40; reply++) {
		entries.push(message(`a${reply}`, parentId, assistant(`a${reply} ${BODY}`)));
		parentId = `a${reply}`;
		if (reply === 38) {
			entries.push({
				type: "compaction",
				id: "c38",
				parentId,
				timestamp: TIMESTAMP,
				summary: `c38 ${BODY}`,
				firstKeptEntryId: "a36",
				tokensBefore: 1000,
			});
			parentId = "c38";
		}
	}
	return entries;
}

/** Turns `u1 a1` to `u{turns} a{turns}` whose replies each hold `reply`, and a compaction after the last that keeps its prompt on. */
function turnsOf(turns: number, reply: string): object[] {
	const entries: object[] = [];
	let parentId: string | null = null;
	for (let turn = 1; turn <= turns; turn++) {
		entries.push(message(`u${turn}`, parentId, user(`u${turn}`)), message(`a${turn}`, `u${turn}`, assistant(reply)));
		parentId = `a${turn}`;
	}
	entries.push({
		type: "compaction",
		id: "c",
		parentId,
		timestamp: TIMESTAMP,
		summary: "c",
		firstKeptEntryId: `u${turns}`,
		tokensBefore: 1000,
	});
	return entries;
}

describe("SessionManager.keepDisplayWindowWhole", () => {
	it("keeps the window's messages whole, a record over the limit cold, and builds what a manager without it builds", async () => {
		const kept = await opened();
		const plain = await opened();
		kept.keepDisplayWindowWhole(8);

		const keptContext = kept.buildSessionContext().messages;
		const plainContext = plain.buildSessionContext().messages;

		expect(coldOf(kept, BEFORE_CUT)).toEqual(["u20", "a20", "u21", "a21", "u23"]);
		expect(coldOf(plain, BEFORE_CUT)).toEqual(BEFORE_CUT);
		expect(JSON.stringify(keptContext)).toBe(JSON.stringify(plainContext));
		expect(JSON.stringify(transcript(kept, 8))).toBe(JSON.stringify(transcript(plain, 8)));
		expect(JSON.stringify(transcript(kept, 1000))).toBe(JSON.stringify(transcript(plain, 1000)));
	});

	it("sends a message back to the store at the next build once the window shrinks past it or is switched off", async () => {
		const manager = await opened();
		manager.keepDisplayWindowWhole(8);
		manager.buildSessionContext();

		manager.keepDisplayWindowWhole(4);
		manager.buildSessionContext();
		expect(coldOf(manager, BEFORE_CUT)).toEqual(["u20", "a20", "u21", "a21", "u22", "a22", "u23", "a23"]);

		manager.keepDisplayWindowWhole(undefined);
		manager.buildSessionContext();
		expect(coldOf(manager, BEFORE_CUT)).toEqual(BEFORE_CUT);
	});

	it("keeps an edit in place of a message inside the window, whole and after it goes back to the store", async () => {
		const manager = await opened();
		manager.keepDisplayWindowWhole(8);
		manager.buildSessionContext();

		manager.updateEntryBody("u24", entry => {
			if (entry.type === "message" && entry.message.role === "user")
				entry.message.content = [{ type: "text", text: "u24 edited" }];
		});
		await manager.patchEntries([{ entryId: "a24", message: { content: [{ type: "text", text: "a24 patched" }] } }]);
		const texts = () => JSON.stringify(transcript(manager, 1000));

		expect(coldOf(manager, ["u24", "a24"])).toEqual([]);
		expect(texts()).toContain("u24 edited");
		expect(texts()).toContain("a24 patched");

		manager.keepDisplayWindowWhole(undefined);
		manager.buildSessionContext();
		manager.recoolEntries();
		expect(coldOf(manager, ["u24", "a24"])).toEqual(["u24", "a24"]);
		expect(texts()).toContain("u24 edited");
		expect(texts()).toContain("a24 patched");
	});

	it("keeps at most the factor times the window's count whole, the newest, when no turn opens the window", async () => {
		const kept = await opened(oneLongRun());
		const plain = await opened(oneLongRun());
		kept.keepDisplayWindowWhole(4);

		kept.buildSessionContext();

		const beforeCut = ["u1", ...Array.from({ length: 35 }, (_, index) => `a${index + 1}`)];
		const most = DISPLAY_WINDOW_MESSAGE_FACTOR * 4;
		expect(coldOf(kept, beforeCut)).toEqual(beforeCut.slice(0, beforeCut.length - most));
		expect(JSON.stringify(transcript(kept, 4))).toBe(JSON.stringify(transcript(plain, 4)));
	});

	it("keeps whole at most the byte limit together, the newest first", async () => {
		const reply = "r".repeat(60_000);
		const turns = Math.ceil(DISPLAY_WINDOW_MAX_BYTES / reply.length) + 20;
		const manager = await opened(turnsOf(turns, reply));
		manager.keepDisplayWindowWhole(10 * turns);

		manager.buildSessionContext();

		const replies = Array.from({ length: turns - 1 }, (_, index) => `a${index + 1}`);
		const cold = coldOf(manager, replies);
		const whole = replies.filter(id => !cold.includes(id));
		expect(cold.length).toBeGreaterThan(0);
		expect(whole.length).toBeGreaterThan(0);
		// The cold replies are the oldest.
		expect(cold).toEqual(replies.slice(0, cold.length));
		const byId = new Map(manager.getEntries().map(entry => [entry.id, entry]));
		const held = whole.reduce((sum, id) => sum + JSON.stringify(byId.get(id)).length, 0);
		// Sizes are counted as the store records or as memory holds them, which a serialization here matches to a few bytes.
		expect(held).toBeLessThanOrEqual(DISPLAY_WINDOW_MAX_BYTES * 1.01);
		expect(held + 2 * JSON.stringify(byId.get(whole[0]!)).length).toBeGreaterThan(DISPLAY_WINDOW_MAX_BYTES);
	});

	it("measures a message this process wrote and never stored, and sends one over the limit to the store", async () => {
		const manager = await opened();
		manager.keepDisplayWindowWhole(1000);
		manager.buildSessionContext();
		const small = manager.appendMessage(user(`u31 ${BODY}`));
		const large = manager.appendMessage(assistant(`a31 ${HUGE}`));
		const kept = manager.appendMessage(user(`u32 ${BODY}`));
		manager.appendMessage(assistant(`a32 ${BODY}`));
		manager.appendCompaction("c32", undefined, kept, 1000);

		manager.buildSessionContext();

		expect(coldOf(manager, [small, large])).toEqual([large]);
		expect(JSON.stringify(transcript(manager, 1000))).toContain(`a31 ${HUGE}`);
	});

	it("keeps cold a stored message whose record holds a blob reference until it is measured whole", async () => {
		const entries = session();
		const at = entries.findIndex(entry => (entry as { id: string }).id === "u24");
		entries[at] = message("u24", "a23", {
			role: "user",
			content: [
				{ type: "text", text: `u24 ${BODY}` },
				{ type: "image", data: `blob:sha256:${"a".repeat(64)}`, mimeType: "image/png" },
			],
			timestamp: 1,
		});
		const manager = await opened(entries);
		manager.keepDisplayWindowWhole(8);

		manager.buildSessionContext();

		expect(coldOf(manager, ["u22", "a22", "u24", "a24"])).toEqual(["u24"]);
	});

	it("sends the window back to the store at the next build after a /clear", async () => {
		const manager = await opened();
		manager.keepDisplayWindowWhole(8);
		manager.buildSessionContext();
		expect(coldOf(manager, ["u22", "a22", "u24", "a24"])).toEqual([]);

		manager.appendResetBoundary();
		manager.buildSessionContext();

		expect(coldOf(manager, BEFORE_CUT)).toEqual(BEFORE_CUT);
	});

	it("measures again an entry edited in place without its name once it went to the store", async () => {
		const manager = await opened();
		manager.keepDisplayWindowWhole(8);
		manager.buildSessionContext();
		// The next build walks the window while u24 is whole, and measures it.
		manager.keepDisplayWindowWhole(9);
		manager.buildSessionContext();
		expect(coldOf(manager, ["u24"])).toEqual([]);

		// Grows past the limit in place, announced without its name, then leaves the window and goes to the store.
		const u24 = manager.getEntries().find(entry => entry.id === "u24")!;
		if (u24.type === "message")
			(u24.message as { content: unknown }).content = [{ type: "text", text: `u24 ${HUGE}` }];
		manager.notifyBodyMutated();
		manager.keepDisplayWindowWhole(2);
		manager.buildSessionContext();
		manager.recoolEntries();
		expect(coldOf(manager, ["u24"])).toEqual(["u24"]);

		manager.keepDisplayWindowWhole(8);
		manager.buildSessionContext();

		expect(coldOf(manager, ["u24"])).toEqual(["u24"]);
	});

	it("keeps a branch summary inside the window whole", async () => {
		const entries = session();
		const at = entries.findIndex(entry => (entry as { id: string }).id === "a24");
		entries.splice(at + 1, 0, {
			type: "branch_summary",
			id: "b24",
			parentId: "a24",
			timestamp: TIMESTAMP,
			fromId: "a24",
			summary: `b24 ${BODY}`,
		});
		(entries[at + 2] as { parentId: string }).parentId = "b24";
		const manager = await opened(entries);
		manager.keepDisplayWindowWhole(8);

		manager.buildSessionContext();

		expect(coldOf(manager, ["b24", "u24", "a24"])).toEqual([]);
	});

	it("keeps the window whole at the next build after a switch to another session file", async () => {
		const manager = await opened(turnsOf(4, "other"));
		manager.keepDisplayWindowWhole(8);
		manager.buildSessionContext();

		await manager.setSessionFile(await sessionFile());
		// The chat sets the same window again after the switch.
		manager.keepDisplayWindowWhole(8);
		transcript(manager, 8);

		expect(coldOf(manager, BEFORE_CUT)).toEqual(["u20", "a20", "u21", "a21", "u23"]);
	});

	it("finds the window's start without reading the entries before it when no /clear follows the latest compaction, of either kind", () => {
		const clear = (id: string, parentId: string) => ({ type: "reset_boundary", id, parentId, timestamp: TIMESTAMP });
		/** `entries` whose 10 oldest throw when their type or id is read. */
		const trapped = (entries: object[]) => {
			for (const entry of entries.slice(0, 10) as SessionEntry[]) {
				for (const key of ["type", "id"] as const) {
					const value = entry[key];
					Object.defineProperty(entry, key, {
						get: () => {
							throw new Error(`read ${key} ${value}`);
						},
					});
				}
			}
			return entries as unknown as SessionEntry[];
		};
		/** `session()` with its compaction made a native one that keeps no tail, replayed through `replayThrough`. */
		const native = (replayThrough?: string) => {
			const entries = session() as Record<string, unknown>[];
			const compaction = entries.find(entry => entry.id === "c26")!;
			compaction.firstKeptEntryId = "";
			compaction.preserveData = { anthropicCompaction: { provider: "anthropic", content: "c26 native" } };
			if (replayThrough) compaction.providerReplayThroughEntryId = replayThrough;
			return entries;
		};
		const plain = trapped(session());
		const clearedAfter = [...session(), clear("r", "a30")] as unknown as SessionEntry[];
		const clearedBefore = session();
		const at = clearedBefore.findIndex(entry => (entry as { id: string }).id === "a24");
		clearedBefore.splice(at + 1, 0, clear("r", "a24"));
		(clearedBefore[at + 2] as { parentId: string }).parentId = "r";
		const before = clearedBefore as unknown as SessionEntry[];
		const startOf = (entries: SessionEntry[]) => entries[displayWindowStart(entries, 8)]!.id;

		expect(startOf(plain)).toBe("u22");
		// A /clear after the compaction opens the collapsed transcript after it; one before the compaction does not.
		expect(startOf(clearedAfter)).toBe("u27");
		expect(startOf(before)).toBe("u22");
		// A native compaction opens after its replay point, or at itself without one.
		expect(startOf(trapped(native("a25")))).toBe("u22");
		expect(startOf(trapped(native("a26")))).toBe("u23");
		expect(startOf(trapped(native()))).toBe("u23");
	});
});
