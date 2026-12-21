/**
 * A session another process holds on a SQLite session store whose claims are
 * on (`claims: true`, as the CLI builds it) keeps this process's manager of it
 * out: the manager's first write moves the session to a sibling and leaves the
 * held row as the holder wrote it. The control: a holder whose store claims
 * nothing keeps nobody out, and the manager writes the session itself.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type LeaseDb, openLeaseDb, userTurn } from "./sql-session-lease-fixture";

const HOLDER_SCRIPT = path.join(import.meta.dir, "sql-sqlite-claim-holder-process.ts");

/**
 * Start the holder process (`sql-sqlite-claim-holder-process.ts`) on `db` and wait until it wrote its session. Its
 * environment is built here, not inherited, so no session store this process's environment configures reaches it.
 */
async function startHolder(db: LeaseDb, claims: boolean) {
	// This test process's session-owner lock directory, which it exported as it loaded: the holder's claim and this
	// process's must meet one lock.
	const ownersDir = process.env.PI_TEST_SESSION_OWNERS_DIR;
	if (!ownersDir) throw new Error("PI_TEST_SESSION_OWNERS_DIR is not set in the test process");
	const home = db.dir.join("holder-home");
	const config = {
		dsn: db.dsn,
		table: db.table,
		leaseTable: db.leaseTable,
		claims,
		cwd: db.dir.path(),
		sessionDir: db.dir.join("sessions"),
	};
	const child = Bun.spawn([process.execPath, HOLDER_SCRIPT, JSON.stringify(config)], {
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		env: {
			PATH: process.env.PATH ?? "",
			HOME: home,
			XDG_CONFIG_HOME: path.join(home, "config"),
			XDG_DATA_HOME: path.join(home, "data"),
			XDG_STATE_HOME: path.join(home, "state"),
			XDG_CACHE_HOME: path.join(home, "cache"),
			PI_TEST_SESSION_OWNERS_DIR: ownersDir,
		},
	});
	const end = async (): Promise<void> => {
		if (child.exitCode !== null || child.signalCode !== null) return;
		child.stdin.end();
		// A bound, not a wait: a holder that hangs on its way out is killed rather than left running past the test.
		const exited = await Promise.race([child.exited.then(() => true), Bun.sleep(10_000).then(() => false)]);
		if (!exited) child.kill("SIGKILL");
		await child.exited;
	};
	const reader = child.stdout.getReader();
	const decoder = new TextDecoder();
	let line = "";
	while (!line.includes("\n")) {
		const { done, value } = await reader.read();
		if (done) {
			await end();
			throw new Error(`The holder process exited early: ${await new Response(child.stderr).text()}`);
		}
		line += decoder.decode(value, { stream: true });
	}
	const { sessionFile } = JSON.parse(line.slice(0, line.indexOf("\n"))) as { sessionFile: string };
	return { sessionFile, [Symbol.asyncDispose]: end };
}

/**
 * Whether `file`'s row held the holder's turn, whether this process's manager of the session moved it at its first
 * write, and whether `file`'s row stayed as the holder wrote it.
 */
async function writeHere(db: LeaseDb, file: string) {
	const held = (await db.row(file))?.content;
	const store = await db.open();
	const manager = await SessionManager.open(file, path.dirname(file), store, { suppressBreadcrumb: true });
	manager.appendMessage(userTurn("this process's turn"));
	await manager.flush().catch(() => undefined);
	const movedTo = manager.getSessionFile();
	const stored = (await db.row(file))?.content;
	await manager.close().catch(() => undefined);
	return {
		holderWrote: held?.includes("the holder process's turn") === true,
		moved: movedTo !== file,
		heldRowUnchanged: stored === held,
	};
}

describe("a session another process holds on a SQLite session store", () => {
	it("moves this process's manager of it to a sibling at its first write, and leaves the held row as the holder wrote it", async () => {
		await using db = await openLeaseDb("sqlite", "sqlite");
		await using holder = await startHolder(db, true);

		expect(await writeHere(db, holder.sessionFile)).toEqual({
			holderWrote: true,
			moved: true,
			heldRowUnchanged: true,
		});
	}, 60_000);

	it("keeps nobody out when the holder's store claims nothing: this process's manager writes the session", async () => {
		await using db = await openLeaseDb("sqlite", "sqlite");
		await using holder = await startHolder(db, false);

		expect(await writeHere(db, holder.sessionFile)).toEqual({
			holderWrote: true,
			moved: false,
			heldRowUnchanged: false,
		});
	}, 60_000);
});
