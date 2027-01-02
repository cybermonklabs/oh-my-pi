/**
 * CHAIN9 (design r6, chain9-request-identity.r6.md) rows of the indexed store's write side, through the real store on
 * SQLite, PostgreSQL, MySQL and MariaDB (MariaDB where the MySQL URL names one): the publish guard at the `COMMIT`
 * hand-off (section 7), a whole write queued behind an append whose first settle fails (sections 6 and 8, the caught
 * tail of r6 section 13, 23:27Z), and a delete's retry after a peer made the session again (section 6). A row whose
 * setup did not reach the state it needs throws an error that starts with "UNKNOWN:", which is never a pass.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	type SessionWriteHandle,
	SessionWriteOutcomeUnknownError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { type Answer, answerOf, faulted, line, seed, session } from "./sql-chain9-fixture";
import { LEASE_BACKENDS, openLeaseDb, transcript } from "./sql-session-lease-fixture";

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`CHAIN9 write side (${adapter})`, () => {
		/**
		 * Guard at the COMMIT hand-off (r6 section 7: `admit()` compares every token the request carries and the
		 * publish guard in one synchronous step with the `COMMIT` hand-off; `false` rolls back). The whole write's
		 * journal statement is held inside its transaction; the guard turns false while it is held; then the statement
		 * goes. The write must roll back: nothing is published and the row keeps the seed. Control: the guard stays true
		 * and the write commits.
		 */
		for (const arm of ["guard false while held", "guard true while held"] as const) {
			it(`Guard at the COMMIT hand-off (r6 section 7), ${arm}: the whole write's journal statement is held, the guard ${arm === "guard false while held" ? "turns false, and the write rolls back with the row unchanged" : "stays true, and the write commits"}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const s = session(arm === "guard false while held" ? 970 : 971);
				const seeded = await seed(db, s.file, s.id);
				const { store, fault } = await faulted(db, adapter, s.file);
				const body = transcript(s.id, "the guarded replacement", db.dir.path());
				let guard = true;
				const reached = Promise.withResolvers<void>();
				const gate = Promise.withResolvers<void>();
				fault.holdWrite = async () => {
					reached.resolve();
					await gate.promise;
				};
				const writing = answerOf(store.writeTextAtomic(s.file, body, { commitGuard: () => guard }));
				await Promise.race([reached.promise, writing]);
				if (fault.holdWrite !== undefined) {
					gate.resolve();
					fault.holdWrite = undefined;
					throw new Error(`UNKNOWN: the whole write's journal statement was not held (${(await writing).answer})`);
				}
				if (arm === "guard false while held") guard = false;
				gate.resolve();
				const answer = await writing;
				const row = await db.row(s.file);
				expect({
					answer: answer.answer,
					row: row?.content === seeded ? "the seed" : row?.content === body ? "the replacement" : "other",
				}).toEqual({
					// A guard that stops a publish answers no outcome, as it does before the statement is sent.
					answer: arm === "guard false while held" ? "ok" : "written",
					row: arm === "guard false while held" ? "the seed" : "the replacement",
				});
			}, 60_000);
		}

		/**
		 * Queued whole write after an unknown append (r6 sections 6 and 8; r6 section 13, 23:27Z: a request queued behind
		 * one whose call failed chains on the caught tail and runs its own settle-first and its own attempt). The
		 * append's COMMIT answer is lost and its first settle is held, then fails. A whole write queued while that settle
		 * is held must run its own settle-first (the second settle, allowed) and answer its own outcome with its own
		 * handle. Control: the whole write is called after the append's answer.
		 */
		for (const arm of ["queued while the settle is held", "called after the answer"] as const) {
			it(`Queued whole write after an unknown append (r6 sections 6 and 8), ${arm}: the append answers unknown after its first settle fails; the whole write settles the append first and answers written with its own handle`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const s = session(arm === "queued while the settle is held" ? 972 : 973);
				const seeded = await seed(db, s.file, s.id);
				const { store, fault } = await faulted(db, adapter, s.file);
				const X = line(
					`queued-whole-x-${arm === "called after the answer" ? "c" : "q"}`,
					"the append whose answer is lost",
				);
				const body = transcript(s.id, "the whole write", db.dir.path());
				const writer = store.openWriter(s.file);
				let settles = 0;
				const reached = Promise.withResolvers<void>();
				const gate = Promise.withResolvers<void>();
				fault.holdSettle = async () => {
					settles++;
					if (settles === 1) {
						reached.resolve();
						await gate.promise;
						fault.blockSettle = true;
					} else fault.blockSettle = false;
				};
				fault.armed = true;
				const appending = answerOf(writer.append(X));
				await Promise.race([reached.promise, appending]);
				if (settles !== 1) {
					gate.resolve();
					throw new Error(`UNKNOWN: the append's first settle was not held (lost ${fault.lost}, ${settles})`);
				}
				let whole: Promise<Answer> | undefined;
				if (arm === "queued while the settle is held") whole = answerOf(store.writeTextAtomic(s.file, body));
				gate.resolve();
				const first = await appending;
				if (fault.lost !== 1 || first.answer !== SessionWriteOutcomeUnknownError.name || !first.handle) {
					fault.holdSettle = undefined;
					fault.blockSettle = false;
					await whole;
					throw new Error(
						`UNKNOWN: the append did not answer unknown with a handle (lost ${fault.lost}, ${first.answer})`,
					);
				}
				whole ??= answerOf(store.writeTextAtomic(s.file, body));
				const second = await whole;
				fault.holdSettle = undefined;
				fault.blockSettle = false;
				await writer.close().catch(() => undefined);
				const row = await db.row(s.file);
				expect({
					first: first.answer,
					second: second.answer,
					ownHandle: second.handle === undefined ? "none" : second.handle !== first.handle,
					settles,
					row:
						row?.content === body ? "the whole write" : row?.content === seeded + X ? "seed and append" : "other",
				}).toEqual({
					first: SessionWriteOutcomeUnknownError.name,
					second: "written",
					ownHandle: true,
					settles: 2,
					row: "the whole write",
				});
			}, 60_000);
		}

		/**
		 * Delete retry after a peer made the session again (r6 section 6: the journal outcome apart from local cleanup).
		 * The session lives under the fixture's private directory, so its artifacts directory is local. A delete commits,
		 * and its answer and its first settle are lost. A peer then makes the session again at the same path and writes a
		 * new local artifact. The retry with the handle answers `replayed`; it must not remove the new session's artifact.
		 * Control: with no peer, the retry removes the deleted session's artifact.
		 */
		for (const arm of ["peer made the session again", "no peer"] as const) {
			it(`Delete retry after a peer made the session again (r6 section 6), ${arm}: the delete commits with its answer and first settle lost; the retry answers replayed and ${arm === "no peer" ? "removes the deleted session's artifact" : "keeps the new session's row and artifact"}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const s = session(arm === "no peer" ? 975 : 974);
				const file = db.dir.join("sessions", path.basename(s.file));
				const artifacts = file.slice(0, -".jsonl".length);
				const oldArtifact = path.join(artifacts, "old-output.txt");
				const newArtifact = path.join(artifacts, "new-output.txt");
				await seed(db, file, s.id);
				fs.mkdirSync(artifacts, { recursive: true });
				fs.writeFileSync(oldArtifact, "a tool output of the deleted session");
				const { store, fault } = await faulted(db, adapter, file);
				fault.armed = true;
				fault.blockSettle = true;
				// A delete answers its journal outcome with its handle, as a write does.
				const first = await answerOf(
					store
						.deleteSessionWithArtifacts(file)
						.then(answer => (answer ? { ...answer.journal, handle: answer.handle } : undefined)),
				);
				fault.blockSettle = false;
				if (
					fault.lost !== 1 ||
					first.answer !== SessionWriteOutcomeUnknownError.name ||
					!first.handle ||
					(await db.row(file)) !== undefined ||
					!fs.existsSync(oldArtifact)
				) {
					throw new Error(
						`UNKNOWN: the delete did not commit with its answer lost and its artifact kept (lost ${fault.lost}, ${first.answer})`,
					);
				}
				let peerBody: string | undefined;
				if (arm === "peer made the session again") {
					const peer = await db.open({ claims: false });
					peerBody = transcript(s.id, "the session made again by a peer", db.dir.path());
					await peer.writeText(file, peerBody);
					await peer.drain();
					fs.mkdirSync(artifacts, { recursive: true });
					fs.writeFileSync(newArtifact, "a tool output of the new session");
				}
				const handle: SessionWriteHandle = first.handle;
				const retried = await store.deleteSessionWithArtifacts(file, { retry: handle }).then(
					value => value,
					(error: unknown) => (error instanceof Error ? error : new Error(String(error))),
				);
				const answered = retried && !(retried instanceof Error) ? retried : undefined;
				const row = await db.row(file);
				expect({
					journal: answered ? answered.journal.outcome : retried instanceof Error ? retried.name : "none",
					row: row === undefined ? "absent" : row.content === peerBody ? "the peer's session" : "other",
					newArtifact: peerBody === undefined ? "none written" : fs.existsSync(newArtifact),
					oldArtifact: peerBody === undefined ? fs.existsSync(oldArtifact) : "not compared",
				}).toEqual({
					journal: "replayed",
					row: arm === "no peer" ? "absent" : "the peer's session",
					newArtifact: arm === "no peer" ? "none written" : true,
					oldArtifact: arm === "no peer" ? false : "not compared",
				});
			}, 60_000);
		}
	});
}
