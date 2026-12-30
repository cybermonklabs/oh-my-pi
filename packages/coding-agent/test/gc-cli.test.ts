import { SQL } from "bun";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { constants as fsConstants, type Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Readable } from "node:stream";
import { gunzipSync, gzipSync } from "node:zlib";
import {
	GC_AUTO_COMPRESS_INTERVAL_MS,
	GC_AUTO_COMPRESS_LOG,
	scheduleGcAutoCompress,
} from "@oh-my-pi/pi-coding-agent/cli/gc-auto-compress";
import { type GcCommandFlags, type GcResult, runGcCommand } from "@oh-my-pi/pi-coding-agent/cli/gc-cli";
import * as gcCompress from "@oh-my-pi/pi-coding-agent/cli/gc-compress";
import { GC_BLOBS_WARNING } from "@oh-my-pi/pi-coding-agent/cli/gc-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { BlobStore, blobStagingPath } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import * as sessionContext from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	sessionStagingPath,
	tryAcquireSessionLease,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import * as fsPublication from "@oh-my-pi/pi-natives/fs-publication";
import {
	getBlobsDir,
	getCustomSessionFilesDir,
	getHistoryDbPath,
	getSessionsDir,
	getTerminalSessionsDir,
	hashPath,
	setAgentDir,
	setProjectDir,
} from "@oh-my-pi/pi-utils";
import { runCli } from "../src/cli";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";
import { DEEP_LEVELS, nestedChainJson, nestingOf } from "../../ai/test/helpers/deep-nesting";

let root: string;
let writes: string[] = [];
let stderrWrites: string[] = [];
let settingsState: SettingsTestState | undefined;
const originalExitCode = process.exitCode;

beforeEach(async () => {
	settingsState = beginSettingsTest();
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gc-"));
	writes = [];
	stderrWrites = [];
	process.exitCode = 0;
	spyOn(process.stdout, "write").mockImplementation(chunk => writes.push(String(chunk)) > 0);
	spyOn(process.stderr, "write").mockImplementation(chunk => stderrWrites.push(String(chunk)) > 0);
});

afterEach(async () => {
	process.exitCode = originalExitCode;
	// Also restores every spy, including those a test installs.
	restoreSettingsTestState(settingsState);
	settingsState = undefined;
	// gc and Settings.init open agent.db under root; Windows cannot delete an open file.
	AgentStorage.close();
	await fs.rm(root, { recursive: true, force: true });
});

const TS = "2026-01-01T00:00:00.000Z";
/** Archive every completed session idle past 30 days, keeping none by count. */
const ARCHIVE_NOW: GcCommandFlags = {
	archive: true,
	coldArchiveAfterDays: 30,
	retainNewestGlobal: 0,
	retainNewestPerCwd: 0,
	apply: true,
};
const ARCHIVE_CONFIG = { ...ARCHIVE_NOW, blobs: false, wal: false, coldArchiveAfterDays: 7, apply: undefined };
const DISABLED_CONFIG = { blobs: false, archive: false, wal: false };
const STATS_TABLES = ["messages", "user_messages", "tool_calls", "file_offsets"] as const;
const ENTRY_COLUMNS = "session_file TEXT NOT NULL, entry_id TEXT NOT NULL, timestamp INTEGER NOT NULL";
const STATS_SCHEMA: Record<string, string> = {
	messages: `(${ENTRY_COLUMNS}, UNIQUE(session_file, entry_id))`,
	user_messages: `(${ENTRY_COLUMNS}, UNIQUE(session_file, entry_id))`,
	tool_calls: `(${ENTRY_COLUMNS}, tool_call_id TEXT NOT NULL, UNIQUE(session_file, tool_call_id))`,
	file_offsets: "(session_file TEXT PRIMARY KEY, offset INTEGER NOT NULL, last_modified INTEGER NOT NULL)",
	tool_approvals:
		"(session_file TEXT NOT NULL, tool_call_id TEXT NOT NULL, PRIMARY KEY (session_file, tool_call_id)) WITHOUT ROWID",
};
const HISTORY_TABLE =
	"CREATE TABLE history (id INTEGER PRIMARY KEY AUTOINCREMENT, prompt TEXT NOT NULL, session_id TEXT)";

const gc = (flags: GcCommandFlags = {}) => runGcCommand({ flags: { agentDir: root, ...flags } });
const archiveGc = (flags: GcCommandFlags = {}) => gc({ ...ARCHIVE_NOW, ...flags });
const blobGc = () => gc({ blobs: true, apply: true });
const exists = (file: string) => Bun.file(file).exists();
const gcLock = () => path.join(root, "gc.lock");
const sessionsDir = (project = "project") => path.join(getSessionsDir(root), project);
const archiveDir = (project = "project") => path.join(root, "archive", "sessions", project);
const statsDbPath = () => path.join(root, "stats.db");
const blobRef = (hash: string) => `blob:sha256:${hash}`;
const userMsg = (content: unknown) => ({ type: "message", message: { role: "user", content } });

function hashFor(label: string): string {
	return new Bun.SHA256().update(label).digest("hex");
}

function header(id: string, extra: Record<string, unknown> = {}) {
	return { type: "session", version: 3, id, timestamp: TS, cwd: "/tmp", ...extra };
}

/** One JSON line per record; strings are written verbatim. */
function jsonl(records: unknown[]): string {
	return records.map(record => `${typeof record === "string" ? record : JSON.stringify(record)}\n`).join("");
}

async function agePath(file: string, ageDays = 1): Promise<void> {
	const ts = new Date(Date.now() - ageDays * 86_400_000);
	await fs.utimes(file, ts, ts);
}

async function writeJsonl(file: string, records: unknown[], ageDays?: number): Promise<string> {
	await Bun.write(file, jsonl(records));
	if (ageDays !== undefined) await agePath(file, ageDays);
	return file;
}

const STATUS_TAIL = {
	complete: { role: "assistant", content: [] },
	pending: { role: "user", content: "waiting" },
	interrupted: { role: "assistant", content: [{ type: "toolCall", id: "tool-1" }] },
};

async function writeSession(
	id: string,
	status: keyof typeof STATUS_TAIL = "complete",
	options: { blobRef?: string; ageDays?: number; filename?: string; project?: string; agentDir?: string } = {},
): Promise<string> {
	const dir = path.join(getSessionsDir(options.agentDir ?? root), options.project ?? "project");
	const records: unknown[] = [header(id)];
	if (options.blobRef) records.push(userMsg(options.blobRef));
	records.push({ type: "message", message: STATUS_TAIL[status] });
	return writeJsonl(path.join(dir, `${options.filename ?? id}.jsonl`), records, options.ageDays);
}

/** Writes a blob whose content is `label`; aged blobs are old enough to sweep. */
async function writeBlob(label: string, aged = true): Promise<{ hash: string; file: string }> {
	const hash = hashFor(label);
	const file = path.join(getBlobsDir(root), hash);
	await Bun.write(file, label);
	if (aged) await agePath(file);
	return { hash, file };
}

async function writeConfig(dir: string, settings: Record<string, unknown>): Promise<void> {
	const lines = Object.entries(settings)
		.filter(([, value]) => value !== undefined)
		.map(([key, value]) => `  ${key}: ${value}`);
	await Bun.write(path.join(dir, "config.yml"), ["gc:", ...lines, ""].join("\n"));
}

function queryDb(dbPath: string, sql: string): unknown[] {
	const db = new Database(dbPath);
	try {
		return db.query(sql).all();
	} finally {
		db.close();
	}
}

/** Runs `run` while another writer holds `id`'s session ownership lease. */
async function withLease<T>(id: string, file: string, run: () => Promise<T>, agentDir = root): Promise<T> {
	const release = new FileSessionStorage(getSessionsDir(agentDir)).claimSession(id, file);
	if (!release) throw new Error("Expected to claim the session lease");
	try {
		return await run();
	} finally {
		release();
	}
}

const stats = (sql: string) => queryDb(statsDbPath(), sql);
const history = (sql: string) => queryDb(getHistoryDbPath(root), sql);

/** Creates stats.db tables; a table seeded only with paths gets the legacy single-column schema. */
function seedStats(tables: Record<string, Array<string | Array<string | number>>>): void {
	const db = new Database(statsDbPath());
	try {
		for (const table in tables) {
			const rows = tables[table];
			const legacy = rows.every(row => typeof row === "string");
			db.run(`CREATE TABLE ${table} ${legacy ? "(session_file TEXT NOT NULL)" : STATS_SCHEMA[table]}`);
			for (const row of rows) {
				const values = typeof row === "string" ? [row] : row;
				db.query(`INSERT INTO ${table} VALUES (${values.map(() => "?").join(", ")})`).run(...values);
			}
		}
	} finally {
		db.close();
	}
}

/** Serves `Bun.file(path).stream()` for each mapped path: its chunks in order, then `error` if given, else EOF. */
function spyFileStreams(streams: Map<string, Array<Uint8Array<ArrayBuffer>>>, error?: Error): void {
	const realFile = Bun.file.bind(Bun);
	spyOn(Bun, "file").mockImplementation((source, options) => {
		const file = realFile(source as string, options);
		const chunks = streams.get(String(source));
		if (!chunks) return file;
		file.stream = () => {
			let index = 0;
			return new ReadableStream<Uint8Array<ArrayBuffer>>({
				pull(controller) {
					if (index < chunks.length) controller.enqueue(chunks[index++]);
					else if (error) controller.error(error);
					else controller.close();
				},
			});
		};
		return file;
	});
}

/** Runs `hook` before every real `fs.rename`; a throwing hook fails the rename. */
function beforeRename(hook: (source: string, destination: string) => unknown) {
	const rename = fs.rename.bind(fs);
	return spyOn(fs, "rename").mockImplementation(async (source, destination) => {
		await hook(String(source), String(destination));
		await rename(source, destination);
	});
}

function beforeUnlink(hook: (target: string) => unknown) {
	const unlink = fs.unlink.bind(fs);
	return spyOn(fs, "unlink").mockImplementation(async target => {
		await hook(String(target));
		await unlink(target);
	});
}

describe("runGcCommand blob sweep", () => {
	test("dry-run reports old unreferenced blobs; --apply deletes them, keeping referenced and fresh blobs", async () => {
		const orphan = await writeBlob("orphan");
		const referenced = await writeBlob("referenced");
		const fresh = await writeBlob("fresh-orphan", false);
		await writeSession("session-1", "complete", { blobRef: blobRef(referenced.hash) });
		setAgentDir(root);

		// Without --agent-dir, gc uses the active configured agent dir.
		const dryRun = await runGcCommand({ flags: { blobs: true } });
		expect(dryRun.agentDir).toBe(root);
		expect(dryRun.blobs).toMatchObject({ wouldDelete: 1, deleted: 0 });
		expect(await exists(orphan.file)).toBe(true);

		const applied = await blobGc();
		expect(applied.blobs).toMatchObject({ wouldDelete: 1, deleted: 1 });
		expect(await exists(orphan.file)).toBe(false);
		for (const kept of [referenced.file, fresh.file]) expect(await exists(kept)).toBe(true);
	});

	test("refuses to reclaim any blob while a session is reachable through a symlink", async () => {
		const referenced = await writeBlob("referenced");
		const orphan = await writeBlob("orphan");
		// A transcript kept elsewhere and linked into the sessions tree.
		// Reclaiming blobs means proving which files are reachable as
		// sessions, and that proof is not available through a link, so the
		// whole phase refuses rather than guessing — including for the
		// orphan, which this run can no longer show is unreferenced.
		const elsewhere = path.join(root, "elsewhere");
		await fs.mkdir(elsewhere, { recursive: true });
		const offloaded = await writeSession("linked", "complete", { blobRef: blobRef(referenced.hash) });
		const moved = path.join(elsewhere, path.basename(offloaded));
		await fs.rename(offloaded, moved);
		await fs.symlink(moved, offloaded);

		const result = await blobGc();

		expect(result.blobs?.deleted).toBe(0);
		expect(result.blobs?.errors.join("\n")).toContain("reachable as a session through a symlink");
		expect(await exists(referenced.file)).toBe(true);
		expect(await exists(orphan.file)).toBe(true);
	});

	test("reads a compressed transcript by its bytes, whatever its name is", async () => {
		const inner = await writeBlob("compressed-inner");
		const orphan = await writeBlob("compressed-orphan");
		// A compressed transcript stored under a content-addressed name has
		// no `.jsonl.gz` suffix to read. Deciding the format from the name
		// parsed it as plain text, saw none of its references and swept the
		// blob it owns; the first two bytes say what it is.
		const externalDir = path.join(root, "external-sessions");
		await fs.mkdir(externalDir, { recursive: true });
		const transcript = path.join(externalDir, hashFor("compressed-transcript"));
		await Bun.write(transcript, gzipSync(`${JSON.stringify({ type: "message", ref: blobRef(inner.hash) })}\n`));
		const registryDir = getCustomSessionFilesDir(root);
		await fs.mkdir(registryDir, { recursive: true });
		await Bun.write(path.join(registryDir, "session-1"), transcript);

		const result = await blobGc();

		expect(result.blobs?.deleted).toBe(1);
		expect(await exists(inner.file)).toBe(true);
		expect(await exists(orphan.file)).toBe(false);
	});

	test("refuses to reclaim when it cannot read back what the kernel opened", async () => {
		const orphan = await writeBlob("unknowable-orphan");
		await writeSession("plain", "complete");

		// Without `/proc/self/fd` this run cannot say which file it holds,
		// and a sweep that cannot say that has nothing to reclaim on.
		const realReadlink = fs.readlink;
		const readlink = spyOn(fs, "readlink").mockImplementation((async (target: string, ...rest: unknown[]) => {
			if (String(target).startsWith("/proc/self/fd/")) {
				throw Object.assign(new Error("ENOSYS: injected"), { code: "ENOSYS" });
			}
			return await (realReadlink as (...args: unknown[]) => Promise<string>)(target, ...rest);
		}) as typeof fs.readlink);
		let result: GcResult;
		try {
			result = await blobGc();
		} finally {
			readlink.mockRestore();
		}

		expect(result.blobs?.deleted).toBe(0);
		expect(result.blobs?.errors.join("\n")).toContain("could not establish how it was reached");
		expect(await exists(orphan.file)).toBe(true);
	});

	for (const [order, aliasName] of [
		["before", "a-alias.jsonl"],
		["after", "z-alias.jsonl"],
	] as const) {
		test(`sees an aliased session whichever way it sorts (${order})`, async () => {
			const referenced = await writeBlob("alias-referenced");
			const orphan = await writeBlob("alias-orphan");
			const direct = await writeSession("m-direct", "complete", { blobRef: blobRef(referenced.hash) });
			// A second name for the same session, through the blob store.
			// Collapsing the two names before opening them dropped one of
			// them — and with it the check that would have refused — and
			// which one survived depended on the sort order.
			const hop = path.join(getBlobsDir(root), hashFor("alias-hop"));
			await fs.symlink(direct, hop);
			await fs.symlink(hop, path.join(path.dirname(direct), aliasName));
			const aged = new Date(Date.now() - 86_400_000);
			await fs.lutimes(hop, aged, aged);

			const result = await blobGc();

			expect(result.blobs?.deleted).toBe(0);
			expect(result.blobs?.errors.join("\n")).toContain("reachable as a session through a symlink");
			expect(await exists(referenced.file)).toBe(true);
			expect(await exists(orphan.file)).toBe(true);
			expect((await fs.lstat(hop)).isSymbolicLink()).toBe(true);
		});
	}

	test("does not let one name source collapse another's entry", async () => {
		const referenced = await writeBlob("merge-referenced");
		const orphan = await writeBlob("merge-orphan");
		// One physical transcript with two names from two sources: the
		// registry records it through a symlinked directory inside the blob
		// store, the breadcrumb names the file directly. Merging the sources
		// under a normalised key let the breadcrumb overwrite the registry's
		// entry, and the route that would have been refused was gone before
		// any check ran.
		const external = path.join(root, "external-sessions");
		await fs.mkdir(external, { recursive: true });
		const transcript = path.join(external, "current.jsonl");
		await Bun.write(transcript, `${JSON.stringify({ type: "message", ref: blobRef(referenced.hash) })}\n`);
		const linkedDir = path.join(getBlobsDir(root), hashFor("merge-dir"));
		await fs.symlink(external, linkedDir);
		const aged = new Date(Date.now() - 86_400_000);
		await fs.lutimes(linkedDir, aged, aged);
		const registryDir = getCustomSessionFilesDir(root);
		await fs.mkdir(registryDir, { recursive: true });
		await Bun.write(path.join(registryDir, "session-1"), path.join(linkedDir, "current.jsonl"));
		const crumbDir = getTerminalSessionsDir(root);
		await fs.mkdir(crumbDir, { recursive: true });
		await Bun.write(path.join(crumbDir, "tty-1"), `${external}\ncurrent.jsonl\n`);

		const result = await blobGc();

		expect(result.blobs?.deleted).toBe(0);
		expect(result.blobs?.errors.join("\n")).toContain("reachable as a session through a symlink");
		expect(await exists(referenced.file)).toBe(true);
		expect(await exists(orphan.file)).toBe(true);
		expect((await fs.lstat(linkedDir)).isSymbolicLink()).toBe(true);
	});

	test("still holds each session's lease while it deletes", async () => {
		await writeBlob("held-orphan");
		const session = await writeSession("held", "complete");
		const parsedHeader: unknown = JSON.parse((await Bun.file(session).text()).split("\n")[0] ?? "{}");
		const sessionId =
			parsedHeader && typeof parsedHeader === "object" && "id" in parsedHeader && typeof parsedHeader.id === "string"
				? parsedHeader.id
				: "";
		expect(sessionId).not.toBe("");

		// A lease taken and given back is a question about a moment that has
		// passed: the writer it is about starts between the release and the
		// deletion and adds a reference to a blob this run has already judged
		// unreferenced. So the lease has to still be held here.
		let heldDuringDeletion: boolean | undefined;
		const realUnlink = fs.unlink;
		const unlink = spyOn(fs, "unlink").mockImplementation(async target => {
			if (heldDuringDeletion === undefined) {
				const contender = tryAcquireSessionLease(sessionId);
				heldDuringDeletion = contender === null;
				contender?.release();
			}
			return await realUnlink(target);
		});
		try {
			await blobGc();
		} finally {
			unlink.mockRestore();
		}

		expect(heldDuringDeletion).toBe(true);
		// And released afterwards, so the next writer is not locked out.
		const after = tryAcquireSessionLease(sessionId);
		expect(after).not.toBeNull();
		after?.release();
	});

	test("deletes nothing when a session appears while it is deciding", async () => {
		const orphan = await writeBlob("fork-orphan");
		await writeSession("parent", "complete");
		// A session created after collection cannot be covered by a lease
		// taken at collection: `forkFrom` gives the new journal the parent's
		// blob references, and a manager whose session was collected moves
		// to a sibling by design. No symlink, nothing hostile — the set of
		// sessions simply is not a snapshot.
		const realReaddir = fs.readdir;
		let forked = false;
		const readdir = spyOn(fs, "readdir").mockImplementation((async (target: string, ...rest: unknown[]) => {
			if (!forked && String(target) === getBlobsDir(root)) {
				forked = true;
				await Bun.write(
					path.join(sessionsDir(), "forked.jsonl"),
					`${JSON.stringify({ type: "message", ref: blobRef(orphan.hash) })}\n`,
				);
			}
			return await (realReaddir as (...args: unknown[]) => Promise<unknown>)(target, ...rest);
		}) as typeof fs.readdir);
		let result: GcResult;
		try {
			result = await blobGc();
		} finally {
			readdir.mockRestore();
		}

		expect(result.blobs?.deleted).toBe(0);
		expect(result.blobs?.errors.join("\n")).toContain("appeared while the sweep was deciding");
		expect(await exists(orphan.file)).toBe(true);
	});

	test("deletes nothing when a collected session grows while it is deciding", async () => {
		const orphan = await writeBlob("grow-orphan");
		const session = await writeSession("growing", "complete");
		// The same room, changed rather than added to: an append after the
		// read can carry a reference to a blob this run has already judged
		// unreferenced.
		const realReaddir = fs.readdir;
		let appended = false;
		const readdir = spyOn(fs, "readdir").mockImplementation((async (target: string, ...rest: unknown[]) => {
			if (!appended && String(target) === getBlobsDir(root)) {
				appended = true;
				await fs.appendFile(session, `${JSON.stringify({ type: "message", ref: blobRef(orphan.hash) })}\n`);
			}
			return await (realReaddir as (...args: unknown[]) => Promise<unknown>)(target, ...rest);
		}) as typeof fs.readdir);
		let result: GcResult;
		try {
			result = await blobGc();
		} finally {
			readdir.mockRestore();
		}

		expect(result.blobs?.deleted).toBe(0);
		expect(result.blobs?.errors.join("\n")).toContain("changed while the sweep was deciding");
		expect(await exists(orphan.file)).toBe(true);
	});

	for (const [source, place] of [
		["the registry", "registry"],
		["the breadcrumbs", "breadcrumbs"],
	] as const) {
		test(`does not collapse two names within ${source}`, async () => {
			const referenced = await writeBlob(`within-${place}-referenced`);
			const orphan = await writeBlob(`within-${place}-orphan`);
			const external = path.join(root, `external-${place}`);
			await fs.mkdir(external, { recursive: true });
			const transcript = path.join(external, "current.jsonl");
			await Bun.write(transcript, `${JSON.stringify({ type: "message", ref: blobRef(referenced.hash) })}\n`);
			// Two entries in one source naming one physical file by two
			// routes. Collapsing them inside the source is the same defect as
			// collapsing them across sources: the route that would have been
			// refused goes with the entry that loses.
			const linkedDir = path.join(getBlobsDir(root), hashFor(`within-${place}-dir`));
			await fs.symlink(external, linkedDir);
			const aged = new Date(Date.now() - 86_400_000);
			await fs.lutimes(linkedDir, aged, aged);
			const linkedName = path.join(linkedDir, "current.jsonl");
			if (place === "registry") {
				const registryDir = getCustomSessionFilesDir(root);
				await fs.mkdir(registryDir, { recursive: true });
				await Bun.write(path.join(registryDir, "a-direct"), transcript);
				await Bun.write(path.join(registryDir, "z-linked"), linkedName);
			} else {
				const crumbDir = getTerminalSessionsDir(root);
				await fs.mkdir(crumbDir, { recursive: true });
				await Bun.write(path.join(crumbDir, "tty-a"), `${external}\ncurrent.jsonl\n`);
				await Bun.write(path.join(crumbDir, "tty-z"), `${linkedDir}\ncurrent.jsonl\n`);
			}

			const result = await blobGc();

			expect(result.blobs?.deleted).toBe(0);
			expect(result.blobs?.errors.join("\n")).toContain("reachable as a session through a symlink");
			expect(await exists(referenced.file)).toBe(true);
			expect(await exists(orphan.file)).toBe(true);
			expect((await fs.lstat(linkedDir)).isSymbolicLink()).toBe(true);
		});
	}

	test("refuses to reclaim while a running process owns a session", async () => {
		const orphan = await writeBlob("owned-orphan");
		const session = await writeSession("owned", "complete");
		const parsedHeader: unknown = JSON.parse((await Bun.file(session).text()).split("\n")[0] ?? "{}");
		const sessionId =
			parsedHeader && typeof parsedHeader === "object" && "id" in parsedHeader && typeof parsedHeader.id === "string"
				? parsedHeader.id
				: "";
		expect(sessionId).not.toBe("");
		// A descriptor freezes the file's identity, not its bytes: omp's own
		// writer truncates in place to roll back a failed append and
		// rewrites the title slot through `r+`, so an ordinary concurrent
		// session can change what this run already read. The lease is what
		// says somebody is writing.
		const lease = tryAcquireSessionLease(sessionId);
		expect(lease).not.toBeNull();
		let result: GcResult;
		try {
			result = await blobGc();
		} finally {
			lease?.release();
		}

		expect(result.blobs?.deleted).toBe(0);
		expect(result.blobs?.errors.join("\n")).toContain("owned by a running process");
		expect(await exists(orphan.file)).toBe(true);
	});

	for (const [route, flags] of [
		["the flag", { blobs: true }],
		["a configured sweep", {}],
	] as const) {
		test(`warns that reclamation needs a quiescent machine (${route})`, async () => {
			await writeBlob(`warn-${route.length}`, false);
			if (route === "a configured sweep") {
				await writeConfig(root, { blobs: true });
			}

			const written: string[] = [];
			const stdout = spyOn(process.stdout, "write").mockImplementation(chunk => {
				written.push(String(chunk));
				return true;
			});
			let result: GcResult;
			try {
				result = await gc({ ...flags, apply: true });
			} finally {
				stdout.mockRestore();
			}
			const text = written.join("");

			// A configured sweep is the one nobody typed, and a JSON caller is
			// the one who automated it, so both routes carry the same string
			// from the same place.
			expect(result.blobs).toBeDefined();
			expect(result.warnings?.join("\n")).toContain(GC_BLOBS_WARNING);
			expect(text).toContain("Quiescent machines only");
			expect(text).toContain("Stop every session writer first");
			expect(text).toContain("omp gc --wal --apply");
		});
	}

	for (const json of [false, true]) {
		test(`says what it deleted when a later phase fails (${json ? "json" : "text"})`, async () => {
			const orphan = await writeBlob(`late-fail-${json}`);
			// A database for the checkpoint phase to reach.
			await fs.mkdir(path.dirname(getHistoryDbPath(root)), { recursive: true });
			const db = new Database(getHistoryDbPath(root), { create: true });
			db.run("PRAGMA journal_mode = WAL");
			db.run("CREATE TABLE IF NOT EXISTS t (x INTEGER)");
			db.run("INSERT INTO t (x) VALUES (1)");
			db.close();

			const written: string[] = [];
			const errors: string[] = [];
			const stdout = spyOn(process.stdout, "write").mockImplementation(chunk => {
				written.push(String(chunk));
				return true;
			});
			const stderr = spyOn(process.stderr, "write").mockImplementation(chunk => {
				errors.push(String(chunk));
				return true;
			});
			// The write-ahead checkpoint fails the way a busy reader makes it
			// fail — after reclamation has already deleted something.
			const realPrepare = Database.prototype.prepare;
			const query = spyOn(Database.prototype, "prepare").mockImplementation(function (
				this: Database,
				sql: string,
				...rest: unknown[]
			) {
				if (sql.includes("wal_checkpoint")) throw new Error("database is locked");
				return (realPrepare as (...args: unknown[]) => unknown).call(this, sql, ...rest);
			} as typeof Database.prototype.prepare);
			let failure: unknown;
			try {
				await gc({ blobs: true, wal: true, apply: true, json }).catch(error => {
					failure = error;
				});
			} finally {
				query.mockRestore();
				stderr.mockRestore();
				stdout.mockRestore();
			}

			// Exit 1 and silence, after deleting something, is the worst
			// output this command can produce: the warning goes out before
			// the deletion, and what the run did survives the failure.
			expect(failure).toBeDefined();
			expect(errors.join("")).toContain(GC_BLOBS_WARNING);
			expect(await exists(orphan.file)).toBe(false);
			const text = written.join("");
			expect(text).toContain(json ? '"deleted": 1' : "blobs: 1/1 files");
			expect(text).toContain(json ? GC_BLOBS_WARNING : "warning: blobs:");
		});
	}

	test("does not delete while the warning is still queued", async () => {
		const orphan = await writeBlob("backpressure-orphan");
		const referenced = await writeBlob("backpressure-referenced");
		await writeSession("live", "complete", { blobRef: blobRef(referenced.hash) });

		// A real pipe, really full. Mocking the write cannot show this: the
		// defect is that the bytes sit in a userspace buffer while the run
		// goes on to delete, so the test has to make the kernel refuse them.
		const fifo = path.join(root, "stderr.fifo");
		await Bun.spawn(["mkfifo", fifo]).exited;
		const reader = await fs.open(fifo, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
		const writer = await fs.open(fifo, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK);
		const block = Buffer.alloc(4096, 0x50);
		let prefilled = 0;
		for (;;) {
			try {
				prefilled += (await writer.write(block)).bytesWritten;
			} catch {
				break;
			}
		}
		expect(prefilled).toBeGreaterThan(0);

		const child = Bun.spawn(
			[process.execPath, path.join(import.meta.dir, "..", "src", "cli.ts"), "gc", "--blobs", "--apply"],
			{
				env: { ...process.env, PI_CODING_AGENT_DIR: root, NO_COLOR: "1" },
				stdout: "pipe",
				stderr: writer.fd,
			},
		);
		try {
			// While the warning cannot be delivered, nothing may go.
			await Bun.sleep(3_000);
			expect(await exists(orphan.file)).toBe(true);

			// Drained: the warning arrives, and only then the deletion.
			const drained: Buffer[] = [];
			const sink = Buffer.alloc(65_536);
			for (;;) {
				try {
					const read = await reader.read(sink, 0, sink.length);
					if (read.bytesRead === 0) break;
					drained.push(Buffer.from(sink.subarray(0, read.bytesRead)));
				} catch {
					break;
				}
			}
			expect(await child.exited).toBe(0);
			for (;;) {
				try {
					const read = await reader.read(sink, 0, sink.length);
					if (read.bytesRead === 0) break;
					drained.push(Buffer.from(sink.subarray(0, read.bytesRead)));
				} catch {
					break;
				}
			}
			expect(Buffer.concat(drained).toString().slice(prefilled)).toContain("Quiescent machines only");
			expect(await exists(orphan.file)).toBe(false);
			expect(await exists(referenced.file)).toBe(true);
		} finally {
			child.kill();
			await child.exited;
			await writer.close();
			await reader.close();
		}
	}, 60_000);

	test("reads a transcript a breadcrumb registers while it is listing", async () => {
		const referenced = await writeBlob("late-crumb-referenced");
		const external = path.join(root, "external-sessions");
		await fs.mkdir(external, { recursive: true });
		const transcript = path.join(external, "registered.jsonl");
		await Bun.write(transcript, `${JSON.stringify({ type: "message", ref: blobRef(referenced.hash) })}\n`);
		// The breadcrumb appears between gathering the exact paths and the
		// baseline listing. Gathering them separately put the name in both
		// censuses and in neither comparison, so the transcript was never
		// opened and its blob went while it stayed registered and readable.
		const crumbDir = getTerminalSessionsDir(root);
		await fs.mkdir(crumbDir, { recursive: true });
		const realReaddir = fs.readdir;
		let crumbReads = 0;
		const readdir = spyOn(fs, "readdir").mockImplementation((async (target: string, ...rest: unknown[]) => {
			// After the run has gathered the exact paths and before its
			// baseline listing reads them again: the window where a name can
			// land in both censuses and in neither comparison.
			if (String(target) === crumbDir && ++crumbReads === 2) {
				await Bun.write(path.join(crumbDir, "tty-1"), `${external}\nregistered.jsonl\n`);
			}
			return await (realReaddir as (...args: unknown[]) => Promise<unknown>)(target, ...rest);
		}) as typeof fs.readdir);
		let result: GcResult;
		try {
			result = await blobGc();
		} finally {
			readdir.mockRestore();
		}

		// Either answer is defensible — read it, or refuse because the tree
		// changed — but the blob a registered, readable transcript refers to
		// may not go with no error at all.
		expect(result.blobs?.deleted).toBe(0);
		expect(await exists(referenced.file)).toBe(true);
	});

	for (const [shape, build] of [
		[
			"a journal and its backup",
			async (dir: string, body: string) => {
				await Bun.write(path.join(dir, "twin.jsonl"), body);
				await Bun.write(path.join(dir, "twin.jsonl.1.bak"), body);
			},
		],
		[
			"two hard links to one journal",
			async (dir: string, body: string) => {
				await Bun.write(path.join(dir, "twin.jsonl"), body);
				await fs.link(path.join(dir, "twin.jsonl"), path.join(dir, "twin-link.jsonl"));
			},
		],
	] as const) {
		test(`does not mistake its own lease for another process (${shape})`, async () => {
			const referenced = await writeBlob(`self-${shape.length}-referenced`);
			const orphan = await writeBlob(`self-${shape.length}-orphan`);
			const dir = sessionsDir();
			await fs.mkdir(dir, { recursive: true });
			// Two names, one session id. Claiming per name made this run's
			// second claim collide with its own first and report a running
			// owner on a tree where nothing was running.
			const headerLine = JSON.stringify({ id: "01a18630-42ae-7117-ba7c-029b1eee0f5a", type: "session" });
			const body = JSON.stringify({ type: "message", ref: blobRef(referenced.hash) });
			await build(dir, `${headerLine}\n${body}\n`);

			const result = await blobGc();

			expect(result.blobs?.errors.join("\n")).not.toContain("owned by a running process");
			expect(result.blobs?.deleted).toBe(1);
			expect(await exists(referenced.file)).toBe(true);
			expect(await exists(orphan.file)).toBe(false);
		});
	}

	test("keeps a blob that is itself a transcript linked into the sessions tree", async () => {
		const inner = await writeBlob("inner");
		// A transcript stored in its own content-addressed blob file and linked
		// into the sessions tree: one file with two names, and the one under
		// `blobs/` is the only real one. Sweeping it leaves a broken link, and
		// the blobs it references go unreferenced on the next run.
		const session = await writeSession("linked-target", "complete", { blobRef: blobRef(inner.hash) });
		const transcript = await Bun.file(session).bytes();
		const transcriptHash = hashFor("transcript-as-blob");
		const asBlob = path.join(getBlobsDir(root), transcriptHash);
		await Bun.write(asBlob, transcript);
		await fs.rm(session);
		await fs.symlink(asBlob, session);
		await agePath(asBlob);

		const result = await blobGc();

		expect(result.blobs?.deleted).toBe(0);
		expect(await exists(asBlob)).toBe(true);
		expect(await exists(inner.file)).toBe(true);
		expect((await fs.lstat(session)).isSymbolicLink()).toBe(true);
	});

	test("keeps a blob referenced by a linked recoverable backup", async () => {
		const referenced = await writeBlob("referenced-backup");
		// A `.bak` the writer leaves for recovery, kept elsewhere and linked
		// in — and one under a linked directory. `listFilesSync` finds both,
		// so the sweep's own walk has to as well.
		const elsewhere = path.join(root, "elsewhere");
		await fs.mkdir(elsewhere, { recursive: true });
		const backup = path.join(elsewhere, "linked.jsonl.1.bak");
		await Bun.write(backup, `${JSON.stringify({ type: "message", ref: blobRef(referenced.hash) })}\n`);
		const sessions = sessionsDir();
		await fs.mkdir(sessions, { recursive: true });
		await fs.symlink(backup, path.join(sessions, "linked.jsonl.1.bak"));
		await fs.symlink(elsewhere, path.join(sessions, "linked-dir"));

		const result = await blobGc();

		expect(result.blobs?.deleted).toBe(0);
		expect(await exists(referenced.file)).toBe(true);
	});

	test("keeps a transcript blob reached through a symlinked blob directory", async () => {
		const inner = await writeBlob("inner-alias", false);
		const session = await writeSession("aliased", "complete", { blobRef: blobRef(inner.hash) });
		const transcript = await Bun.file(session).bytes();
		// The blob store itself reached under another name: the same physical
		// directory compares unequal to itself as a string, which used to
		// make every blob on a session's path invisible again.
		const elsewhere = path.join(root, "elsewhere-blobs");
		await fs.rename(getBlobsDir(root), elsewhere);
		await fs.symlink(elsewhere, getBlobsDir(root));
		const transcriptHash = hashFor("transcript-aliased");
		const asBlob = path.join(elsewhere, transcriptHash);
		await Bun.write(asBlob, transcript);
		await fs.rm(session);
		await fs.symlink(asBlob, session);
		await agePath(asBlob);
		await agePath(path.join(elsewhere, inner.hash));

		const result = await blobGc();

		expect(result.blobs?.deleted).toBe(0);
		expect(await exists(asBlob)).toBe(true);
		expect(await exists(path.join(elsewhere, inner.hash))).toBe(true);
		expect((await fs.lstat(session)).isSymbolicLink()).toBe(true);
	});

	test("keeps every blob on the path a session is reachable through", async () => {
		const transcriptHash = hashFor("transcript-chain");
		const firstHop = hashFor("first-hop");
		const secondHop = hashFor("second-hop");
		const blobs = getBlobsDir(root);
		const inner = await writeBlob("inner-chain");
		const session = await writeSession("chained", "complete", { blobRef: blobRef(inner.hash) });
		const transcript = path.join(blobs, transcriptHash);
		await Bun.write(transcript, await Bun.file(session).bytes());
		// session → second hop → first hop → the transcript blob. Each hop is
		// a file in the blob directory, so a sweep that takes one of them
		// breaks the session as thoroughly as taking the endpoint.
		await fs.symlink(transcript, path.join(blobs, firstHop));
		await fs.symlink(path.join(blobs, firstHop), path.join(blobs, secondHop));
		await fs.rm(session);
		await fs.symlink(path.join(blobs, secondHop), session);
		for (const file of [transcript, path.join(blobs, firstHop), path.join(blobs, secondHop)]) {
			await agePath(file);
		}

		const result = await blobGc();

		expect(result.blobs?.deleted).toBe(0);
		expect(await Bun.file(session).text()).toContain(inner.hash);
		expect(await exists(inner.file)).toBe(true);
	});

	test("keeps a blob a relative link reaches through a linked directory", async () => {
		const transcriptHash = hashFor("transcript-relative");
		const blobs = getBlobsDir(root);
		const inner = await writeBlob("inner-relative");
		const session = await writeSession("relative", "complete", { blobRef: blobRef(inner.hash) });
		const transcript = path.join(blobs, transcriptHash);
		await Bun.write(transcript, await Bun.file(session).bytes());
		await fs.rm(session);
		// `sessions/project` reached through a link, holding a session whose
		// own link is relative: the kernel takes `../blobs/<hash>` from the
		// directory the link physically lives in, and anything that applies
		// `..` to the lexical parent names a path that does not exist.
		const offloaded = path.join(root, "offloaded");
		await fs.mkdir(offloaded, { recursive: true });
		await fs.symlink(path.join("..", "blobs", transcriptHash), path.join(offloaded, "relative.jsonl"));
		await fs.rm(path.dirname(session), { recursive: true });
		await fs.symlink(path.join("..", "offloaded"), path.dirname(session));
		await agePath(transcript);

		const result = await blobGc();

		expect(result.blobs?.deleted).toBe(0);
		expect(await exists(transcript)).toBe(true);
		expect(await exists(inner.file)).toBe(true);
	});

	test("deletes nothing when a session's path cannot be followed to the end", async () => {
		const orphan = await writeBlob("deep-orphan");
		const blobs = getBlobsDir(root);
		// A chain deeper than the walk follows. "I could not follow this" is
		// not "there is nothing there", so the run keeps everything and says
		// why.
		let previous = path.join(blobs, hashFor("deep-end"));
		await Bun.write(previous, "deep");
		for (let hop = 0; hop < 34; hop++) {
			const link = path.join(blobs, hashFor(`deep-${hop}`));
			await fs.symlink(previous, link);
			previous = link;
		}
		const sessions = sessionsDir();
		await fs.mkdir(sessions, { recursive: true });
		await fs.symlink(previous, path.join(sessions, "deep.jsonl"));

		const result = await blobGc();

		expect(result.blobs?.deleted).toBe(0);
		expect(result.blobs?.errors.join("\n")).toContain("no blob was deleted in this run");
		expect(await exists(orphan.file)).toBe(true);
	});

	test("deletes nothing when the blob directory stops being the one it was reading", async () => {
		const orphan = await writeBlob("dir-changed-orphan");
		await writeSession("plain", "complete");

		// The identity every comparison rested on, taken away underneath it.
		const realStat = fs.stat.bind(fs);
		let seen = 0;
		const stat = spyOn(fs, "stat").mockImplementation((async (target: string, ...rest: unknown[]) => {
			const answer = await (realStat as (...args: unknown[]) => Promise<Stats>)(target, ...rest);
			if (String(target) === getBlobsDir(root) && seen++ > 0) {
				return { ...answer, ino: answer.ino + 1 } as unknown as Stats;
			}
			return answer;
		}) as typeof fs.stat);
		let result: GcResult;
		try {
			result = await blobGc();
		} finally {
			stat.mockRestore();
		}

		expect(result.blobs?.deleted).toBe(0);
		expect(result.blobs?.errors.join("\n")).toContain("identity changed");
		expect(await exists(orphan.file)).toBe(true);
	});

	test("leaves no staging link behind when the last link to a blob goes", async () => {
		const hash = hashFor("linked-orphan");
		const target = path.join(root, "elsewhere-blob");
		await Bun.write(target, "orphan");
		const blobs = getBlobsDir(root);
		await fs.mkdir(blobs, { recursive: true });
		// The canonical blob is itself a link; its target is gone by the time
		// the sweep looks, which used to drop the renamed link from the
		// removal list and strand it for every later run.
		await fs.symlink(target, path.join(blobs, hash));
		await fs.rm(target);
		const aged = new Date(Date.now() - 86_400_000);
		await fs.lutimes(path.join(blobs, hash), aged, aged);

		const result = await blobGc();

		expect(result.blobs?.deleted).toBeGreaterThan(0);
		expect(await fs.readdir(blobs)).toEqual([]);
	});

	test("keeps a blob reached through a blob-named link used as a directory", async () => {
		const blobs = getBlobsDir(root);
		const prefixHash = hashFor("prefix-link");
		const inner = await writeBlob("inner-prefix");
		const elsewhere = path.join(root, "offloaded-sessions");
		await fs.mkdir(elsewhere, { recursive: true });
		await Bun.write(
			path.join(elsewhere, "prefixed.jsonl"),
			`${JSON.stringify({ type: "message", ref: blobRef(inner.hash) })}\n`,
		);
		// The blob store entry is a directory component of the session's
		// path, not its endpoint. Deleting it breaks the session just as
		// completely.
		await fs.symlink(elsewhere, path.join(blobs, prefixHash));
		const sessions = sessionsDir();
		await fs.mkdir(sessions, { recursive: true });
		await fs.symlink(path.join(blobs, prefixHash, "prefixed.jsonl"), path.join(sessions, "prefixed.jsonl"));
		const aged = new Date(Date.now() - 86_400_000);
		await fs.lutimes(path.join(blobs, prefixHash), aged, aged);

		const result = await blobGc();

		expect(result.blobs?.deleted).toBe(0);
		expect((await fs.lstat(path.join(blobs, prefixHash))).isSymbolicLink()).toBe(true);
		expect(await exists(inner.file)).toBe(true);
	});

	test("reads the session it opened, not whatever the name means afterwards", async () => {
		const outer = await writeBlob("outer-kept");
		const decoy = await writeBlob("decoy-referenced");
		const original = path.join(root, "external", "original");
		await fs.mkdir(path.dirname(original), { recursive: true });
		await Bun.write(original, `${JSON.stringify({ type: "message", ref: blobRef(outer.hash) })}\n`);
		const offloaded = path.join(root, "offloaded");
		await fs.mkdir(offloaded, { recursive: true });
		await fs.symlink(path.join("..", "external", "original"), path.join(offloaded, "session.jsonl"));
		const sessions = sessionsDir();
		await fs.mkdir(sessions, { recursive: true });
		await fs.symlink(path.join(offloaded, "session.jsonl"), path.join(sessions, "session.jsonl"));
		// The directory is swapped for a replacement whose session refers to
		// a different blob, after the sweep has opened the first one. A run
		// that re-resolved the name would read the replacement and sweep the
		// blob the session it actually opened refers to.
		const replacement = path.join(root, "replacement");
		await fs.mkdir(replacement, { recursive: true });
		await Bun.write(
			path.join(replacement, "session.jsonl"),
			`${JSON.stringify({ type: "message", ref: blobRef(decoy.hash) })}\n`,
		);
		const realOpen = fs.open;
		let swapped = false;
		const open = spyOn(fs, "open").mockImplementation((async (target: string, ...rest: unknown[]) => {
			const handle = await (realOpen as (...args: unknown[]) => Promise<fs.FileHandle>)(target, ...rest);
			if (!swapped && String(target).endsWith("session.jsonl")) {
				swapped = true;
				await fs.rename(offloaded, path.join(root, "offloaded-gone"));
				await fs.rename(replacement, offloaded);
			}
			return handle;
		}) as typeof fs.open);
		let result: GcResult;
		try {
			result = await blobGc();
		} finally {
			open.mockRestore();
		}

		// Either answer is defensible as long as the blob the opened session
		// refers to survives; what must not happen is deleting it on the
		// strength of a file this run never read.
		expect(await exists(outer.file)).toBe(true);
		expect(result.blobs?.errors.length ?? 0).toBeGreaterThan(0);
	});

	test.each([
		{
			when: "after the sweep scanned it as an old orphan",
			intercept: "rename",
			counts: { deleted: 0, wouldDelete: 0 },
		},
		{ when: "while the sweep is deleting it", intercept: "unlink", counts: {} },
	])("--apply keeps a blob reused $when", async ({ intercept, counts }) => {
		const data = `reused-${intercept}`;
		const { file, hash } = await writeBlob(data);
		const store = new BlobStore(getBlobsDir(root));
		// A session reuses the blob (refreshing its mtime) after gc took its candidate snapshot and before the new
		// reference reaches a session file: right before gc first moves or removes it, or while deleting it.
		let reused = false;
		const reuse = async (target: string) => {
			if (reused || !path.basename(target).includes(hash)) return;
			reused = true;
			await store.put(Buffer.from(data));
		};
		if (intercept === "rename") beforeRename(reuse);
		beforeUnlink(reuse);

		const result = await blobGc();

		expect(reused).toBe(true);
		expect(result.blobs).toMatchObject(counts);
		expect(await Bun.file(file).text()).toBe(data);
	});

	test("--apply removes staging files abandoned by interrupted blob writes", async () => {
		const blobDir = getBlobsDir(root);
		const abandoned = blobStagingPath(path.join(blobDir, `${hashFor("abandoned")}.png`));
		const inFlight = blobStagingPath(path.join(blobDir, hashFor("in-flight")));
		await Bun.write(abandoned, "partial");
		await agePath(abandoned);
		await Bun.write(inFlight, "partial");

		const result = await blobGc();

		expect(result.blobs?.deleted).toBe(1);
		expect(await exists(abandoned)).toBe(false);
		expect(await exists(inFlight)).toBe(true);
	});

	/** Writes `transcript` referencing one old blob beside an old orphan; the sweep must keep only the reference. */
	async function expectSweepScans(transcript: string): Promise<void> {
		const referenced = await writeBlob(`referenced:${transcript}`);
		const orphan = await writeBlob(`orphan:${transcript}`);
		await writeJsonl(transcript, [header("work"), userMsg(blobRef(referenced.hash))]);

		const result = await blobGc();

		expect(result.blobs).toMatchObject({ referenced: 1, deleted: 1 });
		expect(await exists(referenced.file)).toBe(true);
		expect(await exists(orphan.file)).toBe(false);
	}

	test("--apply resolves breadcrumbed relative session paths from their recorded cwd", async () => {
		// A relative --session-dir transcript outside the managed roots. GC runs from another cwd, so
		// resolving the relative path from process.cwd() would miss this transcript and delete its blob.
		const projectDir = path.join(root, "project");
		await Bun.write(path.join(getTerminalSessionsDir(root), "tty-1"), `${projectDir}\n.omp-sessions/work.jsonl\n`);
		await expectSweepScans(path.join(projectDir, ".omp-sessions", "work.jsonl"));
	});

	test("--apply scans an exact extensionless session file after its breadcrumb is overwritten", async () => {
		// Invisible to the root-scan globs; only the persistent registry records the exact file.
		const transcript = path.join(root, "external-sessions", "work");
		await Bun.write(path.join(getCustomSessionFilesDir(root), "session-1"), transcript);
		await expectSweepScans(transcript);
	});

	test("--apply keeps a blob referenced only by a session under another agent dir's managed root", async () => {
		const cwd = path.join(root, "project");
		await fs.mkdir(cwd, { recursive: true });
		setAgentDir(root);
		// An SDK manager rooted in another agent dir's sessions still writes its
		// blobs to this agent dir's store, whose gc never scans that root.
		const manager = SessionManager.create(cwd, SessionManager.getDefaultSessionDir(cwd, path.join(root, "other")));
		const sessionFile = manager.getSessionFile();
		await manager.close();
		if (!sessionFile) throw new Error("Expected a persisted session file");
		// The terminal has since moved on to another session.
		await fs.rm(getTerminalSessionsDir(root), { recursive: true, force: true });
		await expectSweepScans(sessionFile);
	});

	test("--apply preserves a blob referenced only by a SQL-backed session", async () => {
		const { hash: referencedHash, file: referenced } = await writeBlob("sql-reference");
		const { file: orphan } = await writeBlob("sql-orphan");

		// The transcript referencing `referenced` lives only in a SQL table, never
		// as a local .jsonl file, so the root-scan globs can never see it.
		const dbPath = path.join(root, "sessions.db");
		const dsnFile = path.join(root, "session.dsn");
		await Bun.write(dsnFile, `sqlite:${dbPath}`);
		const client = new SQL(`sqlite:${dbPath}`);
		const storage = await SqlSessionStorage.create({ client });
		const sessionFile = path.join(getSessionsDir(root), "sql-project", "sql-session.jsonl");
		await storage.writeText(
			sessionFile,
			[
				JSON.stringify({ type: "session", version: 3, id: "sql-session", timestamp: "2026-01-01T00:00:00.000Z" }),
				JSON.stringify({ type: "message", message: { role: "user", content: `blob:sha256:${referencedHash}` } }),
				"",
			].join("\n"),
		);
		await client.end();

		const originalStorageEnv = process.env.OMP_SESSION_STORAGE;
		const originalDsnEnv = process.env.OMP_SESSION_SQL_DSN_FILE;
		process.env.OMP_SESSION_STORAGE = "sql";
		process.env.OMP_SESSION_SQL_DSN_FILE = dsnFile;
		try {
			const result = await runGcCommand({ flags: { agentDir: root, blobs: true, apply: true } });

			expect(result.blobs?.referenced).toBe(1);
			expect(result.blobs?.wouldDelete).toBe(1);
			expect(result.blobs?.deleted).toBe(1);
			expect(await Bun.file(referenced).exists()).toBe(true);
			expect(await Bun.file(orphan).exists()).toBe(false);
		} finally {
			if (originalStorageEnv === undefined) delete process.env.OMP_SESSION_STORAGE;
			else process.env.OMP_SESSION_STORAGE = originalStorageEnv;
			if (originalDsnEnv === undefined) delete process.env.OMP_SESSION_SQL_DSN_FILE;
			else process.env.OMP_SESSION_SQL_DSN_FILE = originalDsnEnv;
		}
	});

	test("keeps raw blob references split across chunks in journals, archives, and backups", async () => {
		const active = await writeBlob("active-chunks");
		const archived = await writeBlob("archived-chunks");
		const backup = await writeBlob("backup-chunks");
		const orphan = await writeBlob("not-a-reference");
		const encoder = new TextEncoder();
		const journals = new Map<string, Uint8Array<ArrayBuffer>>([
			[path.join(sessionsDir(), "active.jsonl"), encoder.encode(`malformed "${blobRef(active.hash)}`)],
			[
				path.join(archiveDir(), "archived.jsonl.gz"),
				gzipSync(`${" ".repeat(16 * 1024 - 20)}${blobRef(archived.hash)}\ninvalid tail`),
			],
			[
				path.join(sessionsDir(), "lost.jsonl.1234567890.bak"),
				encoder.encode(`broken BLOB:SHA256:${backup.hash.toUpperCase()}\r\n${blobRef(orphan.hash)}x`),
			],
		]);
		for (const [file, bytes] of journals) await Bun.write(file, bytes);
		const sevenByteChunks = (bytes: Uint8Array<ArrayBuffer>) =>
			Array.from({ length: Math.ceil(bytes.length / 7) }, (_, index) => bytes.subarray(index * 7, index * 7 + 7));
		spyFileStreams(new Map([...journals].map(([file, bytes]) => [file, sevenByteChunks(bytes)])));

		const result = await blobGc();

		expect(result.blobs).toMatchObject({ referenced: 3, deleted: 1 });
		for (const kept of [active, archived, backup]) expect(await exists(kept.file)).toBe(true);
		expect(await exists(orphan.file)).toBe(false);
	});

	test("refuses to delete blobs when a gzip archive fails after yielding valid references", async () => {
		const referenced = await writeBlob("partial-archive-reference");
		const orphan = await writeBlob("partial-archive-orphan");
		const bytes = gzipSync(`${blobRef(referenced.hash)}\n${"{}\n".repeat(12 * 1024)}`);
		await Bun.write(path.join(archiveDir(), "broken.jsonl.gz"), bytes.subarray(0, -4));

		const result = await blobGc();

		// The refusal is the command's answer, not an exception thrown past
		// it: a caller that asked for JSON gets a result that says what was
		// refused and why, and the exit status carries it.
		expect(result.blobs?.deleted).toBe(0);
		expect(result.blobs?.errors.join("\n")).toContain("no blob was deleted in this run");

		for (const kept of [referenced.file, orphan.file]) expect(await exists(kept)).toBe(true);
		expect(await exists(gcLock())).toBe(false);
	});

	test("refuses to delete blobs when a journal read fails after a complete record", async () => {
		const orphan = await writeBlob("read-error-orphan");
		const session = await writeSession("read-error", "complete");
		// The sweep reads through the descriptor it holds, so the failure is
		// injected there rather than at a reopen by name.
		const realOpen = fs.open;
		const fileSpy = spyOn(fs, "open").mockImplementation((async (target: string, ...rest: unknown[]) => {
			const handle = await (realOpen as (...args: unknown[]) => Promise<fs.FileHandle>)(target, ...rest);
			if (String(target) !== session) return handle;
			handle.createReadStream = (() => {
				let yielded = false;
				return new Readable({
					read() {
						if (yielded) this.destroy(Object.assign(new Error("journal read failed"), { code: "EIO" }));
						else {
							yielded = true;
							this.push("{}\n");
						}
					},
				});
			}) as typeof handle.createReadStream;
			return handle;
		}) as typeof fs.open);
		let result: GcResult;
		try {
			result = await blobGc();
		} finally {
			fileSpy.mockRestore();
		}

		expect(result.blobs?.deleted).toBe(0);
		expect(result.blobs?.errors.join("\n")).toContain("journal read failed");

		expect(await exists(orphan.file)).toBe(true);
		expect(await exists(gcLock())).toBe(false);
	});

	test("--apply loads gc config from each requested agent dir", async () => {
		const initializedAgentDir = path.join(root, "initialized-agent");
		const targetAgentDir = path.join(root, "target-agent");
		await writeConfig(initializedAgentDir, DISABLED_CONFIG);
		await Settings.init({ agentDir: initializedAgentDir });
		await writeSession("archive-me", "complete", { agentDir: targetAgentDir, ageDays: 10 });
		await writeConfig(targetAgentDir, ARCHIVE_CONFIG);

		const result = await gc({ agentDir: targetAgentDir, apply: true });

		expect(result.blobs).toBeUndefined();
		expect(result.wal).toBeUndefined();
		expect(result.archive?.archived).toBe(1);
		const archived = path.join(targetAgentDir, "archive", "sessions", "project", "archive-me.jsonl.gz");
		expect(await exists(archived)).toBe(true);
	});

	test.each([
		{ field: "archive age", invalid: { coldArchiveAfterDays: "nope" }, ageDays: 1, kept: { wouldArchive: 0 } },
		{
			field: "retention counts",
			invalid: { coldArchiveAfterDays: 0, retainNewestGlobal: "nope", retainNewestPerCwd: "nope" },
			ageDays: 90,
			kept: { keptNewestGlobal: 1 },
		},
	])("invalid configured $field falls back to schema defaults", async ({ invalid, ageDays, kept }) => {
		const session = await writeSession("kept", "complete", { ageDays });
		await writeConfig(root, { ...ARCHIVE_CONFIG, ...invalid });

		const result = await gc({ apply: true });

		expect(result.archive).toMatchObject({ ...kept, archived: 0 });
		expect(await exists(session)).toBe(true);
	});

	test("a whitespace-only --restore refuses configured destructive maintenance", async () => {
		const orphan = await writeBlob("keep this orphan");
		const session = await writeSession("keep-this-session", "complete", { ageDays: 90 });
		const transcript = await Bun.file(session).text();
		await writeConfig(root, { ...ARCHIVE_CONFIG, blobs: true });

		await expect(gc({ restore: " \t ", apply: true })).rejects.toThrow("--restore requires a non-empty");

		expect(await Bun.file(orphan.file).text()).toBe("keep this orphan");
		expect(await Bun.file(session).text()).toBe(transcript);
		expect(await exists(path.join(archiveDir(), "keep-this-session.jsonl.gz"))).toBe(false);
		expect(await exists(path.join(root, "agent.db"))).toBe(false);
		expect(await exists(gcLock())).toBe(false);
		expect(writes).toEqual([]);
		expect(stderrWrites).toEqual([]);
	});

	test("explicit selectors override disabled gc config", async () => {
		const { file } = await writeBlob("orphan");
		await writeConfig(root, DISABLED_CONFIG);

		const result = await blobGc();

		expect(result.blobs?.deleted).toBe(1);
		expect(result.archive).toBeUndefined();
		expect(result.wal).toBeUndefined();
		expect(await exists(file)).toBe(false);
	});

	test("dry-run merges project gc settings like apply without initializing settings storage", async () => {
		const projectRoot = path.join(root, "project-root");
		await fs.mkdir(projectRoot, { recursive: true });
		setProjectDir(projectRoot);
		await writeSession("archive-me", "complete", { ageDays: 10 });
		await writeConfig(root, {
			...DISABLED_CONFIG,
			coldArchiveAfterDays: 30,
			retainNewestGlobal: 1,
			retainNewestPerCwd: 1,
		});
		await writeConfig(path.join(projectRoot, ".omp"), {
			archive: true,
			coldArchiveAfterDays: 7,
			retainNewestGlobal: 0,
			retainNewestPerCwd: 0,
		});

		const dryRun = await gc();

		expect(dryRun.blobs).toBeUndefined();
		expect(dryRun.archive).toMatchObject({ wouldArchive: 1, archived: 0 });
		expect(dryRun.wal).toBeUndefined();
		expect(await exists(path.join(root, "agent.db"))).toBe(false);
		expect(await exists(path.join(root, "settings.json.bak"))).toBe(false);

		const applied = await gc({ apply: true });

		expect(applied.archive?.archived).toBe(1);
	});
});

describe("runGcCommand history checkpoint", () => {
	test("dry-run reports the WAL checkpoint without truncating it; --apply checkpoints it", async () => {
		const dbPath = getHistoryDbPath(root);
		await fs.mkdir(path.dirname(dbPath), { recursive: true });
		const db = new Database(dbPath);
		db.run("PRAGMA journal_mode=WAL");
		db.run("CREATE TABLE history (id INTEGER PRIMARY KEY, prompt TEXT)");
		db.run("INSERT INTO history (prompt) VALUES ('hello')");
		const walPath = `${dbPath}-wal`;
		const walBytes = (await fs.stat(walPath)).size;

		const dryRun = await gc({ wal: true });
		const afterDryRunBytes = (await fs.stat(walPath)).size;
		db.close();

		expect(dryRun.wal).toMatchObject({ wouldCheckpoint: true, checkpointed: false });
		expect(dryRun.wal?.walBytes).toBeGreaterThan(0);
		expect(afterDryRunBytes).toBe(walBytes);

		const applied = await gc({ wal: true, apply: true });

		expect(applied.wal).toMatchObject({ checkpointed: true, walBytes: 0 });
		// gc holds the last connection, so closing it after the TRUNCATE checkpoint deletes the WAL.
		// Bun on macOS uses Apple's system SQLite, which persists the (truncated) WAL file instead.
		if (process.platform === "darwin") expect((await fs.stat(walPath)).size).toBe(0);
		else expect(await exists(walPath)).toBe(false);
	});

	test("--apply propagates WAL checkpoint failures and releases the gc lock", async () => {
		await fs.mkdir(getHistoryDbPath(root), { recursive: true });

		await expect(gc({ wal: true, apply: true })).rejects.toThrow("unable to open database file");

		expect(await exists(gcLock())).toBe(false);
	});

	test("--apply reports busy WAL checkpoints and releases the gc lock", async () => {
		const dbPath = getHistoryDbPath(root);
		await fs.mkdir(path.dirname(dbPath), { recursive: true });
		const writer = new Database(dbPath);
		const reader = new Database(dbPath);
		try {
			writer.run("PRAGMA journal_mode=WAL");
			writer.run("CREATE TABLE history (id INTEGER PRIMARY KEY, prompt TEXT)");
			writer.run("INSERT INTO history (prompt) VALUES ('before-reader')");
			reader.run("PRAGMA journal_mode=WAL");
			reader.run("BEGIN");
			reader.query("SELECT * FROM history").all();
			writer.run("INSERT INTO history (prompt) VALUES ('after-reader')");

			await expect(
				runGcCommand({ flags: { agentDir: root, wal: true, apply: true }, walBusyTimeoutMs: 50 }),
			).rejects.toThrow(`WAL checkpoint failed for ${dbPath}: busy=1`);

			expect(await exists(gcLock())).toBe(false);
		} finally {
			try {
				reader.run("COMMIT");
			} catch {}
			reader.close();
			writer.close();
		}
	});
});

describe("runGcCommand session staging sweep", () => {
	test("removes rewrite temps abandoned by killed writers, keeping in-flight and unrelated ones", async () => {
		const live = await writeSession("live", "pending");
		const abandoned = sessionStagingPath(live);
		const inFlight = sessionStagingPath(live);
		// Subagent transcripts nest inside the parent's artifacts directory.
		const nestedAbandoned = sessionStagingPath(path.join(live.slice(0, -".jsonl".length), "0-sub.jsonl"));
		// An extensionless `--session` transcript outside the sessions tree, known only to the registry.
		const externalDir = path.join(root, "external-sessions");
		const externalFile = path.join(externalDir, "work");
		await Bun.write(externalFile, "{}\n");
		await Bun.write(path.join(getCustomSessionFilesDir(root), "session-1"), externalFile);
		const externalAbandoned = sessionStagingPath(externalFile);
		const unrelated = path.join(externalDir, ".notes.0123456789abcdef.tmp");
		for (const file of [abandoned, nestedAbandoned, externalAbandoned, unrelated]) {
			await Bun.write(file, "partial");
			await agePath(file);
		}
		await Bun.write(inFlight, "partial");

		const dryRun = await gc({ archive: true });
		expect(dryRun.archive).toMatchObject({ wouldDeleteTemps: 3, deletedTemps: 0, tempBytes: 21 });
		expect(await exists(abandoned)).toBe(true);

		const applied = await gc({ archive: true, apply: true });
		expect(applied.archive).toMatchObject({ wouldDeleteTemps: 3, deletedTemps: 3, errors: [] });
		for (const removed of [abandoned, nestedAbandoned, externalAbandoned]) expect(await exists(removed)).toBe(false);
		for (const kept of [live, inFlight, externalFile, unrelated]) expect(await exists(kept)).toBe(true);
	});

	test("sweeps the first-save temp of a missing registered session before its stale marker is pruned", async () => {
		const target = path.join(root, "external-sessions", "first-save");
		const marker = path.join(getCustomSessionFilesDir(root), "first-save");
		await Bun.write(marker, target);
		await agePath(marker, 2);
		const abandoned = sessionStagingPath(target);
		await Bun.write(abandoned, "partial");
		await agePath(abandoned);

		const result = await gc({ archive: true, stale: true, apply: true });

		expect(result.archive).toMatchObject({ wouldDeleteTemps: 1, deletedTemps: 1, errors: [] });
		expect(result.stale?.danglingMarkers).toBe(1);
		for (const removed of [marker, abandoned, target]) expect(await exists(removed)).toBe(false);
	});
});

describe("runGcCommand cold-session archive", () => {
	test("archives old completed sessions while honoring keep-count and active-status skips", async () => {
		const archiveMe = await writeSession("archive-me", "complete", { ageDays: 90 });
		// 60d keeps keep-recent cold-eligible (>30d cutoff) yet unambiguously newer than
		// archive-me's 90d, so retainNewestGlobal:1 deterministically protects it regardless
		// of readdir order when two sessions would otherwise share an mtime millisecond.
		const keepRecent = await writeSession("keep-recent", "complete", { ageDays: 60 });
		const pending = await writeSession("pending", "pending", { ageDays: 90 });
		const interrupted = await writeSession("interrupted", "interrupted", { ageDays: 90 });
		// A completed parent stays while a nested session under its artifacts is live.
		const parent = await writeSession("parent", "complete", { ageDays: 90 });
		const nested = path.join(parent.slice(0, -".jsonl".length), "Tan-nested.jsonl");
		await writeJsonl(nested, [header("Tan-nested"), userMsg("waiting")], 90);
		await Bun.write(path.join(archiveMe.slice(0, -".jsonl".length), "0.bash.log"), "artifact");
		const original = await Bun.file(archiveMe).bytes();

		const result = await archiveGc({ retainNewestGlobal: 1 });
		const archived = path.join(archiveDir(), "archive-me.jsonl.gz");

		expect(result.archive).toMatchObject({ archived: 1, skippedActive: 3 });
		expect(await exists(archiveMe)).toBe(false);
		expect(new Uint8Array(gunzipSync(await Bun.file(archived).bytes()))).toEqual(original);
		expect(await exists(path.join(archiveDir(), "archive-me", "0.bash.log"))).toBe(true);
		for (const kept of [keepRecent, pending, interrupted, parent, nested]) expect(await exists(kept)).toBe(true);
		expect(await exists(path.join(archiveDir(), "parent.jsonl.gz"))).toBe(false);
	});

	test("keeps a session tree in place while its own or a nested session's lease is held", async () => {
		const free = await writeSession("free", "complete", { ageDays: 90 });
		const owned = await writeSession("owned", "complete", { ageDays: 90 });
		const parent = await writeSession("parent", "complete", { ageDays: 90 });
		const child = await writeJsonl(
			path.join(parent.slice(0, -".jsonl".length), "child.jsonl"),
			[header("child"), { type: "message", message: STATUS_TAIL.complete }],
			90,
		);

		const [dryRun, applied] = await withLease("owned", owned, () =>
			withLease("child", child, async () => [await archiveGc({ apply: false }), await archiveGc()]),
		);

		expect(dryRun.archive).toMatchObject({ wouldArchive: 1, skippedActive: 2 });
		expect(applied.archive).toMatchObject({ archived: 1, skippedActive: 2, errors: [] });
		expect(await exists(free)).toBe(false);
		for (const kept of [owned, parent, child]) expect(await exists(kept)).toBe(true);
		expect((await fs.readdir(archiveDir())).sort()).toEqual(["free.jsonl.gz"]);
	});
	test("an unqualified apply neither archives nor reclaims", async () => {
		const cold = await writeSession("cold", "complete", { ageDays: 90 });
		const orphan = await writeBlob("orphan");

		// No phase flag, so the run takes its phases from settings — where
		// archiving is off, because the session picker does not list what it
		// leaves in `archive/sessions` and an omp without `gc --restore`
		// cannot read it, and blob reclamation is off, because deciding that
		// a blob is unreferenced cannot be made sound while sessions are
		// being written. What is left cannot delete a session's data at all.
		const result = await gc({ apply: true });

		expect(result.archive).toBeUndefined();
		expect(result.blobs).toBeUndefined();
		expect(await exists(cold)).toBe(true);
		expect(await exists(orphan.file)).toBe(true);
		expect(await exists(path.join(archiveDir(), "cold.jsonl.gz"))).toBe(false);
	});

	test("keeps the source journal when compression encounters a read error", async () => {
		const session = await writeSession("compression-error", "complete", { ageDays: 90 });
		const original = await Bun.file(session).bytes();
		const half = original.subarray(0, original.length / 2);
		spyFileStreams(new Map([[session, [half]]]), new Error("compression read failed"));

		const result = await archiveGc();

		expect(result.archive).toMatchObject({ archived: 0, errors: [`${session}: compression read failed`] });
		expect(await Bun.file(session).bytes()).toEqual(original);
		expect(await fs.readdir(archiveDir())).toEqual([]);
		expect(await exists(gcLock())).toBe(false);
	});

	/** An old session with one retained artifact; returns the journal and artifacts dir paths. */
	async function writeSessionWithArtifact(id: string, journal?: Uint8Array) {
		const session = journal
			? path.join(sessionsDir(), `${id}.jsonl`)
			: await writeSession(id, "complete", { blobRef: "界".repeat(12 * 1024) });
		if (journal) await Bun.write(session, journal);
		await agePath(session, 90);
		const artifacts = session.slice(0, -".jsonl".length);
		await Bun.write(path.join(artifacts, "0.bash.log"), "retained artifact");
		return { session, artifacts, archive: path.join(archiveDir(), `${id}.jsonl.gz`) };
	}

	test("restores byte-identical journal bytes when moving artifacts fails after compression", async () => {
		const message = { role: "assistant", content: [{ type: "text", text: "界".repeat(8 * 1024) }] };
		const original = new TextEncoder().encode(
			`${JSON.stringify(header("rollback"))}\r\n${JSON.stringify({ type: "message", message })}`,
		);
		const { session, artifacts } = await writeSessionWithArtifact("rollback", original);
		const cpSpy = spyOn(fs, "cp").mockImplementation(async source => {
			if (String(source) !== artifacts) throw new Error(`unexpected copy of ${String(source)}`);
			throw new Error("artifact move failed");
		});
		let result: GcResult;
		try {
			result = await archiveGc();
		} finally {
			cpSpy.mockRestore();
		}
		expect(result.archive).toMatchObject({ archived: 0, errors: [`${session}: artifact move failed`] });
		expect(await Bun.file(session).bytes()).toEqual(original);
		expect(await Bun.file(path.join(artifacts, "0.bash.log")).text()).toBe("retained artifact");
		expect(await fs.readdir(archiveDir())).toEqual([]);
		expect((await fs.readdir(sessionsDir())).sort()).toEqual(["rollback", "rollback.jsonl"]);
	});

	test("does not publish a partial restored journal when rollback gzip validation fails", async () => {
		const { session, artifacts, archive } = await writeSessionWithArtifact("rollback-corrupt");
		const cpSpy = spyOn(fs, "cp").mockImplementation(async source => {
			if (String(source) !== artifacts) throw new Error(`unexpected copy of ${String(source)}`);
			await Bun.write(archive, (await Bun.file(archive).bytes()).subarray(0, -4));
			throw new Error("artifact move failed");
		});
		let result: GcResult;
		try {
			result = await archiveGc();
		} finally {
			cpSpy.mockRestore();
		}
		expect(result.archive).toMatchObject({ archived: 0, errors: [`${session}: artifact move failed`] });
		expect(await exists(session)).toBe(false);
		expect(await exists(archive)).toBe(true);
		expect(await Bun.file(path.join(artifacts, "0.bash.log")).text()).toBe("retained artifact");
		expect(await fs.readdir(sessionsDir())).toEqual(["rollback-corrupt"]);
	});

	test("does not publish a partial restored journal when the rollback destination fails", async () => {
		const { session, archive } = await writeSessionWithArtifact("rollback-write");
		const original = await Bun.file(session).bytes();
		// Restored transcripts publish without replacement; fail that real publisher
		// (before any unsupported-filesystem link fallback) at the session path.
		const publish = fsPublication.renameNoReplace;
		spyOn(fsPublication, "renameNoReplace").mockImplementation(async (source, destination) => {
			if (destination === session) throw new Error("rollback publish failed");
			return publish(source, destination);
		});
		const cpSpy = spyOn(fs, "cp").mockImplementation(async () => {
			throw new Error("artifact move failed");
		});
		let result: GcResult;
		try {
			result = await archiveGc();
		} finally {
			cpSpy.mockRestore();
		}

		expect(result.archive).toMatchObject({ archived: 0, errors: [`${session}: artifact move failed`] });
		expect(await exists(session)).toBe(false);
		expect(new Uint8Array(gunzipSync(await Bun.file(archive).bytes()))).toEqual(original);
		expect(await fs.readdir(sessionsDir())).toEqual(["rollback-write"]);
	});

	test("keeps every prompt-history, title and stats row for a session it only archived", async () => {
		const session = await writeSession("archive-me", "complete", { ageDays: 90 });
		const historyDbPath = getHistoryDbPath(root);
		await fs.mkdir(path.dirname(historyDbPath), { recursive: true });
		const historyDb = new Database(historyDbPath);
		historyDb.run(HISTORY_TABLE);
		historyDb.run("CREATE VIRTUAL TABLE history_fts USING fts5(prompt, content='history', content_rowid='id')");
		historyDb.run("INSERT INTO history (prompt, session_id) VALUES ('archived prompt', 'archive-me')");
		historyDb.run("INSERT INTO history_fts(history_fts) VALUES('rebuild')");
		historyDb.run("CREATE TABLE session_titles (session_id TEXT PRIMARY KEY, title TEXT NOT NULL)");
		historyDb.run("INSERT INTO session_titles (session_id, title) VALUES ('archive-me', 'archived title')");
		historyDb.close();
		seedStats(Object.fromEntries(STATS_TABLES.map(table => [table, [session]])));

		const result = await archiveGc();

		expect(result.archive).toMatchObject({ archived: 1, errors: [] });
		expect(await exists(session)).toBe(false);
		expect(await exists(path.join(archiveDir(), "archive-me.jsonl.gz"))).toBe(true);
		expect(history("SELECT session_id FROM history")).toEqual([{ session_id: "archive-me" }]);
		expect(history("SELECT h.session_id FROM history_fts f JOIN history h ON h.id = f.rowid")).toEqual([
			{ session_id: "archive-me" },
		]);
		expect(history("SELECT session_id FROM session_titles")).toEqual([{ session_id: "archive-me" }]);
		for (const table of STATS_TABLES) {
			expect(stats(`SELECT session_file FROM ${table}`)).toEqual([{ session_file: session }]);
		}
	});

	test("CLI returns nonzero status when apply records GC errors", async () => {
		const session = await writeSession("archive-me", "complete", { ageDays: 90 });
		const artifacts = session.slice(0, -".jsonl".length);
		await Bun.write(path.join(artifacts, "0.bash.log"), "artifact");
		const cpSpy = spyOn(fs, "cp").mockImplementation(async source => {
			if (String(source) !== artifacts) throw new Error(`unexpected copy of ${String(source)}`);
			throw new Error("artifact move failed");
		});
		try {
			const archiveFlags =
				"--archive --cold-archive-after-days 30 --retain-newest-global 0 --retain-newest-per-cwd 0";
			await runCli(["gc", "--agent-dir", root, ...archiveFlags.split(" "), "--apply"]);
		} finally {
			cpSpy.mockRestore();
		}

		const stderr = stderrWrites.join("");
		expect(process.exitCode).toBe(1);
		expect(stderr).toContain("GC completed with 1 error:");
		expect(stderr).toContain(`archive: ${session}: artifact move failed`);
	});

	test("does not archive fresh completed sessions that may still be live", async () => {
		const session = await writeSession("fresh-complete");

		const result = await archiveGc({ coldArchiveAfterDays: 0 });

		expect(result.archive).toMatchObject({ archived: 0, skippedActive: 1 });
		expect(await exists(session)).toBe(true);
	});

	test("dry-run does not recover orphaned session backups", async () => {
		const backup = await writeJsonl(path.join(sessionsDir(), "lost.jsonl.1234567890.bak"), [header("lost")]);

		const result = await gc({ archive: true });

		expect(result.archive?.scanned).toBe(0);
		expect(await exists(backup)).toBe(true);
		expect(await exists(path.join(sessionsDir(), "lost.jsonl"))).toBe(false);
	});
});

describe("runGcCommand lock handling", () => {
	test.each([
		{ state: "an active gc lock", takeover: false },
		{ state: "a stale gc lock while its takeover is already in progress", takeover: true },
	])("refuses $state", async ({ takeover }) => {
		const live = `${process.pid}\n${new Date().toISOString()}\n`;
		const breakerPath = `${gcLock()}.break`;
		await Bun.write(gcLock(), takeover ? "999999999\n2026-01-01T00:00:00.000Z\n" : live);
		if (takeover) await Bun.write(breakerPath, live);

		await expect(gc({ blobs: true })).rejects.toThrow(`GC already running: ${gcLock()}`);
		expect(await exists(gcLock())).toBe(true);
		expect(await exists(breakerPath)).toBe(takeover);
	});

	test("breaks stale gc locks before running", async () => {
		await Bun.write(gcLock(), "999999999\n2026-01-01T00:00:00.000Z\n");
		await writeBlob("orphan");

		const result = await gc({ blobs: true });

		expect(result.blobs?.wouldDelete).toBe(1);
		expect(await exists(gcLock())).toBe(false);
	});
});

describe("runGcCommand stale state", () => {
	const staleFlags = { stale: true, staleRetainNewest: 20, staleRetainDays: 30 };

	async function writeAged(dir: string, name: string, content: string, ageDays?: number): Promise<string> {
		const file = path.join(dir, name);
		await Bun.write(file, content);
		if (ageDays !== undefined) await agePath(file, ageDays);
		return file;
	}

	test("prunes dangling session markers and gone-session breadcrumbs only with --apply, keeping live and fresh-lazy ones", async () => {
		const projectDir = path.join(root, "project");
		const liveSession = path.join(projectDir, "live.jsonl");
		await Bun.write(liveSession, "{}\n");
		const markers = getCustomSessionFilesDir(root);
		const crumbs = getTerminalSessionsDir(root);
		const danglingMarker = await writeAged(markers, "dangling", path.join(projectDir, "deleted.jsonl"), 2);
		const liveMarker = await writeAged(markers, "live", liveSession, 2);
		// A lazy session records its marker before the transcript exists.
		const lazyMarker = await writeAged(markers, "lazy", path.join(projectDir, "lazy.jsonl"));
		const goneCrumb = await writeAged(crumbs, "tty-gone", `${projectDir}\ndeleted.jsonl\n`, 2);
		const liveCrumb = await writeAged(crumbs, "tty-live", `${projectDir}\n${liveSession}\n`, 2);
		// A fresh `/new` boundary is honored by `--continue` before its transcript
		// exists, however long the terminal idles.
		const freshCrumb = await writeAged(crumbs, "tty-fresh", `${projectDir}\nlazy.jsonl\nfresh\n`, 2);

		const dryRun = await gc(staleFlags);
		expect(dryRun.stale).toMatchObject({ danglingMarkers: 1, staleBreadcrumbs: 1, wouldDelete: 2, deleted: 0 });
		for (const pending of [danglingMarker, goneCrumb]) expect(await exists(pending)).toBe(true);

		const applied = await gc({ ...staleFlags, apply: true });
		expect(applied.stale).toMatchObject({ wouldDelete: 2, deleted: 2, errors: [] });
		for (const removed of [danglingMarker, goneCrumb]) expect(await exists(removed)).toBe(false);
		for (const kept of [liveMarker, lazyMarker, liveCrumb, freshCrumb]) expect(await exists(kept)).toBe(true);
	});

	test("--apply expires reports and collab replicas beyond both the newest-count and age limits", async () => {
		// A custom agent dir named `agent` owns its parent as config root.
		const agentDir = path.join(root, "agent");
		const reportsDir = path.join(root, "reports");
		const collabDir = path.join(root, "collab");
		const newestReport = await writeAged(reportsDir, "omp-report-newest.tar.gz", "r", 10);
		const youngReport = await writeAged(reportsDir, "omp-report-young.tar.gz", "r", 20);
		const oldReports = [
			await writeAged(reportsDir, "omp-report-old.tar.gz", "r", 40),
			await writeAged(reportsDir, "omp-report-older.tar.gz", "r", 50),
		];
		const unrelated = await writeAged(reportsDir, "notes.txt", "keep", 100);
		const liveReplica = await writeAged(collabDir, "room-live.jsonl", "{}\n", 1);
		const oldReplica = await writeAged(collabDir, "room-old.jsonl", "{}\n", 60);
		const oldReplicaArtifact = await writeAged(path.join(collabDir, "room-old"), "1.bash.log", "out");
		const oldReplicaMarker = await writeAged(getCustomSessionFilesDir(agentDir), hashPath(oldReplica), oldReplica);

		const result = await gc({ agentDir, stale: true, staleRetainNewest: 1, staleRetainDays: 30, apply: true });

		expect(result.stale).toMatchObject({ expiredReports: 2, expiredReplicas: 1, deleted: 3, errors: [] });
		for (const removed of [...oldReports, oldReplica, oldReplicaArtifact, oldReplicaMarker]) {
			expect(await exists(removed)).toBe(false);
		}
		for (const kept of [newestReport, youngReport, unrelated, liveReplica]) expect(await exists(kept)).toBe(true);
	});

	test("--apply keeps old collab replicas a terminal resumes or a running guest holds open", async () => {
		const agentDir = path.join(root, "agent");
		const collabDir = path.join(root, "collab");
		const resumed = await writeAged(collabDir, "room-resumed.jsonl", "{}\n", 60);
		// Unique per run: the lease is machine-wide, so a fixed id would contend
		// with the same test running concurrently elsewhere.
		const heldId = Bun.randomUUIDv7();
		const heldHeader = { type: "session", id: heldId, timestamp: new Date().toISOString(), cwd: root };
		const held = await writeAged(collabDir, "room-held.jsonl", jsonl([heldHeader]), 60);
		const idle = await writeAged(collabDir, "room-idle.jsonl", "{}\n", 60);
		// `--continue` in this terminal reopens the replica it last switched to.
		await writeAged(getTerminalSessionsDir(agentDir), "tty-guest", `${root}\n${resumed}\n`);
		// A live guest writing its replica holds the session's ownership lease.
		const result = await withLease(
			heldId,
			held,
			() => gc({ agentDir, stale: true, staleRetainNewest: 0, staleRetainDays: 30, apply: true }),
			agentDir,
		);

		expect(result.stale).toMatchObject({ expiredReplicas: 1, deleted: 1, errors: [] });
		expect(await exists(idle)).toBe(false);
		for (const kept of [resumed, held]) expect(await exists(kept)).toBe(true);
	});

	test("an unqualified run leaves stale state alone unless gc.stale is enabled", async () => {
		await writeConfig(root, DISABLED_CONFIG);
		expect((await gc()).stale).toBeUndefined();

		await writeConfig(root, { ...DISABLED_CONFIG, stale: true });
		expect((await gc()).stale?.wouldDelete).toBe(0);
	});
});

// Test roots live under the temp dir, so its filesystem decides which backend tests run. The volume type alone
// does not prove the tool stores files compressed (macOS 27 `ditto --hfsCompression` writes plain copies, #16244),
// so tests that need a file to end up compressed on disk require the same probe `gc --compress --apply` runs.
const method = await gcCompress.compressMethod(os.tmpdir());
const supported = method !== undefined;
const compresses = method !== undefined && (await gcCompress.compressionWorks(os.tmpdir(), method));
const apfsCompresses = compresses && method === "apfs";

/**
 * Replace the filesystem backend so gc's selection, lease, and accounting
 * contracts hold on every host: the volume reports `volume`, the probe
 * passes, and each batch "compresses" every candidate it is handed.
 * Returns the paths of every batch, in order.
 */
function fakeCompressionBackend(volume: gcCompress.CompressMethod = "ntfs"): string[][] {
	const batches: string[][] = [];
	spyOn(gcCompress, "compressMethod").mockResolvedValue(volume);
	spyOn(gcCompress, "compressionWorks").mockResolvedValue(true);
	spyOn(gcCompress, "compressFilesInPlace").mockImplementation(async candidates => {
		batches.push(candidates.map(candidate => candidate.path));
		return { compressed: candidates.length, allocatedAfter: 0, errors: [] };
	});
	return batches;
}

describe("runGcCommand session compression", () => {
	const filler =
		`${JSON.stringify({ type: "message", message: { role: "toolResult", content: "line ".repeat(40) } })}\n`.repeat(
			400,
		);
	const compressGc = (flags: GcCommandFlags = {}) => gc({ compress: true, ...flags });

	/** Ages `file` to a timestamp with sub-millisecond digits, which a `Date` cannot carry. */
	async function agePathSubMs(file: string, ageDays: number): Promise<void> {
		const seconds = Math.floor((Date.now() - ageDays * 86_400_000) / 1000) + 0.123456;
		await fs.utimes(file, seconds, seconds);
	}

	/** An idle session with a compressible transcript and one artifact; filler precedes its final turn. */
	async function writeIdleSession(status: "complete" | "pending" = "complete", ageDays = 30, id = Bun.randomUUIDv7()) {
		const file = await writeSession(id, status);
		const lines = (await Bun.file(file).text()).split("\n");
		lines.splice(1, 0, filler.trimEnd());
		await Bun.write(file, lines.join("\n"));
		const artifact = path.join(file.slice(0, -".jsonl".length), "1.bash.log");
		await Bun.write(artifact, filler);
		await agePathSubMs(artifact, ageDays);
		await agePathSubMs(file, ageDays);
		return { file, artifact };
	}

	async function snapshot(file: string) {
		const stat = await fs.stat(file);
		return {
			bytes: await Bun.file(file).text(),
			mtimeNs: (await fs.stat(file, { bigint: true })).mtimeNs,
			allocated: stat.blocks * 512,
			size: stat.size,
		};
	}

	test.skipIf(supported)("reports the phase unsupported without touching sessions", async () => {
		const { file } = await writeIdleSession();
		const before = await snapshot(file);

		const result = await compressGc({ apply: true });

		expect(result.compress).toMatchObject({ supported: false, scanned: 0, compressed: 0, errors: [] });
		expect(await snapshot(file)).toEqual(before);
	});

	test.skipIf(!compresses)("--apply stores an idle session compressed with identical bytes and mtimes", async () => {
		const { file, artifact } = await writeIdleSession();
		const before = await Promise.all([snapshot(file), snapshot(artifact)]);

		const result = await compressGc({ apply: true });

		expect(result.compress).toMatchObject({
			supported: true,
			method,
			sessions: 1,
			wouldCompress: 2,
			compressed: 2,
			errors: [],
		});
		expect(result.compress?.allocatedAfter).toBeLessThan(result.compress?.allocatedBefore ?? 0);
		for (const [index, target] of [file, artifact].entries()) {
			const after = await snapshot(target);
			expect(after.bytes).toBe(before[index].bytes);
			expect(after.mtimeNs).toBe(before[index].mtimeNs);
			expect(after.allocated).toBeLessThan(after.size);
		}
		expect((await fs.readdir(path.dirname(file))).filter(name => name.startsWith(".omp-gc-compress-"))).toEqual([]);

		const rerun = await compressGc({ apply: true });
		expect(rerun.compress).toMatchObject({ wouldCompress: 0, compressed: 0 });
	});

	test("a session whose artifact tree cannot be read does not stop the run", async () => {
		fakeCompressionBackend();
		const broken = await writeIdleSession();
		// A file where the artifact directory belongs makes the tree scan fail with ENOTDIR.
		await fs.rm(path.dirname(broken.artifact), { recursive: true });
		await Bun.write(path.dirname(broken.artifact), "not a directory");
		await writeIdleSession();

		const result = await compressGc({ wal: true, apply: true });

		expect(result.compress).toMatchObject({ scanned: 2, sessions: 1, compressed: 2 });
		expect(result.compress?.errors).toEqual([expect.stringContaining(broken.file)]);
		expect(result.wal).toBeDefined();
	});

	test("a dry run reports candidates without rewriting them; --apply removes only the scratch dirs a killed run left", async () => {
		// Only the APFS copy-and-swap uses scratch directories.
		const batches = fakeCompressionBackend("apfs");
		const { file, artifact } = await writeIdleSession();
		const inSessions = path.join(path.dirname(file), ".omp-gc-compress-a1b2c3");
		const inArchive = path.join(archiveDir(), "x", ".omp-gc-compress-d4e5f6");
		for (const dir of [inSessions, inArchive]) {
			await Bun.write(path.join(dir, ".omp-gc-compress-owner"), "");
			await Bun.write(path.join(dir, "copy.jsonl"), filler);
		}
		// An artifact that merely shares the name carries no owner marker.
		const userArtifact = path.join(path.dirname(artifact), ".omp-gc-compress-notes", "keep.txt");
		await Bun.write(userArtifact, "keep");

		const before = await snapshot(file);

		const dryRun = await compressGc();
		expect(dryRun.compress).toMatchObject({ sessions: 1, wouldCompress: 2, compressed: 0, leftoverScratchDirs: 2 });
		expect(batches).toEqual([]);
		expect(await snapshot(file)).toEqual(before);
		expect(await exists(path.join(inSessions, "copy.jsonl"))).toBe(true);

		const applied = await compressGc({ apply: true });
		expect(applied.compress).toMatchObject({ leftoverScratchDirs: 2, compressed: 2, errors: [] });
		for (const dir of [inSessions, inArchive]) expect(await fs.exists(dir)).toBe(false);
		expect(await Bun.file(userArtifact).text()).toBe("keep");
	});

	test.skipIf(!apfsCompresses)("a failed batch still counts its files as allocated afterwards", async () => {
		const { file, artifact } = await writeIdleSession();
		const artifactBefore = await snapshot(artifact);
		// A read-only artifact dir cannot hold the scratch copy, so only the transcript compresses.
		await fs.chmod(path.dirname(artifact), 0o555);
		let result: GcResult;
		try {
			result = await compressGc({ apply: true });
		} finally {
			await fs.chmod(path.dirname(artifact), 0o755);
		}

		expect(result.compress).toMatchObject({ wouldCompress: 2, compressed: 1 });
		expect(result.compress?.errors).toHaveLength(1);
		const transcriptAfter = (await fs.stat(file)).blocks * 512;
		expect(result.compress?.allocatedAfter).toBe(transcriptAfter + artifactBefore.allocated);
		expect(await snapshot(artifact)).toEqual(artifactBefore);
	});

	test("leaves recent, leased, and nested-live sessions uncompressed", async () => {
		const batches = fakeCompressionBackend();
		const recent = await writeIdleSession("complete", 1);
		// Unique per run: the lease is machine-wide.
		const heldId = Bun.randomUUIDv7();
		const held = await writeIdleSession("complete", 30, heldId);
		const parent = await writeIdleSession();
		const nestedId = Bun.randomUUIDv7();
		// `--session` opens any path, so the transcript is found by its header, not its name.
		const nested = path.join(path.dirname(parent.artifact), "0-subagent.log");
		const nestedHeader = JSON.stringify({ type: "session", version: 3, id: nestedId, timestamp: TS });
		// Leading JSON whitespace still parses as a header, so it must not hide the transcript.
		await Bun.write(nested, `\n  ${nestedHeader}\n${filler}`);
		await agePathSubMs(nested, 30);
		const targets = [recent, held, parent].flatMap(session => [session.file, session.artifact]).concat(nested);
		const before = await Promise.all(targets.map(snapshot));

		const result = await withLease(heldId, held.file, () =>
			withLease(nestedId, nested, () => compressGc({ apply: true })),
		);

		expect(result.compress).toMatchObject({ scanned: 3, skippedLive: 2, wouldCompress: 0, compressed: 0 });
		expect(batches).toEqual([]);
		expect(await Promise.all(targets.map(snapshot))).toEqual(before);
	});

	test("compresses idle sessions whose last turn was interrupted or whose artifacts copy the transcript", async () => {
		const batches = fakeCompressionBackend();
		const interrupted = await writeIdleSession("pending");
		const copied = await writeIdleSession();
		// A plain copy keeps the parent's session id; leasing that id twice must not read as live.
		const copy = path.join(path.dirname(copied.artifact), "backup.jsonl");
		await fs.copyFile(copied.file, copy);
		await agePathSubMs(copy, 30);

		const result = await compressGc({ apply: true });

		expect(result.compress).toMatchObject({ skippedLive: 0, compressed: 5 });
		const expected = [interrupted.file, interrupted.artifact, copied.file, copied.artifact, copy];
		expect(batches.flat().sort()).toEqual(expected.sort());
	});

	test("a dry run reads past a large JSON artifact with no session header", async () => {
		fakeCompressionBackend();
		const { artifact } = await writeIdleSession();
		// Pretty-printed JSON opens like a record but completes none within the header
		// read cap, and the file continues well past it.
		const output = path.join(path.dirname(artifact), "2.mcp_search.log");
		await Bun.write(output, `{\n  "results": [\n${'    "row",\n'.repeat(160_000)}    "end"\n  ]\n}\n`);
		await agePathSubMs(output, 30);

		const result = await compressGc();

		expect(result.compress).toMatchObject({ skippedLive: 0, sessions: 1, wouldCompress: 3, errors: [] });
	});

	test("--compress-after-days overrides gc.compressAfterDays", async () => {
		fakeCompressionBackend();
		await writeConfig(root, { compressAfterDays: 60 });
		await writeIdleSession("complete", 30);

		const configured = await compressGc();
		const overridden = await compressGc({ compressAfterDays: 7 });

		expect(configured.compress?.wouldCompress).toBe(0);
		expect(overridden.compress?.wouldCompress).toBe(2);
	});

	test.skipIf(!compresses)(
		"the background run compresses idle sessions, then waits a day before running again",
		async () => {
			const { file, artifact } = await writeIdleSession();
			const logPath = path.join(root, GC_AUTO_COMPRESS_LOG);

			const child = await scheduleGcAutoCompress(root);
			expect(await child?.exited).toBe(0);
			for (const target of [file, artifact]) {
				const after = await snapshot(target);
				expect(after.allocated).toBeLessThan(after.size);
			}
			expect(await Bun.file(logPath).text()).toContain("compress: 2/2 files in 1 sessions");

			expect(await scheduleGcAutoCompress(root)).toBeUndefined();

			const lastRun = (Date.now() - GC_AUTO_COMPRESS_INTERVAL_MS - 60_000) / 1000;
			await fs.utimes(logPath, lastRun, lastRun);
			const next = await scheduleGcAutoCompress(root);
			expect(await next?.exited).toBe(0);
			expect(await Bun.file(logPath).text()).toContain("compress: 0/0 files in 0 sessions");
		},
		60_000,
	);

	test.skipIf(!compresses)(
		"simultaneous launches start one background run and keep its summary",
		async () => {
			await writeIdleSession();
			const logPath = path.join(root, GC_AUTO_COMPRESS_LOG);
			const lastRun = (Date.now() - GC_AUTO_COMPRESS_INTERVAL_MS - 60_000) / 1000;
			await Bun.write(logPath, "previous run\n");
			await fs.utimes(logPath, lastRun, lastRun);

			const launched = (await Promise.all([1, 2, 3].map(() => scheduleGcAutoCompress(root)))).filter(
				child => child !== undefined,
			);

			expect(launched).toHaveLength(1);
			expect(await launched[0].exited).toBe(0);
			const log = await Bun.file(logPath).text();
			expect(log).toContain("compress: 2/2 files in 1 sessions");
			expect(log).not.toContain("GC already running");
		},
		60_000,
	);

	test("--apply on a volume whose compression shrinks nothing leaves sessions alone", async () => {
		const batches = fakeCompressionBackend();
		spyOn(gcCompress, "compressionWorks").mockResolvedValue(false);
		const { file } = await writeIdleSession();
		const before = await snapshot(file);

		const result = await compressGc({ apply: true });

		expect(result.compress).toMatchObject({ supported: true, scanned: 0, wouldCompress: 0, compressed: 0 });
		expect(batches).toEqual([]);
		expect(result.compress?.probeFailure).toContain("stored a compressible probe file uncompressed");
		expect(await snapshot(file)).toEqual(before);
	});

	test("omp gc --compress --apply fails when the compression probe cannot run", async () => {
		// A supported volume, but no sessions directory to hold the probe's scratch dir.
		spyOn(gcCompress, "compressMethod").mockResolvedValue("ntfs");
		await runCli(["gc", "--agent-dir", root, "--compress", "--apply"]);

		const stderr = stderrWrites.join("");
		expect(process.exitCode).toBe(1);
		expect(stderr).toContain("GC completed with 1 error:");
		expect(stderr).toContain("compress: compression probe: ENOENT");
		expect(writes.join("")).not.toContain("compress skipped");
	});

	test("the compression probe throws when the compression tool fails instead of reporting no compression", async () => {
		// The other platform's tool is absent here, so its batch reports a command failure.
		const absentTool = process.platform === "win32" ? "apfs" : "ntfs";

		await expect(gcCompress.compressionWorks(root, absentTool)).rejects.toThrow(
			absentTool === "apfs" ? "ditto exited" : "compact exited",
		);
	});

	test.skipIf(supported)("the background run never starts without filesystem compression", async () => {
		const { file } = await writeIdleSession();
		const before = await snapshot(file);

		expect(await scheduleGcAutoCompress(root)).toBeUndefined();
		expect(await Bun.file(path.join(root, GC_AUTO_COMPRESS_LOG)).text()).toContain("compress skipped: unsupported");
		expect(await snapshot(file)).toEqual(before);
	});

	test("the background run stamps its log when the agent dir does not exist yet", async () => {
		// The launch claims the run with a lock beside the log, and that lock is a file in the
		// log's directory, so the launch makes the directory before it takes the lock.
		const agentDir = path.join(root, "agent-not-made-yet");
		const volume = spyOn(gcCompress, "compressMethod").mockResolvedValue(undefined);
		try {
			expect(await scheduleGcAutoCompress(agentDir)).toBeUndefined();
		} finally {
			volume.mockRestore();
		}

		expect(await Bun.file(path.join(agentDir, GC_AUTO_COMPRESS_LOG)).text()).toContain(
			"compress skipped: unsupported",
		);
	});
});

describe("runGcCommand replay data stripping", () => {
	const ANTHROPIC = { api: "anthropic-messages", provider: "anthropic", model: "claude-opus-4-5" };
	const line = (record: unknown) => JSON.stringify(record);
	type Fields = Record<string, unknown>;
	const messageLine = (message: Fields, entry: Fields = {}) => line({ type: "message", ...entry, message });
	const assistant = (content: unknown[], extra: Fields = {}, entry: Fields = {}) =>
		messageLine({ role: "assistant", ...ANTHROPIC, stopReason: "stop", content, ...extra }, entry);
	/** An assistant entry serialized with `message` before `type` and `content` before `role`. */
	const reorderedAssistant = (id: string, parentId: string, content: unknown[], stopReason: string) =>
		line({ id, parentId, message: { content, role: "assistant", ...ANTHROPIC, stopReason }, type: "message" });
	const toolResult = (toolCallId: string, content: unknown[] = [{ type: "text", text: "ok" }], entry: Fields = {}) =>
		messageLine({ role: "toolResult", toolCallId, toolName: "read", isError: false, content }, entry);
	const prompt = (text: string, entry: Fields = {}) =>
		messageLine({ role: "user", content: [{ type: "text", text }] }, entry);
	const thinking = (text: string, sig: string) => ({ type: "thinking", thinking: text, thinkingSignature: sig });
	/** A read call as stored after stripping; `readCall` adds its replay signature. */
	const stripCall = (id: string, file: string) => ({ type: "toolCall", id, name: "read", arguments: { path: file } });
	const readCall = (id: string, file: string) => ({ ...stripCall(id, file), thoughtSignature: "c2ln" });
	const stripGc = (flags: GcCommandFlags = {}) => gc({ strip: true, apply: true, ...flags });
	const contentOf = (record: string) => JSON.parse(record).message.content;
	const readLines = async (file: string) => (await Bun.file(file).text()).split("\n").slice(0, -1);
	const transcriptPath = (id: string) => path.join(sessionsDir(), `${id}.jsonl`);

	/**
	 * Two turns carrying replay data. The first is eligible. The second is the
	 * issue's latest turn — two signed tool-call responses joined by their tool
	 * results, which a provider replays as one assistant message and validates as
	 * a unit — followed by an aborted thinking-only response no replay sends.
	 */
	function replayLines(id: string): string[] {
		return [
			line(header(id)),
			assistant([{ ...thinking("earlier", "EqQBearly"), itemId: "rs_0" }, readCall("call_0", "p")], {
				stopReason: "toolUse",
			}),
			toolResult("call_0", [
				{
					type: "image",
					data: "",
					mimeType: "application/octet-stream",
					providerFile: { provider: "openai", id: "file_ref" },
				},
			]),
			// Replay state with no copy elsewhere: a reasoning source field, a text phase, a snapshot history.
			assistant(
				[
					thinking("field", "reasoning_content"),
					{ type: "text", text: "noted", textSignature: '{"v":1,"id":"msg_1","phase":"commentary"}' },
				],
				{ providerPayload: { type: "openaiResponsesHistory", provider: "openai-codex", items: [] } },
			),
			prompt("keep going"),
			assistant(
				[
					{ ...thinking("plan", "EqQBsigned"), itemId: "rs_1" },
					{ type: "redactedThinking", data: "EmwKencrypted" },
					{ ...readCall("call_1", "a"), partialArgs: '{"path":"a"}', streamIndex: 0 },
				],
				{
					stopReason: "toolUse",
					requestControls: { messageIndex: 1 },
					providerPayload: {
						type: "openaiResponsesHistory",
						provider: "openai-codex",
						dt: true,
						items: [{ type: "reasoning", encrypted_content: "gAAAA" }],
					},
				},
			),
			toolResult("call_1", [
				{ type: "image", data: "aGk=", mimeType: "image/png", providerFile: { provider: "openai", id: "file_1" } },
			]),
			assistant([{ ...thinking("second", "EqQBsecond"), itemId: "rs_2" }, readCall("call_2", "b")], {
				stopReason: "toolUse",
			}),
			toolResult("call_2"),
			assistant([thinking("", "EqQBcut")], { stopReason: "aborted" }),
		];
	}

	async function writeReplaySession(id: string, ageDays = 40): Promise<string> {
		return writeJsonl(transcriptPath(id), replayLines(id), ageDays);
	}

	function expectStripped(lines: string[], original: string[]): void {
		expect(lines).toHaveLength(original.length);
		expect(lines[0]).toBe(original[0]);
		// The earlier turn loses every piece of replay data it carried.
		expect(contentOf(lines[1])).toEqual([{ type: "thinking", thinking: "earlier" }, stripCall("call_0", "p")]);
		// Reference-only images and state with no copy elsewhere stay intact outside the kept turn.
		// The latest turn replays natively, so both of its signed responses keep
		// their blocks, its tool result keeps its uploaded-file reference, and its
		// request controls and cached history stay as they were.
		for (const index of [2, 3, 4, 5, 6, 7, 8]) expect(lines[index]).toBe(original[index]);
		// The aborted response after it never reaches a replay, so it is not kept.
		expect(contentOf(lines[9])).toEqual([{ type: "thinking", thinking: "" }]);
	}

	test("a trailing turn dropped on resume leaves the earlier turn latest", async () => {
		const id = Bun.randomUUIDv7();
		const lines = [
			line(header(id)),
			assistant([thinking("step 1", "EqQBstep1"), readCall("call_1", "a")], { stopReason: "toolUse" }),
			toolResult("call_1"),
			assistant([thinking("kept", "EqQBkept"), { type: "text", text: "answer" }]),
			prompt("one more"),
			// Failed with partial text: session-context drops it on resume, so it
			// must neither keep its signature nor displace the earlier turn.
			assistant([thinking("failed", "EqQBfail"), { type: "text", text: "partial output" }], { stopReason: "error" }),
			// Cut off before any content: dropped on replay too.
			assistant([thinking("", "EqQBcut")], { stopReason: "aborted" }),
		];
		const file = await writeJsonl(transcriptPath(id), lines, 40);

		const result = await stripGc();

		expect(result.strip).toMatchObject({ wouldStrip: 1, stripped: 1, records: 2 });
		const after = await readLines(file);
		for (const index of [1, 2, 3]) expect(after[index]).toBe(lines[index]);
		expect(contentOf(after[5])).toEqual([
			{ type: "thinking", thinking: "failed" },
			{ type: "text", text: "partial output" },
		]);
		expect(contentOf(after[6])).toEqual([{ type: "thinking", thinking: "" }]);
	});

	test("resume rules keep the latest turn across excluded commands, mid-loop compaction, branching, and key order", async () => {
		const id = Bun.randomUUIDv7();
		const lines = [
			line(header(id)),
			// Summarized away before firstKeptEntryId: stripped.
			assistant(
				[thinking("old", "EqQBold"), { type: "text", text: "old answer" }],
				{},
				{
					id: "pre_compact",
					parentId: null,
				},
			),
			// Retained by compaction (firstKeptEntryId = "turn_a"), with reordered keys.
			reorderedAssistant(
				"turn_a",
				"pre_compact",
				[thinking("step A", "EqQBsignedA"), { ...readCall("call_a", "a"), thoughtSignature: "c2lnA" }],
				"toolUse",
			),
			toolResult("call_a", undefined, { id: "tr_a", parentId: "turn_a" }),
			// Hidden `!!` command excluded from provider input: does not split the turn.
			messageLine(
				{ role: "bashExecution", command: "pwd", output: "/tmp", cancelled: false, excludeFromContext: true },
				{ id: "hidden_bash", parentId: "tr_a" },
			),
			// Mid-loop compaction retaining `turn_a`: summary is placed before `turn_a` on resume.
			line({
				type: "compaction",
				id: "compact_1",
				parentId: "hidden_bash",
				summary: "compacted prefix",
				firstKeptEntryId: "turn_a",
				tokensBefore: 1000,
			}),
			// Abandoned user prompt on a sibling branch in file order: not on the active path.
			prompt("abandoned branch", { id: "abandoned_user", parentId: "pre_compact" }),
			// Continues from `compact_1`, with reordered keys.
			reorderedAssistant(
				"turn_b",
				"compact_1",
				[thinking("step B", "EqQBsignedB"), { type: "text", text: "final answer" }],
				"stop",
			),
			// Off-branch response at the tail that preserves `activeLeafId: "turn_b"`: stripped.
			assistant(
				[thinking("abandoned", "EqQBabandoned"), { type: "text", text: "unused" }],
				{},
				{
					id: "off_branch",
					parentId: "abandoned_user",
					activeLeafId: "turn_b",
				},
			),
		];
		const file = await writeJsonl(transcriptPath(id), lines, 40);

		const result = await stripGc();

		expect(result.strip).toMatchObject({ wouldStrip: 1, stripped: 1, records: 2 });
		const after = await readLines(file);
		expect(contentOf(after[1])).toEqual([
			{ type: "thinking", thinking: "old" },
			{ type: "text", text: "old answer" },
		]);
		for (const index of [2, 3, 7]) expect(after[index]).toBe(lines[index]);
		expect(contentOf(after[8])).toEqual([
			{ type: "thinking", thinking: "abandoned" },
			{ type: "text", text: "unused" },
		]);
	});

	test("skips a transcript when a protected message loses its line index", async () => {
		const file = await writeReplaySession(Bun.randomUUIDv7());
		const before = await Bun.file(file).text();
		const realBuild = sessionContext.buildSessionContext;
		spyOn(sessionContext, "buildSessionContext").mockImplementation((...args) => {
			const built = realBuild(...args);
			return { ...built, messages: built.messages.map(message => structuredClone(message)) };
		});

		const result = await stripGc();

		expect(result.strip).toMatchObject({ scanned: 1, wouldStrip: 0, stripped: 0, records: 0, errors: [] });
		expect(await Bun.file(file).text()).toBe(before);
	});

	test("--apply strips idle transcripts except their latest replay turn, keeping mtimes and permissions", async () => {
		const id = Bun.randomUUIDv7();
		const file = await writeReplaySession(id);
		const subagentLines = [
			line(header(Bun.randomUUIDv7())),
			assistant([thinking("look", "EqQBsub")], { stopReason: "toolUse" }),
			toolResult("call_9"),
			prompt("and?"),
			assistant([{ type: "text", text: "found" }], { requestControls: { messageIndex: 3 } }),
		];
		const subagent = await writeJsonl(
			path.join(file.slice(0, -".jsonl".length), "0-Explore.jsonl"),
			subagentLines,
			40,
		);
		await fs.chmod(file, 0o600);
		await fs.chmod(subagent, 0o600);
		// Windows maps 0o600 to its own read/write bits; the contract is "unchanged by the rewrite".
		const before = await Promise.all([file, subagent].map(target => fs.stat(target)));

		const result = await stripGc();

		expect(result.strip).toMatchObject({
			scanned: 1,
			skippedLive: 0,
			wouldStrip: 2,
			stripped: 2,
			records: 3,
			errors: [],
		});
		expectStripped(await readLines(file), replayLines(id));
		const subagentAfter = await readLines(subagent);
		expect(contentOf(subagentAfter[1])).toEqual([{ type: "thinking", thinking: "look" }]);
		// The subagent's own latest turn replays natively too.
		expect(subagentAfter[4]).toBe(subagentLines[4]);
		for (const [index, target] of [file, subagent].entries()) {
			const stat = await fs.stat(target);
			expect(stat.mtimeMs).toBeCloseTo(before[index].mtimeMs, 0);
			expect(stat.mode).toBe(before[index].mode);
		}

		const rerun = await stripGc();
		expect(rerun.strip).toMatchObject({ wouldStrip: 0, stripped: 0 });
	});

	test("reduces a reasoning_details envelope to its reasoning field marker", async () => {
		const id = Bun.randomUUIDv7();
		const completions = { api: "openai-completions", provider: "openrouter", model: "google/gemini-3-pro-preview" };
		const envelope = (field?: string) =>
			JSON.stringify({
				reasoningDetails: [
					{ type: "reasoning.text", text: "plan", signature: "text-signature", index: 0 },
					{ type: "reasoning.encrypted", data: "encrypted-blob", id: "call_1", index: 1 },
				],
				...(field ? { field } : {}),
			});
		const lines = [
			line(header(id)),
			assistant([thinking("plan", envelope("reasoning")), readCall("call_1", "a")], {
				...completions,
				stopReason: "toolUse",
			}),
			toolResult("call_1"),
			assistant([thinking("noted", envelope())], completions),
			prompt("keep going"),
			assistant([{ type: "text", text: "done" }], completions),
		];
		const file = await writeJsonl(transcriptPath(id), lines, 40);

		const result = await stripGc();

		expect(result.strip).toMatchObject({ wouldStrip: 1, stripped: 1, records: 2, errors: [] });
		const after = await readLines(file);
		expect(contentOf(after[1])).toEqual([thinking("plan", "reasoning"), stripCall("call_1", "a")]);
		expect(contentOf(after[3])).toEqual([{ type: "thinking", thinking: "noted" }]);
		expect(after[5]).toBe(lines[5]);
	});

	test("a dry run rewrites nothing, and recent or leased sessions are never stripped", async () => {
		const idle = await writeReplaySession(Bun.randomUUIDv7());
		const recent = await writeReplaySession(Bun.randomUUIDv7(), 10);
		// Unique per run: the lease is machine-wide.
		const heldId = Bun.randomUUIDv7();
		const held = await writeReplaySession(heldId);
		const targets = [idle, recent, held];
		const readAll = () => Promise.all(targets.map(target => Bun.file(target).text()));
		const before = await readAll();

		const [dryRun, applied] = await withLease(heldId, held, async () => {
			const dry = await stripGc({ apply: false });
			expect(await readAll()).toEqual(before);
			return [dry, await stripGc()] as const;
		});

		expect(dryRun.strip).toMatchObject({ scanned: 3, skippedLive: 1, wouldStrip: 1, stripped: 0, records: 2 });
		expect(dryRun.strip?.bytes).toBeGreaterThan(0);
		expect(applied.strip).toMatchObject({ skippedLive: 1, wouldStrip: 1, stripped: 1 });
		expect(await Bun.file(recent).text()).toBe(before[1]);
		expect(await Bun.file(held).text()).toBe(before[2]);
	});

	test("archived sessions are stripped inside their gzip archive", async () => {
		const id = Bun.randomUUIDv7();
		const archive = path.join(archiveDir(), `${id}.jsonl.gz`);
		await Bun.write(archive, gzipSync(jsonl(replayLines(id))));
		await fs.chmod(archive, 0o600);
		await agePath(archive, 40);
		const { mode } = await fs.stat(archive);

		const result = await stripGc();

		expect(result.strip).toMatchObject({ scanned: 0, wouldStrip: 1, stripped: 1, errors: [] });
		expect((await fs.stat(archive)).mode).toBe(mode);
		const lines = gunzipSync(await Bun.file(archive).bytes())
			.toString()
			.split("\n")
			.slice(0, -1);
		expectStripped(lines, replayLines(id));
	});

	// A line holds JSON as deep as JSON.parse reads (400,000 levels); JSON.stringify gives out at 40,000.
	test("strips a turn whose tool call's arguments nest deeper than JSON.stringify recurses", async () => {
		const deepArguments = nestedChainJson();
		const id = Bun.randomUUIDv7();
		const file = transcriptPath(id);
		const lines = [
			line(header(id)),
			assistant(
				[
					{ type: "thinking", thinking: "earlier", thinkingSignature: "EqQBearly", itemId: "rs_0" },
					{ type: "toolCall", id: "call_0", name: "inspect", arguments: "DEEP", thoughtSignature: "c2ln" },
				],
				{ stopReason: "toolUse" },
			).replace('"DEEP"', deepArguments),
			toolResult("call_0"),
			prompt("keep going"),
			assistant([{ type: "text", text: "done" }]),
		];
		await writeJsonl(file, lines, 40);

		const result = await runGcCommand({ flags: { agentDir: root, strip: true, apply: true } });

		expect(result.strip).toMatchObject({ wouldStrip: 1, stripped: 1, records: 1, errors: [] });
		const after = (await Bun.file(file).text()).split("\n").slice(0, -1);
		expect(result.strip?.bytes).toBe(Buffer.byteLength(lines[1]) - Buffer.byteLength(after[1]));
		for (const index of [0, 2, 3, 4]) expect(after[index]).toBe(lines[index]);
		const [thinking, call] = JSON.parse(after[1]).message.content;
		expect(thinking).toEqual({ type: "thinking", thinking: "earlier" });
		expect(call.thoughtSignature).toBeUndefined();
		expect(nestingOf(call.arguments)).toEqual({ levels: DEEP_LEVELS, bottom: { leaf: "bottom" } });
	}, 20_000);

	test("a restored partial-error reply that is the latest surviving turn keeps its record", async () => {
		const id = Bun.randomUUIDv7();
		const file = path.join(getSessionsDir(root), "project", `${id}.jsonl`);
		const lines = [
			line(header(id)),
			prompt("first"),
			assistant([
				{ type: "thinking", thinking: "old", thinkingSignature: "EqQBold" },
				{ type: "text", text: "first answer" },
			]),
			prompt("second"),
			// Failed with partial text, then another prompt followed (which got an empty 429):
			// on resume, the partial reply is restored and is the last surviving assistant reply,
			// so gc --strip must protect its JSONL line rather than its carrier prompt's line.
			assistant(
				[
					{ type: "thinking", thinking: "partial", thinkingSignature: "EqQBpartial" },
					{ type: "text", text: "partial output" },
				],
				{
					stopReason: "error",
					requestControls: { messageIndex: 2, effort: { topLevel: "high", tail: "low" } },
				},
			),
			prompt("third"),
			assistant([], { stopReason: "error", errorStatus: 429 }),
		];
		await writeJsonl(file, lines, 40);

		const result = await runGcCommand({ flags: { agentDir: root, strip: true, apply: true } });

		expect(result.strip).toMatchObject({ wouldStrip: 1, stripped: 1, records: 1, errors: [] });
		const after = (await Bun.file(file).text()).split("\n").slice(0, -1);
		expect(JSON.parse(after[2]!).message.content).toEqual([
			{ type: "thinking", thinking: "old" },
			{ type: "text", text: "first answer" },
		]);
		expect(after[4]).toBe(lines[4]);
	});
});
