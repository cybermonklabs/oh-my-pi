/**
 * A session whose file name holds no id (`current.jsonl`, or a transcript under such a session's artifacts
 * directory) is claimed under the id its header names, the id `SessionManager` passes. Another store that writes or
 * deletes the file without a claim of its own must check that lease too, though it cannot read the id from the name.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { SessionLeaseLostError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	type GatedClient,
	gatedClient,
	openLeaseDb,
	ROW_LEASE_BACKENDS,
	STILL,
	transcript,
} from "./sql-session-lease-fixture";

type Outcome = { name: unknown; path: string | undefined; sessionId: string | undefined };

function outcomeOf(result: unknown): Outcome {
	return {
		name: result instanceof Error ? result.name : result,
		path: result instanceof SessionLeaseLostError ? result.path : undefined,
		sessionId: result instanceof SessionLeaseLostError ? result.sessionId : undefined,
	};
}

// SQLite checks no lease row on a write: BEGIN IMMEDIATE keeps every other writer out, so these cases skip it.
for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`writing a session another store claimed under the id its header names (${adapter})`, () => {
		for (const live of [true, false]) {
			const when = live ? "while another store holds it" : "after its holder let it go";
			it(`${live ? "refuses" : "control: runs"} a delete of a session whose name holds no id, ${when}`, async () => {
				// If this regresses, a store deletes a session that another live process holds, because its name holds no id.
				await using db = await openLeaseDb(adapter, url ?? "");
				const id = crypto.randomUUID();
				const session = path.join(db.dir.path(), "sessions", "-project-", "current.jsonl");
				const holder = await db.open({ lease: STILL });
				const release = await holder.acquireSessionClaim?.(id, session);
				expect(release).toBeFunction();
				await holder.writeText(session, transcript(id, "held"));
				await holder.drain();
				if (!live) {
					release?.();
					await holder.drain();
				}
				const deleter = await db.open({ lease: STILL });
				const outcome = await deleter.deleteSessionWithArtifacts(session).then(
					() => undefined,
					(err: unknown) => err,
				);
				expect({ ...outcomeOf(outcome), kept: await db.paths() }).toEqual(
					live
						? { name: "SessionLeaseLostError", path: session, sessionId: id, kept: [session] }
						: { name: undefined, path: undefined, sessionId: undefined, kept: [] },
				);
				if (live) release?.();
			}, 60_000);

			it(`${live ? "refuses" : "control: runs"} a delete of a session with a transcript whose name holds no id, ${when}`, async () => {
				// If this regresses, deleting a session also deletes a transcript under its artifacts directory that another
				// live process holds, because the transcript's name holds no id.
				await using db = await openLeaseDb(adapter, url ?? "");
				const parent = path.join(db.dir.path(), "sessions", "-project-", "parent.jsonl");
				const childId = crypto.randomUUID();
				const child = path.join(parent.slice(0, -".jsonl".length), "child.jsonl");
				const deleter = await db.open({ lease: STILL });
				await deleter.writeText(parent, transcript(crypto.randomUUID(), "parent"));
				await deleter.drain();
				const holder = await db.open({ lease: STILL });
				const release = await holder.acquireSessionClaim?.(childId, child);
				expect(release).toBeFunction();
				await holder.writeText(child, transcript(childId, "child"));
				await holder.drain();
				if (!live) {
					release?.();
					await holder.drain();
				}
				await deleter.refresh();
				const outcome = await deleter.deleteSessionWithArtifacts(parent).then(
					() => undefined,
					(err: unknown) => err,
				);
				// Sorted here: the server's collation orders `parent.jsonl` and `parent/child.jsonl` either way.
				expect({ ...outcomeOf(outcome), kept: (await db.paths()).sort() }).toEqual(
					live
						? { name: "SessionLeaseLostError", path: child, sessionId: childId, kept: [child, parent].sort() }
						: { name: undefined, path: undefined, sessionId: undefined, kept: [] },
				);
				if (live) release?.();
			}, 60_000);

			it(`${live ? "refuses" : "control: runs"} a write of a session whose name holds no id, ${when}`, async () => {
				// If this regresses, a store overwrites a session that another live process holds, because its name holds
				// no id.
				await using db = await openLeaseDb(adapter, url ?? "");
				const id = crypto.randomUUID();
				const session = path.join(db.dir.path(), "sessions", "-project-", "current.jsonl");
				const holder = await db.open({ lease: STILL });
				const release = await holder.acquireSessionClaim?.(id, session);
				expect(release).toBeFunction();
				const held = transcript(id, "held");
				await holder.writeText(session, held);
				await holder.drain();
				if (!live) {
					release?.();
					await holder.drain();
				}
				const writer = await db.open({ lease: STILL });
				const other = transcript(id, "other");
				const outcome = await (async () => {
					await writer.writeText(session, other);
					await writer.drain();
				})().then(
					() => undefined,
					(err: unknown) => err,
				);
				expect({ ...outcomeOf(outcome), content: (await db.row(session))?.content }).toEqual(
					live
						? { name: "SessionLeaseLostError", path: session, sessionId: id, content: held }
						: { name: undefined, path: undefined, sessionId: undefined, content: other },
				);
				if (live) release?.();
			}, 60_000);

			it(`${live ? "refuses" : "control: runs"} a rename of a session whose name holds no id, ${when}`, async () => {
				// If this regresses, a store renames a session that another live process holds, because its name holds
				// no id.
				await using db = await openLeaseDb(adapter, url ?? "");
				const id = crypto.randomUUID();
				const session = path.join(db.dir.path(), "sessions", "-project-", "current.jsonl");
				const target = path.join(db.dir.path(), "sessions", "-project-", "renamed.jsonl");
				const holder = await db.open({ lease: STILL });
				const release = await holder.acquireSessionClaim?.(id, session);
				expect(release).toBeFunction();
				await holder.writeText(session, transcript(id, "held"));
				await holder.drain();
				if (!live) {
					release?.();
					await holder.drain();
				}
				const mover = await db.open({ lease: STILL });
				const outcome = await mover.rename(session, target).then(
					() => undefined,
					(err: unknown) => err,
				);
				expect({ ...outcomeOf(outcome), kept: await db.paths() }).toEqual(
					live
						? { name: "SessionLeaseLostError", path: session, sessionId: id, kept: [session] }
						: { name: undefined, path: undefined, sessionId: undefined, kept: [target] },
				);
				if (live) release?.();
			}, 60_000);
		}

		for (const live of [true, false]) {
			const when = live ? "while that claim is held" : "after its holder let it go";
			it(`${live ? "refuses" : "control: runs"} a write whose file gains a claimed header before the write's lock, ${when}`, async () => {
				// If this regresses, a store overwrites a session that another store claimed and wrote its header to after
				// the write read the file's id row: the write must read that row again once it holds the file's row.
				await using db = await openLeaseDb(adapter, url ?? "");
				const id = crypto.randomUUID();
				const session = path.join(db.dir.path(), "sessions", "-project-", "current.jsonl");
				const lockPattern = new RegExp(`^SELECT path FROM (?:"[^"]+"\\.)?${db.table} WHERE path IN .* FOR UPDATE$`);
				let gate: GatedClient | undefined;
				const writer = await db.open({
					lease: STILL,
					wrap: client => {
						// The write's lock of the file's row, after it read the file's id row.
						gate = gatedClient(client, lockPattern, "before");
						return gate.client;
					},
				});
				if (!gate) throw new Error("the writing store's client was not gated");
				// A file with no header yet: no id row names a lease for it.
				await writer.writeText(session, "");
				await writer.drain();
				const holder = await db.open({ lease: STILL });
				const held = transcript(id, "held");
				const other = transcript(id, "other");
				gate.close();
				const writing = (async () => {
					await writer.writeText(session, other);
					await writer.drain();
				})().then(
					() => undefined,
					(err: unknown) => err,
				);
				let release: (() => void) | null | undefined;
				try {
					const reached = await Promise.race([gate.paused().then(() => true), writing.then(() => false)]);
					expect(reached).toBe(true);
					release = await holder.acquireSessionClaim?.(id, session);
					expect(release).toBeFunction();
					await holder.writeText(session, held);
					await holder.drain();
					if (!live) {
						release?.();
						release = undefined;
						await holder.drain();
					}
				} finally {
					gate.open();
				}
				const outcome = await writing;
				expect({ ...outcomeOf(outcome), content: (await db.row(session))?.content }).toEqual(
					live
						? { name: "SessionLeaseLostError", path: session, sessionId: id, content: held }
						: { name: undefined, path: undefined, sessionId: undefined, content: other },
				);
				release?.();
			}, 60_000);
		}
	});
}
