/**
 * A delete of a session that another live omp process writes is refused, and nothing is deleted: the start-up picker
 * (`omp --resume` with no argument) on every backend, and on file storage every delete that goes through
 * `SessionManager.deleteSessionFile` (the in-session picker, `dropSession`, `/tan` clone removal). Each refusal has a
 * control: once the holder lets go, the same delete runs.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as mainModule from "@oh-my-pi/pi-coding-agent/main";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { IsolatedDaemon } from "../fixtures/daemon-harness";
import { LEASE_BACKENDS, LeaseProcess, openLeaseDb, STILL, transcript } from "./sql-session-lease-fixture";

const STORAGE = path.join(import.meta.dir, "../../src/session/session-storage.ts");
const REFUSED = (file: string) =>
	`Cannot delete session "${file}": another live omp process writes it. Nothing was deleted.`;

/** The start-up picker's delete, as `main.ts` gives it to the picker. */
function pickerDelete(storage: SessionStorage, file: string): Promise<boolean> {
	return mainModule.deletePickedSession(storage, file);
}

function failure(promise: Promise<unknown>): Promise<string | undefined> {
	return promise.then(
		() => undefined,
		(err: unknown) => (err instanceof Error ? err.message : String(err)),
	);
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`the start-up picker's delete (${adapter})`, () => {
		it("refuses to delete a session another process holds, and keeps its rows; once released it deletes", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const id = Bun.randomUUIDv7();
			const file = path.join(db.dir.path(), "sessions", "-project-", `2026-11-17T00-00-00-000Z_${id}.jsonl`);
			const writer = await db.open({ lease: STILL });
			await writer.writeText(file, transcript(id, "before"));
			await writer.drain();
			await using holder = await LeaseProcess.start(
				{ dsn: db.dsn, table: db.table, leaseTable: db.leaseTable, lease: STILL, durable: db.durable },
				db.dir.join("holder"),
			);
			expect((await holder.run({ op: "claim", sessionId: id, path: file })).held).toBe(true);
			const before = await db.row(file);
			const picker = await db.open({ lease: STILL });

			const refused = await failure(pickerDelete(picker, file));
			const held = { refused, paths: await db.paths(), unchanged: Bun.deepEquals(await db.row(file), before) };
			await holder.run({ op: "release", sessionId: id });
			const deleted = await failure(pickerDelete(picker, file));
			await picker.drain();

			expect({ held, deleted, paths: await db.paths() }).toEqual({
				held: { refused: REFUSED(file), paths: [file], unchanged: true },
				deleted: undefined,
				paths: [],
			});
		}, 60_000);
	});
}

/** Another process that holds `id`'s claim on file storage (its OS lock) until stdin closes. */
async function fileHolder(id: string, file: string, cwd: string) {
	const child = Bun.spawn(
		[
			process.execPath,
			"-e",
			`
import { FileSessionStorage } from ${JSON.stringify(STORAGE)};
const [id, file, cwd] = process.argv.slice(-3);
const release = new FileSessionStorage().claimSession(id, file, { draftCwd: cwd });
process.stdout.write(release ? "held" : "refused");
for await (const _ of console) {}
release?.();`,
			id,
			file,
			cwd,
		],
		{ env: process.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
	);
	const { value } = await child.stdout.getReader().read();
	if (new TextDecoder().decode(value) !== "held") {
		child.stdin.end();
		throw new Error(`Could not claim the session: ${await new Response(child.stderr).text()}`);
	}
	return {
		async [Symbol.asyncDispose]() {
			child.stdin.end();
			await child.exited;
		},
	};
}

type FileDelete = (storage: FileSessionStorage, file: string, dir: string) => Promise<unknown>;

const FILE_DELETES: ReadonlyArray<readonly [string, FileDelete]> = [
	["the start-up picker's delete", (storage, file) => pickerDelete(storage, file)],
	[
		"SessionManager.deleteSessionFile (the in-session picker's and /tan's delete)",
		(storage, file, dir) =>
			SessionManager.deleteSessionFile(file, storage, { recapJournalPath: path.join(dir, "recaps.jsonl") }),
	],
	[
		"dropSession of a session the manager does not have open",
		(storage, file, dir) => SessionManager.create(dir, path.dirname(file), storage).dropSession(file),
	],
];

describe("a delete on file storage of a session another process holds", () => {
	for (const [name, remove] of FILE_DELETES) {
		it(`${name} refuses, and keeps the file; once the holder exits it deletes`, async () => {
			await using _daemon = await IsolatedDaemon.create(); // Never started: the OS lock tells the processes apart.
			using dir = TempDir.createSync("omp-delete-claim-");
			const id = Bun.randomUUIDv7();
			const file = path.join(dir.path(), "sessions", `2026-11-17T00-00-00-000Z_${id}.jsonl`);
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, transcript(id, "before", dir.path()));
			const storage = new FileSessionStorage();

			let held: { refused: string | undefined; content: string };
			{
				await using _holder = await fileHolder(id, file, dir.path());
				const refused = await failure(remove(storage, file, dir.path()));
				held = { refused, content: fs.readFileSync(file, "utf8") };
			}
			const deleted = await failure(remove(storage, file, dir.path()));

			expect({ held, deleted, exists: fs.existsSync(file) }).toEqual({
				held: { refused: REFUSED(file), content: transcript(id, "before", dir.path()) },
				deleted: undefined,
				exists: false,
			});
		}, 30_000);
	}
});
