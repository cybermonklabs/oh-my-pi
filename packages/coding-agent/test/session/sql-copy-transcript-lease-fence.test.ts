/**
 * A child-transcript copy (`copyTranscript`, which moving a session off its file, branching it and forking it run
 * for each transcript under the session's artifacts) onto the file of a session another process holds, on
 * PostgreSQL: two stores of one database, as two omp processes. On a key-indexed store the copy opens its
 * destination with a truncating writer, appends, and removes a failed copy by name, all without an expected file.
 * The lease fence of a store that claims sessions refuses a write to, and a removal of, a path of a session another
 * holder leases, so the held session's row stays as its holder wrote it. A store that claims nothing truncates
 * that row and deletes it.
 */
import { describe, expect, it } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionLeaseLostError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { copyTranscript } from "@oh-my-pi/pi-coding-agent/session/session-transcript-tree";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { type LeaseDb, openLeaseDb, rejection, STILL, transcript } from "./sql-session-lease-fixture";

const pgUrl = process.env.OMP_TEST_SQL_POSTGRES_URL;
const SOURCE_ID = "01a1f100-0000-7000-8000-0000000000f1";
const HELD_TURN = "the holder's turn";

/** A session a manager of a store of its own holds, as another omp process would: it wrote one turn there. */
async function heldSession(db: LeaseDb) {
	const store = await db.open({ lease: STILL });
	const holder = SessionManager.create(db.dir.path(), db.dir.join("sessions"), store);
	holder.appendMessage(createAssistantMessage(HELD_TURN));
	await holder.flush();
	const file = holder.getSessionFile() ?? "";
	const held = await db.row(file);
	if (!held?.content.includes(HELD_TURN)) throw new Error(`the holder's turn is not in ${file}`);
	return { holder, file, sessionId: holder.getSessionId(), held };
}

/** A child transcript under another session's artifacts directory, which `store` wrote: what the copy places. */
async function childTranscript(db: LeaseDb, store: SqlSessionStorage) {
	const file = db.dir.join("sessions", `2026-11-17T00-00-05-000Z_${SOURCE_ID}`, "0-Child.jsonl");
	const content = transcript(SOURCE_ID, "the copied child's turn");
	await store.writeText(file, content);
	await store.drain();
	return { file, content };
}

/** `error`'s name and, for a lease refusal, the session it names. */
function refusal(error: unknown): { name: string; sessionId?: string } {
	if (error instanceof SessionLeaseLostError) return { name: error.name, sessionId: error.sessionId };
	return { name: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
}

describe.skipIf(!pgUrl)("a child-transcript copy onto a session another store holds (postgres)", () => {
	it("from a store that claims sessions is refused by the lease fence: neither its truncating writer nor its removal of the failed copy changes the held row", async () => {
		await using db = await openLeaseDb("postgres", pgUrl ?? "");
		const { holder, file, sessionId, held } = await heldSession(db);
		const leases = (await db.leases(sessionId)).length;
		const copier = await db.open({ lease: STILL });
		const source = await childTranscript(db, copier);
		// On a store that names no files the copy removes a failed copy by its path: what that removal met.
		const removals: Array<{ name: string; sessionId?: string }> = [];
		const unlink = copier.unlink.bind(copier);
		copier.unlink = async target => {
			try {
				await unlink(target);
			} catch (err) {
				removals.push(refusal(err));
				throw err;
			}
			removals.push({ name: "removed" });
		};

		const copy = refusal(await rejection(copyTranscript(copier, source.file, file)));
		const afterCopy = await db.row(file);
		// The removal the copy makes of a failed pass, on its own.
		const removal = refusal(await rejection(unlink(file)));
		const afterRemoval = await db.row(file);
		holder.appendMessage(createAssistantMessage("the holder's turn after the copy"));
		await holder.flush();
		const afterTurn = (await db.row(file))?.content ?? "";
		await holder.close();

		expect({
			leases,
			copy,
			removals,
			removal,
			afterCopy,
			afterRemoval,
			holderWroteOn: afterTurn.startsWith(held.content) && afterTurn.includes("the holder's turn after the copy"),
		}).toEqual({
			leases: 1,
			copy: { name: "SessionLeaseLostError", sessionId },
			removals: [{ name: "SessionLeaseLostError", sessionId }],
			removal: { name: "SessionLeaseLostError", sessionId },
			afterCopy: held,
			afterRemoval: held,
			holderWroteOn: true,
		});
	}, 60_000);

	it("control: from a store that claims nothing, truncates the held row and deletes it", async () => {
		await using db = await openLeaseDb("postgres", pgUrl ?? "");
		const { holder, file, sessionId } = await heldSession(db);
		const leases = (await db.leases(sessionId)).length;
		const copier = await db.open({ claims: false });
		const source = await childTranscript(db, copier);

		const copied = await copyTranscript(copier, source.file, file);
		await copier.drain();
		const afterCopy = (await db.row(file))?.content;
		await copier.unlink(file);
		await copier.drain();
		const afterRemoval = await db.row(file);
		await holder.close().catch(() => undefined);

		expect({
			leases,
			copied,
			afterCopy,
			heldTurnGone: !afterCopy?.includes(HELD_TURN),
			afterRemoval,
		}).toEqual({
			leases: 1,
			copied: true,
			afterCopy: source.content,
			heldTurnGone: true,
			afterRemoval: undefined,
		});
	}, 60_000);
});
