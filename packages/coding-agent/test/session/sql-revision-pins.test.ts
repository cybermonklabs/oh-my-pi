/**
 * SQLREV unit S, the pin rows (unit-s.md 4.4, section 9): SP1, SP2, SP3 and SP4.
 *
 * SP1 (finding 1): a write that changes nothing keeps the owner's pin. After a pin, a publish its commit guard
 * cancels (a text publish; a streamed publish cancelled before it starts and at its end) or a rename onto itself
 * leaves the row and its revision as they were; a second store then rewrites the row at the same length; the pinned
 * owner's next write is refused and the row keeps the second store's bytes. Arm `control`: no write before the second
 * store's, refused the same way (the probe sees the pin).
 * SP2 (finding 2): two managers on one path through one storage instance each keep the pin of the read each adopted:
 * the replacement stays, each manager's entry is kept where that manager writes, and the journal stays one chain.
 * SP3 (finding 9): an explicit tagged write whose base came from a read newer than the store's listing is compared by
 * the database, not refused by the listing's size; an untagged write keeps E9's listing check.
 * SP4 (version 13): a pin refusal the manager recovered from (it left the journal for a sibling) is not reported
 * again by `drain()` with no path; a refused pinned write that nobody recovered still is, once.
 *
 * Each case asserts the database's row through the fixture's own connection. No case sleeps.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import type { SessionStorageFullRead } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import type { JournalRevision } from "@oh-my-pi/pi-coding-agent/session/journal-revision";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { LEASE_BACKENDS, openLeaseDb, transcript, userTurn } from "./sql-session-lease-fixture";

const TIMEOUT = 90_000;
// `SQLREV_CLAIMS=off` runs the claims-off cells only, as on MySQL 5.7, where the store claims no session.
const CLAIMS: readonly boolean[] = process.env.SQLREV_CLAIMS === "off" ? [false] : [false, true];

let home: TempDir;
beforeAll(async () => {
	resetSettingsForTest();
	home = TempDir.createSync("@omp-sqlrev-pins-");
	await Settings.init({ inMemory: true, cwd: home.path() });
});
afterAll(() => {
	home?.removeSync();
	resetSettingsForTest();
});

function outcome(promise: Promise<unknown>): Promise<string> {
	return promise.then(
		() => "committed",
		(error: Error) => error.name,
	);
}

/** A drain's outcome: `pinned refusal` for a write the storage refused for its pin, else as {@link outcome}. */
function refusal(promise: Promise<unknown>): Promise<string> {
	return promise.then(
		() => "committed",
		(error: Error) => (error instanceof SessionWriteConflictError && error.pinned ? "pinned refusal" : error.name),
	);
}

/** The whole read's record and its revision (`readText(path, "stored")` on SQL storage). */
async function wholeRead(store: SqlSessionStorage, file: string): Promise<{ text: string; revision: JournalRevision }> {
	const read = await store.readText(file, "stored");
	if (typeof read === "string") throw new Error("expected the SQL store's whole-read record");
	const revision = (read as SessionStorageFullRead).journalRevision;
	if (revision === undefined) throw new Error("the whole read returned no revision: the store compares no tags");
	return { text: read.text, revision };
}

/** Three transcripts of one session and one byte length: the original, the second store's, and the stale one. */
function bodies(id: string, cwd: string) {
	const original = transcript(id, "aaaa", cwd);
	const peer = transcript(id, "bbbb", cwd);
	const stale = transcript(id, "cccc", cwd);
	expect(Buffer.byteLength(peer)).toBe(Buffer.byteLength(original));
	expect(Buffer.byteLength(stale)).toBe(Buffer.byteLength(original));
	return { original, peer, stale };
}

function judged(content: string | undefined, named: Record<string, string>): string {
	for (const [name, text] of Object.entries(named)) if (content === text) return name;
	return content === undefined ? "absent" : "other";
}

/**
 * The first record of a journal that names a parent no record before it holds, or undefined when the journal is one
 * chain. A line that is not JSON (a write at a stale offset cuts one) counts as such a record.
 */
function brokenLink(content: string): string | undefined {
	const seen = new Set<string>();
	for (const line of content.split("\n")) {
		if (!line.trim()) continue;
		let record: { id?: unknown; parentId?: unknown; type?: unknown };
		try {
			record = JSON.parse(line) as typeof record;
		} catch {
			return `a record that is not JSON: ${JSON.stringify(line.slice(0, 40))}`;
		}
		if (typeof record.parentId === "string" && !seen.has(record.parentId)) {
			return `${String(record.type)} ${String(record.id)} after the missing ${record.parentId}`;
		}
		if (typeof record.id === "string") seen.add(record.id);
	}
	return undefined;
}

const SP1_ARMS = [
	"control",
	"cancelled text publish",
	"cancelled stream at its start",
	"cancelled stream at its end",
	"rename onto itself",
] as const;
type Sp1Arm = (typeof SP1_ARMS)[number];

/** SP1's write that changes nothing, made by `owner` through `a`; returns what it observed. */
async function noOpWrite(
	a: SqlSessionStorage,
	file: string,
	arm: Sp1Arm,
	stale: string,
	expectedSize: number,
	owner: object,
) {
	let checks = 0;
	if (arm === "cancelled text publish") {
		// Asked at the call, after the queue, and right before the backend write: the third answer cancels it.
		await a.writeTextAtomic(file, stale, { expectedSize, pinOwner: owner, commitGuard: () => ++checks <= 2 });
		return { checks };
	}
	if (arm === "cancelled stream at its start" || arm === "cancelled stream at its end") {
		const lines = stale.split(/(?<=\n)/);
		const passes = arm === "cancelled stream at its start" ? 2 : 3;
		await a.writeLinesAtomic(file, lines, { expectedSize, pinOwner: owner, commitGuard: () => ++checks <= passes });
		return { checks };
	}
	if (arm === "rename onto itself") {
		await a.rename(file, file, { pinOwner: owner });
		return { checks };
	}
	return { checks };
}

const SP1_CHECKS: Record<Sp1Arm, number> = {
	control: 0,
	"cancelled text publish": 3,
	"cancelled stream at its start": 3,
	"cancelled stream at its end": 4,
	"rename onto itself": 0,
};

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`SP1 a write that changes nothing keeps the pin (${adapter})`, () => {
		for (const claims of CLAIMS) {
			for (const arm of SP1_ARMS) {
				it(
					`SP1 ${arm}: the pinned write after a second store's rewrite is refused (${adapter}, claims ${claims ? "on" : "off"})`,
					async () => {
						await using db = await openLeaseDb(adapter, url!);
						const a = await db.open({ claims });
						const b = await db.open({ claims });
						const file = db.dir.join("sessions", "active.jsonl");
						const id = Bun.randomUUIDv7();
						const { original, peer, stale } = bodies(id, db.dir.path());
						const expectedSize = Buffer.byteLength(original);
						await a.writeTextAtomic(file, original);
						const read = await wholeRead(a, file);
						expect(read.text).toBe(original);
						if (read.revision === "absent") throw new Error("expected a revision");
						const owner = {};
						a.pinRevision!(file, read.revision, owner);
						const observed = await noOpWrite(a, file, arm, stale, expectedSize, owner);
						const afterNoOp = {
							row: judged((await db.row(file))?.content, { original, stale }),
							revision: await a.readStoredRevision!(file),
						};
						await b.writeTextAtomic(file, peer);
						expect((await db.row(file))?.content).toBe(peer);
						const write = await outcome(a.writeTextAtomic(file, stale, { expectedSize, pinOwner: owner }));
						const row = judged((await db.row(file))?.content, { original, peer, stale });
						expect({ checks: observed.checks, afterNoOp, write, row }).toEqual({
							checks: SP1_CHECKS[arm],
							afterNoOp: { row: "original", revision: read.revision },
							write: "SessionWriteConflictError",
							row: "peer",
						});
					},
					TIMEOUT,
				);
			}
		}
	});

	describe.skipIf(!url)(`SP2 two managers on one storage instance keep their own pins (${adapter})`, () => {
		for (const claims of CLAIMS) {
			for (const arm of [
				"separate instances",
				"one instance",
				"one instance, the second manager commits first",
			] as const) {
				it(
					`SP2 ${arm}: the first manager's append after a same-length replacement leaves the journal, and the replacement stays one chain (${adapter}, claims ${claims ? "on" : "off"})`,
					async () => {
						await using db = await openLeaseDb(adapter, url!);
						const storage = await db.open({ claims });
						const peer = await db.open({ claims });
						const id = Bun.randomUUIDv7();
						const file = db.dir.join("sessions", "active.jsonl");
						fs.mkdirSync(db.dir.join("sessions"), { recursive: true });
						const original = transcript(id, "aaaa", db.dir.path());
						const replacement = transcript(id, "bbbb", db.dir.path()).replace('"id":"m1"', '"id":"m2"');
						expect(Buffer.byteLength(replacement)).toBe(Buffer.byteLength(original));
						await peer.writeTextAtomic(file, original);
						const first = await SessionManager.open(file, undefined, storage, { suppressBreadcrumb: true });
						let second: SessionManager | undefined;
						try {
							expect(first.getSessionFile()).toBe(file);
							await peer.writeTextAtomic(file, replacement);
							expect((await db.row(file))?.content).toBe(replacement);
							second = await SessionManager.open(
								file,
								undefined,
								arm === "separate instances" ? peer : storage,
								{
									suppressBreadcrumb: true,
								},
							);
							expect(second.getSessionFile()).toBe(file);
							let secondWrite = "none";
							if (arm === "one instance, the second manager commits first") {
								secondWrite = await outcome(
									second.setSessionName("the second manager's title", "user").then(() => second!.flush()),
								);
							}
							const entry = first.appendMessage(userTurn("the first manager's new turn"));
							const flush = await outcome(first.flush());
							const stored = (await db.row(file))?.content ?? "";
							const firstAt = first.getSessionFile() === file ? "journal" : "sibling";
							const firstHolds = (await db.row(first.getSessionFile()!))?.content ?? "";
							const secondEntry = second.appendMessage(userTurn("the second manager's new turn"));
							const secondFlush = await outcome(second.flush());
							const after = (await db.row(file))?.content ?? "";
							const secondAt = second.getSessionFile() === file ? "journal" : "sibling";
							const secondHolds = (await db.row(second.getSessionFile()!))?.content ?? "";
							// The first manager's pin refuses its append at the replaced revision, so it moves to a sibling, and
							// the second, whose pin is the replacement's, appends to the journal. With claims as without
							// (version 13, owner decision on Anth v12 F1): the claim a write takes runs init-from-cut's claim
							// check, and the pin wins over its read again, so the first manager leaves the journal as
							// `replaced` and nothing of it is merged there.
							expect({
								placement: `${firstAt}, ${secondAt}`,
								flush,
								secondWrite,
								secondFlush,
								journalHoldsReplacement: stored.includes('"id":"m2"') && after.includes('"id":"m2"'),
								firstEntryKept: firstHolds.includes(entry),
								secondEntryKept: secondHolds.includes(secondEntry),
								firstEntryInJournal: stored.includes(entry),
								journal: brokenLink(stored) ?? brokenLink(after) ?? "one chain",
							}).toEqual({
								placement: "sibling, journal",
								flush: "committed",
								secondWrite: arm === "one instance, the second manager commits first" ? "committed" : "none",
								secondFlush: "committed",
								journalHoldsReplacement: true,
								firstEntryKept: true,
								secondEntryKept: true,
								firstEntryInJournal: false,
								journal: "one chain",
							});
						} finally {
							await first.close().catch(() => undefined);
							await second?.close().catch(() => undefined);
						}
					},
					TIMEOUT,
				);
			}
		}
	});

	describe.skipIf(!url)(`SP3 an explicit tagged write is compared by the database (${adapter})`, () => {
		for (const claims of CLAIMS) {
			for (const arm of ["writeTextAtomic", "writeLinesAtomic", "writeTextSync", "control: untagged"] as const) {
				it(
					`SP3 ${arm} on a read newer than the listing (${adapter}, claims ${claims ? "on" : "off"})`,
					async () => {
						await using db = await openLeaseDb(adapter, url!);
						const a = await db.open({ claims });
						const b = await db.open({ claims });
						const file = db.dir.join("sessions", "active.jsonl");
						const id = Bun.randomUUIDv7();
						const { original, peer, stale } = bodies(id, db.dir.path());
						await a.writeTextAtomic(file, original);
						// Another length: a's listing keeps the original's size, the read below gives the new one.
						const grown = `${peer}\n`;
						await b.writeTextAtomic(file, grown);
						const read = await wholeRead(a, file);
						expect(read.text).toBe(grown);
						if (read.revision === "absent") throw new Error("expected a revision");
						const base = {
							expectedSize: read.revision.size,
							expectedTag: arm === "control: untagged" ? undefined : read.revision.tag,
						};
						let write: string;
						if (arm === "writeTextSync") {
							try {
								a.writeTextSync(file, stale, base);
								write = await outcome(a.drain());
							} catch (error) {
								write = (error as Error).name;
							}
						} else if (arm === "writeLinesAtomic") {
							write = await outcome(a.writeLinesAtomic(file, stale.split(/(?<=\n)/), base));
						} else {
							write = await outcome(a.writeTextAtomic(file, stale, base));
						}
						const row = judged((await db.row(file))?.content, { grown, stale });
						expect({ write, row }).toEqual(
							arm === "control: untagged"
								? { write: "SessionWriteConflictError", row: "grown" }
								: { write: "committed", row: "stale" },
						);
					},
					TIMEOUT,
				);
			}
		}
	});

	describe.skipIf(!url)(`SP4 a pin refusal its owner recovered from is not reported again (${adapter})`, () => {
		for (const claims of CLAIMS) {
			it(
				`SP4 recovered: once the session left the journal, drain() with no path resolves (${adapter}, claims ${claims ? "on" : "off"})`,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const storage = await db.open({ claims });
					const peer = await db.open({ claims });
					const id = Bun.randomUUIDv7();
					const file = db.dir.join("sessions", "active.jsonl");
					fs.mkdirSync(db.dir.join("sessions"), { recursive: true });
					const original = transcript(id, "aaaa", db.dir.path());
					const replacement = transcript(id, "bbbb", db.dir.path()).replace('"id":"m1"', '"id":"m2"');
					expect(Buffer.byteLength(replacement)).toBe(Buffer.byteLength(original));
					await peer.writeTextAtomic(file, original);
					const manager = await SessionManager.open(file, undefined, storage, { suppressBreadcrumb: true });
					const notices: string[] = [];
					manager.onPersistenceNotice(notice => notices.push(String(notice.reason)));
					try {
						await peer.writeTextAtomic(file, replacement);
						const entry = manager.appendMessage(userTurn("the manager's turn after the replacement"));
						const flush = await outcome(manager.flush());
						// With claims off the append is refused for the pin and the session recovers by leaving; with claims
						// on it leaves at the claim, and no write is refused.
						const drained = await refusal(storage.drain());
						const sibling = manager.getSessionFile()!;
						expect({
							flush,
							notices,
							left: sibling !== file,
							kept: ((await db.row(sibling))?.content ?? "").includes(entry),
							journal: judged((await db.row(file))?.content, { replacement }),
							drained,
						}).toEqual({
							flush: "committed",
							notices: ["replaced"],
							left: true,
							kept: true,
							journal: "replacement",
							drained: "committed",
						});
					} finally {
						await manager.close().catch(() => undefined);
					}
				},
				TIMEOUT,
			);
		}
		it(
			`SP4 not recovered: a refused pinned write that nobody recovered is reported by drain() with no path, once (${adapter})`,
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const a = await db.open({ claims: false });
				const b = await db.open({ claims: false });
				const file = db.dir.join("sessions", "active.jsonl");
				const id = Bun.randomUUIDv7();
				const { original, peer, stale } = bodies(id, db.dir.path());
				await a.writeTextAtomic(file, original);
				const read = await wholeRead(a, file);
				if (read.revision === "absent") throw new Error("expected a revision");
				const owner = {};
				a.pinRevision!(file, read.revision, owner);
				await b.writeTextAtomic(file, peer);
				a.writeTextSync(file, stale, { expectedSize: Buffer.byteLength(original), pinOwner: owner });
				const first = await refusal(a.drain());
				const second = await refusal(a.drain());
				const row = judged((await db.row(file))?.content, { original, peer, stale });
				expect({ first, second, row }).toEqual({ first: "pinned refusal", second: "committed", row: "peer" });
			},
			TIMEOUT,
		);
	});
}
