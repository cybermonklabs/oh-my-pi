/**
 * A committed head holds a whole system prompt. One is written after each compaction, so a long
 * session holds one more of them for every compaction. Those before the cut go to the store, like
 * every other body the context reads from the cut on only, and a reader still gets each one back whole,
 * also after a resume.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { buildSessionData } from "@oh-my-pi/pi-coding-agent/export/html";
import { isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import {
	COMMITTED_HEAD_CUSTOM_TYPE,
	CURRENT_SESSION_VERSION,
	type SessionEntry,
	type SessionHeader,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { persistedHeadOf } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { TempDir } from "@oh-my-pi/pi-utils";

const TIMESTAMP = "2026-01-01T00:00:00.000Z";
const MODEL_KEY = "anthropic\u0000claude-sonnet-4-5";
const BODY = "x".repeat(4096);

function prompt(round: number): string[] {
	return [`head ${round} ${"p".repeat(32 * 1024)}`, `tools ${round}`];
}

function user(text: string) {
	return { role: "user" as const, content: text, timestamp: 1 };
}

function assistant(text: string) {
	return {
		role: "assistant" as const,
		content: [{ type: "text" as const, text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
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

/**
 * `compactions` rounds of a user turn, the head its request sent, the reply and a compaction that keeps
 * only the reply; then the head folded after the last compaction and one more reply.
 */
function longSession(compactions: number): { entries: object[]; heads: Map<string, string[]> } {
	const entries: object[] = [];
	const heads = new Map<string, string[]>();
	let parentId: string | null = null;
	const add = (id: string, fields: object): void => {
		entries.push({ id, parentId, timestamp: TIMESTAMP, ...fields });
		parentId = id;
	};
	const head = (id: string, round: number): void => {
		heads.set(id, prompt(round));
		add(id, {
			type: "custom",
			customType: COMMITTED_HEAD_CUSTOM_TYPE,
			data: { modelKey: MODEL_KEY, systemPrompt: prompt(round) },
		});
	};
	for (let round = 1; round <= compactions; round++) {
		add(`u${round}`, { type: "message", message: user(`u${round} ${BODY}`) });
		head(`h${round}`, round);
		add(`a${round}`, { type: "message", message: assistant(`a${round} ${BODY}`) });
		add(`c${round}`, {
			type: "compaction",
			summary: `c${round} ${BODY}`,
			firstKeptEntryId: `a${round}`,
			tokensBefore: 1000,
		});
	}
	head("hLast", compactions + 1);
	add("aLast", { type: "message", message: assistant(`aLast ${BODY}`) });
	return { entries, heads };
}

async function writeSession(dir: string, entries: object[]): Promise<string> {
	const file = path.join(dir, "session.jsonl");
	const header: SessionHeader = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: path.basename(dir),
		timestamp: TIMESTAMP,
		cwd: dir,
	};
	await Bun.write(file, `${[header, ...entries].map(entry => JSON.stringify(entry)).join("\n")}\n`);
	return file;
}

function open(file: string): Promise<SessionManager> {
	return SessionManager.open(file, undefined, new FileSessionStorage(), { suppressBreadcrumb: true });
}

function heads(manager: SessionManager): SessionEntry[] {
	return manager
		.getEntries()
		.filter(entry => entry.type === "custom" && entry.customType === COMMITTED_HEAD_CUSTOM_TYPE);
}

function headData(entry: SessionEntry): unknown {
	return entry.type === "custom" ? entry.data : undefined;
}

/** The committed heads a manager holds whole, and the bytes of their data. */
function wholeHeads(manager: SessionManager): { count: number; bytes: number } {
	const whole = heads(manager).filter(entry => !isColdEntry(entry));
	return {
		count: whole.length,
		bytes: whole.reduce((sum, entry) => sum + JSON.stringify(headData(entry)).length, 0),
	};
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("committed heads before the cut", () => {
	it.each([8, 16])("are cold after %i compactions, and only the head after the cut stays whole", async count => {
		using dir = TempDir.createSync("@omp-cold-heads-");
		const session = longSession(count);
		const file = await writeSession(dir.path(), session.entries);

		const expectHeads = (manager: SessionManager): void => {
			manager.buildSessionContext();
			const last = prompt(count + 1);
			expect(wholeHeads(manager)).toEqual({
				count: 1,
				bytes: JSON.stringify({ modelKey: MODEL_KEY, systemPrompt: last }).length,
			});
			// What a reader of a head gets (`persistedHeadOf(entry.data)`, as the resumed session's head lookup
			// reads it) is the whole prompt the head was written with, cold or whole.
			const read = heads(manager).map(entry => [entry.id, persistedHeadOf(headData(entry))?.systemPrompt]);
			expect(read).toEqual([...session.heads].map(([id, systemPrompt]) => [id, systemPrompt]));
		};

		const manager = await open(file);
		expectHeads(manager);
		await manager.flush();
		await manager.close();

		const resumed = await open(file);
		cleanups.push(() => resumed.close());
		expectHeads(resumed);
	});

	// The export clears each head's data; reading a cold head's record only to drop it costs a parse each, and an
	// unreadable record would make the export fail.
	it("are exported with their data cleared, without reading a cold record", async () => {
		using dir = TempDir.createSync("@omp-cold-heads-");
		const session = longSession(8);
		const manager = await open(await writeSession(dir.path(), session.entries));
		cleanups.push(() => manager.close());
		manager.buildSessionContext();
		expect(heads(manager).filter(entry => isColdEntry(entry))).toHaveLength(8);
		const reads = manager.coldStoreStats().materializations;
		const exported = buildSessionData(manager).entries.filter(
			entry => entry.type === "custom" && entry.customType === COMMITTED_HEAD_CUSTOM_TYPE,
		);
		expect(manager.coldStoreStats().materializations).toBe(reads);
		expect(exported.map(entry => [entry.id, entry.parentId, headData(entry)])).toEqual(
			heads(manager).map(entry => [entry.id, entry.parentId, undefined]),
		);
	});
});
