/**
 * `resolveSessionStorage` — the `session.storage` / `session.sql.dsnFile`
 * contract (`OMP_SESSION_STORAGE` / `OMP_SESSION_SQL_DSN_FILE` win over the
 * settings), and the process-wide default it is installed into: once a SQL
 * storage is the default, `SessionManager.create` / `open` / `list` called
 * without a storage argument read and write the same table.
 */

import { SQL } from "bun";
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type { Usage } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { RemoteSessionStorage } from "@oh-my-pi/pi-coding-agent/session/remote-session-storage";
import { resolveResumeTarget } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	isSessionStoreOutage,
	MemorySessionStorage,
	SessionLeaseLostError,
	type SessionStorage,
	sessionHeaderIdInPrefix,
	sessionLeaseId,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SessionIndexScopeError } from "@oh-my-pi/pi-coding-agent/session/session-storage-errors";
import {
	resolveSessionStorage,
	SessionStorageConfigError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import {
	localBlob,
	SqlSessionStorage,
	type SqlSessionStorageClient,
	type SqlSessionStorageTransaction,
	StoreError,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { storageThreadHost } from "@oh-my-pi/pi-coding-agent/session/storage-thread-host";
import { getBlobsDir, getConfigRootDir, postmortem, setAgentDir, TempDir, toError } from "@oh-my-pi/pi-utils";
import { heldDriver, heldDriverText, loggedText } from "../helpers/driver-text";
import {
	type CensusAllowance,
	censusMember,
	censusMembers,
	clientCensus,
	outsideTheBoundary,
} from "../helpers/recording-client";
import { refusingMysql, refusingPostgres, stopRefusingServers } from "../helpers/refusing-sql-servers";
import { reserveWrapped } from "./sql-session-lease-fixture";

/** The tables of the SQLite file at `databasePath`: none until a store's open has run its DDL. */
function sqliteTables(databasePath: string): string[] {
	if (!fs.existsSync(databasePath)) return [];
	const db = new Database(databasePath, { readonly: true });
	try {
		const rows = db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all();
		return (rows as Array<{ name: string }>).map(row => row.name);
	} finally {
		db.close();
	}
}

const tempDirs: TempDir[] = [];

function makeTempDir(prefix: string): string {
	const dir = TempDir.createSync(prefix);
	tempDirs.push(dir);
	return dir.path();
}

async function writeDsnFile(contents: string): Promise<string> {
	const file = path.join(makeTempDir("@pi-session-storage-config-"), "dsn");
	await Bun.write(file, contents);
	return file;
}

function fakeUsage(input: number, output: number): Usage {
	return {
		input,
		output,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input + output,
		cost: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
}

async function rejection(promise: Promise<unknown>): Promise<SessionStorageConfigError> {
	try {
		await promise;
	} catch (err) {
		if (err instanceof SessionStorageConfigError) return err;
		throw err;
	}
	throw new Error("expected resolveSessionStorage to reject");
}

/**
 * The driver's own error a refusal keeps under it, where no printer reads it (its cause's `driverError`);
 * the control of every row that says a message or a printed error does not hold the driver's text.
 */
function heldDriverError(error: Error): Error {
	const held: unknown = error.cause instanceof Error ? Reflect.get(error.cause, "driverError") : undefined;
	if (held === undefined) throw new Error("the refusal does not hold the driver's error");
	return toError(held);
}

afterEach(async () => {
	setDefaultSessionStorage(new FileSessionStorage());
	stopRefusingServers();
	await Promise.all(tempDirs.splice(0).map(dir => dir.remove()));
});

describe("resolveSessionStorage", () => {
	it("defaults to file storage when nothing selects sql", async () => {
		const storage = await resolveSessionStorage({ settings: Settings.isolated(), env: {} });
		expect(storage).toBeInstanceOf(FileSessionStorage);
	});

	it("loads a session storage provider from a trusted environment path", async () => {
		const modulePath = path.join(makeTempDir("@pi-storage-provider-"), "provider.mjs");
		await Bun.write(modulePath, "export default async ({ MemorySessionStorage }) => new MemorySessionStorage();\n");
		const storage = await resolveSessionStorage({
			settings: Settings.isolated(),
			env: { OMP_SESSION_STORAGE: "module", OMP_SESSION_STORAGE_MODULE: modulePath },
		});
		expect(storage).toBeInstanceOf(MemorySessionStorage);
		setDefaultSessionStorage(storage);
		const manager = SessionManager.create("/cwd", "/sessions/proj");
		manager.appendMessage({
			role: "assistant",
			provider: "anthropic",
			model: "test",
			content: [{ type: "text", text: "provider session" }],
			usage: fakeUsage(1, 1),
			api: "anthropic-messages",
			stopReason: "stop",
			timestamp: Date.now(),
		});
		const file = manager.getSessionFile();
		if (!file) throw new Error("expected a persisted session path");
		await manager.flush();
		await manager.close();
		const reopened = await SessionManager.open(file, "/sessions/proj");
		expect(reopened.getLeafEntry()?.type).toBe("message");
		await reopened.close();
		expect((await SessionManager.list("/cwd", "/sessions/proj")).map(session => session.path)).toEqual([file]);
		expect(new FileSessionStorage().existsSync(file)).toBe(false);
	});

	it("refuses a provider without an environment module path rather than falling back to files", async () => {
		const error = await rejection(
			resolveSessionStorage({ settings: Settings.isolated(), env: { OMP_SESSION_STORAGE: "module" } }),
		);
		expect(error.message).toContain("OMP_SESSION_STORAGE_MODULE");
	});

	it("refuses a provider module that does not return a session store", async () => {
		const modulePath = path.join(makeTempDir("@pi-storage-provider-"), "bad.mjs");
		await Bun.write(modulePath, "export default async () => null;\n");
		const error = await rejection(
			resolveSessionStorage({
				settings: Settings.isolated(),
				env: { OMP_SESSION_STORAGE: "module", OMP_SESSION_STORAGE_MODULE: modulePath },
			}),
		);
		expect(error.message).toContain("OMP_SESSION_STORAGE_MODULE");
	});

	it("loads a provider by file URL with the running build's host", async () => {
		const modulePath = path.join(makeTempDir("@pi-storage-provider-"), "host.mjs");
		await Bun.write(
			modulePath,
			`
			export default async host => {
				if (host.env.PROVIDER_TEST !== "present" ||
					typeof host.IndexedSessionStorage !== "function" ||
					typeof host.FileSessionStorage !== "function" ||
					typeof host.SessionWriteConflictError !== "function" ||
					host.enoent("/missing").code !== "ENOENT" ||
					host.eexist("/taken").code !== "EEXIST") throw new Error("incomplete host");
				return new host.MemorySessionStorage();
			};
		`,
		);
		const storage = await resolveSessionStorage({
			settings: Settings.isolated(),
			env: {
				OMP_SESSION_STORAGE: "module",
				OMP_SESSION_STORAGE_MODULE: pathToFileURL(modulePath).href,
				PROVIDER_TEST: "present",
			},
		});
		expect(storage).toBeInstanceOf(MemorySessionStorage);
	});

	it("gives a provider the running build's lease facilities, so its lease errors reach the session manager", async () => {
		const modulePath = path.join(makeTempDir("@pi-storage-provider-"), "lease-host.mjs");
		await Bun.write(
			modulePath,
			`
			export default host => {
				globalThis.__ompProviderLeaseHost = {
					leaseLost: new host.SessionLeaseLostError("/sessions/proj/s.jsonl", "abc"),
					SessionLeaseLostError: host.SessionLeaseLostError,
					sessionLeaseId: host.sessionLeaseId,
					sessionHeaderIdInPrefix: host.sessionHeaderIdInPrefix,
					postmortem: host.postmortem,
				};
				return new host.MemorySessionStorage();
			};
		`,
		);
		try {
			await resolveSessionStorage({
				settings: Settings.isolated(),
				env: { OMP_SESSION_STORAGE: "module", OMP_SESSION_STORAGE_MODULE: modulePath },
			});
			const seen = Reflect.get(globalThis, "__ompProviderLeaseHost") as Record<string, unknown> | undefined;
			if (!seen) throw new Error("the provider was not called");
			expect(seen.leaseLost).toBeInstanceOf(SessionLeaseLostError);
			expect(seen.SessionLeaseLostError).toBe(SessionLeaseLostError);
			expect(seen.sessionLeaseId).toBe(sessionLeaseId);
			expect(seen.sessionHeaderIdInPrefix).toBe(sessionHeaderIdInPrefix);
			expect(seen.postmortem).toBe(postmortem);
		} finally {
			Reflect.deleteProperty(globalThis, "__ompProviderLeaseHost");
		}
	});

	it("gives a provider the release's local blob reader: a planted blob's bytes, null for bytes that do not hash to the name", async () => {
		const modulePath = path.join(makeTempDir("@pi-storage-provider-"), "blob-host.mjs");
		await Bun.write(
			modulePath,
			`
			export default host => {
				globalThis.__ompProviderLocalBlob = host.localBlob;
				return new host.MemorySessionStorage();
			};
		`,
		);
		const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
		setAgentDir(makeTempDir("@pi-storage-provider-agent-"));
		try {
			await resolveSessionStorage({
				settings: Settings.isolated(),
				env: { OMP_SESSION_STORAGE: "module", OMP_SESSION_STORAGE_MODULE: modulePath },
			});
			const seen = Reflect.get(globalThis, "__ompProviderLocalBlob") as typeof localBlob | undefined;
			if (!seen) throw new Error("the provider was not given localBlob");
			expect(seen).toBe(localBlob);
			const planted = Buffer.from("planted blob bytes");
			const plantedHash = new Bun.SHA256().update(planted).digest("hex");
			const mismatchedHash = new Bun.SHA256().update(Buffer.from("other bytes")).digest("hex");
			await Bun.write(path.join(getBlobsDir(), plantedHash), planted);
			await Bun.write(path.join(getBlobsDir(), mismatchedHash), planted);
			expect(await seen(plantedHash)).toEqual(planted);
			expect(await seen(mismatchedHash)).toBeNull();
		} finally {
			Reflect.deleteProperty(globalThis, "__ompProviderLocalBlob");
			if (originalAgentDir) {
				setAgentDir(originalAgentDir);
			} else {
				setAgentDir(path.join(getConfigRootDir(), "agent"));
				delete process.env.PI_CODING_AGENT_DIR;
			}
		}
	});

	it("gives a provider storeUnavailable, whose errors count as a store outage as a refused connection does", async () => {
		const modulePath = path.join(makeTempDir("@pi-storage-provider-"), "unavailable-host.mjs");
		await Bun.write(
			modulePath,
			`
			export default host => {
				globalThis.__ompProviderStoreUnavailable = host.storeUnavailable;
				return new host.MemorySessionStorage();
			};
		`,
		);
		try {
			await resolveSessionStorage({
				settings: Settings.isolated(),
				env: { OMP_SESSION_STORAGE: "module", OMP_SESSION_STORAGE_MODULE: modulePath },
			});
			const seen = Reflect.get(globalThis, "__ompProviderStoreUnavailable") as
				| ((message: string, cause?: unknown) => Error & { code?: unknown })
				| undefined;
			if (!seen) throw new Error("the provider was not given storeUnavailable");
			const cause = new Error("connect ECONNREFUSED 127.0.0.1:443");
			const down = seen("the session store is unreachable", cause);
			expect(down.code).toBe("ERR_SESSION_STORE_UNAVAILABLE");
			expect(down.cause).toBe(cause);
			expect(isSessionStoreOutage(down)).toBe(true);
			// omp follows `cause` from an uncoded wrapper, as it does for the SQL store's refused fence read.
			expect(isSessionStoreOutage(new Error("append failed", { cause: down }))).toBe(true);
			// The control: the same failure without the code is no outage, so the session would drop it.
			expect(isSessionStoreOutage(new Error("the session store is unreachable", { cause }))).toBe(false);
		} finally {
			Reflect.deleteProperty(globalThis, "__ompProviderStoreUnavailable");
		}
	});

	it("ignores the module path when SQL is selected without a provider", async () => {
		const modulePath = path.join(makeTempDir("@pi-storage-provider-"), "unused.mjs");
		await Bun.write(modulePath, 'throw new Error("provider must not be loaded");\n');
		const dsnFile = await writeDsnFile("sqlite::memory:\n");
		const storage = await resolveSessionStorage({
			settings: Settings.isolated({ "session.storage": "sql", "session.sql.dsnFile": dsnFile }),
			env: { OMP_SESSION_STORAGE_MODULE: modulePath },
		});
		expect(storage).toBeInstanceOf(SqlSessionStorage);
		await storage.refresh?.({ dirs: ["/sessions"] });
		await storage.writeText("/sessions/control.jsonl", "sql control");
		expect(await storage.readText("/sessions/control.jsonl")).toBe("sql control");
	});

	it("refuses module storage from project settings", async () => {
		const modulePath = path.join(makeTempDir("@pi-storage-provider-"), "provider.mjs");
		await Bun.write(modulePath, "export default ({ MemorySessionStorage }) => new MemorySessionStorage();\n");
		const cwd = makeTempDir("@pi-storage-project-");
		await Bun.write(path.join(cwd, ".omp", "config.yml"), "session:\n  storage: module\n");
		const settings = await Settings.loadReadOnly({ cwd, agentDir: path.join(cwd, "agent") });
		const error = await rejection(
			resolveSessionStorage({ settings, env: { OMP_SESSION_STORAGE_MODULE: modulePath } }),
		);
		expect(error.message).toContain("session.storage");
		expect(error.message).toContain("project");
		expect(error.message).toContain("OMP_SESSION_STORAGE_MODULE");
	});

	it("refuses a provider that throws", async () => {
		const modulePath = path.join(makeTempDir("@pi-storage-provider-"), "throw.mjs");
		await Bun.write(modulePath, 'export default () => { throw new Error("provider failed"); };\n');
		const error = await rejection(
			resolveSessionStorage({
				settings: Settings.isolated(),
				env: { OMP_SESSION_STORAGE: "module", OMP_SESSION_STORAGE_MODULE: modulePath },
			}),
		);
		expect(error.message).toContain("OMP_SESSION_STORAGE_MODULE");
		expect(error.message).toContain("provider failed");
	});

	it("refuses a relative provider path", async () => {
		const error = await rejection(
			resolveSessionStorage({
				settings: Settings.isolated(),
				env: { OMP_SESSION_STORAGE: "module", OMP_SESSION_STORAGE_MODULE: "./provider.mjs" },
			}),
		);
		expect(error.message).toContain("OMP_SESSION_STORAGE_MODULE");
		expect(error.message).toContain("absolute");
	});

	it("refuses an incomplete storage object", async () => {
		const modulePath = path.join(makeTempDir("@pi-storage-provider-"), "incomplete.mjs");
		await Bun.write(modulePath, "export default () => ({ listFilesSync() {} });\n");
		const error = await rejection(
			resolveSessionStorage({
				settings: Settings.isolated(),
				env: { OMP_SESSION_STORAGE: "module", OMP_SESSION_STORAGE_MODULE: modulePath },
			}),
		);
		expect(error.message).toContain("OMP_SESSION_STORAGE_MODULE");
	});

	it("refuses a storage with a malformed optional capability", async () => {
		const modulePath = path.join(makeTempDir("@pi-storage-provider-"), "bad-optional.mjs");
		await Bun.write(
			modulePath,
			"export default ({ MemorySessionStorage }) => Object.assign(new MemorySessionStorage(), { refresh: 1 });\n",
		);
		const error = await rejection(
			resolveSessionStorage({
				settings: Settings.isolated(),
				env: { OMP_SESSION_STORAGE: "module", OMP_SESSION_STORAGE_MODULE: modulePath },
			}),
		);
		expect(error.message).toContain("OMP_SESSION_STORAGE_MODULE");
	});

	it("session.storage: sql opens the database the setting's file names and round-trips a session through the default seam", async () => {
		const dsnFile = await writeDsnFile("sqlite::memory:\n");
		const settings = Settings.isolated({ "session.storage": "sql", "session.sql.dsnFile": dsnFile });
		const storage = await resolveSessionStorage({ settings, env: {} });
		expect(storage).toBeInstanceOf(SqlSessionStorage);
		expect((storage as SqlSessionStorage).adapter).toBe("sqlite");

		// Installed as the default, the factories reach the same table without a storage argument.
		setDefaultSessionStorage(storage);
		const sessionDir = "/sessions/proj";
		// The store loads no row when it opens; the launch loads the directory its session manager writes in.
		await storage.refresh?.({ dirs: [sessionDir] });
		const manager = SessionManager.create("/cwd", sessionDir);
		manager.appendMessage({
			role: "assistant",
			provider: "anthropic",
			model: "claude-3-7-sonnet",
			content: [{ type: "text", text: "remembered" }],
			usage: fakeUsage(3, 2),
			api: "anthropic-messages",
			stopReason: "stop",
			timestamp: Date.now(),
		});
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("expected a persisted session path");
		await manager.flush();
		await storage.drain();
		await manager.close();

		const reopened = await SessionManager.open(sessionFile, sessionDir);
		const leaf = reopened.getLeafEntry();
		expect(leaf?.type).toBe("message");
		if (leaf?.type !== "message" || leaf.message.role !== "assistant") throw new Error("expected the assistant leaf");
		expect(leaf.message.content[0]).toEqual({ type: "text", text: "remembered" });
		await reopened.close();

		const listed = await SessionManager.list("/cwd", sessionDir);
		expect(listed.map(session => session.path)).toEqual([sessionFile]);
		// The file tree never saw this session.
		expect(new FileSessionStorage().existsSync(sessionFile)).toBe(false);
	});

	it("--resume <id> finds a session the default SQL storage holds", async () => {
		const dsnFile = await writeDsnFile("sqlite::memory:\n");
		const settings = Settings.isolated({ "session.storage": "sql", "session.sql.dsnFile": dsnFile });
		const storage = await resolveSessionStorage({ settings, env: {} });
		setDefaultSessionStorage(storage);
		const sessionDir = "/sessions/proj";
		// The store loads no row when it opens; the launch loads the directory its session manager writes in.
		await storage.refresh?.({ dirs: [sessionDir] });
		const manager = SessionManager.create("/cwd", sessionDir);
		manager.appendMessage({
			role: "assistant",
			provider: "anthropic",
			model: "claude-3-7-sonnet",
			content: [{ type: "text", text: "resume me" }],
			usage: fakeUsage(3, 2),
			api: "anthropic-messages",
			stopReason: "stop",
			timestamp: Date.now(),
		});
		const sessionFile = manager.getSessionFile();
		const sessionId = manager.getSessionId();
		await manager.flush();
		await storage.drain();
		await manager.close();

		// `omp --resume <id>` and `/resume <id>` resolve through resolveResumeTarget.
		const target = await resolveResumeTarget(sessionId.slice(0, 8), "/cwd", sessionDir);
		expect(target?.session.path).toBe(sessionFile);
		expect(target?.continuation).toBeUndefined();
	});

	it("OMP_SESSION_STORAGE and OMP_SESSION_SQL_DSN_FILE override the settings", async () => {
		const dsnFile = await writeDsnFile("sqlite::memory:");
		const settings = Settings.isolated({
			"session.storage": "file",
			"session.sql.dsnFile": path.join(makeTempDir("@pi-session-storage-unused-"), "never-read"),
		});
		const storage = await resolveSessionStorage({
			settings,
			env: { OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: dsnFile },
		});
		expect(storage).toBeInstanceOf(SqlSessionStorage);
	});

	it("refuses sql with no connection-string file named anywhere, naming both sources", async () => {
		const error = await rejection(
			resolveSessionStorage({ settings: Settings.isolated({ "session.storage": "sql" }), env: {} }),
		);
		expect(error.message).toContain("OMP_SESSION_SQL_DSN_FILE");
		expect(error.message).toContain("session.sql.dsnFile");
	});

	it("refuses a missing file, naming the variable that supplied the path and the path", async () => {
		const missing = path.join(makeTempDir("@pi-session-storage-missing-"), "does-not-exist");
		const error = await rejection(
			resolveSessionStorage({
				settings: Settings.isolated(),
				env: { OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: missing },
			}),
		);
		expect(error.message).toContain(`OMP_SESSION_SQL_DSN_FILE names ${missing}, which could not be read: `);
	});

	it("refuses a blank file, naming the setting that supplied the path and the path", async () => {
		const blank = await writeDsnFile("  \n\n");
		const error = await rejection(
			resolveSessionStorage({
				settings: Settings.isolated({ "session.storage": "sql", "session.sql.dsnFile": blank }),
				env: {},
			}),
		);
		expect(error.message).toBe(`session.sql.dsnFile names ${blank}, which is empty`);
	});

	it("refuses an unknown storage kind, naming the value and its source", async () => {
		const fromEnv = await rejection(
			resolveSessionStorage({ settings: Settings.isolated(), env: { OMP_SESSION_STORAGE: "redis" } }),
		);
		expect(fromEnv.message).toBe(
			'OMP_SESSION_STORAGE is "redis"; expected "file", "sql", or environment-only "module"',
		);
	});

	it("refuses contents the driver cannot parse as a URL without echoing them, even through Bun.inspect", async () => {
		// libpq keyword form: Bun.SQL rejects it in the constructor with a TypeError that embeds
		// the whole string. cli.ts's fatal handler prints Bun.inspect(error), so that is the
		// surface that must not carry the password.
		const dsnFile = await writeDsnFile("host=db user=app password=hunter2\n");
		const error = await rejection(
			resolveSessionStorage({
				settings: Settings.isolated(),
				env: { OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: dsnFile },
			}),
		);
		expect(error.message).toBe(
			`OMP_SESSION_SQL_DSN_FILE names ${dsnFile}, but its contents are not a connection URL the database driver accepts`,
		);
		expect(Bun.inspect(error)).not.toContain("hunter2");
	});

	it("refuses an unreachable database with the driver's code, naming the path but never the connection string", async () => {
		const dsnFile = await writeDsnFile("postgres://user:hunter2@127.0.0.1:1/sessions");
		const error = await rejection(
			resolveSessionStorage({
				settings: Settings.isolated(),
				env: { OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: dsnFile },
			}),
		);
		// The driver names the failure (`ERR_POSTGRES_CONNECTION_REFUSED` on Bun 1.4,
		// `…_CLOSED` on 1.3); the contract is that its code reaches the user, not
		// which code the connect attempt happened to fail with. No server answered,
		// so the code stands alone in the parenthesis, with no SQLSTATE beside it.
		const opening = `OMP_SESSION_SQL_DSN_FILE names ${dsnFile}, but the session database could not be opened`;
		expect(error.message).toStartWith(`${opening} (`);
		expect(error.message.slice(opening.length)).toMatch(/^ \(ERR_POSTGRES_CONNECTION_[A-Z_]+\)$/);
		expect(error.message).not.toContain("hunter2");
		// The driver's own sentence is kept for whoever asks for it by name, and printed nowhere.
		const driver = heldDriverError(error);
		expect(driver.message.length).toBeGreaterThan(0);
		expect(error.message).not.toContain(driver.message);
		expect(Bun.inspect(error)).not.toContain(driver.message);
		expect(isSessionStoreOutage(error)).toBe(true);
	});

	it.each(["0", "false", "FALSE"])(
		"OMP_SESSION_STORAGE_THREAD=%s keeps the store on the thread that opens it",
		async value => {
			const dsnFile = await writeDsnFile("postgres://user:hunter2@127.0.0.1:1/sessions");
			const storage = await resolveSessionStorage({
				settings: Settings.isolated(),
				env: {
					OMP_SESSION_STORAGE: "sql",
					OMP_SESSION_SQL_DSN_FILE: dsnFile,
					OMP_SESSION_STORAGE_THREAD: value,
				},
				openOnFirstUse: true,
			});
			expect(storage).toBeInstanceOf(SqlSessionStorage);
		},
	);

	it("session.sql.storageThread: false keeps the store on the thread that opens it", async () => {
		const dsnFile = await writeDsnFile("postgres://user:hunter2@127.0.0.1:1/sessions");
		const storage = await resolveSessionStorage({
			settings: Settings.isolated({
				"session.storage": "sql",
				"session.sql.dsnFile": dsnFile,
				"session.sql.storageThread": false,
			}),
			env: {},
			openOnFirstUse: true,
		});
		expect(storage).toBeInstanceOf(SqlSessionStorage);
	});

	it.each([
		["57P03", "the database system is starting up"],
		["53300", "sorry, too many clients already"],
		["28P01", 'password authentication failed for user "app"'],
	])("names the SQLSTATE %s a PostgreSQL server refused with, beside the driver's code", async (sqlState, message) => {
		const dsnFile = await writeDsnFile(refusingPostgres(sqlState, message));
		const error = await rejection(
			resolveSessionStorage({
				settings: Settings.isolated(),
				env: { OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: dsnFile },
			}),
		);
		// A connection error has no SQLSTATE (the test above); a server's refusal does, and every one
		// has the same code, so the SQLSTATE is what tells "starting up" from "wrong password". The
		// server's sentence names the login at least, so it is in no message and no printed error.
		expect(error.message).toBe(
			`OMP_SESSION_SQL_DSN_FILE names ${dsnFile}, but the session database could not be opened (ERR_POSTGRES_SERVER_ERROR ${sqlState})`,
		);
		expect(heldDriverError(error).message).toContain(message);
		expect(Bun.inspect(error)).not.toContain(message);
		expect(error.message).not.toContain("hunter2");
	});

	it.each([
		[1045, "28000", "Access denied for user 'app'@'localhost' (using password: YES)"],
		[1040, "08004", "Too many connections"],
	])(
		"names the SQLSTATE and the error number of a MySQL server's refusal (error %d) beside the driver's code",
		async (errno, sqlState, message) => {
			const dsnFile = await writeDsnFile(refusingMysql(errno, sqlState, message));
			const error = await rejection(
				resolveSessionStorage({
					settings: Settings.isolated(),
					env: { OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: dsnFile },
				}),
			);
			// MySQL sends many refusals under one SQLSTATE (42000: an unknown database, no right on it, a table
			// privilege), so its error number follows the SQLSTATE.
			expect(error.message).toBe(
				`OMP_SESSION_SQL_DSN_FILE names ${dsnFile}, but the session database could not be opened (ERR_MYSQL_SERVER_ERROR ${sqlState} ${errno})`,
			);
			expect(heldDriverError(error).message).toContain(message);
			expect(Bun.inspect(error)).not.toContain(message);
			expect(error.message).not.toContain("hunter2");
		},
	);
});

const MYSQL_URL = process.env.OMP_TEST_SQL_MYSQL_URL;
const POSTGRES_URL = process.env.OMP_TEST_SQL_POSTGRES_URL;
/** What a refusal to make a table says to do instead, at its end. */
const APPLY_YOURSELF =
	'or apply the schema in docs/session.md ("SQL session storage") yourself and open the store with ' +
	"createTable: false (OMP_SESSION_SQL_CREATE_TABLE=0).";
/**
 * What a MySQL refusal for want of row grants says before the grants it names: "Grant it SELECT, UPDATE and DELETE
 * on tables a and b; DELETE on table c."
 */
const LACKS_GRANTS =
	"SqlSessionStorage: the store's login lacks privileges the store uses on its tables (SELECT, INSERT, UPDATE and " +
	"DELETE on each). Grant it ";
/** What that refusal adds for the lease table when the login sees nothing of it, which may then also be missing. */
const UNSEEN_LEASE =
	" This login sees nothing of table omp_session_leases, which may also be missing: if the server refuses a grant " +
	"on it for want of the table (error 1146), grant CREATE on it as well, and the store makes it at start-up with " +
	'createTable on, or apply the schema in docs/session.md ("SQL session storage").';
/** The tables a start-up on an empty MySQL database makes, in the order it sends them, the kept table aside. */
const RACED_TABLES = [
	"omp_session_files",
	"omp_session_files_parts",
	"omp_session_files_blobs",
	"omp_session_files_refs",
	"omp_session_leases",
	"omp_session_files_spend",
	"omp_session_files_ids",
];
let refusalLogins = 0;

/** What every refusal of a start-up opens with, for the DSN file at `dsnFile`. */
function opening(dsnFile: string): string {
	return `OMP_SESSION_SQL_DSN_FILE names ${dsnFile}, but the session database could not be opened`;
}

/** `base` with another login, password or database. */
function urlWith(base: string, change: { user?: string; password?: string; database?: string }): string {
	const url = new URL(base);
	if (change.user !== undefined) url.username = change.user;
	if (change.password !== undefined) url.password = change.password;
	if (change.database !== undefined) url.pathname = `/${change.database}`;
	return url.toString();
}

/** The refusal of the CLI's start-up on `url` (through a DSN file, with `env` beside it), and that file. */
async function refusedStartUp(
	url: string,
	env: NodeJS.ProcessEnv = {},
): Promise<{ dsnFile: string; error: SessionStorageConfigError }> {
	const dsnFile = await writeDsnFile(`${url}\n`);
	const error = await rejection(
		resolveSessionStorage({
			settings: Settings.isolated(),
			env: { OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: dsnFile, ...env },
		}),
	);
	return { dsnFile, error };
}

/** How the CLI's start-up on `url` ends: `opened` (the store drained), or its refusal's message. */
async function startUp(url: string, env: NodeJS.ProcessEnv = {}): Promise<string> {
	const dsnFile = await writeDsnFile(`${url}\n`);
	try {
		const storage = await resolveSessionStorage({
			settings: Settings.isolated(),
			env: { OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: dsnFile, ...env },
		});
		if (storage instanceof SqlSessionStorage) await storage.drain();
		return "opened";
	} catch (err) {
		return toError(err).message;
	}
}

/**
 * The client's own text a refusal keeps where no printer reads it: under the store's own error when the store
 * refused. The control of every row that says the refusal does not show it.
 */
function clientText(error: Error): string {
	const held = heldDriver(error).driverError;
	return held instanceof StoreError ? heldDriverText(held) : heldDriverText(error);
}

/** Whether a refusal shows `text`: in its message, or in what `Bun.inspect` prints of it. */
function shows(error: Error, text: string): { inMessage: boolean; printed: boolean } {
	return { inMessage: error.message.includes(text), printed: Bun.inspect(error, { depth: 8 }).includes(text) };
}

/** A MySQL database and login of their own for one row; the login has no right until the row grants one. */
interface MysqlLogin extends AsyncDisposable {
	/** The server's own login (root), which grants. */
	readonly admin: SQL;
	/** The row's database, empty. */
	readonly database: string;
	readonly user: string;
	/** The login as grants name it: `'user'@'host'`. */
	readonly account: string;
	/** The login's connection URL for `database`. */
	readonly url: string;
}

async function mysqlLogin(server = MYSQL_URL ?? ""): Promise<MysqlLogin> {
	const n = refusalLogins++;
	const database = `omp_refusal_${process.pid}_${n}`;
	const user = `omp_refusal_${process.pid}_${n}`;
	const password = Bun.randomUUIDv7();
	const admin = new SQL(server);
	// For the host the server sees for this client: see sql-session-lease-fixture.ts.
	const [seen] = (await admin.unsafe("SELECT SUBSTRING_INDEX(USER(), '@', -1) AS host")) as Array<{ host: string }>;
	const account = `'${user}'@'${String(seen?.host).replaceAll("'", "''")}'`;
	const dispose = async () => {
		await admin.unsafe(`DROP DATABASE IF EXISTS ${database}`);
		await admin.unsafe(`DROP USER IF EXISTS ${account}`);
		await admin.end();
	};
	try {
		await admin.unsafe(`CREATE DATABASE ${database}`);
		await admin.unsafe(`CREATE USER ${account} IDENTIFIED BY '${password}'`);
	} catch (err) {
		await dispose();
		throw err;
	}
	const url = urlWith(server, { user, password, database });
	return { admin, database, user, account, url, [Symbol.asyncDispose]: dispose };
}

/** A PostgreSQL database of its own for one row, and a login with no right there beyond PUBLIC's. */
interface PostgresLogin extends AsyncDisposable {
	/** The database's owner (the test's own login), connected to it. */
	readonly owner: SQL;
	readonly role: string;
	/** The login's connection URL for the database. */
	readonly url: string;
}

async function postgresLogin(): Promise<PostgresLogin> {
	const n = refusalLogins++;
	const database = `omp_refusal_${process.pid}_${n}`;
	const role = `omp_refusal_${process.pid}_${n}`;
	const admin = new SQL(POSTGRES_URL ?? "");
	const owner = new SQL(urlWith(POSTGRES_URL ?? "", { database }));
	const dispose = async () => {
		await owner.end();
		await admin.unsafe(
			`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${database}' AND pid <> pg_backend_pid()`,
		);
		await admin.unsafe(`DROP DATABASE IF EXISTS ${database}`);
		await admin.unsafe(`DROP ROLE IF EXISTS ${role}`);
		await admin.end();
	};
	try {
		await admin.unsafe(`CREATE DATABASE ${database}`);
		// Membership lets the clean-up end the login's connections (see sql-session-postgres-hardening.test.ts).
		await admin.unsafe(`CREATE ROLE ${role} LOGIN`);
		await admin.unsafe(`GRANT ${role} TO CURRENT_USER`);
	} catch (err) {
		await dispose();
		throw err;
	}
	return { owner, role, url: urlWith(POSTGRES_URL ?? "", { user: role, database }), [Symbol.asyncDispose]: dispose };
}

/** The store's tables in `login`'s database, made by the server's own login (root), as another login would make them. */
async function ownerMadeTables(login: MysqlLogin): Promise<void> {
	const owner = new SQL(urlWith(MYSQL_URL ?? "", { database: login.database }));
	try {
		await (await SqlSessionStorage.create({ client: owner, claims: true })).drain();
	} finally {
		await owner.end();
	}
}

/** How the server answers `statement` sent straight from the login of `url`: `ran`, or the error number it refused with. */
async function answer(url: string, statement: string): Promise<unknown> {
	const client = new SQL(url);
	try {
		await client.unsafe(statement);
		return "ran";
	} catch (err) {
		return err instanceof Error && "errno" in err ? err.errno : toError(err).message;
	} finally {
		await client.end();
	}
}

/** How many rows `statement`, sent straight from the login of `url`, returns. */
async function rowsSeen(url: string, statement: string): Promise<number> {
	const client = new SQL(url);
	try {
		return ((await client.unsafe(statement)) as unknown[]).length;
	} finally {
		await client.end();
	}
}

/** Grant `login` the store's row rights (SELECT, INSERT, UPDATE, DELETE) on each table of its database but `except`. */
async function grantRowsBut(login: MysqlLogin, except: string): Promise<void> {
	const tables = (await login.admin.unsafe(
		"SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?",
		[login.database],
	)) as Array<{ name: string }>;
	for (const { name } of tables) {
		if (name === except) continue;
		await login.admin.unsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${login.database}.${name} TO ${login.account}`);
	}
}

/** The CLI's start-up on `url`, a write of `text` to `file` through it, and what a read of `file` then gives; or the refusal. */
async function writeAndRead(url: string, file: string, text: string): Promise<string> {
	const dsnFile = await writeDsnFile(`${url}\n`);
	let storage: SessionStorage;
	try {
		storage = await resolveSessionStorage({
			settings: Settings.isolated(),
			env: { OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: dsnFile },
		});
	} catch (err) {
		return toError(err).message;
	}
	await storage.writeText(file, text);
	const read = await storage.readText(file);
	if (storage instanceof SqlSessionStorage) await storage.drain();
	return read;
}

/** A meeting of `count` callers, each held until the last of them arrives, or until `release()`. */
interface Meeting {
	arrive(): Promise<void>;
	/** Let every caller go, those to come too: when one caller ends without arriving, the others are not held. */
	release(): void;
}

function meeting(count: number): Meeting {
	let arrived = 0;
	const all = Promise.withResolvers<void>();
	return {
		arrive() {
			if (++arrived === count) all.resolve();
			return all.promise;
		},
		release: () => all.resolve(),
	};
}

/**
 * `client`, which records in `made` the table of each `CREATE TABLE` it sends, in a transaction or not, and holds
 * the first one at `meet`: two start-ups so held have each made their look for the tables before either makes one.
 */
function meetingAtCreate(client: SqlSessionStorageClient, meet: Meeting, made: string[]): SqlSessionStorageClient {
	let met = false;
	const exec = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			const table = /^CREATE TABLE IF NOT EXISTS (?:\w+\.)?[`"]?(\w+)/.exec(query)?.[1];
			if (table !== undefined) {
				made.push(table);
				if (!met) {
					met = true;
					await meet.arrive();
				}
			}
			return executor.unsafe(query, values);
		},
	});
	return {
		options: client.options,
		unsafe: (query, values) => exec(client).unsafe(query, values),
		transaction: callback => client.transaction(transaction => callback(exec(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, exec),
	};
}

// What an operator reads when start-up refuses on a real server: each refusal names its own cause, by the
// driver's code, the SQLSTATE and MySQL's error number (MySQL sends the MySQL refusals here under 42000), and a
// refusal to make a table or add a column names the table, the column and what to do. None shows the server's own
// sentence, which names the login; each row reads that sentence from where the refusal keeps it, as the control.
// A start-up with nothing to make opens, on MySQL too, whose login may then lack CREATE. A MySQL table the login lacks
// a row grant on, which information_schema may hide from it, is named with every grant it lacks.
describe("a start-up refusal on a real server names its cause, and for a table it may not make, what to do", () => {
	it.skipIf(!MYSQL_URL)(
		"MySQL, an unknown database: error 1049",
		async () => {
			const absent = `omp_refusal_${process.pid}_absent`;
			const { dsnFile, error } = await refusedStartUp(urlWith(MYSQL_URL ?? "", { database: absent }));
			const text = clientText(error);
			expect({ message: error.message, names: text.includes(absent), ...shows(error, text) }).toEqual({
				message: `${opening(dsnFile)} (ERR_MYSQL_SERVER_ERROR 42000 1049)`,
				names: true,
				inMessage: false,
				printed: false,
			});
		},
		60_000,
	);

	it.skipIf(!MYSQL_URL)(
		"MySQL, a login with no right on the database: error 1044",
		async () => {
			await using login = await mysqlLogin();
			const { dsnFile, error } = await refusedStartUp(login.url);
			const text = clientText(error);
			expect({ message: error.message, names: text.includes(login.user), ...shows(error, text) }).toEqual({
				message: `${opening(dsnFile)} (ERR_MYSQL_SERVER_ERROR 42000 1044)`,
				names: true,
				inMessage: false,
				printed: false,
			});
		},
		60_000,
	);

	it.skipIf(!MYSQL_URL)(
		"MySQL, a login that may not CREATE in an empty database: error 1142, the table, and what to do",
		async () => {
			await using login = await mysqlLogin();
			await login.admin.unsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${login.database}.* TO ${login.account}`);
			const { dsnFile, error } = await refusedStartUp(login.url);
			const text = clientText(error);
			// The first remedy it names: with CREATE on the database, the same start-up opens.
			await login.admin.unsafe(`GRANT CREATE ON ${login.database}.* TO ${login.account}`);
			expect({
				message: error.message,
				names: text.includes(login.user),
				...shows(error, text),
				remedied: await startUp(login.url),
			}).toEqual({
				message:
					`${opening(dsnFile)} (ERR_MYSQL_SERVER_ERROR 42000 1142): SqlSessionStorage: the store's login ` +
					"may not create table omp_session_files. Grant it CREATE on the database the connection string " +
					`names, ${APPLY_YOURSELF}`,
				names: true,
				inMessage: false,
				printed: false,
				remedied: "opened",
			});
		},
		60_000,
	);

	it.skipIf(!MYSQL_URL)(
		"MySQL, a login without CREATE, on tables another login made: it opens, and a write and a read go through",
		async () => {
			await using login = await mysqlLogin();
			await ownerMadeTables(login);
			await login.admin.unsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${login.database}.* TO ${login.account}`);
			const file = "/sessions/p/no-create.jsonl";
			const text = "a line a login without CREATE wrote\n";
			const read = await writeAndRead(login.url, file, text);
			const [row] = (await login.admin.unsafe(
				`SELECT byte_len FROM ${login.database}.omp_session_files WHERE path = ?`,
				[file],
			)) as Array<{ byte_len: number | bigint | string }>;
			expect({
				// The control on the case: the server refuses this login a CREATE TABLE even of a table that is
				// there, so a start-up that sent one for any of the store's tables would be refused.
				create: await answer(
					login.url,
					"CREATE TABLE IF NOT EXISTS omp_session_files (path VARCHAR(512) NOT NULL PRIMARY KEY)",
				),
				read,
				stored: row === undefined ? undefined : Number(row.byte_len),
			}).toEqual({ create: 1142, read: text, stored: Buffer.byteLength(text) });
		},
		60_000,
	);

	// A limit the start-up keeps, not one it closes: its look reads which tables are there and their columns and keys,
	// not every constraint on them. A table another login made with a constraint the store's writes break opens, and
	// the first such write is refused with the database's error number; no row is stored (docs/session.md says so).
	it.skipIf(!MYSQL_URL)(
		"MySQL, a login without CREATE, on tables another login made with a constraint the store's writes break: it opens, and the first write is refused with the error number, storing nothing",
		async () => {
			await using login = await mysqlLogin();
			await ownerMadeTables(login);
			await login.admin.unsafe(
				`ALTER TABLE ${login.database}.omp_session_files ADD CONSTRAINT omp_no_bytes CHECK (byte_len = 0)`,
			);
			await login.admin.unsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${login.database}.* TO ${login.account}`);
			const [server] = (await login.admin.unsafe("SELECT VERSION() AS version")) as Array<{ version: string }>;
			// MySQL 8 names a broken CHECK constraint 3819, MariaDB 4025.
			const errno = /mariadb/i.test(String(server?.version)) ? "4025" : "3819";
			const file = "/sessions/p/constrained.jsonl";
			const client = new SQL(login.url);
			try {
				const storage = await SqlSessionStorage.create({ client, claims: true });
				const refused = await storage.writeText(file, "a line the table's constraint refuses\n").then(
					() => undefined,
					(err: unknown) => Bun.inspect(err, { depth: 8 }),
				);
				const [row] = (await login.admin.unsafe(
					`SELECT COUNT(*) AS n FROM ${login.database}.omp_session_files WHERE path = ?`,
					[file],
				)) as Array<{ n: number | bigint | string }>;
				await storage.drain().catch(() => undefined);
				expect({
					namesErrno: refused?.includes(errno),
					// The server's own words name the constraint; the store holds them.
					showsServerText: refused?.includes("omp_no_bytes"),
					stored: Number(row?.n),
				}).toEqual({ namesErrno: true, showsServerText: false, stored: 0 });
			} finally {
				await client.end();
			}
		},
		60_000,
	);

	it.skipIf(!MYSQL_URL)(
		"MySQL, a login without CREATE, on tables another login made but one: error 1142, that table, and what to do",
		async () => {
			await using login = await mysqlLogin();
			await ownerMadeTables(login);
			await login.admin.unsafe(`DROP TABLE ${login.database}.omp_session_files_parts`);
			await login.admin.unsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${login.database}.* TO ${login.account}`);
			const { dsnFile, error } = await refusedStartUp(login.url);
			const text = clientText(error);
			// The first remedy it names: with CREATE on the database, the same start-up makes that table and opens.
			await login.admin.unsafe(`GRANT CREATE ON ${login.database}.* TO ${login.account}`);
			expect({
				message: error.message,
				names: text.includes(login.user),
				...shows(error, text),
				remedied: await startUp(login.url),
			}).toEqual({
				message:
					`${opening(dsnFile)} (ERR_MYSQL_SERVER_ERROR 42000 1142): SqlSessionStorage: the store's login ` +
					"may not create table omp_session_files_parts. Grant it CREATE on the database the connection " +
					`string names, ${APPLY_YOURSELF}`,
				names: true,
				inMessage: false,
				printed: false,
				remedied: "opened",
			});
		},
		60_000,
	);

	it.skipIf(!MYSQL_URL)(
		"MySQL, a login without ALTER, on tables another login made, the session table without a column: error 1142, the table, the column, and what to do",
		async () => {
			await using login = await mysqlLogin();
			await ownerMadeTables(login);
			await login.admin.unsafe(`ALTER TABLE ${login.database}.omp_session_files DROP COLUMN title`);
			await login.admin.unsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${login.database}.* TO ${login.account}`);
			const { dsnFile, error } = await refusedStartUp(login.url);
			const text = clientText(error);
			// The first remedy it names: with ALTER on that table, the same start-up adds the column and opens.
			await login.admin.unsafe(`GRANT ALTER ON ${login.database}.omp_session_files TO ${login.account}`);
			expect({
				message: error.message,
				names: text.includes(login.user),
				...shows(error, text),
				remedied: await startUp(login.url),
			}).toEqual({
				message:
					`${opening(dsnFile)} (ERR_MYSQL_SERVER_ERROR 42000 1142): SqlSessionStorage: table omp_session_files ` +
					"has no column title, which the store adds at start-up, and the store's login may not alter the " +
					"table. Grant it ALTER on table omp_session_files, or add it yourself as the schema in " +
					'docs/session.md ("SQL session storage") gives it.',
				names: true,
				inMessage: false,
				printed: false,
				remedied: "opened",
			});
		},
		60_000,
	);

	it.skipIf(!MYSQL_URL)(
		"MySQL, a login with row rights on every table another login made but the lease table, which information_schema then hides from it: error 1142, that table, and the grants it lacks, with createTable on and off",
		async () => {
			await using login = await mysqlLogin();
			await ownerMadeTables(login);
			const lease = "omp_session_leases";
			await grantRowsBut(login, lease);
			// The control on the case: the table is there (another login made it), the login's information_schema lists
			// no table of that name, and the server refuses the login a read of it.
			const listed = await rowsSeen(
				login.url,
				`SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '${lease}'`,
			);
			const read = await answer(login.url, `SELECT 1 FROM ${lease} WHERE false`);
			const on = await refusedStartUp(login.url);
			const off = await refusedStartUp(login.url, { OMP_SESSION_SQL_CREATE_TABLE: "0" });
			const text = clientText(on.error);
			// The remedy it names: with those grants on the lease table, the same start-up opens, and a write and a read
			// go through.
			await login.admin.unsafe(
				`GRANT SELECT, INSERT, UPDATE, DELETE ON ${login.database}.${lease} TO ${login.account}`,
			);
			const file = "/sessions/p/granted.jsonl";
			const line = "a line written once the lease table was granted\n";
			const refusal = (dsnFile: string): string =>
				`${opening(dsnFile)} (ERR_MYSQL_SERVER_ERROR 42000 1142): ${LACKS_GRANTS}SELECT, INSERT, UPDATE and ` +
				`DELETE on table ${lease}.${UNSEEN_LEASE}`;
			expect({
				listed,
				read,
				createTableOn: on.error.message,
				createTableOff: off.error.message,
				names: text.includes(login.user),
				...shows(on.error, text),
				remedied: await writeAndRead(login.url, file, line),
			}).toEqual({
				listed: 0,
				read: 1142,
				createTableOn: refusal(on.dsnFile),
				createTableOff: refusal(off.dsnFile),
				names: true,
				inMessage: false,
				printed: false,
				remedied: line,
			});
		},
		90_000,
	);

	it.skipIf(!MYSQL_URL)(
		"MySQL, a login with CREATE on the database and row rights on every table but the lease table: error 1142, that table, and the grants it lacks, not the lock check's bare codes; following it opens, writes, claims and reads",
		async () => {
			await using login = await mysqlLogin();
			await ownerMadeTables(login);
			const lease = "omp_session_leases";
			await grantRowsBut(login, lease);
			await login.admin.unsafe(`GRANT CREATE ON ${login.database}.* TO ${login.account}`);
			// The control on the case: with CREATE on the database the login's information_schema lists the lease table,
			// so start-up makes none and meets no refusal before its grants check, and the server refuses it a read.
			const listed = await rowsSeen(
				login.url,
				`SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '${lease}'`,
			);
			const read = await answer(login.url, `SELECT 1 FROM ${lease} WHERE false`);
			const { dsnFile, error } = await refusedStartUp(login.url);
			const text = clientText(error);
			// The remedy it names: with those grants on the lease table, the same start-up opens, so the server takes
			// the lock syntax its version calls for, and a write, a claim and a read go through.
			await login.admin.unsafe(
				`GRANT SELECT, INSERT, UPDATE, DELETE ON ${login.database}.${lease} TO ${login.account}`,
			);
			expect({
				listed,
				read,
				message: error.message,
				// The server's own sentence, kept under the refusal: a read of the lease table refused for want of a right.
				lease: text.includes(lease),
				names: text.includes(login.user),
				...shows(error, text),
				remedied: await startUseAndClaim(login.url),
			}).toEqual({
				listed: 1,
				read: 1142,
				message:
					`${opening(dsnFile)} (ERR_MYSQL_SERVER_ERROR 42000 1142): ${LACKS_GRANTS}SELECT, INSERT, UPDATE and ` +
					`DELETE on table ${lease}.`,
				lease: true,
				names: true,
				inMessage: false,
				printed: false,
				remedied: USED_AND_CLAIMED,
			});
		},
		60_000,
	);

	it.skipIf(!MYSQL_URL)(
		"MySQL, two start-ups that may CREATE, held at their first CREATE TABLE on an empty database until both looked: both make every table, and both open",
		async () => {
			await using login = await mysqlLogin();
			const url = urlWith(MYSQL_URL ?? "", { database: login.database });
			const meet = meeting(2);
			const made: [string[], string[]] = [[], []];
			const clients = [new SQL(url), new SQL(url)];
			const stores: SqlSessionStorage[] = [];
			try {
				const opened = await Promise.allSettled(
					clients.map((client, n) =>
						// One that ends without reaching its CREATE TABLE lets the other go, so neither is held.
						SqlSessionStorage.create({
							client: meetingAtCreate(client, meet, made[n] ?? []),
							claims: true,
						}).finally(() => meet.release()),
					),
				);
				for (const result of opened) if (result.status === "fulfilled") stores.push(result.value);
				const file = "/sessions/p/raced.jsonl";
				const text = "a line written after the race\n";
				const [first, second] = stores;
				await first?.writeText(file, text);
				await second?.refresh();
				expect({
					opened: opened.map(result =>
						result.status === "fulfilled" ? "opened" : toError(result.reason).message,
					),
					// The kept table is made after the store's other checks, so whether the second start-up still
					// finds it missing then is not this row's question.
					made: made.map(tables => tables.filter(table => !table.endsWith("_kept"))),
					read: await second?.readText(file),
				}).toEqual({
					opened: ["opened", "opened"],
					made: [RACED_TABLES, RACED_TABLES],
					read: text,
				});
			} finally {
				for (const store of stores) {
					await store.releaseHeldClaims?.();
					await store.drain().catch(() => undefined);
				}
				for (const client of clients) await client.end();
			}
		},
		60_000,
	);

	it.skipIf(!POSTGRES_URL)(
		"PostgreSQL, a login without CREATE on the schema of a new database: SQLSTATE 42501, the tables, and what to do",
		async () => {
			await using login = await postgresLogin();
			// The control on the case: PostgreSQL 15 and later give PUBLIC no CREATE on a new database's public.
			const [rights] = (await login.owner.unsafe(
				`SELECT has_schema_privilege('${login.role}', 'public', 'CREATE') AS can`,
			)) as Array<{ can: boolean }>;
			const { dsnFile, error } = await refusedStartUp(login.url);
			const text = clientText(error);
			// The first remedy it names: with CREATE on the schema, the same start-up opens.
			await login.owner.unsafe(`GRANT CREATE ON SCHEMA public TO ${login.role}`);
			expect({
				can: rights?.can,
				message: error.message,
				client: text,
				...shows(error, text),
				remedied: await startUp(login.url),
			}).toEqual({
				can: false,
				message:
					`${opening(dsnFile)} (ERR_POSTGRES_SERVER_ERROR 42501): SqlSessionStorage: the store's login may not ` +
					"create tables omp_session_files, omp_session_files_parts, omp_session_files_blobs, " +
					'omp_session_files_refs and omp_session_leases in schema "public". Grant it CREATE on that schema, ' +
					APPLY_YOURSELF,
				client: "permission denied for schema public",
				inMessage: false,
				printed: false,
				remedied: "opened",
			});
		},
		60_000,
	);

	it.skipIf(!POSTGRES_URL)(
		"PostgreSQL, a login that does not own the tables, the session table without a column: SQLSTATE 42501, the table, the column, and what to do",
		async () => {
			await using login = await postgresLogin();
			// The tables, made by their owner (the test's own login), who drops a column and grants the rows.
			await (await SqlSessionStorage.create({ client: login.owner, claims: true })).drain();
			await login.owner.unsafe("ALTER TABLE omp_session_files DROP COLUMN title");
			await login.owner.unsafe(
				"GRANT SELECT, INSERT, UPDATE, DELETE ON omp_session_files, omp_session_files_parts, " +
					`omp_session_files_blobs, omp_session_files_refs, omp_session_files_ids, omp_session_leases TO ${login.role}`,
			);
			const { dsnFile, error } = await refusedStartUp(login.url);
			const text = clientText(error);
			// The first remedy it names: once the owner adds the column, the same start-up opens.
			await login.owner.unsafe("ALTER TABLE omp_session_files ADD COLUMN title TEXT");
			expect({
				message: error.message,
				client: text,
				...shows(error, text),
				remedied: await startUp(login.url),
			}).toEqual({
				message:
					`${opening(dsnFile)} (ERR_POSTGRES_SERVER_ERROR 42501): SqlSessionStorage: table omp_session_files ` +
					"has no column title, which the store adds at start-up, and only the table's owner may add it. Add " +
					'it as its owner, as the schema in docs/session.md ("SQL session storage") gives it, or open the ' +
					"store as the table's owner.",
				client: "must be owner of table omp_session_files",
				inMessage: false,
				printed: false,
				remedied: "opened",
			});
		},
		60_000,
	);
});

/**
 * A failed open at start-up ends the client it made, in the background. What that `end()` does, a throw at once
 * or a rejection, changes nothing of the refusal and is shown nowhere: not in the refusal, its printed form, its
 * cause chain or a log line. Each row plants a pooler's text, with a connection string, in the `end()` of the
 * client the configuration made (Bun binds `end` on the client itself, so the row sets its own there as the store's
 * factory receives the client), and compares the refusal with the one a clean `end()` leaves.
 */
describe("resolveSessionStorage's cleanup after a failed open", () => {
	const SENTINEL = "POOLER_CLEANUP_6C1D";
	const ECHO = `pooler could not close postgres://omp:${SENTINEL}@db.example.invalid:5432/sessions`;
	type End = (real: () => Promise<void>) => Promise<void>;

	afterEach(() => {
		vi.restoreAllMocks();
	});

	/**
	 * The refusal of an open of the empty SQLite database `dsnFile` names, with no tables and none to be made, whose
	 * client's `end()` is `end`; how often that ran; every log line; and every rejection nothing handled.
	 */
	async function refusal(dsnFile: string, end: End) {
		const create = SqlSessionStorage.create.bind(SqlSessionStorage);
		let ends = 0;
		const closed = Promise.withResolvers<void>();
		vi.spyOn(SqlSessionStorage, "create").mockImplementation(options => {
			const client = options.client;
			const real = client.end;
			Object.defineProperty(client, "end", {
				configurable: true,
				value: () => {
					ends++;
					// The row waits for this close itself, so nothing here holds what end() answers: a handler on it
					// would hold a rejection that production code dropped, and the row would pass without it.
					return end(async () => {
						try {
							await real?.call(client);
						} finally {
							closed.resolve();
						}
					});
				},
			});
			return create(options);
		});
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		const logged = loggedText();
		try {
			const error = await rejection(
				resolveSessionStorage({
					settings: Settings.isolated(),
					env: {
						OMP_SESSION_STORAGE: "sql",
						OMP_SESSION_SQL_DSN_FILE: dsnFile,
						OMP_SESSION_SQL_CREATE_TABLE: "0",
					},
				}),
			);
			// The cleanup runs in the background: wait for the close the client itself ran, which no handler of
			// end()'s own promise waits for, then one turn of the event loop, after which a rejection nothing
			// handled has been reported.
			await closed.promise;
			const turn = Promise.withResolvers<void>();
			setImmediate(turn.resolve);
			await turn.promise;
			return { error, ends, logged: logged(), unhandled };
		} finally {
			process.off("unhandledRejection", onUnhandled);
			vi.restoreAllMocks();
		}
	}

	const clean: End = real => real();

	it("the control: a clean end() runs once after the failed open, and the refusal names the path", async () => {
		const dsnFile = await writeDsnFile("sqlite://:memory:");
		const { error, ends, unhandled } = await refusal(dsnFile, clean);
		expect(ends).toBe(1);
		expect(unhandled).toEqual([]);
		expect(error.message).toStartWith(
			`OMP_SESSION_SQL_DSN_FILE names ${dsnFile}, but the session database could not be opened`,
		);
	});

	const faults: Array<[string, End]> = [
		[
			"throws at once",
			real => {
				void real();
				throw new Error(ECHO);
			},
		],
		[
			"rejects",
			async real => {
				await real();
				throw new Error(ECHO);
			},
		],
	];
	for (const [how, end] of faults) {
		it(`an end() that ${how} with a pooler's text leaves the refusal a clean end() leaves, and is shown nowhere`, async () => {
			const dsnFile = await writeDsnFile("sqlite://:memory:");
			const control = await refusal(dsnFile, clean);
			const { error, ends, logged, unhandled } = await refusal(dsnFile, end);
			expect(ends).toBe(1);
			expect(error.message).toBe(control.error.message);
			expect(error.message).not.toContain(SENTINEL);
			expect(Bun.inspect(error, { depth: 12 })).not.toContain(SENTINEL);
			expect(logged).not.toContain(SENTINEL);
			expect(unhandled).toEqual([]);
			// What the refusal holds is the open's error, as the control's does, not the cleanup's.
			expect(heldDriverError(error).message).toBe(heldDriverError(control.error).message);
		});
	}

	/** The client members a census records of the client the configuration holds itself. */
	const CLIENT_MEMBERS = ["options", "unsafe", "transaction", "reserve", "end"];
	const CLEANUP_REASON =
		"the cleanup after a failed open ends the client the configuration made inside Promise.try(...).catch(() => " +
		"undefined): a throw or a rejection there is dropped, shown nowhere, and the refusal stays openFailure's";
	const CONFIG_ALLOWANCES: CensusAllowance[] = [
		{ on: "the configuration's client", trap: "get", key: "end", route: "dropped", reason: CLEANUP_REASON },
		{ on: "the configuration's client.end", trap: "apply", key: "", route: "dropped", reason: CLEANUP_REASON },
	];

	/**
	 * The census of a failed open (see `clientCensus`): every read and call of the client the configuration made,
	 * by the store, which the open hands a recording client of it, and by the configuration itself, whose reads of
	 * the client it holds are recorded as `the configuration's client` from the moment it hands the client on. A
	 * store read the store's boundary did not hold would be held here by `openFailure`, which holds what the open
	 * threw; the store's own census, in sql-session-driver-text.test.ts, has no `openFailure` and names it.
	 *
	 * What this row shows of the cleanup is where its `end()` sits: inside the boundary, recorded, and the only
	 * member let go. That a throw or a rejection there is caught, shown nowhere and leaves the refusal word for
	 * word is shown by the two rows above, each of which plants one error in one `end()` and reads its own
	 * `unhandledRejection` listener. A census plants an error in every member in turn, and a rejection the code
	 * under test drops lands on whichever row the runner has started by then, so this row is no evidence of a
	 * catch either way.
	 */
	it("the census of a failed open: every read is held, and the cleanup's end() is the only member let go", async () => {
		const dsnFile = await writeDsnFile("sqlite://:memory:");
		const create = SqlSessionStorage.create.bind(SqlSessionStorage);
		const census = await clientCensus({
			planted: () => new Error(ECHO),
			sentinel: SENTINEL,
			async run({ recorder, step }) {
				const restores: Array<() => void> = [];
				const opening = vi.spyOn(SqlSessionStorage, "create").mockImplementation(options => {
					restores.push(recorder.instrument(options.client, CLIENT_MEMBERS, "the configuration's client"));
					return create({ ...options, client: recorder.client(options.client) });
				});
				try {
					await step("failed open", () =>
						resolveSessionStorage({
							settings: Settings.isolated(),
							env: {
								OMP_SESSION_STORAGE: "sql",
								OMP_SESSION_SQL_DSN_FILE: dsnFile,
								OMP_SESSION_SQL_CREATE_TABLE: "0",
							},
						}),
					);
				} finally {
					opening.mockRestore();
					for (const restore of restores) restore();
				}
			},
		});
		expect(census.baseline.shown).toBe(false);
		expect(census.baseline.outcome).toHaveLength(1);
		const allowed = census.entries.filter(entry =>
			CONFIG_ALLOWANCES.some(allowance => censusMember(allowance) === censusMember(entry)),
		);
		const routes = allowed.map(
			entry => `${censusMember(entry)}${entry.mode === "reject" ? ", rejecting" : ""}: ${entry.route}`,
		);
		expect(routes.sort()).toEqual([
			"the configuration's client get end: dropped",
			"the configuration's client.end apply, rejecting: dropped",
			"the configuration's client.end apply: dropped",
		]);
		// What the cleanup's end() does leaves the refusal the open met, word for word.
		for (const entry of allowed) expect(entry.outcome).toEqual(census.baseline.outcome);
		expect(censusMembers(census.entries)).toEqual(
			expect.arrayContaining([
				"client get options",
				"client get unsafe",
				"client.unsafe apply",
				"options get adapter",
				"options get filename",
				"the configuration's client get end",
				"the configuration's client.end apply",
			]),
		);
		expect(outsideTheBoundary(census.entries, CONFIG_ALLOWANCES)).toEqual([]);
	}, 120_000);
});

// `openOnFirstUse` (a `--no-session` run): the configuration is checked at once,
// the database is not touched until something first uses the store.
describe("resolveSessionStorage with openOnFirstUse", () => {
	// Both legs: the store is a `SqlSessionStorage` on the thread that opens it and a `RemoteSessionStorage` on the
	// session storage thread, and the first use refuses with the same words either way.
	it.each([false, true])(
		"resolves an unreachable database without touching it, and the first use refuses as a start-up would (storage thread: %s)",
		async thread => {
			const dsnFile = await writeDsnFile("postgres://user:hunter2@127.0.0.1:1/sessions");
			const storage = await resolveSessionStorage({
				settings: Settings.isolated(),
				env: {
					OMP_SESSION_STORAGE: "sql",
					OMP_SESSION_SQL_DSN_FILE: dsnFile,
					OMP_SESSION_STORAGE_THREAD: thread ? "1" : "0",
				},
				openOnFirstUse: true,
			});
			try {
				expect(storage).toBeInstanceOf(thread ? RemoteSessionStorage : SqlSessionStorage);

				const error = await rejection(storage.refresh?.() ?? Promise.resolve());
				const opening = `OMP_SESSION_SQL_DSN_FILE names ${dsnFile}, but the session database could not be opened`;
				expect(error.message).toStartWith(`${opening} (`);
				expect(error.message.slice(opening.length)).toMatch(/^ \(ERR_POSTGRES_CONNECTION_[A-Z_]+\)$/);
				expect(error.message).not.toContain("hunter2");
				// The driver's own sentence is printed on neither leg: it is held under the refusal, where no printer
				// of a cause chain reads it, and a reader asks for it by name (`driverError`). On the storage thread
				// the refusal crosses as its class, the words this repository wrote and the driver's codes, with the
				// client's error, its class kept, held under it again as it was held there.
				const held = heldDriverError(error);
				expect(held.message.length).toBeGreaterThan(0);
				expect(held).toBeInstanceOf(SQL.PostgresError);
				expect(Bun.inspect(error)).not.toContain(held.message);
			} finally {
				// The storage thread's exit is not this row's subject: the next row must not meet a host left running.
				await storageThreadHost()
					?.shutdown()
					.catch(() => undefined);
			}
		},
	);

	it("tries the database again at the next use after a failed open: the first use fails behind another connection's write lock, the next opens it", async () => {
		const dir = makeTempDir("@pi-session-storage-first-use-retry-");
		const databasePath = path.join(dir, "sessions.db");
		const dsnFile = await writeDsnFile(`sqlite://${databasePath}\n`);
		const storage = await resolveSessionStorage({
			settings: Settings.isolated(),
			env: { OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: dsnFile },
			openOnFirstUse: true,
		});
		// An exclusive transaction keeps the open from taking the write lock that making the tables needs.
		const holder = new Database(databasePath, { create: true });
		holder.run("BEGIN EXCLUSIVE");
		let released = false;
		try {
			const first = await rejection(storage.writeText("/sessions/p/a.jsonl", "first\n"));
			expect(first.message).toStartWith(
				`OMP_SESSION_SQL_DSN_FILE names ${dsnFile}, but the session database could not be opened (SQLITE_`,
			);
			holder.run("ROLLBACK");
			released = true;
			// The failed open made no table (read once the lock is gone: a reader waits behind an exclusive one).
			expect(sqliteTables(databasePath)).toEqual([]);

			// The failed open is not kept: this use opens the database, and its write lands.
			await storage.writeText("/sessions/p/a.jsonl", "second\n");
			await storage.drain();
			expect(sqliteTables(databasePath)).toContain("omp_session_files");
			expect(await storage.readText("/sessions/p/a.jsonl")).toBe("second\n");
		} finally {
			if (!released) holder.run("ROLLBACK");
			holder.close();
		}
	}, 30_000);

	it("still refuses every configuration fault at once", async () => {
		const missing = path.join(makeTempDir("@pi-session-storage-missing-"), "does-not-exist");
		const blank = await writeDsnFile("  \n");
		const unparsable = await writeDsnFile("host=127.0.0.1 password=hunter2");
		const cases: Array<[NodeJS.ProcessEnv, string]> = [
			[
				{ OMP_SESSION_STORAGE: "launch-probe" },
				'OMP_SESSION_STORAGE is "launch-probe"; expected "file", "sql", or environment-only "module"',
			],
			[{ OMP_SESSION_STORAGE: "sql" }, "session storage is sql but no connection-string file is named"],
			[
				{ OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: missing },
				`names ${missing}, which could not be read`,
			],
			[{ OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: blank }, `names ${blank}, which is empty`],
			[
				{ OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: unparsable },
				"but its contents are not a connection URL the database driver accepts",
			],
		];
		for (const [env, expected] of cases) {
			const error = await rejection(
				resolveSessionStorage({ settings: Settings.isolated(), env, openOnFirstUse: true }),
			);
			expect(error.message).toContain(expected);
		}
	});

	it("opens the database at its first use, the load of the directory it writes in, and keeps what is written", async () => {
		const dir = makeTempDir("@pi-session-storage-first-use-");
		const databasePath = path.join(dir, "sessions.db");
		const dsnFile = await writeDsnFile(`sqlite://${databasePath}\n`);
		const storage = await resolveSessionStorage({
			settings: Settings.isolated(),
			env: { OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: dsnFile },
			openOnFirstUse: true,
		});
		// Nothing ran on the database yet: no table is made. (Bun's SQLite client
		// may create the empty file when the client is made; that runs no statement.)
		expect(sqliteTables(databasePath)).toEqual([]);

		// A synchronous call before any load refuses the path: the store answers only for what it loaded.
		expect(() => storage.writeTextSync("/sessions/p/a.jsonl", "x\n")).toThrow(SessionIndexScopeError);
		expect(sqliteTables(databasePath)).toEqual([]);
		// The load of the directory is the first use; it opens the store, and the write after it lands.
		await storage.load?.({ dirs: ["/sessions/p"] });
		storage.writeTextSync("/sessions/p/a.jsonl", '{"type":"session","id":"a"}\n');
		await storage.drain();
		expect(await storage.readText("/sessions/p/a.jsonl")).toBe('{"type":"session","id":"a"}\n');

		// Another client sees the row, so it is in the database and not only in this process's view.
		const otherClient = new SQL(`sqlite://${databasePath}`);
		try {
			const other = await SqlSessionStorage.create({ client: otherClient });
			expect(await other.exists("/sessions/p/a.jsonl")).toBe(true);
		} finally {
			await otherClient.end();
		}
	});
});

const MYSQL57_URL = process.env.OMP_TEST_SQL_MYSQL57_URL;
/** {@link startUseAndClaim}'s outcome on a store that opens and serves a session. */
const USED_AND_CLAIMED = { start: "opened", write: "ok", claim: "held", read: "same" };
/** The tables a MySQL store that claims needs, in the order its grants refusal names them. */
const GRANTED_TABLES = [
	"omp_session_files",
	"omp_session_files_parts",
	"omp_session_files_blobs",
	"omp_session_files_refs",
	"omp_session_leases",
	"omp_session_files_ids",
];

/**
 * The CLI's start-up on `url` (through a DSN file), then a write, a claim and a read of one session through it: each
 * step's outcome, or the start-up's refusal alone.
 */
async function startUseAndClaim(url: string): Promise<Record<string, string>> {
	const id = "01a1f000-0000-7000-8000-00000000ee07";
	const file = `/sessions/p/2026-12-28T00-00-00-000Z_${id}.jsonl`;
	const header = { type: "session", version: 3, id, timestamp: "2026-12-28T00:00:00.000Z", cwd: "/p" };
	const transcript = `${JSON.stringify(header)}\n`;
	const dsnFile = await writeDsnFile(`${url}\n`);
	let storage: SessionStorage;
	try {
		storage = await resolveSessionStorage({
			settings: Settings.isolated(),
			env: { OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: dsnFile },
		});
	} catch (err) {
		return { start: toError(err).message };
	}
	const outcome: Record<string, string> = { start: "opened" };
	try {
		await storage.writeText(file, transcript);
		if (storage instanceof SqlSessionStorage) await storage.drain();
		outcome.write = "ok";
		const release = await storage.acquireSessionClaim?.(id, file);
		outcome.claim = typeof release === "function" ? "held" : String(release);
		if (typeof release === "function") release();
		outcome.read = (await storage.readText(file)) === transcript ? "same" : "different";
	} catch (err) {
		outcome.failed = toError(err).message;
	} finally {
		if (storage instanceof SqlSessionStorage) {
			await storage.releaseHeldClaims?.();
			await storage.drain().catch(() => undefined);
		}
	}
	return outcome;
}

// On MySQL and MariaDB, information_schema lists a table and its columns to a login with any one right on it, and
// hides one it has none on, so the look at which tables are there cannot tell a login that may only insert into a
// table from one that may use it. Start-up proves each row grant the store uses (SELECT, INSERT, UPDATE, DELETE) on
// each table it needs, by a statement that changes, locks and returns no row, before anything reads their columns,
// and refuses once, naming each table with every grant it lacks: granting what the refusal names is the one remedy.
describe("a MySQL start-up proves each row grant on each of the store's tables, and names every one it lacks", () => {
	it.skipIf(!MYSQL_URL)(
		"MySQL, an insert-only login on tables another login made: error 1142, each table with the grants it lacks, with createTable on and off; following it opens, writes, claims and reads",
		async () => {
			await using login = await mysqlLogin();
			await ownerMadeTables(login);
			await login.admin.unsafe(`GRANT INSERT ON ${login.database}.* TO ${login.account}`);
			// The control on the case: the login's information_schema lists the session table and its columns, so the
			// look finds every table, and the server refuses the login a read of it.
			const columns = await rowsSeen(
				login.url,
				"SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND " +
					"TABLE_NAME = 'omp_session_files'",
			);
			const read = await answer(login.url, "SELECT 1 FROM omp_session_files WHERE false");
			const on = await refusedStartUp(login.url);
			const off = await refusedStartUp(login.url, { OMP_SESSION_SQL_CREATE_TABLE: "0" });
			const text = clientText(on.error);
			// The remedy it names, and nothing more.
			for (const table of GRANTED_TABLES) {
				await login.admin.unsafe(`GRANT SELECT, UPDATE, DELETE ON ${login.database}.${table} TO ${login.account}`);
			}
			const refusal = (dsnFile: string): string =>
				`${opening(dsnFile)} (ERR_MYSQL_SERVER_ERROR 42000 1142): ${LACKS_GRANTS}SELECT, UPDATE and DELETE on ` +
				"tables omp_session_files, omp_session_files_parts, omp_session_files_blobs, omp_session_files_refs, " +
				"omp_session_leases and omp_session_files_ids.";
			expect({
				columns,
				read,
				createTableOn: on.error.message,
				createTableOff: off.error.message,
				names: text.includes(login.user),
				...shows(on.error, text),
				remedied: await startUseAndClaim(login.url),
			}).toEqual({
				columns: 7,
				read: 1142,
				createTableOn: refusal(on.dsnFile),
				createTableOff: refusal(off.dsnFile),
				names: true,
				inMessage: false,
				printed: false,
				remedied: USED_AND_CLAIMED,
			});
		},
		90_000,
	);

	it.skipIf(!MYSQL_URL)(
		"MySQL, a login with CREATE on an empty database and no row grant: start-up makes every table, then error 1142, each table with the grants it lacks, not the ALTER of a column it could not see; following it opens, writes, claims and reads",
		async () => {
			await using login = await mysqlLogin();
			await login.admin.unsafe(`GRANT CREATE ON ${login.database}.* TO ${login.account}`);
			const { dsnFile, error } = await refusedStartUp(login.url);
			const text = clientText(error);
			// The control on the case: the start-up made every table (the kept table, made last, aside), and the
			// login's information_schema lists none of their columns, which a look at them would read as missing.
			const tables = (await login.admin.unsafe(
				"SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?",
				[login.database],
			)) as Array<{ name: string }>;
			const made = tables.map(row => row.name).sort();
			const columns = await rowsSeen(
				login.url,
				"SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()",
			);
			for (const table of GRANTED_TABLES) {
				await login.admin.unsafe(
					`GRANT SELECT, INSERT, UPDATE, DELETE ON ${login.database}.${table} TO ${login.account}`,
				);
			}
			expect({
				made,
				columns,
				message: error.message,
				names: text.includes(login.user),
				...shows(error, text),
				remedied: await startUseAndClaim(login.url),
			}).toEqual({
				made: [...RACED_TABLES].sort(),
				columns: 0,
				message:
					`${opening(dsnFile)} (ERR_MYSQL_SERVER_ERROR 42000 1142): ${LACKS_GRANTS}SELECT, INSERT, UPDATE and ` +
					"DELETE on tables omp_session_files, omp_session_files_parts, omp_session_files_blobs, " +
					"omp_session_files_refs, omp_session_leases and omp_session_files_ids.",
				names: true,
				inMessage: false,
				printed: false,
				remedied: USED_AND_CLAIMED,
			});
		},
		90_000,
	);

	// The server answers a login's read of a table it holds no right on with 1142 whether or not the table is there,
	// and a grant of the row privileges alone on a missing table fails (1146), so the refusal says what to do then.
	it.skipIf(!MYSQL_URL)(
		"MySQL, a login with row rights on every table but the lease table, which is missing: error 1142, that table, the grants, and what to do if the table is missing; following it opens, writes, claims and reads",
		async () => {
			await using login = await mysqlLogin();
			await ownerMadeTables(login);
			const lease = "omp_session_leases";
			await grantRowsBut(login, lease);
			await login.admin.unsafe(`DROP TABLE ${login.database}.${lease}`);
			// The control on the case: the login's read of the missing table is refused as one of a table it may not read.
			const read = await answer(login.url, `SELECT 1 FROM ${lease} WHERE false`);
			const on = await refusedStartUp(login.url);
			const off = await refusedStartUp(login.url, { OMP_SESSION_SQL_CREATE_TABLE: "0" });
			const grant = (privileges: string): Promise<unknown> =>
				login.admin.unsafe(`GRANT ${privileges} ON ${login.database}.${lease} TO ${login.account}`).then(
					() => "ran",
					(err: unknown) => (err instanceof Error && "errno" in err ? err.errno : toError(err).message),
				);
			// The grant the refusal names first is refused for want of the table; with CREATE it is taken.
			const rowGrants = await grant("SELECT, INSERT, UPDATE, DELETE");
			const withCreate = await grant("CREATE, SELECT, INSERT, UPDATE, DELETE");
			// Now the login may look: with createTable off the table is missing, and with it on the store makes it.
			const offGranted = await refusedStartUp(login.url, { OMP_SESSION_SQL_CREATE_TABLE: "0" });
			const missing = `createTable is false, but the database has no table ${lease}.`;
			const refusal = (dsnFile: string): string =>
				`${opening(dsnFile)} (ERR_MYSQL_SERVER_ERROR 42000 1142): ${LACKS_GRANTS}SELECT, INSERT, UPDATE and ` +
				`DELETE on table ${lease}.${UNSEEN_LEASE}`;
			expect({
				read,
				createTableOn: on.error.message,
				createTableOff: off.error.message,
				rowGrants,
				withCreate,
				// A refusal that does not match shows whole.
				offGranted: offGranted.error.message.includes(missing) ? missing : offGranted.error.message,
				remedied: await startUseAndClaim(login.url),
			}).toEqual({
				read: 1142,
				createTableOn: refusal(on.dsnFile),
				createTableOff: refusal(off.dsnFile),
				rowGrants: 1146,
				withCreate: "ran",
				offGranted: missing,
				remedied: USED_AND_CLAIMED,
			});
		},
		90_000,
	);

	// MySQL 5.7 opens a store that does not claim (it bounds no lock wait, so a claiming store refuses to start
	// there): the probes are statements 5.7 takes, and it answers them as MySQL 8.4 and MariaDB 11.8 do.
	it.skipIf(!MYSQL57_URL)(
		"MySQL 5.7, an insert-only login and a store that does not claim: each table but the lease table with the grants it lacks; following it opens, writes and reads",
		async () => {
			await using login = await mysqlLogin(MYSQL57_URL ?? "");
			const owner = new SQL(urlWith(MYSQL57_URL ?? "", { database: login.database }));
			try {
				await (await SqlSessionStorage.create({ client: owner, claims: false })).drain();
			} finally {
				await owner.end();
			}
			await login.admin.unsafe(`GRANT INSERT ON ${login.database}.* TO ${login.account}`);
			const clients: SQL[] = [];
			// A store on a client of the login's own, or the start-up's refusal.
			const open = (): Promise<SqlSessionStorage | string> => {
				const client = new SQL(login.url);
				clients.push(client);
				return SqlSessionStorage.create({ client, claims: false }).catch((err: unknown) => toError(err).message);
			};
			try {
				const refused = await open();
				const named = GRANTED_TABLES.filter(table => table !== "omp_session_leases");
				for (const table of named) {
					await login.admin.unsafe(
						`GRANT SELECT, UPDATE, DELETE ON ${login.database}.${table} TO ${login.account}`,
					);
				}
				const file = "/sessions/p/granted-57.jsonl";
				const line = "a line written once the 5.7 login was granted\n";
				const remedied = await open();
				let read: string | undefined;
				if (typeof remedied !== "string") {
					await remedied.writeText(file, line);
					read = await remedied.readText(file);
					await remedied.drain();
				}
				expect({
					refused: typeof refused === "string" ? refused : "opened",
					remedied: typeof remedied === "string" ? remedied : "opened",
					read,
				}).toEqual({
					refused:
						`${LACKS_GRANTS}SELECT, UPDATE and DELETE on tables omp_session_files, omp_session_files_parts, ` +
						"omp_session_files_blobs, omp_session_files_refs and omp_session_files_ids.",
					remedied: "opened",
					read: line,
				});
			} finally {
				for (const client of clients) await client.end();
			}
		},
		90_000,
	);
});
