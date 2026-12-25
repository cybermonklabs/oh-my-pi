/**
 * `resolveSessionStorage` — the `session.storage` / `session.sql.dsnFile`
 * contract (`OMP_SESSION_STORAGE` / `OMP_SESSION_SQL_DSN_FILE` win over the
 * settings), and the process-wide default it is installed into: once a SQL
 * storage is the default, `SessionManager.create` / `open` / `list` called
 * without a storage argument read and write the same table.
 */

import { SQL } from "bun";
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type { Usage } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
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
import { copyTranscriptTree } from "@oh-my-pi/pi-coding-agent/session/session-transcript-tree";
import { localBlob, SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getBlobsDir, getConfigRootDir, postmortem, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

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

function assistantTexts(entries: readonly SessionEntry[]): string[] {
	return entries.flatMap(entry =>
		entry.type === "message" && entry.message.role === "assistant"
			? entry.message.content.flatMap(part => (part.type === "text" ? [part.text] : []))
			: [],
	);
}

function sayText(manager: SessionManager, text: string): void {
	manager.appendMessage({
		role: "assistant",
		provider: "anthropic",
		model: "test",
		content: [{ type: "text", text }],
		usage: fakeUsage(1, 1),
		api: "anthropic-messages",
		stopReason: "stop",
		timestamp: Date.now(),
	});
}

/** `manager`, with each persistence failure and each move to a sibling it reports recorded in `failures`. */
function watchPersistence(manager: SessionManager, failures: string[]): SessionManager {
	manager.onPersistenceError(error => failures.push(`failed: ${error.message}`));
	manager.onPersistenceNotice(notice => failures.push(`moved (${notice.reason}) to ${notice.to}`));
	return manager;
}

/**
 * Load, from `dir`, a storage module that passes every argument of the required methods on to the host's file
 * storage and offers no identifySync. The file storage behind it checks and reports file identity, but the session
 * manager reads every file as a store that names no files would: what it expects after a read holds the empty
 * identity, which no file has. With `dropReports` the module drops the report callbacks from each call's options on
 * the way, as a wrapper that passes on the preconditions but not the reports would.
 */
async function loadPassThroughProvider(dir: string, dropReports = false): Promise<SessionStorage> {
	const modulePath = path.join(dir, dropReports ? "pass-through-reportless.mjs" : "pass-through.mjs");
	await Bun.write(
		modulePath,
		`
		const dropReports = ${dropReports};
		const reports = new Set(["onPublished", "onAppended", "onMoved", "onDeleted"]);
		const passed = value =>
			dropReports && value !== null && typeof value === "object" && !Array.isArray(value)
				? Object.fromEntries(Object.entries(value).filter(([key]) => !reports.has(key)))
				: value;
		export default host => {
			const files = new host.FileSessionStorage();
			const store = {};
			for (const method of ["ensureDirSync", "existsSync", "statSync", "listFilesSync", "listDirsSync", "exists",
				"readText", "readTextSlices", "writeText", "writeTextSync", "writeTextAtomic", "openWriter",
				"updateSessionTitle", "rename", "unlink", "deleteSessionWithArtifacts", "drain"]) {
				store[method] = (...args) => files[method](...args.map(passed));
			}
			return store;
		};
	`,
	);
	const storage = await resolveSessionStorage({
		settings: Settings.isolated(),
		env: { OMP_SESSION_STORAGE: "module", OMP_SESSION_STORAGE_MODULE: modulePath },
	});
	expect(storage.identifySync).toBeUndefined();
	return storage;
}

/**
 * Run one session through `storage` under `dir` (create, two appends, a title, a whole rewrite, an append, close;
 * reopen, an append, a whole rewrite, an append, close; open again), and expect it to keep every entry once, in one
 * file at its own path, with no persistence failure and no move to a sibling.
 */
async function expectSessionKeptWhole(storage: SessionStorage, dir: string): Promise<void> {
	const sessionDir = path.join(dir, "sessions");
	const failures: string[] = [];

	const created = watchPersistence(SessionManager.create(dir, sessionDir, storage), failures);
	sayText(created, "one");
	sayText(created, "two");
	await created.flush();
	expect(await created.setSessionName("provider session", "user")).toBe(true);
	await created.rewriteEntries();
	sayText(created, "three");
	await created.flush();
	const file = created.getSessionFile();
	if (!file) throw new Error("expected a persisted session path");
	await created.close();

	const reopened = watchPersistence(await SessionManager.open(file, sessionDir, storage), failures);
	expect(assistantTexts(reopened.getEntries())).toEqual(["one", "two", "three"]);
	sayText(reopened, "four");
	await reopened.flush();
	await reopened.rewriteEntries();
	sayText(reopened, "five");
	await reopened.flush();
	expect(reopened.getSessionFile()).toBe(file);
	await reopened.close();
	expect(failures).toEqual([]);

	const resumed = await SessionManager.open(file, sessionDir, storage);
	expect(resumed.getSessionName()).toBe("provider session");
	expect(assistantTexts(resumed.getEntries())).toEqual(["one", "two", "three", "four", "five"]);
	const resumedIds = resumed.getEntries().map(entry => entry.id);
	await resumed.close();
	// One file holds the session, each of its lines whole, each entry once.
	expect(fs.readdirSync(sessionDir).filter(name => name.endsWith(".jsonl"))).toEqual([path.basename(file)]);
	const records: unknown[] = fs
		.readFileSync(file, "utf8")
		.split("\n")
		.filter(line => line !== "")
		.map(line => JSON.parse(line));
	const ids = records.flatMap(record =>
		record !== null && typeof record === "object" && "id" in record && typeof record.id === "string"
			? [record.id]
			: [],
	);
	expect(new Set(ids).size).toBe(ids.length);
	expect(ids).toEqual(expect.arrayContaining(resumedIds));
}

/**
 * Make a titled transcript under `dir` through `storage`, copy its directory with {@link copyTranscriptTree}, and
 * expect the copy to hold the transcript's bytes, its title slot included.
 */
async function expectTranscriptCopied(storage: SessionStorage, dir: string): Promise<void> {
	const fromDir = path.join(dir, "from");
	const toDir = path.join(dir, "to");
	const child = SessionManager.create(dir, fromDir, storage);
	sayText(child, "child one");
	sayText(child, "child two");
	await child.flush();
	expect(await child.setSessionName("child transcript", "user")).toBe(true);
	const from = child.getSessionFile();
	if (!from) throw new Error("expected a persisted transcript path");
	await child.close();
	const to = path.join(toDir, path.basename(from));
	expect(await copyTranscriptTree(storage, fromDir, toDir)).toEqual([{ from, to }]);
	expect(fs.readFileSync(to, "utf8")).toBe(fs.readFileSync(from, "utf8"));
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

const servers: Array<{ stop(closeActiveConnections?: boolean): void }> = [];

/** A connection URL for a fake server, with a password that no refusal may echo. */
function fakeServerUrl(scheme: string, port: number, query = ""): string {
	const url = new URL(`${scheme}://127.0.0.1:${port}/sessions${query}`);
	url.username = "app";
	url.password = "hunter2";
	return url.href;
}

/**
 * A PostgreSQL server that answers each connection's startup message with one
 * FATAL `ErrorResponse` carrying `sqlState`, as a server that is starting up,
 * has no connection slot left, or refuses a password answers, and closes it.
 * Returns a connection URL for it.
 */
function refusingPostgres(sqlState: string, message: string): string {
	const fields = new TextEncoder().encode(`SFATAL\0VFATAL\0C${sqlState}\0M${message}\0\0`);
	const response = new Uint8Array(5 + fields.length);
	response[0] = 0x45; // 'E': ErrorResponse, then a length that counts itself
	new DataView(response.buffer).setInt32(1, 4 + fields.length);
	response.set(fields, 5);
	const server = Bun.listen({
		hostname: "127.0.0.1",
		port: 0,
		socket: {
			data(socket) {
				socket.write(response);
				socket.end();
			},
		},
	});
	servers.push(server);
	return fakeServerUrl("postgres", server.port, "?sslmode=disable");
}

/** One MySQL protocol packet: a three-byte little-endian payload length, the sequence id, the payload. */
function mysqlPacket(sequence: number, payload: Uint8Array): Uint8Array {
	const packet = new Uint8Array(4 + payload.length);
	packet.set([payload.length & 0xff, (payload.length >>> 8) & 0xff, (payload.length >>> 16) & 0xff, sequence]);
	packet.set(payload, 4);
	return packet;
}

/**
 * A MySQL server that sends its handshake and answers the client's reply with
 * one `ERR` packet carrying `errno` and `sqlState`, as a server that refuses a
 * login or has no connection left answers, and closes the connection. Returns
 * a connection URL for it.
 */
function refusingMysql(errno: number, sqlState: string, message: string): string {
	const text = new TextEncoder();
	// CLIENT_PROTOCOL_41 (which puts the SQLSTATE in an ERR packet), SECURE_CONNECTION and PLUGIN_AUTH among them.
	const capabilities = 0x81bff7ff;
	const handshake = Uint8Array.from([
		10, // protocol version
		...text.encode("8.0.36\0"),
		// connection id
		1,
		0,
		0,
		0,
		...text.encode("abcdefgh\0"), // auth data, first 8 bytes, and a filler
		// capabilities, low half
		capabilities & 0xff,
		(capabilities >>> 8) & 0xff,
		0x21, // character set
		// status
		2,
		0,
		// capabilities, high half
		(capabilities >>> 16) & 0xff,
		capabilities >>> 24,
		21, // auth data length
		...new Uint8Array(10),
		...text.encode("ijklmnopqrst\0"), // auth data, the rest
		...text.encode("mysql_native_password\0"),
	]);
	const refusal = Uint8Array.from([0xff, errno & 0xff, errno >>> 8, ...text.encode(`#${sqlState}${message}`)]);
	const server = Bun.listen({
		hostname: "127.0.0.1",
		port: 0,
		socket: {
			open(socket) {
				socket.write(mysqlPacket(0, handshake));
			},
			data(socket) {
				socket.write(mysqlPacket(2, refusal));
				socket.end();
			},
		},
	});
	servers.push(server);
	return fakeServerUrl("mysql", server.port);
}

afterEach(async () => {
	setDefaultSessionStorage(new FileSessionStorage());
	for (const server of servers.splice(0)) server.stop(true);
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

	for (const [property, other] of [
		["lockWaitWindowMs", "lockWaitSettleMs: 2000"],
		["lockWaitSettleMs", "lockWaitWindowMs: 30000"],
	] as const) {
		for (const [label, value] of [
			["a string", '"30000"'],
			["zero", "0"],
			["NaN", "NaN"],
			["Infinity", "Infinity"],
			["negative", "-1"],
		] as const) {
			it(`refuses a storage whose ${property} is ${label}`, async () => {
				const modulePath = path.join(makeTempDir("@pi-storage-provider-"), "bad-lock-wait.mjs");
				await Bun.write(
					modulePath,
					`export default ({ MemorySessionStorage }) => Object.assign(new MemorySessionStorage(), { ${property}: ${value}, ${other} });\n`,
				);
				const error = await rejection(
					resolveSessionStorage({
						settings: Settings.isolated(),
						env: { OMP_SESSION_STORAGE: "module", OMP_SESSION_STORAGE_MODULE: modulePath },
					}),
				);
				expect(error.message).toContain("OMP_SESSION_STORAGE_MODULE");
			});
		}
	}

	for (const [only, value] of [
		["lockWaitWindowMs", 30000],
		["lockWaitSettleMs", 2000],
	] as const) {
		it(`refuses a storage that sets ${only} without the other of the pair`, async () => {
			const modulePath = path.join(makeTempDir("@pi-storage-provider-"), "half-lock-wait.mjs");
			await Bun.write(
				modulePath,
				`export default ({ MemorySessionStorage }) => Object.assign(new MemorySessionStorage(), { ${only}: ${value} });\n`,
			);
			const error = await rejection(
				resolveSessionStorage({
					settings: Settings.isolated(),
					env: { OMP_SESSION_STORAGE: "module", OMP_SESSION_STORAGE_MODULE: modulePath },
				}),
			);
			expect(error.message).toContain("OMP_SESSION_STORAGE_MODULE");
		});
	}

	it("a provider that takes only the required methods' plain options keeps every entry through appends, a title, a whole rewrite, close and reopen", async () => {
		const dir = makeTempDir("@pi-storage-provider-plain-");
		const modulePath = path.join(dir, "plain.mjs");
		// The provider passes on only the options a store must honour (an expected size, a commit guard, the writer's
		// flags and error callback) and offers none of the optional methods, so no write reports the file it left and
		// the store names no files: every file the session manager expects comes from its own count of what it wrote.
		await Bun.write(
			modulePath,
			`
			export default host => {
				const files = new host.FileSessionStorage();
				const store = {};
				for (const method of ["ensureDirSync", "existsSync", "statSync", "listFilesSync", "listDirsSync", "exists",
					"readText", "readTextSlices", "writeText", "unlink", "drain"]) {
					store[method] = (...args) => files[method](...args);
				}
				store.writeTextSync = (file, content, options) =>
					files.writeTextSync(file, content, options && { expectedSize: options.expectedSize });
				store.writeTextAtomic = (file, content, options) =>
					files.writeTextAtomic(file, content, options && {
						expectedSize: options.expectedSize,
						commitGuard: options.commitGuard,
					});
				store.openWriter = (file, options) =>
					files.openWriter(file, options && { flags: options.flags, onError: options.onError });
				store.updateSessionTitle = (file, update) => files.updateSessionTitle(file, update);
				store.rename = (from, to) => files.rename(from, to);
				store.deleteSessionWithArtifacts = file => files.deleteSessionWithArtifacts(file);
				return store;
			};
		`,
		);
		const storage = await resolveSessionStorage({
			settings: Settings.isolated(),
			env: { OMP_SESSION_STORAGE: "module", OMP_SESSION_STORAGE_MODULE: modulePath },
		});
		expect(storage.identifySync).toBeUndefined();
		await expectSessionKeptWhole(storage, dir);
	});

	it("a provider that passes every argument on to the host's file storage, without its identifySync, keeps every entry in one file through a reopen", async () => {
		const dir = makeTempDir("@pi-storage-provider-pass-through-");
		await expectSessionKeptWhole(await loadPassThroughProvider(dir), dir);
	});

	it("a provider that passes on every argument but the reports, without identifySync, keeps every entry in one file through a reopen", async () => {
		const dir = makeTempDir("@pi-storage-provider-reportless-");
		await expectSessionKeptWhole(await loadPassThroughProvider(dir, true), dir);
	});

	it("appends through a provider that passes every argument on to the host's file storage, without its identifySync, reach a reopened session's file as appends, never as whole rewrites", async () => {
		const dir = makeTempDir("@pi-storage-provider-appends-");
		const storage = await loadPassThroughProvider(dir);
		const sessionDir = path.join(dir, "sessions");
		const failures: string[] = [];
		const created = watchPersistence(SessionManager.create(dir, sessionDir, storage), failures);
		sayText(created, "one");
		await created.flush();
		const file = created.getSessionFile();
		if (!file) throw new Error("expected a persisted session path");
		await created.close();

		// An append the writer refuses is written again as the whole file, which keeps the entries: only the count of
		// whole writes shows that the writer was sent a precondition the file it read cannot meet.
		let wholeWrites = 0;
		const writeTextSync = storage.writeTextSync.bind(storage);
		storage.writeTextSync = (target, content, options) => {
			wholeWrites++;
			writeTextSync(target, content, options);
		};
		const writeTextAtomic = storage.writeTextAtomic.bind(storage);
		storage.writeTextAtomic = (target, content, options) => {
			wholeWrites++;
			return writeTextAtomic(target, content, options);
		};
		const reopened = watchPersistence(await SessionManager.open(file, sessionDir, storage), failures);
		for (const text of ["two", "three", "four"]) {
			sayText(reopened, text);
			await reopened.flush();
		}
		expect(wholeWrites).toBe(0);
		await reopened.close();
		expect(failures).toEqual([]);
		const resumed = await SessionManager.open(file, sessionDir, storage);
		expect(assistantTexts(resumed.getEntries())).toEqual(["one", "two", "three", "four"]);
		await resumed.close();
	});

	it("a provider that passes every argument on to the host's file storage, without its identifySync, keeps the session through a move to another directory", async () => {
		const dir = makeTempDir("@pi-storage-provider-move-");
		const storage = await loadPassThroughProvider(dir);
		const sessionDir = path.join(dir, "sessions");
		const movedDir = path.join(dir, "moved");
		const movedCwd = path.join(dir, "elsewhere");
		fs.mkdirSync(movedCwd);
		const failures: string[] = [];
		const created = watchPersistence(SessionManager.create(dir, sessionDir, storage), failures);
		sayText(created, "one");
		await created.flush();
		const file = created.getSessionFile();
		if (!file) throw new Error("expected a persisted session path");
		await created.close();

		// Reopened and appended to, the manager expects the file it read and grew, known by its size alone.
		const reopened = watchPersistence(await SessionManager.open(file, sessionDir, storage), failures);
		sayText(reopened, "two");
		await reopened.flush();
		await reopened.moveTo(movedCwd, movedDir);
		const moved = path.join(movedDir, path.basename(file));
		expect(reopened.getSessionFile()).toBe(moved);
		sayText(reopened, "three");
		await reopened.flush();
		await reopened.close();
		expect(failures).toEqual([]);

		expect(fs.existsSync(file)).toBe(false);
		expect(fs.readdirSync(movedDir).filter(name => name.endsWith(".jsonl"))).toEqual([path.basename(file)]);
		const resumed = await SessionManager.open(moved, movedDir, storage);
		expect(resumed.getCwd()).toBe(movedCwd);
		expect(assistantTexts(resumed.getEntries())).toEqual(["one", "two", "three"]);
		await resumed.close();
	});

	it("a transcript copy through a provider that passes every argument on to the host's file storage, without its identifySync, carries the transcript and its title whole", async () => {
		const dir = makeTempDir("@pi-storage-provider-copy-");
		await expectTranscriptCopied(await loadPassThroughProvider(dir), dir);
	});

	it("a transcript copy through a provider that passes on every argument but the reports, without identifySync, carries the transcript whole", async () => {
		const dir = makeTempDir("@pi-storage-provider-copy-reportless-");
		await expectTranscriptCopied(await loadPassThroughProvider(dir, true), dir);
	});

	it("a transcript copy through a provider without identifySync whose writer fails at its close leaves no partial copy", async () => {
		const dir = makeTempDir("@pi-storage-provider-copy-fails-");
		const storage = await loadPassThroughProvider(dir);
		const fromDir = path.join(dir, "from");
		const toDir = path.join(dir, "to");
		const child = SessionManager.create(dir, fromDir, storage);
		sayText(child, "child one");
		await child.flush();
		const from = child.getSessionFile();
		if (!from) throw new Error("expected a persisted transcript path");
		await child.close();
		// The copy's writer closes after its appends landed, so the partial copy at the destination holds bytes.
		const openWriter = storage.openWriter.bind(storage);
		storage.openWriter = (file, options) => {
			const writer = openWriter(file, options);
			if (path.dirname(file) !== toDir) return writer;
			const close = writer.close.bind(writer);
			writer.close = async () => {
				await close();
				throw new Error("the store refused the close");
			};
			return writer;
		};
		await expect(copyTranscriptTree(storage, fromDir, toDir)).rejects.toThrow("the store refused the close");
		expect(fs.existsSync(path.join(toDir, path.basename(from)))).toBe(false);
		expect(fs.readFileSync(from, "utf8")).toContain("child one");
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

	it("refuses an unreachable database with the driver's error, naming the path but never the connection string", async () => {
		const dsnFile = await writeDsnFile("postgres://user:hunter2@127.0.0.1:1/sessions");
		const error = await rejection(
			resolveSessionStorage({
				settings: Settings.isolated(),
				env: { OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: dsnFile },
			}),
		);
		expect(error.message).toStartWith(
			`OMP_SESSION_SQL_DSN_FILE names ${dsnFile}, but the session database could not be opened: `,
		);
		// The driver names the failure (`ERR_POSTGRES_CONNECTION_REFUSED` on Bun 1.4,
		// `…_CLOSED` on 1.3); the contract is that its error reaches the user, not
		// which code the connect attempt happened to fail with. No server answered,
		// so the code stands alone in the parenthesis, with no SQLSTATE beside it.
		expect(error.message).toMatch(/ \(ERR_POSTGRES_CONNECTION_[A-Z_]+\)$/);
		expect(error.message).not.toContain("hunter2");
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
		// has the same code, so the SQLSTATE is what tells "starting up" from "wrong password".
		expect(error.message).toBe(
			`OMP_SESSION_SQL_DSN_FILE names ${dsnFile}, but the session database could not be opened: ${message} (ERR_POSTGRES_SERVER_ERROR ${sqlState})`,
		);
		expect(error.message).not.toContain("hunter2");
	});

	it.each([
		[1045, "28000", "Access denied for user 'app'@'localhost' (using password: YES)"],
		[1040, "08004", "Too many connections"],
	])(
		"names the SQLSTATE of a MySQL server's refusal (error %d) beside the driver's code",
		async (errno, sqlState, message) => {
			const dsnFile = await writeDsnFile(refusingMysql(errno, sqlState, message));
			const error = await rejection(
				resolveSessionStorage({
					settings: Settings.isolated(),
					env: { OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: dsnFile },
				}),
			);
			expect(error.message).toBe(
				`OMP_SESSION_SQL_DSN_FILE names ${dsnFile}, but the session database could not be opened: ${message} (ERR_MYSQL_SERVER_ERROR ${sqlState})`,
			);
			expect(error.message).not.toContain("hunter2");
		},
	);
});

// `openOnFirstUse` (a `--no-session` run): the configuration is checked at once,
// the database is not touched until something first uses the store.
describe("resolveSessionStorage with openOnFirstUse", () => {
	it("resolves an unreachable database without touching it, and the first use refuses as a start-up would", async () => {
		const dsnFile = await writeDsnFile("postgres://user:hunter2@127.0.0.1:1/sessions");
		const storage = await resolveSessionStorage({
			settings: Settings.isolated(),
			env: { OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: dsnFile },
			openOnFirstUse: true,
		});
		expect(storage).toBeInstanceOf(SqlSessionStorage);

		const error = await rejection(storage.refresh?.() ?? Promise.resolve());
		expect(error.message).toStartWith(
			`OMP_SESSION_SQL_DSN_FILE names ${dsnFile}, but the session database could not be opened: `,
		);
		expect(error.message).toMatch(/ \(ERR_POSTGRES_CONNECTION_[A-Z_]+\)$/);
		expect(error.message).not.toContain("hunter2");
	});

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
				`OMP_SESSION_SQL_DSN_FILE names ${dsnFile}, but the session database could not be opened: `,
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
