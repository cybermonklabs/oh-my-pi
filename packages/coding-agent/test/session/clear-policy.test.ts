import { expect, it } from "bun:test";
import { isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import {
	belongsCold,
	coldBoundary,
	coldCutPathIndex,
	coldRules,
	readCompactions,
} from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { getReadableCompactionEntry } from "@oh-my-pi/pi-coding-agent/session/session-context";
import {
	type CompactionEntry,
	CURRENT_SESSION_VERSION,
	type ResetBoundaryEntry,
	type SessionEntry,
	type SessionHeader,
	type SessionMessageEntry,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { sonnet } from "../helpers/agent-session-setup";
import { assistantMsg } from "../utilities";

const BODY = "x".repeat(4096);
const TIMESTAMP = "2026-01-01T00:00:00.000Z";
const claude = sonnet();
const OPENAI_REPLAY = {
	openaiRemoteCompaction: {
		provider: "openai",
		replacementHistory: [
			{ type: "message", role: "user", content: [{ type: "input_text", text: "retained request" }] },
		],
	},
};

function user(id: string, parentId: string | null, content = `${id} ${BODY}`): SessionMessageEntry {
	return { type: "message", id, parentId, timestamp: TIMESTAMP, message: { role: "user", content, timestamp: 1 } };
}

function reset(id: string, parentId: string): ResetBoundaryEntry {
	return { type: "reset_boundary", id, parentId, timestamp: TIMESTAMP };
}

function compaction(id: string, parentId: string, firstKeptEntryId: string, remote = false): CompactionEntry {
	return {
		type: "compaction",
		id,
		parentId,
		timestamp: TIMESTAMP,
		summary: `${id} ${BODY}`,
		firstKeptEntryId,
		tokensBefore: 1000,
		...(remote ? { method: "remote", preserveData: OPENAI_REPLAY } : {}),
	};
}

async function writeSession(dir: TempDir, entries: readonly SessionEntry[]): Promise<string> {
	const file = dir.join("session.jsonl");
	const header: SessionHeader = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: "reset-fixture",
		timestamp: TIMESTAMP,
		cwd: dir.path(),
	};
	await Bun.write(file, [header, ...entries].map(entry => JSON.stringify(entry)).join("\n") + "\n");
	return file;
}

function openSession(file: string, coldStore = true): Promise<SessionManager> {
	return SessionManager.open(file, undefined, new FileSessionStorage(), {
		coldStore,
		suppressBreadcrumb: true,
		throwIfMissing: true,
	});
}

const cuts = [
	{
		label: "a reset without any compaction",
		entries: [
			user("u0", null),
			{ type: "message", id: "a0", parentId: "u0", timestamp: TIMESTAMP, message: assistantMsg(BODY) },
			reset("r", "a0"),
			user("u1", "r"),
			{ type: "message", id: "a1", parentId: "u1", timestamp: TIMESTAMP, message: assistantMsg(BODY) },
		],
		cut: 3,
	},
	{
		label: "a post-reset local compaction that keeps an earlier entry",
		entries: [
			user("u0", null),
			user("k0", "u0"),
			reset("r", "k0"),
			user("u1", "r"),
			compaction("c1", "u1", "k0"),
			user("u2", "c1"),
		],
		cut: 1,
	},
	{
		label: "a reset between a local compaction and an unreadable remote compaction",
		entries: [
			user("u0", null),
			user("a0", "u0"),
			user("u1", "a0"),
			compaction("c1", "u1", "u1"),
			reset("r", "c1"),
			user("a1", "r"),
			user("u2", "a1"),
			user("k2", "u2"),
			compaction("c2", "k2", "k2", true),
			user("u3", "c2"),
		],
		cut: 5,
	},
	{
		label: "a reset after a local compaction",
		entries: [user("u0", null), compaction("c1", "u0", "u0"), reset("r", "c1"), user("u1", "r")],
		cut: 3,
	},
	{
		label: "a reset after an unreadable remote compaction",
		entries: [user("u0", null), compaction("c1", "u0", "u0", true), reset("r", "c1"), user("u1", "r")],
		cut: 3,
	},
	{
		label: "a post-reset compaction that keeps only newer entries",
		entries: [user("u0", null), reset("r", "u0"), user("u1", "r"), compaction("c2", "u1", "u1"), user("u2", "c2")],
		cut: 2,
	},
	{
		label: "an unreadable post-reset compaction whose kept tail crosses the reset",
		entries: [
			user("u0", null),
			user("k0", "u0"),
			compaction("c0", "k0", "k0"),
			reset("r", "c0"),
			user("u1", "r"),
			compaction("c2", "u1", "k0", true),
			user("u2", "c2"),
		],
		cut: 1,
		crossesReset: true,
	},
	{
		label: "a second reset at the leaf",
		entries: [user("u0", null), reset("r0", "u0"), user("u1", "r0"), reset("r1", "u1")],
		cut: 4,
	},
] satisfies { label: string; entries: SessionEntry[]; cut: number; crossesReset?: boolean }[];

it.each(cuts)("finds the exact cut for $label", async ({ entries, cut, crossesReset }) => {
	await using dir = await TempDir.create("reset-cut-");
	const manager = await openSession(await writeSession(dir, entries));
	try {
		const branch = manager.getBranchView();
		expect(branch.map(entry => entry.id)).toEqual(entries.map(entry => entry.id));
		for (const facts of [undefined, manager.getBranchFacts()]) {
			expect(coldCutPathIndex(branch, readCompactions(branch, claude, facts), facts)).toBe(cut);
			if (crossesReset) {
				// c0 lies inside the kept tail, but neither context can read its summary across the reset.
				expect(coldRules(branch, claude, facts).firstReadCompaction).toBe(4);
				expect(belongsCold(coldBoundary(branch, branch, claude, facts), 2)).toBe(true);
			}
		}
		manager.buildSessionContext({ model: claude });
		expect(manager.getBranchFromCut().map(entry => entry.id)).toEqual(entries.slice(cut).map(entry => entry.id));
	} finally {
		await manager.close();
	}
});

it("stops compaction lookup at the reset without reading preserved data", () => {
	let reads = 0;
	const oldCompaction = (id: string, parentId: string): CompactionEntry => ({
		...compaction(id, parentId, "u0", true),
		get preserveData() {
			reads++;
			return OPENAI_REPLAY;
		},
	});
	const branch = [
		user("u0", null),
		oldCompaction("c0", "u0"),
		oldCompaction("c1", "c0"),
		oldCompaction("c2", "c1"),
		reset("r", "c2"),
		user("u1", "r"),
	];
	// Confirm the payload makes all three compactions unreadable for this model.
	expect(getReadableCompactionEntry(branch.slice(0, 4), claude)).toBeNull();
	expect(reads).toBe(3);
	reads = 0;

	expect(getReadableCompactionEntry(branch, claude)).toBeNull();
	expect(reads).toBe(0);
});

it("looks up the newest compaction near the tip without scanning for a reset first", () => {
	const branch = Array.from({ length: 50_000 }, (_, index): SessionEntry => {
		const id = String(index);
		const parentId = String(index - 1);
		if (index % 1_000 === 0 && index > 0) return compaction(id, parentId, parentId);
		return user(id, index === 0 ? null : parentId, id);
	});
	let reads = 0;
	const counted = new Proxy(branch, {
		get(target, property, receiver) {
			if (typeof property === "string" && /^\d+$/.test(property)) reads++;
			return Reflect.get(target, property, receiver);
		},
	});
	expect(getReadableCompactionEntry(counted, undefined)?.id).toBe("49000");
	expect(reads).toBeGreaterThan(0);
	expect(reads).toBeLessThanOrEqual(1_000);
});

it("loads cleared history cold and builds the same context as a whole transcript", async () => {
	await using dir = await TempDir.create("reset-load-");
	const old = Array.from({ length: 200 }, (_, index) => user(`old-${index}`, index ? `old-${index - 1}` : null));
	const journal = [
		...old,
		reset("r", "old-199"),
		user("u1", "r", "next request"),
		user("u2", "u1", "another request"),
	];
	const file = await writeSession(dir, journal);
	const whole = await openSession(file, false);
	const expected = whole.buildSessionContext();
	await whole.close();

	const manager = await openSession(file);
	try {
		expect(manager.coldStoreStats().coldEntries).toBe(200);
		const entries = manager.getEntries();
		const boundary = coldBoundary(entries, manager.getBranchView(), undefined);
		const mismatch = entries.flatMap((entry, index) =>
			belongsCold(boundary, index) === isColdEntry(entry) ? [] : [entry.id],
		);
		expect(mismatch).toEqual([]);
		expect(entries.filter(isColdEntry).map(entry => entry.id)).toEqual(old.map(entry => entry.id));
		expect(manager.buildSessionContext()).toEqual(expected);
		expect(manager.coldStoreStats().materializations).toBe(0);
	} finally {
		await manager.close();
	}
});
