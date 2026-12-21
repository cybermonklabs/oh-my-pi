/**
 * A /tan clone on PostgreSQL with claims on: its file is `Tan-<snowflake>.jsonl` in the parent session's artifacts
 * directory, as `/tan` places it, and holds no `<timestamp>_<id>` name of its own. Two stores of one database act as
 * two omp processes. The clone is under the parent's lease: its claim takes the parent's lease row, and another
 * store's truncating write to its path is refused, also once the parent closed. A store that claims nothing
 * overwrites it.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionLeaseLostError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { Snowflake } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { type LeaseDb, openLeaseDb, STILL, transcript } from "./sql-session-lease-fixture";

const pgUrl = process.env.OMP_TEST_SQL_POSTGRES_URL;
const OTHER_ID = "01a1f100-0000-7000-8000-0000000000f2";
const CLONE_TURN = "the clone's turn";

/** A parent session and its /tan clone, both written by managers of one store, as `/tan` forks it. */
async function tanClone(db: LeaseDb) {
	const store = await db.open({ lease: STILL });
	const parent = SessionManager.create(db.dir.path(), db.dir.join("sessions"), store);
	parent.appendMessage(createAssistantMessage("the parent's turn"));
	await parent.flush();
	const parentSessionFile = parent.getSessionFile() ?? "";
	const sessionDir = parentSessionFile.slice(0, -6);
	const cloneFile = path.join(sessionDir, `Tan-${Snowflake.next()}.jsonl`);
	const clone = await SessionManager.forkFrom(parentSessionFile, db.dir.path(), sessionDir, store, {
		copyArtifacts: false,
		suppressBreadcrumb: true,
		sessionFile: cloneFile,
		resetInheritedCost: true,
		repairInterruptedTail: true,
	});
	clone.appendMessage(createAssistantMessage(CLONE_TURN));
	await clone.flush();
	if (clone.getSessionFile() !== cloneFile) throw new Error(`the clone moved off ${cloneFile}`);
	const held = await db.row(cloneFile);
	if (!held?.content.includes(CLONE_TURN)) throw new Error(`the clone's turn is not in ${cloneFile}`);
	return { parent, clone, cloneFile, held };
}

/** `store` truncates `file` and writes another session's transcript there, as a copy's writer does. */
async function overwrite(store: SqlSessionStorage, file: string): Promise<{ name: string; sessionId?: string }> {
	const writer = store.openWriter(file, { flags: "w" });
	try {
		await writer.append(transcript(OTHER_ID, "another store's write"));
		await writer.close();
		await store.drain();
		return { name: "written" };
	} catch (err) {
		await writer.close().catch(() => undefined);
		if (err instanceof SessionLeaseLostError) return { name: err.name, sessionId: err.sessionId };
		return { name: err instanceof Error ? `${err.name}: ${err.message}` : String(err) };
	}
}

describe.skipIf(!pgUrl)("a /tan clone's path on PostgreSQL, from another store", () => {
	it("is under its parent's lease: the clone's claim takes the parent's lease row, and another store's truncating write is refused, also once the parent closed", async () => {
		await using db = await openLeaseDb("postgres", pgUrl ?? "");
		const { parent, clone, cloneFile, held } = await tanClone(db);
		const parentId = parent.getSessionId();
		const leaseRows = {
			parent: (await db.leases(parentId)).length,
			clone: (await db.leases(clone.getSessionId())).length,
		};
		const other = await db.open({ lease: STILL });

		const whileParentLive = await overwrite(other, cloneFile);
		const afterWrite = await db.row(cloneFile);
		await parent.close();
		const afterParentClosed = await overwrite(other, cloneFile);
		const afterSecondWrite = await db.row(cloneFile);
		await clone.close();

		expect({ leaseRows, whileParentLive, afterWrite, afterParentClosed, afterSecondWrite }).toEqual({
			leaseRows: { parent: 1, clone: 0 },
			whileParentLive: { name: "SessionLeaseLostError", sessionId: parentId },
			afterWrite: held,
			afterParentClosed: { name: "SessionLeaseLostError", sessionId: parentId },
			afterSecondWrite: held,
		});
	}, 60_000);

	it("control: from a store that claims nothing, is overwritten", async () => {
		await using db = await openLeaseDb("postgres", pgUrl ?? "");
		const { parent, clone, cloneFile } = await tanClone(db);
		const other = await db.open({ claims: false });

		const written = await overwrite(other, cloneFile);
		const after = (await db.row(cloneFile))?.content ?? "";
		await clone.close().catch(() => undefined);
		await parent.close().catch(() => undefined);

		expect({ written, cloneTurnGone: !after.includes(CLONE_TURN), wroteOther: after.includes(OTHER_ID) }).toEqual({
			written: { name: "written" },
			cloneTurnGone: true,
			wroteOther: true,
		});
	}, 60_000);
});
