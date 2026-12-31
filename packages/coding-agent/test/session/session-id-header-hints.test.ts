import { expect, it, spyOn } from "bun:test";
import {
	findSessionFiles,
	findUnlistedSessionContinuation,
	resolveResumableSession,
	resolveResumeTarget,
	sessionFilesForIdPrefix,
} from "@oh-my-pi/pi-coding-agent/session/session-listing";
import {
	defaultSessionStorage,
	FileSessionStorage,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { useAgentDir } from "../helpers/settings-test-state";
import { LEASE_BACKENDS, openLeaseDb, transcript } from "./sql-session-lease-fixture";
import { recordingClient, type SentStatement } from "./sql-statement-recorder";

const ID = "01a1f100-0000-7000-8000-0000000000c1";
const OTHER = "02b2f100-0000-7000-8000-0000000000c2";

for (const { adapter, url } of LEASE_BACKENDS) {
	it.skipIf(!url)(`id-table consumers reject stale and malformed-header hints (${adapter})`, async () => {
		await using db = await openLeaseDb(adapter, url!);
		await using cleanup = new AsyncDisposableStack();
		useAgentDir(cleanup, db.dir.join("agent"));
		const writer = await db.open({ claims: false, load: false });
		const root = getSessionsDir();
		const replaced = `${root}/--other--/replaced.jsonl`;
		const malformed = `${root}/--other--/malformed.jsonl`;
		const gone = `${root}/--other--/gone.jsonl`;
		await writer.writeText(replaced, transcript(OTHER, "not the requested session"));
		await writer.writeText(malformed, `not JSON\n${transcript(ID, "a later record is not a header")}`);
		await db.sql(`DELETE FROM ${db.table}_ids WHERE path = @1`, [replaced]);
		for (const file of [replaced, malformed, gone]) {
			await db.sql(`INSERT INTO ${db.table}_ids (path, session_id) VALUES (@1, @2)`, [file, ID]);
		}
		const reader = await db.open({ claims: false, load: false });
		expect(await findSessionFiles(ID.slice(0, 8), root, reader)).toEqual([]);
		expect(await resolveResumableSession(ID, db.dir.join("role"), undefined, reader)).toBeUndefined();
		expect(await resolveResumableSession(ID.slice(0, 8), db.dir.join("role"), undefined, reader)).toBeUndefined();
		const good = `${root}/--other--/current.jsonl`;
		await writer.writeText(good, transcript(ID, "the requested session"));
		expect(await findSessionFiles(ID.slice(0, 8), root, reader)).toEqual([good]);
		expect((await resolveResumableSession(ID, db.dir.join("role"), undefined, reader))?.session.path).toBe(good);
	});

	it.skipIf(!url)(
		`a prefix lookup passes over a subagent's journal beside its loose session (${adapter})`,
		async () => {
			await using db = await openLeaseDb(adapter, url!);
			await using cleanup = new AsyncDisposableStack();
			useAgentDir(cleanup, db.dir.join("agent"));
			const root = getSessionsDir();
			const files = new FileSessionStorage();
			const writer = await db.open({ claims: false, load: false });
			const childId = (index: number) => `${ID.slice(0, -2)}${(index + 16).toString(16)}`;
			const rows: Array<[file: string, id: string]> = [
				[`${root}/loose.jsonl`, OTHER],
				[`${root}/--other--/2026-11-17T00-00-00-000Z_${ID}.jsonl`, ID],
				...Array.from({ length: 12 }, (_, index): [string, string] => [
					`${root}/loose/2026-11-17T00-00-00-000Z_${childId(index)}.jsonl`,
					childId(index),
				]),
			];
			for (const [file, id] of rows) {
				for (const storage of [files, writer]) await storage.writeText(file, transcript(id, `session ${id}`));
			}
			const sent: SentStatement[] = [];
			const reader = await db.open({ claims: false, load: false, wrap: client => recordingClient(client, sent) });
			const prefix = ID.slice(0, 8);
			const session = rows[1]![0];

			expect(await findSessionFiles(prefix, root, files)).toEqual([session]);
			sent.length = 0;
			expect(await findSessionFiles(prefix, root, reader)).toEqual([session]);
			// The id table, the owners of the directories it names, and the header of the one session left: a number of reads
			// that does not grow with the twelve journals.
			expect(sent.filter(statement => /^\s*SELECT\b/.test(statement.sql))).toHaveLength(3);
			expect((await sessionFilesForIdPrefix(prefix, db.dir.join("role"), reader, root))?.others).toEqual([session]);
			expect((await resolveResumableSession(prefix, db.dir.join("role"), undefined, reader))?.session.path).toBe(
				session,
			);
		},
	);

	it.skipIf(!url)(
		`a stale cross-project hint cannot follow a replaced filename to its continuation (${adapter})`,
		async () => {
			await using db = await openLeaseDb(adapter, url!);
			await using cleanup = new AsyncDisposableStack();
			useAgentDir(cleanup, db.dir.join("agent"));
			const previous = defaultSessionStorage();
			cleanup.defer(() => setDefaultSessionStorage(previous));
			const writer = await db.open({ claims: false, load: false });
			const root = getSessionsDir();
			const replaced = `${root}/--other--/2026-11-17T00-00-00-000Z_${ID}.jsonl`;
			const copyId = "03c3f100-0000-7000-8000-0000000000c3";
			const continued = `${root}/--other--/2026-11-17T00-00-01-000Z_${copyId}.jsonl`;
			await writer.writeText(replaced, transcript(OTHER, "not the session named by the filename"));
			const timestamp = "2026-11-17T00:00:01.000Z";
			await writer.writeText(
				continued,
				[
					JSON.stringify({
						type: "session",
						version: 3,
						id: copyId,
						cwd: "/project",
						timestamp,
						continuationOf: ID,
					}),
					JSON.stringify({
						type: "message",
						id: "continued",
						parentId: null,
						timestamp,
						message: { role: "user", content: "must not follow this copy", timestamp: 2 },
					}),
					"",
				].join("\n"),
			);
			await db.sql(`UPDATE ${db.table}_ids SET session_id = @1 WHERE path = @2`, [ID, replaced]);
			const reader = await db.open({ claims: false, load: false });
			setDefaultSessionStorage(reader);
			const slices = spyOn(reader, "readTextSlices");
			cleanup.defer(() => slices.mockRestore());
			const cwd = db.dir.join("role");
			expect(await findUnlistedSessionContinuation(ID.slice(0, 8), cwd, undefined, {}, reader)).toBeUndefined();
			expect(await resolveResumeTarget(ID.slice(0, 8), cwd)).toBeUndefined();
			expect(slices.mock.calls.filter(([file]) => file === continued)).toEqual([]);
		},
	);
}
