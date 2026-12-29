/**
 * A cold revive of a parked subagent on PostgreSQL or MySQL session storage, whose claim statement for the subagent's
 * transcript fails rather than answers, holds no lease, so it is refused as a resume whose file or SQLite lock cannot
 * be probed is: `SessionLeaseUnavailableError`, with the database's error as the reason, before anything writes the
 * transcript, with no session adopted and no lease row. Before, the store caught the failure and handed back the
 * pending claim, and the revive adopted the transcript with no lease.
 *
 * The transcript is parked on file storage and then moved, byte for byte, into a database of its own at the same
 * path, which the restarted process opens as its session storage. The faults are those of the other entry points
 * (`test/session/sql-failed-claim-statement-fixture.ts`): PostgreSQL with a read-only default and table creation
 * off, MySQL with a constraint that refuses the transcript's lease row. The control is the same server without the
 * fault, where the revive holds one lease row while it is live.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	defaultSessionStorage,
	SessionLeaseUnavailableError,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { isRecord } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { type FaultKind, faultyDatabase } from "../session/sql-failed-claim-statement-fixture";
import { fixtureAgent, openReviveEnv, type ReviveEnv, spawnerOptions } from "./revive-harness";

const SERVERS: Array<{ kind: FaultKind; url: string | undefined }> = [
	{ kind: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ kind: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL },
];
const OWNERS_ENV = "PI_TEST_SESSION_OWNERS_DIR";
const storageBefore = defaultSessionStorage();
const cleanups: Array<() => Promise<void> | void> = [];
let env: ReviveEnv;
let ownersBefore: string | undefined;
let ownersRoot: string;

beforeEach(async () => {
	// A private owners directory for this file's file-storage leases (the spawn and the park run on file storage).
	ownersBefore = process.env[OWNERS_ENV];
	ownersRoot = fs.mkdtempSync(path.join(os.tmpdir(), "omp-revive-failed-claim-owners-"));
	process.env[OWNERS_ENV] = path.join(ownersRoot, "owners");
	env = await openReviveEnv();
});

afterEach(async () => {
	await env.close();
	setDefaultSessionStorage(storageBefore);
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	if (ownersBefore === undefined) delete process.env[OWNERS_ENV];
	else process.env[OWNERS_ENV] = ownersBefore;
	fs.rmSync(ownersRoot, { recursive: true, force: true });
});

/** The session id a transcript's header carries, which its lease row is keyed by. */
function headerId(body: string): string {
	for (const line of body.split("\n")) {
		if (line.trim() === "") continue;
		const record: unknown = JSON.parse(line);
		if (isRecord(record) && record.type === "session" && typeof record.id === "string") return record.id;
	}
	throw new Error("the transcript holds no session header");
}

for (const { kind, url } of SERVERS) {
	describe.skipIf(!url)(`a cold revive whose ${kind} claim statement fails`, () => {
		/**
		 * A subagent parked on file storage, its transcript then moved into a database of its own (with the fault on
		 * when `fault`), and the process restarted on that database's store with the cold reviver installed.
		 */
		async function parkedOnDatabase(id: string, fault: boolean) {
			const root = env.createLiveParent();
			env.installColdReviver(root);
			const spawned = await env.spawn({
				...spawnerOptions(root.toolSession),
				...env.subagentInputs(id, fixtureAgent()),
				parentToolCallId: `call-${id}`,
			});
			await env.park(spawned.id);
			const file = spawned.sessionFile;
			const body = fs.readFileSync(file, "utf8");
			const sessionId = headerId(body);
			fs.unlinkSync(file);
			const db = await faultyDatabase(kind, url ?? "");
			cleanups.push(() => db[Symbol.asyncDispose]());
			await db.seed(file, body);
			if (fault) await db.deny(sessionId);
			const client = new SQL(db.dsn);
			const storage = await SqlSessionStorage.create({
				client,
				claims: true,
				createTable: kind === "postgres" ? false : undefined,
			});
			cleanups.push(async () => {
				await storage.releaseHeldClaims?.();
				await storage.drain().catch(() => undefined);
				await client.end();
			});
			await storage.refresh();
			setDefaultSessionStorage(storage);
			env.restart(env.createLiveParent());
			return { id: spawned.id, file, body, sessionId, db };
		}

		it("is refused with the database's error, adopts nothing, takes no lease and writes nothing", async () => {
			const parked = await parkedOnDatabase("ColdReviveRefused", true);
			let error: unknown;
			let adopted: string | undefined;
			try {
				adopted = (await env.revive(parked.id)).session.sessionManager.getSessionId();
			} catch (caught) {
				error = caught;
			}
			expect({
				refused: error instanceof SessionLeaseUnavailableError,
				reason: error instanceof Error && parked.db.fault.test(error.message),
				adopted,
				leaseRows: await parked.db.leaseRows(parked.sessionId),
				unchanged: (await parked.db.read(parked.file)) === parked.body,
			}).toEqual({ refused: true, reason: true, adopted: undefined, leaseRows: 0, unchanged: true });
		});

		it("control: on the same server without the fault, the revive holds one lease row while it is live", async () => {
			const parked = await parkedOnDatabase("ColdReviveLeased", false);
			const revived = await env.revive(parked.id);
			const live = {
				adopted: revived.session.sessionManager.getSessionId(),
				leaseRows: await parked.db.leaseRows(parked.sessionId),
			};
			await env.park(parked.id);
			expect(live).toEqual({ adopted: parked.sessionId, leaseRows: 1 });
		});
	});
}
