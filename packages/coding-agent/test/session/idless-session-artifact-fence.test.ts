/**
 * A session file whose name carries no session id (`current.jsonl`, any `--session-file` name, a handoff file) is
 * written under the lease its manager declared when it claimed the session, exactly as a `<stamp>_<id>.jsonl` one
 * is. So an artifact insert of such a session, by the store that holds its claim, meets the same fence once another
 * holder has taken the session: it is refused, never run unfenced.
 *
 * Where no lease was declared, the write is refused and reported, never run unfenced: a store that claims sessions
 * refuses, with {@link SessionLeaseUndeclaredError} naming the path, a write to an id-less session's journal or
 * under its tree when it holds no claim on that session, whether it never claimed it or has released its claim, and
 * a move that would replace such a session's row. Nothing is written. A session this store holds moves its journal
 * first and its tree's keys after it, under its lease, while the key the journal left names no lease here any more.
 * A session manager claims the session before it writes the session's draft, as before a journal write: a session
 * another process holds refuses the draft with that holder's refusal.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionLeaseLostError, SessionLeaseUndeclaredError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	LEASE_BACKENDS,
	LeaseProcess,
	openLeaseDb,
	rejection,
	ROW_LEASE_BACKENDS,
	STILL,
	transcript,
} from "./sql-session-lease-fixture";

const ID = "01a1f111-0000-7000-8000-000000000011";
const NAMED_ID = "01a1f111-0000-7000-8000-000000000012";
const OTHER_ID = "01a1f111-0000-7000-8000-000000000013";

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`an id-less session name is fenced like any other (${adapter})`, () => {
		for (const named of [true, false]) {
			it(`refuses a held artifact insert once another holder took the session (name holds the id: ${named})`, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open({ lease: STILL });
				const dir = path.join(db.dir.path(), "sessions", "-project-");
				const stem = named ? `2026-11-17T00-00-00-000Z_${ID}` : "current";
				const file = path.join(dir, `${stem}.jsonl`);
				const artifact = path.join(dir, stem, "agent-1.jsonl");
				const release = await storage.acquireSessionClaim?.(ID, file);
				expect(release).toBeFunction();
				await storage.writeText(file, transcript(ID, "held"));
				await storage.drain();
				const before = await db.row(file);

				// Another holder takes the session over: its claim replaces this store's lease row.
				const other = await db.open({ lease: STILL });
				await db.sql(`DELETE FROM ${db.leaseTable} WHERE session_id = @1`, [ID]);
				const taken = await other.acquireSessionClaim?.(ID, file);
				expect(taken).toBeFunction();

				const outcome = await rejection(storage.writeText(artifact, "{}\n"));
				console.log(
					"IDLESS_FENCE",
					JSON.stringify({ adapter, named, stem, outcome: String(outcome).slice(0, 200) }),
				);
				expect(outcome).toBeInstanceOf(SessionLeaseLostError);
				expect([await db.row(file), await db.row(artifact)]).toEqual([before, undefined]);
				taken?.();
				release?.();
				await storage.drain().catch(() => undefined);
			}, 60_000);
		}
	});
}

/** What `write` settled to: the error it rejected with, or `"written"`. */
async function outcome(write: Promise<unknown>): Promise<unknown> {
	return write.then(
		() => "written",
		(err: unknown) => err,
	);
}

/** The path a {@link SessionLeaseUndeclaredError} names; any other outcome as text, so a mismatch shows it. */
function undeclaredPath(settled: unknown): string {
	return settled instanceof SessionLeaseUndeclaredError ? settled.path : `not refused: ${String(settled)}`;
}

/** `"refused by the holder"` for a refusal that names session `id` and is not {@link SessionLeaseUndeclaredError}. */
function holderRefusal(settled: unknown, id: string): string {
	return settled instanceof Error && !(settled instanceof SessionLeaseUndeclaredError) && settled.message.includes(id)
		? "refused by the holder"
		: `not refused by the holder: ${String(settled)}`;
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`a write no lease was declared for is refused, never run unfenced (${adapter})`, () => {
		it("refuses a write to an id-less session this store never claimed, and writes a named one", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const dir = path.join(db.dir.path(), "sessions", "-project-");
			const file = path.join(dir, "current.jsonl");
			const artifact = path.join(dir, "current", "agent-1.jsonl");
			// Another writer's id-less session: this store has no claim on it and no lease was declared for it here.
			const older = await db.open({ claims: false });
			await older.writeText(file, transcript(ID, "other"));
			await older.drain();
			const before = await db.row(file);
			expect(before).toBeDefined();

			const storage = await db.open({ lease: STILL });
			const insert = await outcome(storage.writeText(artifact, "{}\n"));
			const rewrite = await outcome(storage.writeText(file, transcript(ID, "unfenced")));
			// Control: the same insert under a session whose id is in its name, with no other holder, is written.
			const namedStem = `2026-11-17T00-00-00-000Z_${NAMED_ID}`;
			const namedArtifact = path.join(dir, namedStem, "agent-1.jsonl");
			const named = await outcome(storage.writeText(namedArtifact, "{}\n"));
			await storage.drain().catch(() => undefined);
			console.log(
				"IDLESS_UNDECLARED",
				JSON.stringify({
					adapter,
					case: "never-claimed",
					insert: String(insert).slice(0, 240),
					rewrite: String(rewrite).slice(0, 240),
					named: String(named).slice(0, 240),
				}),
			);
			expect([undeclaredPath(insert), undeclaredPath(rewrite), named]).toEqual([artifact, file, "written"]);
			expect([await db.row(file), await db.row(artifact), await storage.exists(artifact)]).toEqual([
				before,
				undefined,
				false,
			]);
			expect((await db.row(namedArtifact))?.content).toBe("{}\n");
		}, 60_000);

		it("refuses a write to an id-less session once this store released its claim, and writes it while held", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: STILL });
			const dir = path.join(db.dir.path(), "sessions", "-project-");
			const file = path.join(dir, "current.jsonl");
			const held = path.join(dir, "current", "agent-1.jsonl");
			const artifact = path.join(dir, "current", "agent-2.jsonl");
			const release = await storage.acquireSessionClaim?.(ID, file);
			expect(release).toBeFunction();
			await storage.writeText(file, transcript(ID, "held"));
			// Control: while this store holds the claim, the declared lease names the session and the insert is written.
			const whileHeld = await outcome(storage.writeText(held, "{}\n"));
			await storage.drain();
			const before = await db.row(file);

			release?.();
			await storage.drain();
			const insert = await outcome(storage.writeText(artifact, "{}\n"));
			const rewrite = await outcome(storage.writeText(file, transcript(ID, "after release")));
			await storage.drain().catch(() => undefined);
			console.log(
				"IDLESS_UNDECLARED",
				JSON.stringify({
					adapter,
					case: "released",
					whileHeld: String(whileHeld).slice(0, 240),
					insert: String(insert).slice(0, 240),
					rewrite: String(rewrite).slice(0, 240),
				}),
			);
			expect(whileHeld).toBe("written");
			expect((await db.row(held))?.content).toBe("{}\n");
			expect([undeclaredPath(insert), undeclaredPath(rewrite)]).toEqual([artifact, file]);
			expect([await db.row(file), await db.row(artifact), await storage.exists(artifact)]).toEqual([
				before,
				undefined,
				false,
			]);
		}, 60_000);

		it("refuses a move onto an id-less session another holder holds, and moves to a free destination", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const dir = path.join(db.dir.path(), "sessions", "-project-");
			const src = path.join(dir, `2026-11-17T00-00-00-000Z_${ID}.jsonl`);
			const taken = path.join(dir, "handoff.jsonl");
			const free = path.join(dir, "free.jsonl");
			// Another holder's id-less session: its claim and its declared lease are that store's, not this one's.
			const other = await db.open({ lease: STILL });
			const otherRelease = await other.acquireSessionClaim?.(OTHER_ID, taken);
			expect(otherRelease).toBeFunction();
			await other.writeText(taken, transcript(OTHER_ID, "the other session"));
			await other.drain();

			const storage = await db.open({ lease: STILL });
			const release = await storage.acquireSessionClaim?.(ID, src);
			expect(release).toBeFunction();
			await storage.writeText(src, transcript(ID, "moving"));
			await storage.drain();
			const before = { src: await db.row(src), taken: await db.row(taken) };

			// Replacing `taken` writes the other session's row: `taken` names no lease here, so the move is refused.
			const replacing = await outcome(storage.rename(src, taken));
			const afterRefusal = {
				src: await db.row(src),
				taken: await db.row(taken),
				srcSeen: await storage.exists(src),
			};
			// Control: the same move onto a free id-less destination runs under the source's lease.
			const moved = await outcome(storage.rename(src, free));
			await storage.drain().catch(() => undefined);
			console.log(
				"IDLESS_UNDECLARED",
				JSON.stringify({
					adapter,
					case: "replacing-move",
					replacing: String(replacing).slice(0, 240),
					moved: String(moved).slice(0, 240),
				}),
			);
			expect([undeclaredPath(replacing), moved]).toEqual([taken, "written"]);
			expect(afterRefusal).toEqual({ ...before, srcSeen: true });
			expect([await db.row(src), (await db.row(free))?.content, await db.row(taken)]).toEqual([
				undefined,
				before.src?.content,
				before.taken,
			]);
			release?.();
			otherRelease?.();
		}, 60_000);

		it("moves an id-less session it holds, and the session's tree after it, but writes nothing at the key it left", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: STILL });
			const dir = path.join(db.dir.path(), "sessions", "-project-");
			const file = path.join(dir, "current.jsonl");
			const child = path.join(dir, "current", "agent-1.jsonl");
			const moved = path.join(dir, "moved.jsonl");
			const movedChild = path.join(dir, "moved", "agent-1.jsonl");
			const release = await storage.acquireSessionClaim?.(ID, file);
			expect(release).toBeFunction();
			await storage.writeText(file, transcript(ID, "held"));
			await storage.writeText(child, "{}\n");
			await storage.drain();

			// A session's move carries its journal first and its tree's keys after it, as SessionManager.moveTo does.
			const journal = await outcome(storage.rename(file, moved));
			const tree = await outcome(storage.rename(child, movedChild));
			// The key the journal left names no lease of this store's any more: a stale write there is refused.
			const left = await outcome(storage.writeText(file, transcript(ID, "stale")));
			await storage.drain().catch(() => undefined);
			console.log(
				"IDLESS_UNDECLARED",
				JSON.stringify({
					adapter,
					case: "moved-tree",
					journal: String(journal).slice(0, 240),
					tree: String(tree).slice(0, 240),
					left: String(left).slice(0, 240),
				}),
			);
			expect([journal, tree, undeclaredPath(left)]).toEqual(["written", "written", file]);
			expect([(await db.row(movedChild))?.content, await db.row(child), await db.row(file)]).toEqual([
				"{}\n",
				undefined,
				undefined,
			]);
			release?.();
		}, 60_000);

		it("claims an opened id-less session before it saves its draft: refused while another holder holds it, written once free", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const dir = path.join(db.dir.path(), "sessions", "-project-");
			const file = path.join(dir, "current.jsonl");
			const draft = path.join(dir, "current", "draft.txt");
			const older = await db.open({ claims: false });
			await older.writeText(file, transcript(ID, "stored"));
			await older.drain();
			// Another omp process holds the session.
			await using holder = await LeaseProcess.start(
				{ dsn: db.dsn, table: db.table, leaseTable: db.leaseTable, lease: STILL },
				db.dir.join("holder"),
			);
			expect((await holder.run({ op: "claim", sessionId: ID, path: file })).held).toBe(true);

			const storage = await db.open({ lease: STILL });
			const opened = await SessionManager.open(file, dir, storage, { suppressBreadcrumb: true });
			const whileHeld = await outcome(opened.saveDraft("while held"));
			await storage.drain().catch(() => undefined);
			const heldDraft = await db.row(draft);
			await opened.close().catch(() => undefined);
			await holder.run({ op: "release", sessionId: ID });
			// Control: once no other process holds the session, a manager that opened it claims it and saves the draft.
			const reopened = await SessionManager.open(file, dir, storage, { suppressBreadcrumb: true });
			const onceFree = await outcome(reopened.saveDraft("once free"));
			await storage.drain();
			const freeDraft = (await db.row(draft))?.content;
			await reopened.close();
			console.log(
				"IDLESS_UNDECLARED",
				JSON.stringify({
					adapter,
					case: "draft",
					whileHeld: String(whileHeld).slice(0, 240),
					onceFree: String(onceFree).slice(0, 240),
				}),
			);
			expect({ whileHeld: holderRefusal(whileHeld, ID), heldDraft, onceFree, freeDraft }).toEqual({
				whileHeld: "refused by the holder",
				heldDraft: undefined,
				onceFree: "written",
				freeDraft: "once free",
			});
		}, 60_000);
	});
}
