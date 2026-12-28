/**
 * The legacy session migration at a start (`computeDefaultSessionDir`): rows for what the reviews of the per-file
 * move found, each a scenario a start meets. A start in another process is a child running this file's worker test.
 */
import { afterEach, describe, expect, spyOn, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import * as natives from "@oh-my-pi/pi-natives";
import { findSessionFiles, listAllSessionsForPicker } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { readSessionHeaderId } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	computeDefaultSessionDir,
	resetSessionMigrationStateForTests,
} from "@oh-my-pi/pi-coding-agent/session/session-paths";
import {
	FileSessionStorage,
	heldJournalSpend,
	tryAcquireSessionLease,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import * as logger from "@oh-my-pi/pi-utils/logger";

const SCRATCH = os.tmpdir();
const PACKAGE_DIR = path.resolve(import.meta.dir, "..", "..");
const WORKER_ENV = "LEGACY_MIGRATION_WORKER_CASE";
const roots: string[] = [];

afterEach(() => {
	vi.restoreAllMocks();
	resetSessionMigrationStateForTests();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/** Home `<root>/u`, temp root `<root>/temp`; `~/x`, `~/y`, and `<root>/u-x` beside home, whose live name is `~/x`'s legacy name. */
interface Machine {
	root: string;
	home: string;
	temp: string;
	sessions: string;
	project: string;
	other: string;
	beside: string;
	/** `~/x`'s legacy name: `--<root>-u-x--`. */
	legacy: string;
	/** `~/x`'s bucket: `-x`. */
	target: string;
}

function mkdir(dir: string): string {
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}

function legacyDir(sessions: string, cwd: string): string {
	return path.join(sessions, `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
}

function machine(): Machine {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(SCRATCH, "omp-legacy-migration-")));
	roots.push(root);
	const home = mkdir(path.join(root, "u"));
	const sessions = mkdir(path.join(root, "sessions"));
	const project = mkdir(path.join(home, "x"));
	return {
		root,
		home,
		temp: mkdir(path.join(root, "temp")),
		sessions,
		project,
		other: mkdir(path.join(home, "y")),
		beside: mkdir(path.join(root, "u-x")),
		legacy: mkdir(legacyDir(sessions, project)),
		target: path.join(sessions, "-x"),
	};
}

function put(dir: string, name: string, bytes: string | Uint8Array): string {
	const file = path.join(dir, name);
	mkdir(path.dirname(file));
	fs.writeFileSync(file, bytes);
	return file;
}

function header(cwd: string, id: string, padding = 0): string {
	const extra = padding ? { legacyMetadata: "a".repeat(padding) } : {};
	return `${JSON.stringify({ type: "session", version: 3, id, timestamp: "2025-01-01T00:00:00.000Z", cwd, ...extra })}\n`;
}

/** A message entry `id`, as a writer appends it. */
function turn(id: string): string {
	return `${JSON.stringify({ type: "message", id, parentId: null, message: { role: "user", content: id } })}\n`;
}

/** The title slot omp writes first in a journal it writes whole since the slot exists; the header is the next line. */
const SLOT = serializeTitleSlot({ title: "a titled session", source: "user", updatedAt: "2025-01-01T00:00:00.000Z" });
/** The slot the release (66a77c47) writes first when it writes a session with no title again whole. */
const EMPTY_SLOT = serializeTitleSlot({ title: "", updatedAt: "2025-01-01T00:00:00.000Z" });

/** The records of the journal text `text` after its title slot, if it has one, each parsed. */
function recordsOf(text: string): Array<Record<string, unknown>> {
	const records = text
		.split("\n")
		.filter(line => line.trim() !== "")
		.map(line => JSON.parse(line) as Record<string, unknown>);
	return records[0]?.type === "title" ? records.slice(1) : records;
}

/** The journals in `dir`, by name. */
function journalsIn(dir: string): string[] {
	return fs.existsSync(dir)
		? fs
				.readdirSync(dir)
				.filter(name => name.endsWith(".jsonl"))
				.sort()
		: [];
}

function journal(dir: string, name: string, cwd: string, id = name, padding = 0): string {
	return put(dir, name, header(cwd, id, padding));
}

/** A session with one turn, as a listing shows it. */
function session(dir: string, name: string, cwd: string, id: string): string {
	const turn = { type: "message", id: `${id}-1`, parentId: null, timestamp: "2025-01-01T00:00:01.000Z" };
	return put(
		dir,
		name,
		`${header(cwd, id)}${JSON.stringify({ ...turn, message: { role: "user", content: "hi", timestamp: 1 } })}\n`,
	);
}

/** Give the journal `file` a spend summary of `cost`, as a session's writer publishes it. */
async function withSpend(file: string, cost: number): Promise<void> {
	await new FileSessionStorage().writeTextAtomic(file, fs.readFileSync(file, "utf8"), { spendCost: cost });
	expect(heldJournalSpend(file)?.cost).toBe(cost);
}

function read(dir: string, name: string): string | null {
	const file = path.join(dir, name);
	return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
}

/** Whether a name exists, without following a final symbolic link. */
function named(file: string): boolean {
	return fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
}

function present(dir: string, names: string[]): Record<string, boolean> {
	return Object.fromEntries(names.map(name => [name, fs.existsSync(path.join(dir, name))]));
}

function left(dir: string): string[] | "removed" {
	return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : "removed";
}

/** One omp start in `cwd`: a new process's state, `m`'s home and temp root. */
function start(m: { home: string; temp: string; sessions: string }, cwd: string): string {
	resetSessionMigrationStateForTests();
	vi.spyOn(os, "homedir").mockReturnValue(m.home);
	vi.spyOn(os, "tmpdir").mockReturnValue(m.temp);
	return computeDefaultSessionDir(cwd, new FileSessionStorage(), m.sessions);
}

function withPlatform<T>(platform: NodeJS.Platform, run: () => T): T {
	const own = Object.getOwnPropertyDescriptor(process, "platform")!;
	Object.defineProperty(process, "platform", { ...own, value: platform });
	try {
		return run();
	} finally {
		Object.defineProperty(process, "platform", own);
	}
}

/** `stats` as a volume that reports other ids would give it; its methods still answer for the real entry. */
function withIds<T extends object>(stats: T, ids: { dev?: bigint; ino?: bigint }): T {
	return new Proxy(stats, {
		get(target, key) {
			if (key === "dev" && ids.dev !== undefined) return ids.dev;
			if (key === "ino" && ids.ino !== undefined) return ids.ino;
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

/** How many journals in `dirs` a run opens: each open of a `.jsonl` there reads its header. */
function headerReads(dirs: readonly string[], run: () => void): number {
	const open = fs.openSync;
	let reads = 0;
	const spy = spyOn(fs, "openSync").mockImplementation(((file: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) => {
		if (typeof file === "string" && dirs.includes(path.dirname(file)) && file.endsWith(".jsonl")) reads++;
		return open(file, flags ?? "r", mode);
	}) as typeof fs.openSync);
	try {
		run();
	} finally {
		spy.mockRestore();
	}
	return reads;
}

/** A session with an artifact directory, a publish gate and a rewrite backup. */
function seed(dir: string, cwd: string): string {
	const source = journal(dir, "move.jsonl", cwd, "source");
	put(dir, "move/artifact", "artifact");
	put(dir, ".move.jsonl.lock.os", "gate");
	put(dir, "move.jsonl.123.bak", "backup");
	return source;
}

function whole(from: string, to: string): Record<string, unknown> {
	return {
		oldJournal: fs.existsSync(path.join(from, "move.jsonl")),
		journal: fs.existsSync(path.join(to, "move.jsonl")),
		artifact: read(to, "move/artifact"),
		gate: read(to, ".move.jsonl.lock.os"),
		backup: read(to, "move.jsonl.123.bak"),
	};
}
const WHOLE = { oldJournal: false, journal: true, artifact: "artifact", gate: "gate", backup: "backup" };

/** A pause (or a kill) of a child start at the hard link that moves `source`. */
interface Hook {
	source: string;
	when: "before" | "after";
	signal: string;
	release: string;
	kill?: boolean;
}

/** A kill of a child start at the unlink of `file`: after it (`unlink`), or in place of it. */
interface Stop {
	file: string;
	unlink: boolean;
	signal: string;
}

interface WorkerCase {
	home: string;
	temp: string;
	sessions: string;
	cwd: string;
	hook?: Hook;
	stop?: Stop;
}

// A start in its own process: the child runs this file with only this test, and pauses or dies at the hard link
// that moves `hook.source`, or dies at the unlink of `stop.file`.
const workerCase = process.env[WORKER_ENV];
if (workerCase) {
	test("legacy migration worker", () => {
		const config = JSON.parse(workerCase) as WorkerCase;
		const hook = config.hook;
		if (hook) {
			const link = fs.linkSync;
			const pause = new Int32Array(new SharedArrayBuffer(4));
			spyOn(fs, "linkSync").mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
				if (String(from) !== hook.source) return link(from, to);
				if (hook.when === "after") link(from, to);
				fs.writeFileSync(hook.signal, JSON.stringify({ from: String(from), to: String(to) }));
				if (hook.kill) process.kill(process.pid, "SIGKILL");
				const deadline = Date.now() + 25_000;
				while (!fs.existsSync(hook.release)) {
					if (Date.now() >= deadline) throw new Error("the test did not release the migration");
					Atomics.wait(pause, 0, 0, 10);
				}
				if (hook.when === "before") link(from, to);
			}) as typeof fs.linkSync);
		}
		const stop = config.stop;
		if (stop) {
			const unlink = fs.unlinkSync;
			spyOn(fs, "unlinkSync").mockImplementation(((file: fs.PathLike) => {
				if (String(file) !== stop.file) return unlink(file);
				if (stop.unlink) unlink(file);
				fs.writeFileSync(stop.signal, String(file));
				process.kill(process.pid, "SIGKILL");
			}) as typeof fs.unlinkSync);
		}
		start(config, config.cwd);
	});
}

/** A start in a process of its own. */
type StartProcess = Bun.Subprocess<"ignore", "pipe", "pipe">;

function spawnStart(m: Omit<WorkerCase, "cwd">, cwd: string, hook?: Hook, stop?: Stop): StartProcess {
	const config: WorkerCase = { home: m.home, temp: m.temp, sessions: m.sessions, cwd, hook, stop };
	return Bun.spawn(
		[process.execPath, "test", "--timeout", "40000", import.meta.path, "-t", "^legacy migration worker$"],
		{
			cwd: PACKAGE_DIR,
			env: { ...process.env, [WORKER_ENV]: JSON.stringify(config) },
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		},
	);
}

async function finished(child: StartProcess): Promise<void> {
	const [code, out, err] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	if (code !== 0) throw new Error(`start exited ${code}\n${out}\n${err}`);
}

function hookOn(m: Machine, source: string, when: Hook["when"], kill = false): Hook {
	const control = mkdir(path.join(m.root, "control"));
	return { source, when, kill, signal: path.join(control, "linked"), release: path.join(control, "release") };
}

/** Wait until the child reaches the journal's link, or fail when it exits first. */
async function reached(hook: Hook, child: StartProcess): Promise<void> {
	const ready = Promise.withResolvers<void>();
	const check = () => {
		if (fs.existsSync(hook.signal)) ready.resolve();
	};
	const watcher = fs.watch(path.dirname(hook.signal), check);
	try {
		check();
		await Promise.race([
			ready.promise,
			child.exited.then(() => {
				check();
				if (!fs.existsSync(hook.signal)) throw new Error("the start exited before it reached the journal's link");
			}),
		]);
	} finally {
		watcher.close();
	}
}

/** A start in `cwd`, in a process of its own, killed at the unlink of `file` (after it, with `unlink`). */
async function crash(m: Machine, cwd: string, file: string, unlink: boolean): Promise<void> {
	const signal = path.join(mkdir(path.join(m.root, "control")), "stopped");
	const child = spawnStart(m, cwd, undefined, { file, unlink, signal });
	const [, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
	if (!fs.existsSync(signal)) throw new Error(`UNKNOWN: the start did not reach the unlink of ${file}\n${err}`);
	expect({ at: fs.readFileSync(signal, "utf8"), signal: child.signalCode }).toEqual({ at: file, signal: "SIGKILL" });
}

describe("one migrator at a time", () => {
	test("a start that finds another migrating skips migration, and the next start migrates", () => {
		const m = machine();
		journal(m.legacy, "s.jsonl", m.project);
		const held = natives.FileLock.tryAcquire(path.join(m.sessions, ".legacy-migration.lock"));
		let during: Record<string, boolean>;
		try {
			expect(held.acquired).toBe(true);
			start(m, m.other);
			during = {
				legacy: fs.existsSync(path.join(m.legacy, "s.jsonl")),
				moved: fs.existsSync(path.join(m.target, "s.jsonl")),
			};
		} finally {
			held.release();
		}
		start(m, m.other);
		// The old name goes at the start after the one that placed the new name: the old name was quiet for a start.
		start(m, m.other);
		const after = {
			legacy: fs.existsSync(path.join(m.legacy, "s.jsonl")),
			moved: fs.existsSync(path.join(m.target, "s.jsonl")),
		};
		expect({ during, after }).toEqual({
			during: { legacy: true, moved: false },
			after: { legacy: false, moved: true },
		});
	});

	for (const when of ["before", "after"] as const) {
		test(`a start while another process is at a journal's link (${when}) returns, and the session ends up whole`, async () => {
			const m = machine();
			const source = seed(m.legacy, m.project);
			const ino = fs.statSync(source).ino;
			const hook = hookOn(m, source, when);
			const mover = spawnStart(m, m.other, hook);
			let during: string;
			try {
				await reached(hook, mover);
				during = start(m, m.project);
			} finally {
				fs.writeFileSync(hook.release, "go");
				await finished(mover);
			}
			// The old names go once quiet for a start.
			start(m, m.other);
			expect({
				during,
				state: whole(m.legacy, m.target),
				ino: fs.statSync(path.join(m.target, "move.jsonl")).ino,
			}).toEqual({
				during: m.target,
				state: WHOLE,
				ino,
			});
		}, 60_000);
	}

	test("two homes' legacy sessions of one name, moved at once, lose neither journal", async () => {
		const m = machine();
		const alias = path.join(m.root, "alias");
		fs.symlinkSync(m.home, alias, "dir");
		const aliasProject = path.join(alias, "x");
		const aliasLegacy = legacyDir(m.sessions, aliasProject);
		const source = seed(m.legacy, m.project);
		journal(aliasLegacy, "move.jsonl", aliasProject, "alias-source");
		const sources = [read(m.legacy, "move.jsonl"), read(aliasLegacy, "move.jsonl")];
		const hook = hookOn(m, source, "before");
		const mover = spawnStart(m, m.other, hook);
		try {
			await reached(hook, mover);
			start({ ...m, home: alias }, m.other);
		} finally {
			fs.writeFileSync(hook.release, "go");
			await finished(mover);
		}
		start({ ...m, home: alias }, m.other);
		const found = [read(m.legacy, "move.jsonl"), read(aliasLegacy, "move.jsonl"), read(m.target, "move.jsonl")];
		expect(found.filter((text): text is string => text !== null).sort()).toEqual((sources as string[]).sort());
	}, 60_000);

	test("the starts of two spellings of one sessions root take one lock", () => {
		const m = machine();
		const alias = path.join(m.root, "sessions-alias");
		fs.symlinkSync(m.sessions, alias, "dir");
		const acquire = natives.FileLock.tryAcquire.bind(natives.FileLock);
		const locks: string[] = [];
		spyOn(natives.FileLock, "tryAcquire").mockImplementation((lock: string) => {
			locks.push(lock);
			return acquire(lock);
		});
		start(m, m.other);
		start({ ...m, sessions: alias }, m.other);
		expect({ taken: locks.length, distinct: new Set(locks).size }).toEqual({ taken: 2, distinct: 1 });
	});

	test("on Windows, spellings of one sessions root that differ in case take one lock", () => {
		const m = machine();
		const alias = path.join(m.root, "sessions-alias");
		fs.symlinkSync(m.sessions, alias, "dir");
		// Windows can give one directory back in another case (a drive letter, a share name); the mutex is named
		// from the text.
		const realpath = fs.realpathSync;
		spyOn(fs, "realpathSync").mockImplementation(((name: fs.PathLike, options?: unknown) =>
			String(name) === alias
				? m.sessions.toUpperCase()
				: realpath(name, options as never)) as typeof fs.realpathSync);
		const locks: string[] = [];
		spyOn(natives.FileLock, "tryAcquire").mockImplementation((lock: string) => {
			locks.push(lock);
			return { acquired: false, release() {} } as unknown as natives.FileLock;
		});
		withPlatform("win32", () => {
			start(m, m.other);
			start({ ...m, sessions: alias }, m.other);
		});
		expect({ taken: locks.length, distinct: new Set(locks).size }).toEqual({ taken: 2, distinct: 1 });
	});
});

describe("a bucket that is its destination under another name", () => {
	test("a legacy name that links to the live bucket keeps its sessions there", () => {
		const m = machine();
		fs.rmdirSync(m.legacy);
		const live = mkdir(m.target);
		journal(live, "s.jsonl", m.project, "keep-me");
		put(live, ".s.jsonl.lock.os", "gate");
		const bytes = read(live, "s.jsonl");
		fs.symlinkSync(live, m.legacy, "dir");
		start(m, m.other);
		expect({ journal: read(live, "s.jsonl"), gate: read(live, ".s.jsonl.lock.os") }).toEqual({
			journal: bytes,
			gate: "gate",
		});
	});

	test("a start in the project with an aliased legacy name keeps its sessions there", () => {
		const m = machine();
		fs.rmdirSync(m.legacy);
		const live = mkdir(m.target);
		journal(live, "s.jsonl", m.project, "keep-me");
		const bytes = read(live, "s.jsonl");
		fs.symlinkSync(live, m.legacy, "dir");
		start(m, m.project);
		expect(read(live, "s.jsonl")).toEqual(bytes);
	});

	test("an aliased bucket whose journal has another hard link keeps it, says why, and a repeat start reads none", () => {
		const m = machine();
		fs.rmdirSync(m.legacy);
		const live = mkdir(m.target);
		const file = journal(live, "s.jsonl", m.project, "keep-me");
		// A second link elsewhere: the link count alone cannot tell the two names of the bucket apart.
		fs.linkSync(file, path.join(m.root, "elsewhere.jsonl"));
		const bytes = read(live, "s.jsonl");
		fs.symlinkSync(live, m.legacy, "dir");
		const warn = spyOn(logger, "warn");
		start(m, m.other);
		const said = warn.mock.calls.some(([message]) => String(message).includes("under another name"));
		const repeat = headerReads([m.legacy, live], () => start(m, m.project));
		expect({ journal: read(live, "s.jsonl"), said, repeat }).toEqual({ journal: bytes, said: true, repeat: 0 });
	});

	test("on a volume that gives one bucket another id under its other name, the link count keeps the journal, says why, and a repeat start reads none", async () => {
		const m = machine();
		fs.rmdirSync(m.legacy);
		const live = mkdir(m.target);
		const name = "2025-01-01T00-00-00-000Z_keep-me.jsonl";
		const bytes = fs.readFileSync(put(live, name, `${SLOT}${header(m.project, "keep-me")}`), "utf8");
		fs.symlinkSync(live, m.legacy, "dir");
		// Another project's legacy session, which the same starts still move.
		const w = mkdir(path.join(m.home, "w"));
		const wLegacy = mkdir(legacyDir(m.sessions, w));
		journal(wLegacy, "w.jsonl", w, "w-session");
		const stat = fs.statSync;
		let fooled = 0;
		spyOn(fs, "statSync").mockImplementation(((file: fs.PathLike, options?: fs.StatSyncOptions) => {
			const found = stat(file, options as never) as unknown as fs.BigIntStats | undefined;
			if (String(file) !== m.legacy || typeof found?.ino !== "bigint") return found;
			fooled++;
			return withIds(found, { ino: found.ino + 1n });
		}) as typeof fs.statSync);
		const warn = spyOn(logger, "warn");
		start(m, m.other);
		if (fooled === 0) throw new Error("UNKNOWN: the start never compared the two buckets' ids");
		const said = warn.mock.calls.some(([message]) =>
			String(message).includes("its journal's new name is its old name"),
		);
		// A start that took the one journal at the two names for two links would count it as placed and remove its old
		// name, the journal itself, once quiet.
		start(m, m.other);
		start(m, m.project);
		const repeat = headerReads([m.legacy, live], () => start(m, m.project));
		const listed = (await SessionManager.list(m.project, live, new FileSessionStorage())).map(info => info.id);
		expect({
			said,
			journal: read(live, name),
			listed,
			repeat,
			wMoved: read(path.join(m.sessions, "-w"), "w.jsonl"),
			wOld: named(path.join(wLegacy, "w.jsonl")),
		}).toEqual({
			said: true,
			journal: bytes,
			listed: ["keep-me"],
			repeat: 0,
			wMoved: header(w, "w-session"),
			wOld: false,
		});
	});

	for (const files of [false, true]) {
		test(`${files ? "" : "control: "}the journal stays after three starts on a volume that gives ${files ? "the bucket and every file in it" : "only the bucket"} other ids under its other name`, () => {
			const m = machine();
			fs.rmdirSync(m.legacy);
			const live = mkdir(m.target);
			const bytes = fs.readFileSync(put(live, "s.jsonl", `${SLOT}${header(m.project, "keep-me")}${turn("kept")}`));
			fs.symlinkSync(live, m.legacy, "dir");
			const under = (file: fs.PathLike) => String(file) === m.legacy || String(file).startsWith(m.legacy + path.sep);
			let fooledDir = 0;
			let fooledFiles = 0;
			// As sshfs without `use_ino` or cifs with `noserverino` can: every id under the bucket's other name differs.
			const shift = (file: fs.PathLike, found: unknown) => {
				const stats = found as { ino?: unknown } | undefined;
				if (!under(file) || stats === undefined) return found;
				if (String(file) === m.legacy) fooledDir++;
				else if (!files) return found;
				else fooledFiles++;
				const ino =
					typeof stats.ino === "bigint"
						? stats.ino + (1n << 40n)
						: typeof stats.ino === "number"
							? stats.ino + 2 ** 40
							: undefined;
				if (ino === undefined) return found;
				return new Proxy(stats, {
					get(target, key) {
						if (key === "ino") return ino;
						const value = Reflect.get(target, key, target);
						return typeof value === "function" ? value.bind(target) : value;
					},
				});
			};
			const stat = fs.statSync;
			const lstat = fs.lstatSync;
			spyOn(fs, "statSync").mockImplementation(((file: fs.PathLike, options?: fs.StatSyncOptions) =>
				shift(file, stat(file, options as never))) as typeof fs.statSync);
			spyOn(fs, "lstatSync").mockImplementation(((file: fs.PathLike, options?: fs.StatSyncOptions) =>
				shift(file, lstat(file, options as never))) as typeof fs.lstatSync);
			start(m, m.other);
			if (fooledDir === 0) throw new Error("UNKNOWN: the start never read the bucket's ids");
			if (files && fooledFiles === 0)
				throw new Error("UNKNOWN: the start never read a file's ids under the other name");
			start(m, m.other);
			start(m, m.other);
			vi.restoreAllMocks();
			expect({
				bytes: fs.readFileSync(path.join(live, "s.jsonl")).equals(bytes),
				journals: journalsIn(live),
			}).toEqual({
				bytes: true,
				journals: ["s.jsonl"],
			});
		});
	}

	for (const kind of [
		"stable ids, a second link",
		"other ids, one link",
		"other ids, a second link",
		"other ids, a journal that is a symbolic link",
	] as const) {
		test(`${kind.startsWith("stable") ? "control: " : ""}three starts leave the project's session listed in its one bucket under two names (${kind})`, async () => {
			const m = machine();
			fs.rmdirSync(m.legacy);
			const live = mkdir(m.target);
			fs.symlinkSync(live, m.legacy, "dir");
			const body = `${header(m.project, "aliased")}${turn("readable")}`;
			const target = path.join(live, "s.jsonl");
			const outside = path.join(m.root, "outside.jsonl");
			if (kind.endsWith("symbolic link")) {
				fs.writeFileSync(outside, body);
				fs.symlinkSync(outside, target);
			} else {
				fs.writeFileSync(target, body);
				if (kind.endsWith("second link")) fs.linkSync(target, outside);
			}
			const stat = fs.statSync;
			let compared = 0;
			spyOn(fs, "statSync").mockImplementation(((file: fs.PathLike, options?: fs.StatSyncOptions) => {
				const found = stat(file, options as never) as unknown as fs.BigIntStats | undefined;
				if (String(file) !== m.legacy || typeof found?.ino !== "bigint") return found;
				compared++;
				return kind.startsWith("stable") ? found : withIds(found, { ino: found.ino + 1n });
			}) as typeof fs.statSync);
			for (let i = 0; i < 3; i++) start(m, m.other);
			if (compared === 0) throw new Error("UNKNOWN: the start never compared the two buckets' ids");
			const listed = (await SessionManager.list(m.project, live, new FileSessionStorage())).map(info => info.id);
			expect({ bytes: read(live, "s.jsonl"), listed }).toEqual({ bytes: body, listed: ["aliased"] });
		});
	}
});

describe("never replace", () => {
	test("a journal name taken while the session moves keeps both journals' bytes", () => {
		const m = machine();
		const source = journal(m.legacy, "s.jsonl", m.project, "source");
		const sourceBytes = read(m.legacy, "s.jsonl");
		const occupant = header(m.project, "occupant");
		const arrive = (from: fs.PathLike) => {
			if (String(from) === source && !fs.existsSync(path.join(m.target, "s.jsonl")))
				put(m.target, "s.jsonl", occupant);
		};
		const link = fs.linkSync;
		const rename = fs.renameSync;
		spyOn(fs, "linkSync").mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
			arrive(from);
			return link(from, to);
		}) as typeof fs.linkSync);
		spyOn(fs, "renameSync").mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
			arrive(from);
			return rename(from, to);
		}) as typeof fs.renameSync);
		start(m, m.other);
		expect({ legacy: read(m.legacy, "s.jsonl"), target: read(m.target, "s.jsonl") }).toEqual({
			legacy: sourceBytes,
			target: occupant,
		});
	});

	test("a hashed bucket merge never replaces a journal that appears in the live bucket", () => {
		const m = machine();
		const outside = mkdir(path.join(m.root, "outside"));
		const live = start(m, outside);
		const hashed = mkdir(path.join(m.sessions, `abs-outside-${Bun.SHA256.hash(outside, "hex")}`));
		const source = journal(hashed, "h.jsonl", outside, "hashed");
		const sourceBytes = read(hashed, "h.jsonl");
		const occupant = header(outside, "occupant");
		const arrive = (from: fs.PathLike) => {
			if (String(from) === source && !fs.existsSync(path.join(live, "h.jsonl"))) put(live, "h.jsonl", occupant);
		};
		const link = fs.linkSync;
		const rename = fs.renameSync;
		spyOn(fs, "linkSync").mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
			arrive(from);
			return link(from, to);
		}) as typeof fs.linkSync);
		spyOn(fs, "renameSync").mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
			arrive(from);
			return rename(from, to);
		}) as typeof fs.renameSync);
		start(m, outside);
		const found = [read(hashed, "h.jsonl"), read(live, "h.jsonl")];
		expect(found.filter((text): text is string => text !== null).sort()).toEqual([sourceBytes!, occupant].sort());
	});

	test("a hashed bucket merge keeps a file at the live bucket's path, and the hashed session", () => {
		const m = machine();
		const hashed = mkdir(path.join(m.sessions, `home-x-${Bun.SHA256.hash(m.project, "hex")}`));
		const file = journal(hashed, "session.jsonl", m.project, "pre-hash");
		fs.rmSync(m.legacy, { recursive: true });
		fs.writeFileSync(m.target, "keep this file");
		try {
			start(m, m.project);
		} catch {
			// A file at the bucket's path makes the bucket fail to open, which a start reports.
		}
		expect({ bytes: read(m.sessions, "-x"), source: fs.existsSync(file) }).toEqual({
			bytes: "keep this file",
			source: true,
		});
	});

	test("a symbolic link to the journal made during its hard link cannot take the journal's place", () => {
		const m = machine();
		const source = journal(m.legacy, "s.jsonl", m.project, "source");
		const bytes = read(m.legacy, "s.jsonl");
		const target = path.join(m.target, "s.jsonl");
		const link = fs.linkSync;
		let injected = 0;
		spyOn(fs, "linkSync").mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
			if (String(from) === source && String(to) === target) {
				injected++;
				fs.symlinkSync(source, target);
			}
			return link(from, to);
		}) as typeof fs.linkSync);
		start(m, m.other);
		if (injected === 0) throw new Error("UNKNOWN: the start never linked the journal");
		expect({ source: read(m.legacy, "s.jsonl"), targetReadable: fs.existsSync(target) }).toEqual({
			source: bytes,
			targetReadable: true,
		});
	});

	test("a destination journal name that holds another file with two links refuses the session", () => {
		const m = machine();
		journal(m.legacy, "s.jsonl", m.project, "source");
		const sourceBytes = read(m.legacy, "s.jsonl");
		const foreign = journal(m.target, "s.jsonl", m.project, "foreign");
		fs.linkSync(foreign, path.join(m.root, "foreign-elsewhere.jsonl"));
		start(m, m.other);
		// A start that took the file there for the session's own would count the source as placed and remove it once quiet.
		start(m, m.other);
		start(m, m.other);
		expect({ legacy: read(m.legacy, "s.jsonl"), target: read(m.target, "s.jsonl") }).toEqual({
			legacy: sourceBytes,
			target: header(m.project, "foreign"),
		});
	});

	test("two files whose ids differ only past 2^53 are two files", () => {
		const m = machine();
		const source = journal(m.legacy, "s.jsonl", m.project, "source");
		const sourceBytes = read(m.legacy, "s.jsonl");
		const foreign = journal(m.target, "s.jsonl", m.project, "foreign");
		fs.linkSync(foreign, path.join(m.root, "foreign-elsewhere.jsonl"));
		// NTFS file ids run to 64 bits; as JavaScript numbers these two would be one.
		const ids = new Map([
			[source, 2n ** 53n],
			[foreign, 2n ** 53n + 1n],
		]);
		const lstat = fs.lstatSync;
		let asked = 0;
		spyOn(fs, "lstatSync").mockImplementation(((file: fs.PathLike, options?: fs.StatSyncOptions) => {
			const found = lstat(file, options as never) as unknown as fs.BigIntStats | undefined;
			const ino = ids.get(String(file));
			if (ino === undefined || typeof found?.ino !== "bigint") return found;
			asked++;
			return withIds(found, { dev: 7n, ino });
		}) as typeof fs.lstatSync);
		start(m, m.other);
		if (asked === 0) throw new Error("UNKNOWN: the start never compared the two files' ids");
		// A start that took the two files for one would count the source as placed and remove it once quiet.
		start(m, m.other);
		start(m, m.other);
		expect({ legacy: read(m.legacy, "s.jsonl"), target: read(m.target, "s.jsonl") }).toEqual({
			legacy: sourceBytes,
			target: header(m.project, "foreign"),
		});
	});
});

describe("an occupied destination refuses the session", () => {
	test("a journal name taken at the destination keeps the whole session where it is", () => {
		const m = machine();
		journal(m.legacy, "both.jsonl", m.project, "source");
		put(m.legacy, ".both.jsonl.lock.os", "gate");
		put(m.legacy, "both.jsonl.123.bak", "backup");
		put(m.legacy, "both/source", "legacy bytes");
		journal(m.target, "both.jsonl", m.project, "destination");
		put(m.target, "both/destination", "destination bytes");
		start(m, m.other);
		const names = ["both.jsonl", ".both.jsonl.lock.os", "both.jsonl.123.bak", "both/source"];
		expect({
			legacy: present(m.legacy, names),
			target: read(m.target, "both.jsonl"),
			theirs: read(m.target, "both/destination"),
			placed: present(m.target, names.slice(1)),
		}).toEqual({
			legacy: Object.fromEntries(names.map(name => [name, true])),
			target: header(m.project, "destination"),
			theirs: "destination bytes",
			placed: Object.fromEntries(names.slice(1).map(name => [name, false])),
		});
	});

	test("an artifact directory of another session at the destination keeps the session's own artifact with it", () => {
		const m = machine();
		journal(m.legacy, "same.jsonl", m.project);
		put(m.legacy, "same/artifact", "belongs to the source");
		put(m.target, "same/artifact", "belongs to a different session");
		start(m, m.other);
		expect({
			migrated: fs.existsSync(path.join(m.target, "same.jsonl")),
			own: read(m.legacy, "same/artifact"),
			theirs: read(m.target, "same/artifact"),
		}).toEqual({
			migrated: false,
			own: "belongs to the source",
			theirs: "belongs to a different session",
		});
	});

	test("an empty directory at the destination's artifact path refuses the whole session", () => {
		const m = machine();
		const source = journal(m.legacy, "s.jsonl", m.project);
		put(m.legacy, "s/payload", "new");
		const occupied = mkdir(path.join(m.target, "s"));
		const inode = fs.statSync(occupied, { bigint: true }).ino;
		start(m, m.other);
		expect({
			inode: fs.statSync(occupied, { bigint: true }).ino,
			empty: fs.readdirSync(occupied),
			source: fs.existsSync(source),
			payload: read(m.legacy, "s/payload"),
		}).toEqual({ inode, empty: [], source: true, payload: "new" });
	});

	test("a spend summary at the destination without its journal still takes the name", async () => {
		const m = machine();
		const source = journal(m.legacy, "s.jsonl", m.project);
		await withSpend(source, 3.125);
		const spend = put(m.target, "s.jsonl.spend", "previous bytes");
		start(m, m.other);
		expect({ bytes: fs.readFileSync(spend, "utf8"), source: fs.existsSync(source) }).toEqual({
			bytes: "previous bytes",
			source: true,
		});
	});

	test("control: a free companion path moves with its journal", () => {
		const m = machine();
		journal(m.legacy, "same.jsonl", m.project);
		put(m.legacy, "same/artifact", "belongs to the source");
		start(m, m.other);
		start(m, m.other);
		expect({ artifact: read(m.target, "same/artifact"), legacy: left(m.legacy) }).toEqual({
			artifact: "belongs to the source",
			legacy: "removed",
		});
	});

	for (const addon of ["unsupported", "missing"] as const) {
		test(`with no rename that refuses a taken name (${addon}), a directory still moves only to a free name`, () => {
			const m = machine();
			journal(m.legacy, "free.jsonl", m.project);
			put(m.legacy, "free/artifact", "free");
			journal(m.legacy, "taken.jsonl", m.project);
			put(m.legacy, "taken/artifact", "taken");
			mkdir(path.join(m.target, "taken"));
			spyOn(natives, "renameNoReplace").mockImplementation(() => {
				if (addon === "unsupported") return "unsupported";
				throw new Error("@oh-my-pi/pi-natives does not export `renameNoReplace`; rebuild it.");
			});
			const rename = fs.renameSync;
			const renamed: string[] = [];
			spyOn(fs, "renameSync").mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
				renamed.push(path.relative(m.sessions, String(from)));
				return rename(from, to);
			}) as typeof fs.renameSync);
			start(m, m.other);
			expect({
				free: read(m.target, "free/artifact"),
				freeJournal: fs.existsSync(path.join(m.target, "free.jsonl")),
				taken: read(m.legacy, "taken/artifact"),
				takenJournal: fs.existsSync(path.join(m.legacy, "taken.jsonl")),
				empty: fs.readdirSync(path.join(m.target, "taken")),
				fallback: renamed.includes(path.join(path.basename(m.legacy), "free")),
			}).toEqual({ free: "free", freeJournal: true, taken: "taken", takenJournal: true, empty: [], fallback: true });
		});
	}
});

describe("a move a start cut short is finished by the next start", () => {
	test("a start killed after linking a journal is finished by the next start, spend summary included", async () => {
		const m = machine();
		const source = seed(m.legacy, m.project);
		await withSpend(source, 0.25);
		const ino = fs.statSync(source).ino;
		const hook = hookOn(m, source, "after", true);
		const child = spawnStart(m, m.project, hook);
		await Promise.all([child.exited, new Response(child.stderr).text()]);
		const killed = {
			signal: child.signalCode,
			linked: fs.existsSync(hook.signal),
			artifact: read(m.target, "move/artifact"),
		};
		start(m, m.project);
		start(m, m.project);
		const dest = path.join(m.target, "move.jsonl");
		expect({
			killed,
			state: whole(m.legacy, m.target),
			ino: fs.statSync(dest).ino,
			spend: heldJournalSpend(dest)?.cost ?? null,
			oldSummary: fs.existsSync(`${source}.spend`),
		}).toEqual({
			killed: { signal: "SIGKILL", linked: true, artifact: "artifact" },
			state: WHOLE,
			ino,
			spend: 0.25,
			oldSummary: false,
		});
	}, 60_000);

	test("a start killed before a journal link's old name goes leaves one link at the next start", async () => {
		const m = machine();
		const body = journal(m.root, "body.jsonl", m.project);
		const source = path.join(m.legacy, "s.jsonl");
		fs.symlinkSync(body, source);
		start(m, m.other);
		await crash(m, m.other, source, false);
		const moved = path.join(m.target, "s.jsonl");
		const between = { source: fs.readlinkSync(source), moved: fs.readlinkSync(moved) };
		start(m, m.other);
		expect({ between, oldLink: named(source), moved: fs.readlinkSync(moved) }).toEqual({
			between: { source: body, moved: body },
			oldLink: false,
			moved: body,
		});
	}, 60_000);

	test("a start killed after the old spend summary's unlink keeps the summary at the next start", async () => {
		const m = machine();
		const source = journal(m.legacy, "s.jsonl", m.project);
		await withSpend(source, 3.125);
		start(m, m.other);
		await crash(m, m.other, `${source}.spend`, true);
		const moved = path.join(m.target, "s.jsonl");
		const between = { moved: fs.existsSync(moved), summary: fs.existsSync(`${moved}.spend`) };
		start(m, m.other);
		expect({ between, spend: heldJournalSpend(moved)?.cost ?? null }).toEqual({
			between: { moved: true, summary: true },
			spend: 3.125,
		});
	}, 60_000);

	test("a start killed after the old journal's unlink keeps its summary, for a bucket under the temp root in home", async () => {
		const m = machine();
		const temp = mkdir(path.join(m.home, "cache"));
		const cwd = mkdir(path.join(temp, "project"));
		const source = journal(legacyDir(m.sessions, cwd), "s.jsonl", cwd);
		await withSpend(source, 3.125);
		start({ ...m, temp }, m.other);
		await crash({ ...m, temp }, m.other, source, true);
		const moved = path.join(m.sessions, "-tmp-project", "s.jsonl");
		const between = { moved: fs.existsSync(moved), oldSummary: fs.existsSync(`${source}.spend`) };
		start({ ...m, temp }, m.other);
		expect({ between, spend: heldJournalSpend(moved)?.cost ?? null, oldSummary: named(`${source}.spend`) }).toEqual({
			between: { moved: true, oldSummary: true },
			spend: 3.125,
			oldSummary: false,
		});
	}, 60_000);

	test("a start killed after the old journal's unlink keeps its summary, for a session the repair sends out of home", async () => {
		const m = machine();
		const source = journal(mkdir(m.target), "s.jsonl", m.beside);
		await withSpend(source, 3.125);
		start(m, m.other);
		await crash(m, m.other, source, true);
		const moved = path.join(m.legacy, "s.jsonl");
		const between = { moved: fs.existsSync(moved), oldSummary: fs.existsSync(`${source}.spend`) };
		start(m, m.other);
		expect({ between, spend: heldJournalSpend(moved)?.cost ?? null, oldSummary: named(`${source}.spend`) }).toEqual({
			between: { moved: true, oldSummary: true },
			spend: 3.125,
			oldSummary: false,
		});
	}, 60_000);

	test("an artifact directory whose move failed once joins its journal at the next start", () => {
		const root = fs.realpathSync(fs.mkdtempSync(path.join(SCRATCH, "omp-legacy-root-")));
		const cwd = fs.realpathSync(fs.mkdtempSync(path.join(SCRATCH, "omp-legacy-cwd-")));
		roots.push(root, cwd);
		const storage = new FileSessionStorage();
		const canonical = computeDefaultSessionDir(cwd, storage, root);
		const legacy = legacyDir(root, cwd);
		const artifact = path.join(legacy, "s");
		journal(legacy, "s.jsonl", cwd, "s1");
		put(artifact, "todos.json", "[]\n");
		const rename = natives.renameNoReplace;
		let injected = 0;
		const spy = spyOn(natives, "renameNoReplace").mockImplementation((from: string, to: string) => {
			if (injected === 0 && from === artifact) {
				injected++;
				throw new Error("renameNoReplace: EBUSY: injected rename failure");
			}
			return rename(from, to);
		});
		try {
			resetSessionMigrationStateForTests();
			computeDefaultSessionDir(cwd, storage, root);
		} finally {
			spy.mockRestore();
		}
		const between = { journalMoved: fs.existsSync(path.join(canonical, "s.jsonl")) };
		resetSessionMigrationStateForTests();
		computeDefaultSessionDir(cwd, storage, root);
		expect({
			injected,
			between,
			journalMoved: fs.existsSync(path.join(canonical, "s.jsonl")),
			artifactWithJournal: fs.existsSync(path.join(canonical, "s", "todos.json")),
			legacyLeft: left(legacy),
		}).toEqual({
			injected: 1,
			between: { journalMoved: false },
			journalMoved: true,
			artifactWithJournal: true,
			legacyLeft: "removed",
		});
	});

	test("a journal link whose old name could not be removed once finishes its move at the next start", () => {
		const m = machine();
		const body = journal(m.root, "body.jsonl", m.project, "linked");
		const link = path.join(m.legacy, "link.jsonl");
		fs.symlinkSync(body, link);
		const unlink = fs.unlinkSync;
		let injected = 0;
		const spy = spyOn(fs, "unlinkSync").mockImplementation(((file: fs.PathLike) => {
			if (injected === 0 && String(file) === link) {
				injected++;
				throw Object.assign(new Error("EBUSY: injected unlink failure"), { code: "EBUSY" });
			}
			return unlink(file);
		}) as typeof fs.unlinkSync);
		// The first start places the new name and keeps the old one; the next, which finds it quiet, removes it.
		start(m, m.other);
		try {
			start(m, m.other);
		} finally {
			spy.mockRestore();
		}
		const between = { legacy: named(link), target: named(path.join(m.target, "link.jsonl")) };
		start(m, m.other);
		expect({
			injected,
			between,
			after: { legacy: named(link), target: named(path.join(m.target, "link.jsonl")) },
		}).toEqual({
			injected: 1,
			between: { legacy: true, target: true },
			after: { legacy: false, target: true },
		});
	});

	test("a session whose companions reached the destination before a crash finishes its move", () => {
		const m = machine();
		journal(m.legacy, "s.jsonl", m.project);
		put(m.target, "s/artifact", "artifact");
		put(m.target, ".s.jsonl.lock.os", "gate");
		start(m, m.other);
		start(m, m.other);
		expect({
			journal: fs.existsSync(path.join(m.target, "s.jsonl")),
			artifact: read(m.target, "s/artifact"),
			legacy: left(m.legacy),
		}).toEqual({
			journal: true,
			artifact: "artifact",
			legacy: "removed",
		});
	});

	test("a journal a crash left at both names loses its old name and keeps its spend summary", async () => {
		const m = machine();
		const source = journal(m.legacy, "s.jsonl", m.project);
		await withSpend(source, 0.25);
		const dest = path.join(mkdir(m.target), "s.jsonl");
		fs.linkSync(source, dest);
		start(m, m.other);
		start(m, m.other);
		expect({ legacy: left(m.legacy), spend: heldJournalSpend(dest)?.cost ?? null }).toEqual({
			legacy: "removed",
			spend: 0.25,
		});
	});
});

describe("spend summaries", () => {
	test("a failed write of the moved spend summary keeps the summary for the next start", async () => {
		const m = machine();
		const source = journal(m.legacy, "s.jsonl", m.project);
		await withSpend(source, 0.25);
		const dest = path.join(m.target, "s.jsonl");
		const open = fs.openSync;
		let injected = 0;
		const spy = spyOn(fs, "openSync").mockImplementation(((
			file: fs.PathLike,
			flags?: fs.OpenMode,
			mode?: fs.Mode,
		) => {
			// The write of the summary bound at the new name, whatever name the move writes it under.
			const name = String(file);
			const writes = typeof flags === "number" && (flags & fs.constants.O_WRONLY) !== 0;
			if (
				injected === 0 &&
				writes &&
				path.dirname(name) === m.target &&
				path.basename(name).includes("s.jsonl.spend")
			) {
				injected++;
				throw Object.assign(new Error("EIO: injected sidecar write failure"), { code: "EIO" });
			}
			return open(file, flags ?? "r", mode);
		}) as typeof fs.openSync);
		try {
			start(m, m.other);
		} finally {
			spy.mockRestore();
		}
		// The summary's old name stays until the summary bound at its new name is whole there: bound at the next start.
		const between = { sourceSummary: named(`${source}.spend`), destSummary: named(`${dest}.spend`) };
		start(m, m.other);
		expect({
			injected,
			between,
			spend: heldJournalSpend(dest)?.cost ?? null,
			old: named(`${source}.spend`),
		}).toEqual({
			injected: 1,
			between: { sourceSummary: true, destSummary: true },
			spend: 0.25,
			old: false,
		});
	});

	test("a repair cut short after the journal's unlink binds its summary at the next start", async () => {
		const m = machine();
		const misfiled = mkdir(m.target);
		const file = journal(misfiled, "b.jsonl", m.beside, "b1");
		await withSpend(file, 0.3);
		const dest = path.join(mkdir(legacyDir(m.sessions, m.beside)), "b.jsonl");
		fs.linkSync(file, dest);
		fs.unlinkSync(file);
		start(m, m.other);
		expect({ spend: heldJournalSpend(dest)?.cost ?? null, orphan: named(`${file}.spend`) }).toEqual({
			spend: 0.3,
			orphan: false,
		});
	});

	test("a hashed bucket merged into the live one keeps each journal's spend summary", async () => {
		const m = machine();
		const outside = mkdir(path.join(m.root, "outside"));
		const live = start(m, outside);
		const hashed = mkdir(path.join(m.sessions, `abs-outside-${Bun.SHA256.hash(outside, "hex")}`));
		const file = journal(hashed, "h.jsonl", outside);
		await withSpend(file, 0.4);
		start(m, outside);
		start(m, outside);
		expect({ hashed: left(hashed), spend: heldJournalSpend(path.join(live, "h.jsonl"))?.cost ?? null }).toEqual({
			hashed: "removed",
			spend: 0.4,
		});
	});
});

describe("a volume with no hard links", () => {
	function noHardLinks(): void {
		spyOn(fs, "linkSync").mockImplementation(() => {
			throw Object.assign(new Error("EXDEV: injected: no hard links here"), { code: "EXDEV" });
		});
	}

	test("a session moves by verified copies, its spend summary bound to the copy", async () => {
		const m = machine();
		const source = seed(m.legacy, m.project);
		const bytes = read(m.legacy, "move.jsonl");
		await withSpend(source, 0.25);
		noHardLinks();
		start(m, m.other);
		start(m, m.other);
		const dest = path.join(m.target, "move.jsonl");
		expect({
			state: whole(m.legacy, m.target),
			bytes: read(m.target, "move.jsonl"),
			spend: heldJournalSpend(dest)?.cost ?? null,
			legacy: left(m.legacy),
			staged: fs.readdirSync(m.target).filter(name => name.includes("legacy-migration")),
		}).toEqual({ state: WHOLE, bytes, spend: 0.25, legacy: "removed", staged: [] });
	});

	test("a copied session whose old journal could not be removed once is finished by the next start", async () => {
		const m = machine();
		const source = seed(m.legacy, m.project);
		await withSpend(source, 0.25);
		noHardLinks();
		const unlink = fs.unlinkSync;
		let injected = 0;
		const spy = spyOn(fs, "unlinkSync").mockImplementation(((file: fs.PathLike) => {
			if (injected === 0 && String(file) === source) {
				injected++;
				throw Object.assign(new Error("EBUSY: injected unlink failure"), { code: "EBUSY" });
			}
			return unlink(file);
		}) as typeof fs.unlinkSync);
		// The first start places the copies and keeps the old names; the next, which finds them quiet, removes them.
		start(m, m.other);
		try {
			start(m, m.other);
		} finally {
			spy.mockRestore();
		}
		const between = { legacy: fs.existsSync(source), copy: fs.existsSync(path.join(m.target, "move.jsonl")) };
		start(m, m.other);
		const dest = path.join(m.target, "move.jsonl");
		expect({
			injected,
			between,
			state: whole(m.legacy, m.target),
			spend: heldJournalSpend(dest)?.cost ?? null,
			legacy: left(m.legacy),
		}).toEqual({
			injected: 1,
			between: { legacy: true, copy: true },
			state: WHOLE,
			spend: 0.25,
			legacy: "removed",
		});
	});

	test("a copied journal that grew at its old name before the next start gives its new name the longer journal", () => {
		const m = machine();
		const source = seed(m.legacy, m.project);
		noHardLinks();
		const unlink = fs.unlinkSync;
		let injected = 0;
		const spy = spyOn(fs, "unlinkSync").mockImplementation(((file: fs.PathLike) => {
			if (injected === 0 && String(file) === source) {
				injected++;
				throw Object.assign(new Error("EBUSY: injected unlink failure"), { code: "EBUSY" });
			}
			return unlink(file);
		}) as typeof fs.unlinkSync);
		start(m, m.other);
		try {
			start(m, m.other);
		} finally {
			spy.mockRestore();
		}
		const copied = read(m.target, "move.jsonl");
		// An older omp still running in the project writes its next entry at the old name.
		fs.appendFileSync(source, "older-process-write\n");
		const grown = fs.readFileSync(source, "utf8");
		start(m, m.other);
		const between = { legacy: read(m.legacy, "move.jsonl") === grown, copy: read(m.target, "move.jsonl") === grown };
		// The old name, written at the start before, goes at the start after it was quiet.
		start(m, m.other);
		expect({
			injected,
			copied: copied !== null && copied !== grown,
			between,
			old: named(source),
			copy: read(m.target, "move.jsonl") === grown,
		}).toEqual({ injected: 1, copied: true, between: { legacy: true, copy: true }, old: false, copy: true });
	});
});

describe("companions by exact name", () => {
	for (const foreign of ["foreign.jsonl", "real.jsonl.other.jsonl"]) {
		test(`a session moving away leaves ${foreign}'s artifacts, backup, gate and staged write with it`, () => {
			const m = machine();
			journal(m.legacy, "real.jsonl", m.project);
			journal(m.legacy, foreign, m.other);
			const theirs = [
				foreign,
				`${foreign.slice(0, -6)}/artifact`,
				`${foreign}.123.bak`,
				`.${foreign}.lock.os`,
				`.${foreign}.0000000000000123.tmp`,
			];
			for (const name of theirs.slice(1)) put(m.legacy, name, `foreign:${name}`);
			put(m.legacy, "real/artifact", "owned");
			start(m, m.project);
			expect({
				owned: read(m.target, "real/artifact"),
				legacy: present(m.legacy, theirs),
				target: present(m.target, theirs),
			}).toEqual({
				owned: "owned",
				legacy: Object.fromEntries(theirs.map(name => [name, true])),
				target: Object.fromEntries(theirs.map(name => [name, false])),
			});
		});
	}

	test("the mark of a journal a copy did not get (<journal>.uncopied) moves with its journal", () => {
		const m = machine();
		journal(m.legacy, "s.jsonl", m.project);
		put(m.legacy, "s.jsonl.uncopied", '{"type":"uncopied-journal"}\n');
		start(m, m.project);
		start(m, m.project);
		expect({
			journal: fs.existsSync(path.join(m.target, "s.jsonl")),
			mark: fs.existsSync(path.join(m.target, "s.jsonl.uncopied")),
			markLeft: fs.existsSync(path.join(m.legacy, "s.jsonl.uncopied")),
		}).toEqual({ journal: true, mark: true, markLeft: false });
	});
});

describe("headers", () => {
	test("relative, empty and other directories' headers stay; a 12 KiB header moves", () => {
		const m = machine();
		journal(m.legacy, "relative.jsonl", "x");
		journal(m.legacy, "empty.jsonl", "");
		journal(m.legacy, "other.jsonl", m.other);
		journal(m.legacy, "beside.jsonl", m.beside);
		journal(m.legacy, "valid.jsonl", m.project, "valid", 12 * 1024);
		start(m, m.project);
		start(m, m.project);
		const names = ["relative.jsonl", "empty.jsonl", "other.jsonl", "beside.jsonl", "valid.jsonl"];
		expect({ legacy: present(m.legacy, names), target: present(m.target, names) }).toEqual({
			legacy: Object.fromEntries(names.map(name => [name, name !== "valid.jsonl"])),
			target: Object.fromEntries(names.map(name => [name, name === "valid.jsonl"])),
		});
	});

	test("a journal whose header was still being written at one start moves at the next start", () => {
		const m = machine();
		const file = path.join(m.legacy, "s.jsonl");
		const full = header(m.project, "s");
		// A writer has put only part of the header line down.
		fs.writeFileSync(file, full.slice(0, 40));
		start(m, m.project);
		const between = fs.existsSync(file);
		fs.writeFileSync(file, full);
		start(m, m.project);
		start(m, m.project);
		expect({ between, legacy: fs.existsSync(file), moved: fs.existsSync(path.join(m.target, "s.jsonl")) }).toEqual({
			between: true,
			legacy: false,
			moved: true,
		});
	});

	test("a header past 64 KiB that the journal loader reads moves", async () => {
		const m = machine();
		const source = journal(m.legacy, "long.jsonl", m.project, "large-but-valid", 65 * 1024);
		const loaded = await readSessionHeaderId(source, new FileSessionStorage());
		start(m, m.project);
		start(m, m.project);
		expect({
			bytes: fs.statSync(path.join(m.target, "long.jsonl")).size > 64 * 1024,
			loaded,
			legacy: fs.existsSync(source),
		}).toEqual({
			bytes: true,
			loaded: "large-but-valid",
			legacy: false,
		});
	});

	test("an archived copy moves with its live journal; an archived copy alone stays", () => {
		const m = machine();
		const live = journal(m.legacy, "live.jsonl", m.project);
		put(m.legacy, "live.jsonl.gz", gzipSync(fs.readFileSync(live)));
		const cold = journal(m.legacy, "cold.jsonl", m.project);
		put(m.legacy, "cold.jsonl.gz", gzipSync(fs.readFileSync(cold)));
		fs.unlinkSync(cold);
		start(m, m.project);
		start(m, m.project);
		expect({
			legacy: present(m.legacy, ["live.jsonl.gz", "cold.jsonl.gz"]),
			target: present(m.target, ["live.jsonl.gz", "cold.jsonl.gz"]),
		}).toEqual({
			legacy: { "live.jsonl.gz": false, "cold.jsonl.gz": true },
			target: { "live.jsonl.gz": true, "cold.jsonl.gz": false },
		});
	});

	test("an orphaned rewrite backup stays in its legacy directory", () => {
		const m = machine();
		journal(m.legacy, "a.jsonl", m.project, "a1");
		put(m.legacy, "b.jsonl.1700000000000.bak", header(m.project, "b1"));
		start(m, m.project);
		start(m, m.project);
		expect({ aMoved: fs.existsSync(path.join(m.target, "a.jsonl")), legacy: left(m.legacy) }).toEqual({
			aMoved: true,
			legacy: ["b.jsonl.1700000000000.bak"],
		});
	});

	for (const absolute of [true, false]) {
		test(`a journal symlink (${absolute ? "absolute" : "relative"}) stays readable when its bucket moves to another depth`, () => {
			const m = machine();
			const body = journal(m.root, "body.jsonl", m.project);
			const link = path.join(m.legacy, "link.jsonl");
			fs.symlinkSync(absolute ? body : path.relative(m.legacy, body), link);
			const original = fs.readFileSync(link, "utf8");
			fs.symlinkSync(mkdir(path.join(m.root, "nested", "deeper", "target")), m.target, "dir");
			start(m, m.project);
			const dest = path.join(m.target, "link.jsonl");
			expect({
				moved: fs.existsSync(dest),
				readable: [dest, link].some(file => fs.existsSync(file) && fs.readFileSync(file, "utf8") === original),
				aLink: fs.lstatSync(absolute ? dest : link).isSymbolicLink(),
			}).toEqual({ moved: absolute, readable: true, aLink: true });
		});
	}
});

describe("path spellings", () => {
	const where = (from: string, to: string) => ({
		legacy: fs.existsSync(path.join(from, "session.jsonl")),
		target: fs.existsSync(path.join(to, "session.jsonl")),
	});
	const moved = { legacy: false, target: true };

	test("a start in another cwd sweeps the bucket an older omp gave home itself", () => {
		const m = machine();
		const legacy = legacyDir(m.sessions, m.home);
		journal(legacy, "session.jsonl", m.home);
		start(m, m.other);
		start(m, m.other);
		expect(where(legacy, path.join(m.sessions, "-"))).toEqual(moved);
	});

	test("a symlinked HOME sweeps a bucket named from its HOME spelling", () => {
		const m = machine();
		const alias = path.join(m.root, "home-alias");
		fs.symlinkSync(m.home, alias, "dir");
		const legacy = legacyDir(m.sessions, path.join(alias, "x"));
		journal(legacy, "session.jsonl", m.project);
		start({ ...m, home: alias }, m.other);
		start({ ...m, home: alias }, m.other);
		expect(where(legacy, m.target)).toEqual(moved);
	});

	test("a symlinked HOME sweeps a bucket named from the physical home", () => {
		const m = machine();
		const alias = path.join(m.root, "home-alias");
		fs.symlinkSync(m.home, alias, "dir");
		journal(m.legacy, "session.jsonl", m.project);
		start({ ...m, home: alias }, m.other);
		start({ ...m, home: alias }, m.other);
		expect(where(m.legacy, m.target)).toEqual(moved);
	});

	test("a header naming a cwd symlink moves from the physical project's bucket", () => {
		const m = machine();
		const alias = path.join(m.home, "alias-project");
		fs.symlinkSync(m.project, alias, "dir");
		journal(m.legacy, "session.jsonl", alias);
		start(m, m.other);
		start(m, m.other);
		expect(where(m.legacy, m.target)).toEqual(moved);
	});

	test("a start in the physical project recovers a bucket named from its symlink", () => {
		const m = machine();
		const alias = path.join(m.home, "alias-project");
		fs.symlinkSync(m.project, alias, "dir");
		const legacy = legacyDir(m.sessions, alias);
		journal(legacy, "session.jsonl", alias);
		start(m, m.project);
		start(m, m.project);
		expect(where(legacy, m.target)).toEqual(moved);
	});

	test("a symlink in home to a directory outside it keeps its session out of home's buckets", () => {
		const m = machine();
		const cwd = path.join(m.home, "out");
		fs.symlinkSync(m.beside, cwd, "dir");
		const legacy = legacyDir(m.sessions, cwd);
		journal(legacy, "session.jsonl", cwd);
		start(m, m.other);
		expect(where(legacy, path.join(m.sessions, "-out"))).toEqual({ legacy: true, target: false });
	});

	for (const part of ["exact", "home", "project"] as const) {
		test(`on a volume that ignores case, a bucket spelled with another case (${part}) moves`, () => {
			const m = machine();
			const home = part === "home" ? path.join(m.root, "U") : m.home;
			const cwd = path.join(home, part === "project" ? "X" : "x");
			const realpath = fs.realpathSync;
			spyOn(fs, "realpathSync").mockImplementation(((name: fs.PathLike, options?: unknown) =>
				realpath(String(name) === cwd ? m.project : name, options as never)) as typeof fs.realpathSync);
			const legacy = legacyDir(m.sessions, cwd);
			journal(legacy, "session.jsonl", cwd);
			withPlatform("darwin", () => start(m, m.other));
			withPlatform("darwin", () => start(m, m.other));
			expect(where(legacy, m.target)).toEqual(moved);
		});
	}

	test("on a macOS volume that keeps case, two buckets whose names differ only in case each move", () => {
		const m = machine();
		const upper = mkdir(path.join(m.home, "X"));
		const upperLegacy = legacyDir(m.sessions, upper);
		journal(m.legacy, "lower.jsonl", m.project);
		journal(upperLegacy, "upper.jsonl", upper);
		withPlatform("darwin", () => start(m, m.other));
		withPlatform("darwin", () => start(m, m.other));
		expect({
			lower: present(m.target, ["lower.jsonl"]),
			upper: present(path.join(m.sessions, "-X"), ["upper.jsonl"]),
			left: [left(m.legacy), left(upperLegacy)],
		}).toEqual({
			lower: { "lower.jsonl": true },
			upper: { "upper.jsonl": true },
			left: ["removed", "removed"],
		});
	});

	/**
	 * Win32 path functions for Windows-looking paths; session files stay real. Windows names the migration lock from
	 * the lowercased sessions root, which this volume (not Windows') does not find: the lock file is opened by its real
	 * name.
	 */
	function useWin32Paths(known: string[], sessions: string): void {
		const lockFile = path.join(sessions, ".legacy-migration.lock");
		const tryAcquire = natives.FileLock.tryAcquire.bind(natives.FileLock);
		spyOn(natives.FileLock, "tryAcquire").mockImplementation((lock: string) =>
			tryAcquire(lock === lockFile.toLowerCase() ? lockFile : lock),
		);
		const windows = (name: string) => /^[A-Za-z]:|^\\/.test(name);
		const { win32 } = path;
		const { resolve, relative, basename, isAbsolute } = path.posix;
		spyOn(path, "resolve").mockImplementation((...args: string[]) =>
			args.some(windows) ? win32.resolve("C:\\Users\\u", ...args) : resolve(...args),
		);
		spyOn(path, "relative").mockImplementation((from: string, to: string) =>
			windows(from) || windows(to) ? win32.relative(from, to) : relative(from, to),
		);
		spyOn(path, "basename").mockImplementation((name: string, suffix?: string) =>
			windows(name) ? win32.basename(name, suffix) : basename(name, suffix),
		);
		spyOn(path, "isAbsolute").mockImplementation((name: string) =>
			windows(name) ? win32.isAbsolute(name) : isAbsolute(name),
		);
		const byKey = new Map(known.map(name => [name.toLowerCase(), name]));
		const realpath = fs.realpathSync;
		spyOn(fs, "realpathSync").mockImplementation(((name: fs.PathLike, options?: unknown) => {
			const key = String(name);
			if (!windows(key)) return realpath(name, options as never);
			return byKey.get(key.toLowerCase()) ?? realpath(name, options as never);
		}) as typeof fs.realpathSync);
	}

	for (const [kind, altered] of [
		["drive", false],
		["drive", true],
		["unc", false],
		["unc", true],
	] as const) {
		test(`on Windows a ${kind} home bucket${altered ? " spelled in another case" : ""} moves; other drives and shares stay`, () => {
			const m = machine();
			const home = kind === "drive" ? "C:\\Users\\u" : "\\\\fileserver\\profiles\\u";
			const project = `${home}\\x`;
			const elsewhere = kind === "drive" ? "D:\\Users\\u\\x" : "\\\\fileserver\\other\\u\\x";
			useWin32Paths([home, project, `${home}\\y`, "T:\\Temp", elsewhere], m.sessions);
			const legacy = legacyDir(m.sessions, altered ? project.toUpperCase() : project);
			journal(legacy, "session.jsonl", project);
			journal(legacy, "elsewhere.jsonl", elsewhere);
			journal(legacy, "drive-relative.jsonl", "C:x");
			withPlatform("win32", () => start({ ...m, home, temp: "T:\\Temp" }, `${home}\\y`));
			withPlatform("win32", () => start({ ...m, home, temp: "T:\\Temp" }, `${home}\\y`));
			expect({
				...where(legacy, m.target),
				stays: present(legacy, ["elsewhere.jsonl", "drive-relative.jsonl"]),
			}).toEqual({
				...moved,
				stays: { "elsewhere.jsonl": true, "drive-relative.jsonl": true },
			});
		});
	}

	test("on Windows a header cwd with no drive stays", () => {
		const m = machine();
		const home = "C:\\Users\\u";
		const project = `${home}\\x`;
		useWin32Paths([home, project, "T:\\Temp"], m.sessions);
		const legacy = legacyDir(m.sessions, project);
		journal(legacy, "session.jsonl", "\\Users\\u\\x");
		journal(legacy, "full.jsonl", project);
		withPlatform("win32", () => start({ ...m, home, temp: "T:\\Temp" }, project));
		expect({ full: read(m.target, "full.jsonl") !== null, ...where(legacy, m.target) }).toEqual({
			full: true,
			legacy: true,
			target: false,
		});
	});
});

describe("older names a live bucket shares", () => {
	test("with the temp root inside home, a home project's session stays in its own bucket", () => {
		const m = machine();
		const temp = mkdir(path.join(m.home, "cache"));
		const tempProject = mkdir(path.join(temp, "x"));
		const homeProject = mkdir(path.join(m.home, "cache-x"));
		const shared = mkdir(path.join(m.sessions, "-cache-x"));
		journal(shared, "own.jsonl", tempProject);
		journal(shared, "session.jsonl", homeProject);
		put(shared, "session/artifact", "home project");
		const dir = start({ ...m, temp }, tempProject);
		expect({
			dir: path.basename(dir),
			own: read(dir, "own.jsonl") !== null,
			theirs: present(shared, ["session.jsonl", "session/artifact"]),
		}).toEqual({
			dir: "-tmp-x",
			own: true,
			theirs: { "session.jsonl": true, "session/artifact": true },
		});
	});

	test("the listing of ~/foo/bar does not show a session of ~/foo-bar, which shares its bucket", async () => {
		const m = machine();
		const hierarchy = mkdir(path.join(m.home, "foo", "bar"));
		const flat = mkdir(path.join(m.home, "foo-bar"));
		const dir = start(m, hierarchy);
		session(dir, "actual.jsonl", hierarchy, "actual");
		session(dir, "different.jsonl", flat, "different");
		const storage = new FileSessionStorage();
		const ids = async (cwd: string) => (await SessionManager.list(cwd, dir, storage)).map(info => info.id).sort();
		expect({ dir: path.basename(dir), hierarchy: await ids(hierarchy), flat: await ids(flat) }).toEqual({
			dir: "-foo-bar",
			hierarchy: ["actual"],
			flat: ["different"],
		});
	});
});

describe("repair of what the unbounded sweep moved", () => {
	test("a session of a directory beside home that an earlier start filed under ~/x returns to its own bucket", () => {
		const m = machine();
		const misfiled = path.join(m.sessions, "-x");
		journal(misfiled, "b.jsonl", m.beside, "b1");
		put(misfiled, "b/note.txt", "note\n");
		const besideDir = start(m, m.beside);
		const homeDir = start(m, m.project);
		expect({
			own: besideDir === legacyDir(m.sessions, m.beside),
			inOwnDir: fs.existsSync(path.join(besideDir, "b.jsonl")),
			artifactInOwnDir: read(besideDir, "b/note.txt"),
			stillUnderHome: fs.existsSync(path.join(homeDir, "b.jsonl")),
		}).toEqual({ own: true, inOwnDir: true, artifactInOwnDir: "note\n", stillUnderHome: false });
	});

	test("control: a session of a directory beside home in its own bucket stays there", () => {
		const m = machine();
		const own = legacyDir(m.sessions, m.beside);
		journal(own, "b.jsonl", m.beside, "b1");
		put(own, "b/note.txt", "note\n");
		const besideDir = start(m, m.beside);
		const homeDir = start(m, m.project);
		expect({
			sameDir: besideDir === own,
			inOwnDir: fs.existsSync(path.join(own, "b.jsonl")),
			stillUnderHome: fs.existsSync(path.join(homeDir, "b.jsonl")),
		}).toEqual({
			sameDir: true,
			inOwnDir: true,
			stillUnderHome: false,
		});
	});
});

describe("start-up cost", () => {
	/** What a run lists in the sessions root and in `buckets`, and how many journals there it opens. */
	function counts(sessions: string, buckets: ReadonlySet<string>, run: () => void) {
		let root = 0;
		let lists = 0;
		let names = 0;
		let doneReads = 0;
		const readdir = fs.readdirSync;
		const readFile = fs.readFileSync;
		const listSpy = spyOn(fs, "readdirSync").mockImplementation(((...args: Parameters<typeof fs.readdirSync>) => {
			const result = readdir(...args);
			if (args[0] === sessions) root++;
			if (buckets.has(String(args[0]))) {
				lists++;
				names += result.length;
			}
			return result;
		}) as typeof fs.readdirSync);
		const readSpy = spyOn(fs, "readFileSync").mockImplementation(((
			file: fs.PathOrFileDescriptor,
			options?: unknown,
		) => {
			if (String(file) === path.join(sessions, ".legacy-migration-done")) doneReads++;
			return readFile(file, options as never);
		}) as typeof fs.readFileSync);
		try {
			const headers = headerReads([...buckets], run);
			return { root, lists, names, headers, doneReads };
		} finally {
			listSpy.mockRestore();
			readSpy.mockRestore();
		}
	}

	test("a bucket is listed once: names visited match the files in it", () => {
		const m = machine();
		const journals = 200;
		for (let i = 0; i < journals; i++) {
			journal(m.legacy, `s${i}.jsonl`, m.project);
			put(m.legacy, `s${i}/artifact`, "payload");
		}
		const readdir = fs.readdirSync;
		let visits = 0;
		const spy = spyOn(fs, "readdirSync").mockImplementation(((...args: Parameters<typeof fs.readdirSync>) => {
			const names = readdir(...args) as unknown[];
			if (args[0] === m.legacy) {
				const iterate = names[Symbol.iterator].bind(names);
				Object.defineProperty(names, Symbol.iterator, {
					value: function* () {
						for (const name of { [Symbol.iterator]: iterate }) {
							visits++;
							yield name;
						}
					},
				});
			}
			return names;
		}) as typeof fs.readdirSync);
		try {
			start(m, m.other);
		} finally {
			spy.mockRestore();
		}
		// The old names go at the next start, once quiet.
		start(m, m.other);
		expect({ visits, legacy: left(m.legacy), moved: fs.readdirSync(m.target).length }).toEqual({
			visits: 2 * journals,
			legacy: "removed",
			moved: 2 * journals,
		});
	});

	test("the legacy bucket of the starting cwd that the sweep reads is listed once", () => {
		const m = machine();
		journal(m.legacy, "move.jsonl", m.project);
		journal(m.legacy, "stay.jsonl", m.beside);
		const first = counts(m.sessions, new Set([m.legacy]), () => start(m, m.project));
		expect({
			moved: fs.existsSync(path.join(m.target, "move.jsonl")),
			stays: fs.existsSync(path.join(m.legacy, "stay.jsonl")),
			lists: first.lists,
		}).toEqual({ moved: true, stays: true, lists: 1 });
	});

	test("a repeat start reads the done record and lists no bucket", () => {
		const m = machine();
		const buckets = new Set<string>();
		for (let n = 0; n < 128; n++) {
			const bucket = mkdir(path.join(m.sessions, `-bulk-${n}`));
			buckets.add(bucket);
			for (let j = 0; j < 8; j++) journal(bucket, `${j}.jsonl`, m.project);
		}
		const first = counts(m.sessions, buckets, () => start(m, m.project));
		const repeat = counts(m.sessions, buckets, () => start(m, m.project));
		if (first.lists === 0) throw new Error("UNKNOWN: the first start listed no bucket");
		expect({ first, repeat }).toEqual({
			first: { root: 1, lists: 128, names: 1024, headers: 1024, doneReads: 1 },
			repeat: { root: 0, lists: 0, names: 0, headers: 0, doneReads: 1 },
		});
	});

	test("a second start lists none of the home buckets the first start checked", () => {
		const m = machine();
		const buckets = new Set<string>();
		for (let i = 0; i < 40; i++) {
			const cwd = mkdir(path.join(m.home, `p${i}`));
			const bucket = path.join(m.sessions, `-p${i}`);
			buckets.add(bucket);
			for (let j = 0; j < 25; j++) journal(bucket, `s${j}.jsonl`, cwd);
		}
		const first = counts(m.sessions, buckets, () => start(m, m.other));
		const second = counts(m.sessions, buckets, () => start(m, m.other));
		if (first.lists === 0) throw new Error("UNKNOWN: the first start listed no bucket");
		expect({ lists: second.lists, names: second.names }).toEqual({ lists: 0, names: 0 });
	});

	test("a live bucket beside home is read once per migration version, not at every start", () => {
		const m = machine();
		for (let i = 0; i < 30; i++) journal(m.legacy, `outsider${i}.jsonl`, m.beside);
		const first = headerReads([m.legacy], () => start(m, m.other));
		const second = headerReads([m.legacy], () => start(m, m.other));
		expect({ first, second, kept: fs.readdirSync(m.legacy).filter(name => name.endsWith(".jsonl")).length }).toEqual({
			first: 30,
			second: 0,
			kept: 30,
		});
	});

	test("a start in the project reads the headers its legacy name shares with a directory beside home once", () => {
		const m = machine();
		for (let i = 0; i < 30; i++) journal(m.legacy, `outsider${i}.jsonl`, m.beside);
		const first = headerReads([m.legacy], () => start(m, m.project));
		const second = headerReads([m.legacy], () => start(m, m.project));
		expect({ first, second, kept: fs.readdirSync(m.legacy).filter(name => name.endsWith(".jsonl")).length }).toEqual({
			first: 30,
			second: 0,
			kept: 30,
		});
	});

	test("a home bucket is checked for misfiled sessions once per migration version", () => {
		const m = machine();
		const bucket = path.join(m.sessions, "-y");
		for (let i = 0; i < 30; i++) journal(bucket, `own${i}.jsonl`, m.other);
		const first = headerReads([bucket], () => start(m, m.other));
		const second = headerReads([bucket], () => start(m, m.other));
		expect({ first, second }).toEqual({ first: 30, second: 0 });
	});
});

/** An error a file system call gives, with its code. */
function failure(code: string): Error {
	return Object.assign(new Error(`injected ${code}`), { code });
}

/** Hold the lease of the session `id` at `journal`, as the omp process that writes the session does until it exits. */
function holdSession(storage: FileSessionStorage, id: string, journal: string): () => void {
	const release = storage.claimSession(id, journal, { writer: true });
	if (!release) throw new Error(`UNKNOWN: the row could not take the lease of ${id}`);
	return release;
}

/** A volume where no hard link into `sessions` can be made. */
function noHardLinksIn(sessions: string): { mockRestore(): void } {
	const link = fs.linkSync;
	return spyOn(fs, "linkSync").mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
		if (String(to).startsWith(sessions + path.sep)) throw failure("EXDEV");
		return link(from, to);
	}) as typeof fs.linkSync);
}

/** Header reads of journals in `dir`, and intent records staged anywhere, during `run`. */
function startCost(dir: string, run: () => void): { reads: number; intents: number } {
	const open = fs.openSync;
	let reads = 0;
	let intents = 0;
	const spy = spyOn(fs, "openSync").mockImplementation(((file: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) => {
		const name = String(file);
		if (path.dirname(name) === dir && name.endsWith(".jsonl")) reads++;
		if (name.endsWith(".legacy-migration-intent.tmp")) intents++;
		return open(file, flags ?? "r", mode);
	}) as typeof fs.openSync);
	try {
		run();
	} finally {
		spy.mockRestore();
	}
	return { reads, intents };
}

if (!workerCase) {
	describe("a session a running process holds", () => {
		const entry = `${JSON.stringify({ type: "message", id: "later", parentId: null, message: { role: "user", content: "committed by writer" } })}\n`;

		for (const replace of [false, true]) {
			test(`stays where it is until the process lets go, then moves with its write (${replace ? "it replaces its journal" : "it appends"})`, () => {
				const m = machine();
				const source = journal(m.legacy, "write.jsonl", m.project, "writer");
				const first = read(m.legacy, "write.jsonl")!;
				const release = holdSession(new FileSessionStorage(), "writer", source);
				const write = () => {
					if (replace) {
						new FileSessionStorage().writeTextSync(source, first + entry, {
							expectedSize: Buffer.byteLength(first),
						});
					} else {
						fs.appendFileSync(source, entry);
					}
				};
				// The process commits its write at the name it opened, at the moment a start would unlink that name.
				let wrote = false;
				const unlink = fs.unlinkSync;
				const hook = spyOn(fs, "unlinkSync").mockImplementation(((file: fs.PathLike) => {
					if (file === source && !wrote) {
						wrote = true;
						write();
					}
					return unlink(file);
				}) as typeof fs.unlinkSync);
				start(m, m.other);
				hook.mockRestore();
				if (!wrote) write();
				const during = { old: read(m.legacy, "write.jsonl"), new: read(m.target, "write.jsonl") };
				release();
				start(m, m.other);
				// The write changed the old name after the start that saw it: it goes once quiet for a start. A replace
				// also left its publish gate beside the journal, a name the session got since: one more quiet start.
				start(m, m.other);
				start(m, m.other);
				expect({
					during,
					after: { old: read(m.legacy, "write.jsonl"), new: read(m.target, "write.jsonl") },
				}).toEqual({
					during: { old: first + entry, new: null },
					after: { old: null, new: first + entry },
				});
			});
		}

		test("on a volume with no hard links stays until the process lets go, then moves with every append", async () => {
			const m = machine();
			const source = journal(m.legacy, "s.jsonl", m.project, "live");
			const storage = new FileSessionStorage();
			const release = holdSession(storage, "live", source);
			const writer = storage.openWriter(source);
			writer.appendSync!(`${JSON.stringify({ type: "message", id: "before-move" })}\n`);
			const links = noHardLinksIn(m.sessions);
			try {
				start(m, m.other);
				writer.appendSync!(`${JSON.stringify({ type: "message", id: "after-move" })}\n`);
				await writer.close();
				release();
				start(m, m.other);
				start(m, m.other);
			} finally {
				links.mockRestore();
			}
			const text = read(m.target, "s.jsonl") ?? "";
			expect({
				old: named(source),
				before: text.includes('"before-move"'),
				after: text.includes('"after-move"'),
			}).toEqual({
				old: false,
				before: true,
				after: true,
			});
		});

		test("a rewrite at the name the process opened is what the project finds once it lets go", async () => {
			const m = machine();
			const source = journal(m.legacy, "s.jsonl", m.project, "live");
			const storage = new FileSessionStorage();
			const release = holdSession(storage, "live", source);
			const writer = storage.openWriter(source);
			writer.appendSync!(`${JSON.stringify({ type: "message", id: "before-move" })}\n`);
			start(m, m.other);
			writer.appendSync!(`${JSON.stringify({ type: "message", id: "after-move" })}\n`);
			await writer.close();
			// The process rewrites its journal at the path it opened, with one more entry.
			const current = read(m.target, "s.jsonl") ?? read(m.legacy, "s.jsonl") ?? "";
			await storage.writeTextAtomic(source, `${current}${JSON.stringify({ type: "message", id: "rewritten" })}\n`);
			release();
			start(m, m.other);
			start(m, m.project);
			const target = read(m.target, "s.jsonl") ?? "";
			expect({ newest: target.includes('"rewritten"'), old: named(source) }).toEqual({ newest: true, old: false });
		});
	});

	describe("a session refused because its destination holds another file", () => {
		test("is not read again, and no intent record is staged, at each later start", () => {
			const m = machine();
			journal(m.legacy, "s.jsonl", m.project);
			put(m.target, "s.jsonl", "another session\n");
			const first = startCost(m.legacy, () => start(m, m.other));
			const second = startCost(m.legacy, () => start(m, m.other));
			const third = startCost(m.legacy, () => start(m, m.project));
			expect({
				first,
				second,
				third,
				stays: named(path.join(m.legacy, "s.jsonl")),
				other: read(m.target, "s.jsonl"),
			}).toEqual({
				first: { reads: 1, intents: 1 },
				second: { reads: 0, intents: 0 },
				third: { reads: 0, intents: 0 },
				stays: true,
				other: "another session\n",
			});
		});

		test("in a hashed bucket's merge is not tried again either", () => {
			const m = machine();
			const hashed = mkdir(path.join(m.sessions, `home-x-${Bun.SHA256.hash(m.project, "hex")}`));
			journal(hashed, "s.jsonl", m.project);
			put(m.target, "s.jsonl", "another session\n");
			const first = startCost(hashed, () => start(m, m.project));
			const second = startCost(hashed, () => start(m, m.project));
			expect({
				first: first.intents,
				second,
				stays: named(path.join(hashed, "s.jsonl")),
				other: read(m.target, "s.jsonl"),
			}).toEqual({
				first: 1,
				second: { reads: 0, intents: 0 },
				stays: true,
				other: "another session\n",
			});
		});
	});

	describe("a spend summary bound at the journal's new name", () => {
		for (const short of [false, true]) {
			test(`keeps the published total when its write is ${short ? "cut short" : "whole"}`, async () => {
				const m = machine();
				const source = journal(m.legacy, "short.jsonl", m.project);
				await withSpend(source, 3.125);
				const original = fs.readFileSync(`${source}.spend`);
				const destination = path.join(m.target, "short.jsonl");
				const summaryFds = new Set<number>();
				const open = fs.openSync;
				const write = fs.writeSync;
				let observed: { changedData: boolean; journalGone: boolean } | undefined;
				// Every write of a summary for the journal at its new name, whatever name the move writes it under.
				const openHook = spyOn(fs, "openSync").mockImplementation(((
					file: fs.PathLike,
					flags?: fs.OpenMode,
					mode?: fs.Mode,
				) => {
					const fd = open(file, flags ?? "r", mode);
					const name = String(file);
					const writes = typeof flags === "number" && (flags & fs.constants.O_WRONLY) !== 0;
					if (writes && path.dirname(name) === m.target && path.basename(name).includes("short.jsonl.spend")) {
						summaryFds.add(fd);
					}
					return fd;
				}) as typeof fs.openSync);
				const writeHook = spyOn(fs, "writeSync").mockImplementation(((
					fd: number,
					data: Buffer,
					offset: number,
					length: number,
					position: number,
				) => {
					if (!summaryFds.has(fd) || observed || !Buffer.isBuffer(data))
						return write(fd, data, offset, length, position);
					const body = length - 9;
					observed = {
						changedData: !original.subarray(0, body).equals(data.subarray(0, body)),
						journalGone: !named(source),
					};
					return write(fd, data, offset, short ? body : length, position);
				}) as typeof fs.writeSync);
				try {
					start(m, m.other);
				} finally {
					writeHook.mockRestore();
					openHook.mockRestore();
				}
				const intent = fs.existsSync(path.join(m.legacy, ".legacy-migration-intent"));
				start(m, m.other);
				expect({
					observed,
					intent,
					journal: read(m.target, "short.jsonl"),
					spend: heldJournalSpend(destination)?.cost ?? null,
					legacy: left(m.legacy),
					staged: fs.readdirSync(m.target).filter(name => name.includes("legacy-migration-spend")),
				}).toEqual({
					// The summary is bound at the new name when the journal is placed there (the old name still holds the
					// journal), and bound again once the journal's old name is gone.
					observed: { changedData: true, journalGone: false },
					intent: true,
					journal: header(m.project, "short.jsonl"),
					spend: 3.125,
					legacy: "removed",
					staged: [],
				});
			});
		}

		for (const name of [".move.jsonl.lock.os", "move.jsonl.123.bak", "move.jsonl.spend"]) {
			for (const step of ["link", "unlink"] as const) {
				test(`a start killed after the ${step} of ${name} leaves the session whole, with its total, after restart`, async () => {
					const m = machine();
					const source = seed(m.legacy, m.project);
					await withSpend(source, 3.125);
					const from = path.join(m.legacy, name);
					const to = path.join(m.target, name);
					const inode = fs.lstatSync(from, { bigint: true }).ino;
					if (step === "link") {
						const hook = hookOn(m, from, "after", true);
						const child = spawnStart(m, m.other, hook);
						const [, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
						if (!fs.existsSync(hook.signal))
							throw new Error(`UNKNOWN: the child missed the link of ${from}\n${err}`);
						expect({ at: JSON.parse(fs.readFileSync(hook.signal, "utf8")), signal: child.signalCode }).toEqual({
							at: { from, to },
							signal: "SIGKILL",
						});
					} else {
						// The old names go at the start after the one that placed the new names.
						start(m, m.other);
						await crash(m, m.other, from, true);
					}
					// The summary's old name goes only after the summary bound at its new name is there, as a new file.
					const rebound = name.endsWith(".spend") && step === "unlink";
					expect({ old: named(from), sameFile: fs.lstatSync(to, { bigint: true }).ino === inode }).toEqual({
						old: step === "link",
						sameFile: !rebound,
					});
					start(m, m.other);
					expect({
						whole: whole(m.legacy, m.target),
						old: named(from),
						spend: heldJournalSpend(path.join(m.target, "move.jsonl"))?.cost,
					}).toEqual({
						whole: WHOLE,
						old: false,
						spend: 3.125,
					});
				}, 60_000);
			}
		}
	});

	describe("an intent record a start left", () => {
		for (const failDoneWrite of [false, true]) {
			test(`is finished by the next start in another cwd when recording the bucket in the done record ${failDoneWrite ? "fails" : "succeeds"}`, () => {
				const m = machine();
				const done = path.join(m.sessions, ".legacy-migration-done");
				start(m, m.project);
				expect(JSON.parse(fs.readFileSync(done, "utf8")).pending).toEqual([]);
				const hashed = mkdir(path.join(m.sessions, `home-x-${Bun.SHA256.hash(m.project, "hex")}`));
				const source = journal(hashed, "pending.jsonl", m.project, "pending");
				const first = read(hashed, "pending.jsonl");
				const destination = path.join(m.target, "pending.jsonl");
				const rename = fs.renameSync;
				const link = fs.linkSync;
				let doneWrites = 0;
				let stoppedAfterLink = false;
				const renameHook = spyOn(fs, "renameSync").mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
					if (to === done) {
						doneWrites++;
						if (failDoneWrite) throw failure("EIO");
					}
					return rename(from, to);
				}) as typeof fs.renameSync);
				const linkHook = spyOn(fs, "linkSync").mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
					link(from, to);
					if (from === source) {
						stoppedAfterLink = true;
						throw failure("EIO");
					}
				}) as typeof fs.linkSync);
				try {
					start(m, m.project);
				} finally {
					linkHook.mockRestore();
					renameHook.mockRestore();
				}
				const intent = path.join(hashed, ".legacy-migration-intent");
				const between = {
					doneWrites,
					stoppedAfterLink,
					intent: named(intent),
					old: read(hashed, "pending.jsonl"),
					new: read(m.target, "pending.jsonl"),
				};
				start(m, m.other);
				expect({
					between,
					old: named(source),
					new: fs.existsSync(destination) ? fs.readFileSync(destination, "utf8") : null,
					intent: named(intent),
				}).toEqual({
					between: { doneWrites: 1, stoppedAfterLink: true, intent: true, old: first, new: first },
					old: false,
					new: first,
					intent: false,
				});
			});
		}

		test("is never written while the sessions root's intents record cannot name its bucket; a later start moves the session", () => {
			const m = machine();
			const source = journal(m.legacy, "s.jsonl", m.project);
			const intents = path.join(m.sessions, ".legacy-migration-intents");
			const rename = fs.renameSync;
			let refused = 0;
			const hook = spyOn(fs, "renameSync").mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
				if (to === intents) {
					refused++;
					throw failure("EIO");
				}
				return rename(from, to);
			}) as typeof fs.renameSync);
			try {
				start(m, m.other);
			} finally {
				hook.mockRestore();
			}
			const between = {
				refused: refused > 0,
				old: named(source),
				new: named(path.join(m.target, "s.jsonl")),
				intent: named(path.join(m.legacy, ".legacy-migration-intent")),
			};
			start(m, m.other);
			start(m, m.other);
			expect({ between, old: named(source), new: read(m.target, "s.jsonl"), intents: named(intents) }).toEqual({
				between: { refused: true, old: true, new: false, intent: false },
				old: false,
				new: header(m.project, "s.jsonl"),
				intents: false,
			});
		});
	});

	/** Replace `file` whole by a new file (a rename over it), as a writer's atomic rewrite does. */
	function rewrite(file: string, text: string): void {
		const staged = `${file}.rewrite`;
		fs.writeFileSync(staged, text);
		fs.renameSync(staged, file);
	}

	/** `~/x`'s bucket of 17.2.5-17.2.8 (a hashed name). */
	function hashedOf(m: Machine): string {
		return path.join(m.sessions, `home-x-${Bun.SHA256.hash(m.project, "hex")}`);
	}

	describe("old names go only when quiet for one start", () => {
		test("the first start places every name and keeps the old ones; the next start removes them", () => {
			const m = machine();
			const source = seed(m.legacy, m.project);
			start(m, m.other);
			const first = {
				old: named(source),
				oneFile: fs.statSync(source).ino === fs.statSync(path.join(m.target, "move.jsonl")).ino,
				gate: [read(m.legacy, ".move.jsonl.lock.os"), read(m.target, ".move.jsonl.lock.os")],
				artifact: read(m.target, "move/artifact"),
			};
			start(m, m.other);
			expect({ first, second: whole(m.legacy, m.target), legacy: left(m.legacy) }).toEqual({
				first: { old: true, oneFile: true, gate: ["gate", "gate"], artifact: "artifact" },
				second: WHOLE,
				legacy: "removed",
			});
		});

		test("an old name written between two starts stays for one more start, and the write is at the new name", () => {
			const m = machine();
			const source = journal(m.legacy, "s.jsonl", m.project, "busy");
			start(m, m.other);
			// An older build that holds no lease appends at the name it opened.
			fs.appendFileSync(source, turn("appended"));
			start(m, m.other);
			const second = named(source);
			start(m, m.other);
			expect({ second, third: named(source), text: read(m.target, "s.jsonl") }).toEqual({
				second: true,
				third: false,
				text: header(m.project, "busy") + turn("appended"),
			});
		});

		test("an old name stays while a process holds the session's lease, and goes at the next start after", () => {
			const m = machine();
			const source = journal(m.legacy, "s.jsonl", m.project, "leased");
			start(m, m.other);
			const release = holdSession(new FileSessionStorage(), "leased", path.join(m.target, "s.jsonl"));
			start(m, m.other);
			const held = named(source);
			release();
			start(m, m.other);
			expect({ held, after: named(source), new: read(m.target, "s.jsonl") }).toEqual({
				held: true,
				after: false,
				new: header(m.project, "leased"),
			});
		});

		test("a listing finds a session at its two names once, at its new name", async () => {
			const m = machine();
			const name = "2025-01-01T00-00-00-000Z_twice.jsonl";
			session(m.legacy, name, m.project, "twice");
			start(m, m.other);
			const storage = new FileSessionStorage();
			const picker = await (await listAllSessionsForPicker(storage, new Set(), m.sessions)).complete;
			const files = await findSessionFiles("twice", m.sessions, storage);
			const beside = await SessionManager.list(m.beside, m.legacy, storage);
			const own = await SessionManager.list(m.project, m.target, storage);
			expect({
				names: [named(path.join(m.legacy, name)), named(path.join(m.target, name))],
				picker: picker.filter(info => info.id === "twice").map(info => info.path),
				files,
				beside: beside.map(info => info.id),
				own: own.map(info => info.id),
			}).toEqual({
				names: [true, true],
				picker: [path.join(m.target, name)],
				files: [path.join(m.target, name)],
				beside: [],
				own: ["twice"],
			});
		});

		for (const same of [true, false]) {
			test(`${same ? "control: " : ""}an old name goes only when its new name holds its bytes, where the volume calls the two one file and they ${same ? "are" : "are not"}`, () => {
				const m = machine();
				const source = journal(m.legacy, "s.jsonl", m.project, "twin");
				const bytes = read(m.legacy, "s.jsonl")!;
				start(m, m.other);
				const target = path.join(m.target, "s.jsonl");
				// The new name gets a file of its own: the session's bytes for the control, another version of them here.
				fs.unlinkSync(target);
				put(m.target, "s.jsonl", same ? bytes : `${bytes}${turn("only-at-the-new-name")}`);
				// A volume whose ids say the two names are one file with two links, as `noserverino` can: only the bytes
				// tell them apart.
				let fooled = 0;
				const twin = (file: fs.PathLike, found: unknown) => {
					const stats = found as { ino?: unknown; nlink?: unknown } | undefined;
					if (stats === undefined || (String(file) !== source && String(file) !== target)) return found;
					fooled++;
					return new Proxy(stats, {
						get(object, key) {
							if (key === "ino") return typeof stats.ino === "bigint" ? 4242n : 4242;
							if (key === "nlink") return typeof stats.nlink === "bigint" ? 2n : 2;
							const value = Reflect.get(object, key, object);
							return typeof value === "function" ? value.bind(object) : value;
						},
					});
				};
				const stat = fs.statSync;
				const lstat = fs.lstatSync;
				spyOn(fs, "statSync").mockImplementation(((file: fs.PathLike, options?: fs.StatSyncOptions) =>
					twin(file, stat(file, options as never))) as typeof fs.statSync);
				spyOn(fs, "lstatSync").mockImplementation(((file: fs.PathLike, options?: fs.StatSyncOptions) =>
					twin(file, lstat(file, options as never))) as typeof fs.lstatSync);
				start(m, m.other);
				start(m, m.other);
				vi.restoreAllMocks();
				if (fooled === 0) throw new Error("UNKNOWN: the start never read the two names' ids");
				expect({ old: read(m.legacy, "s.jsonl"), live: read(m.target, "s.jsonl") }).toEqual({
					old: same ? null : bytes,
					live: same ? bytes : `${bytes}${turn("only-at-the-new-name")}`,
				});
			});
		}
	});

	describe("one session id at two names is reconciled forward", () => {
		for (const slotted of [false, true]) {
			test(`an older build that writes the whole journal again at the old name after the move gives the new name the longer journal (${slotted ? "the release's bytes, its title slot first" : "no title slot"})`, () => {
				const m = machine();
				const source = journal(m.legacy, "s.jsonl", m.project, "gap");
				fs.appendFileSync(source, turn("before"));
				// What an older build loaded before the move, and claims after it.
				const loaded = fs.readFileSync(source, "utf8");
				start(m, m.other);
				start(m, m.other);
				const moved = { old: named(source), new: read(m.target, "s.jsonl") };
				// The release writes a session whole with its title slot first, then the header and the entries.
				const written = `${slotted ? EMPTY_SLOT : ""}${loaded}${turn("after")}`;
				put(m.legacy, "s.jsonl", written);
				start(m, m.project);
				const between = { old: named(source), new: read(m.target, "s.jsonl") };
				start(m, m.project);
				expect({
					moved,
					between,
					after: { old: named(source), new: read(m.target, "s.jsonl") },
					journals: journalsIn(m.target),
				}).toEqual({
					moved: { old: false, new: loaded },
					between: { old: true, new: written },
					after: { old: false, new: written },
					journals: ["s.jsonl"],
				});
			});
		}

		test("an older build's whole rewrite at the old name while both names are kept goes to the new name", () => {
			const m = machine();
			const source = journal(m.legacy, "s.jsonl", m.project, "kept");
			const base = fs.readFileSync(source, "utf8");
			start(m, m.other);
			rewrite(source, base + turn("rewritten"));
			start(m, m.other);
			const between = { old: named(source), new: read(m.target, "s.jsonl") };
			start(m, m.other);
			expect({ between, old: named(source), new: read(m.target, "s.jsonl") }).toEqual({
				between: { old: true, new: base + turn("rewritten") },
				old: false,
				new: base + turn("rewritten"),
			});
		});

		for (const slotted of [false, true]) {
			test(`journals at the two names that each got entries the other lacks are both kept: the old one becomes a sibling session (${slotted ? "title slot first, as omp writes them" : "no title slot"})`, async () => {
				const m = machine();
				const source = put(m.legacy, "s.jsonl", `${slotted ? SLOT : ""}${header(m.project, "split")}`);
				const base = fs.readFileSync(source, "utf8");
				start(m, m.other);
				// The new build rewrites the journal at the new name, and an older build at the old one.
				rewrite(path.join(m.target, "s.jsonl"), base + turn("new-side"));
				rewrite(source, base + turn("old-side"));
				start(m, m.other);
				const between = { old: read(m.legacy, "s.jsonl"), journals: journalsIn(m.target) };
				start(m, m.other);
				const siblings = journalsIn(m.target).filter(name => name !== "s.jsonl");
				const sibling = siblings.map(name => fs.readFileSync(path.join(m.target, name), "utf8"))[0] ?? "";
				const slot = sibling
					? (JSON.parse(sibling.slice(0, sibling.indexOf("\n"))) as Record<string, unknown>)
					: {};
				const records = recordsOf(sibling);
				const notice = records.at(-1);
				const listed = (await SessionManager.list(m.project, m.target, new FileSessionStorage())).map(
					info => info.id,
				);
				expect({
					between,
					old: named(source),
					journal: read(m.target, "s.jsonl"),
					siblings: siblings.length,
					slot: {
						type: slot.type,
						title: slot.title,
						bytes: Buffer.byteLength(sibling.slice(0, sibling.indexOf("\n") + 1)),
					},
					header: {
						id: records[0]?.id === "split",
						parentSession: records[0]?.parentSession,
						cwd: records[0]?.cwd,
					},
					entries: records.slice(1, -1).map(record => record.id),
					notice: {
						type: notice?.type,
						customType: notice?.customType,
						parentId: notice?.parentId,
						session: (notice?.details as { session?: unknown } | undefined)?.session,
						names: String(notice?.content).includes("copy of session split "),
					},
					listed: { rows: listed.length, ids: new Set(listed).size, session: listed.includes("split") },
				}).toEqual({
					between: { old: base + turn("old-side"), journals: ["s.jsonl"] },
					old: false,
					journal: base + turn("new-side"),
					siblings: 1,
					slot: { type: "title", title: slotted ? "a titled session" : "", bytes: 256 },
					header: { id: false, parentSession: "split", cwd: m.project },
					entries: ["old-side"],
					notice: {
						type: "custom_message",
						customType: "legacy-migration-fork",
						parentId: "old-side",
						session: "split",
						names: true,
					},
					listed: { rows: 2, ids: 2, session: true },
				});
			});
		}

		test("control: a journal of another session at the new name still refuses the session, which stays whole", () => {
			const m = machine();
			seed(m.legacy, m.project);
			put(m.target, "move.jsonl", header(m.project, "another"));
			start(m, m.other);
			start(m, m.other);
			expect({
				old: read(m.legacy, "move.jsonl"),
				other: read(m.target, "move.jsonl"),
				gate: read(m.legacy, ".move.jsonl.lock.os"),
				artifact: read(m.legacy, "move/artifact"),
				placed: [named(path.join(m.target, ".move.jsonl.lock.os")), named(path.join(m.target, "move"))],
			}).toEqual({
				old: header(m.project, "source"),
				other: header(m.project, "another"),
				gate: "gate",
				artifact: "artifact",
				placed: [false, false],
			});
		});

		for (const mode of ["append", "slot-rewrite"] as const) {
			test(`${mode === "append" ? "control: an append" : "a whole rewrite that puts the title slot first"} at the new name of a journal an older omp wrote leaves one session`, () => {
				const m = machine();
				const base = `${header(m.project, "legacy-format")}${turn("base")}`;
				const source = put(m.legacy, "s.jsonl", base);
				const dst = path.join(m.target, "s.jsonl");
				start(m, m.other);
				const placed = named(dst) && named(source);
				// What the new build writes there: an append, or (a rename of a session with no slot) the whole file again
				// with its slot first, its entries and the change.
				if (mode === "append") fs.appendFileSync(dst, turn("new-build"));
				else rewrite(dst, `${SLOT}${base}${turn("new-build")}`);
				start(m, m.other);
				start(m, m.other);
				expect({
					placed,
					old: named(source),
					journals: journalsIn(m.target),
					newest: read(m.target, "s.jsonl")?.includes('"new-build"') ?? false,
				}).toEqual({ placed: true, old: false, journals: ["s.jsonl"], newest: true });
			});
		}

		for (const rename of [false, true]) {
			test(`${rename ? "" : "control: "}the new build resumes the session at its new name${rename ? " and the user renames it" : " and appends"}: one session after the next starts`, async () => {
				const m = machine();
				const user = {
					type: "message",
					id: "u1",
					parentId: null,
					timestamp: "2025-01-01T00:00:01.000Z",
					message: { role: "user", content: "hi", timestamp: 1 },
				};
				const assistant = {
					type: "message",
					id: "a1",
					parentId: "u1",
					timestamp: "2025-01-01T00:00:02.000Z",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "hello" }],
						api: "anthropic-messages",
						provider: "anthropic",
						model: "claude-sonnet-4-5",
						usage: {
							input: 1,
							output: 1,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 2,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "stop",
						timestamp: 2,
					},
				};
				const name = "2025-01-01T00-00-00-000Z_resumed.jsonl";
				const source = put(
					m.legacy,
					name,
					`${header(m.project, "resumed")}${JSON.stringify(user)}\n${JSON.stringify(assistant)}\n`,
				);
				const dst = path.join(m.target, name);
				start(m, m.other);
				const placed = named(dst) && named(source);
				const before = fs.statSync(dst).ino;
				const manager = await SessionManager.open(dst, m.target, new FileSessionStorage(), {
					suppressBreadcrumb: true,
				});
				manager.appendMessage({ role: "user", content: "from the new build", timestamp: 3 } as never);
				if (rename) await manager.setSessionName("renamed by the user", "user");
				await manager.flush();
				await manager.close();
				const wrote = {
					replaced: fs.statSync(dst).ino !== before,
					slotFirst: (read(m.target, name) ?? "").startsWith('{"type":"title"'),
					appended: read(m.target, name)?.includes("from the new build") ?? false,
				};
				start(m, m.other);
				start(m, m.other);
				const listed = (await SessionManager.list(m.project, m.target, new FileSessionStorage())).map(
					info => info.id,
				);
				// A rename writes the journal again whole, as a new file with its title slot first.
				const rewritten = wrote.replaced && wrote.slotFirst;
				expect({
					placed,
					rewritten: !rename || rewritten,
					appended: wrote.appended,
					old: named(source),
					journals: journalsIn(m.target),
					listed,
				}).toEqual({
					placed: true,
					rewritten: true,
					appended: true,
					old: false,
					journals: [name],
					listed: ["resumed"],
				});
			});
		}

		for (const written of [false, true]) {
			test(`${written ? "control: an old name written after placement is a sibling" : "an old name unchanged since placement holds nothing new"} when the new build wrote the journal again with its entries in another form`, () => {
				const m = machine();
				const base = `${header(m.project, "reformed")}${turn("base")}`;
				const source = put(m.legacy, "s.jsonl", base);
				const dst = path.join(m.target, "s.jsonl");
				start(m, m.other);
				// The new build writes the whole journal again: its slot first, each entry in the form it writes now (here a
				// field added), and a new entry. No entry of the old name reads the same there.
				const reformed = `${JSON.stringify({ ...JSON.parse(turn("base")), label: "added by the new build" })}\n`;
				rewrite(dst, `${SLOT}${header(m.project, "reformed")}${reformed}${turn("new-build")}`);
				if (written) rewrite(source, `${base}${turn("old-build")}`);
				start(m, m.other);
				start(m, m.other);
				const siblings = journalsIn(m.target).filter(name => name !== "s.jsonl");
				expect({
					old: named(source),
					newest: read(m.target, "s.jsonl")?.includes('"new-build"') ?? false,
					siblings: siblings.length,
					kept: siblings.some(name => read(m.target, name)?.includes('"old-build"')),
				}).toEqual({ old: false, newest: true, siblings: written ? 1 : 0, kept: written });
			});
		}

		for (const within of [true, false]) {
			test(`a journal at the new name whose entries ${within ? "hold every entry of the old name's takes no sibling" : "lack one of the old name's forks"}, where neither is a start of the other`, () => {
				const m = machine();
				const base = `${header(m.project, "within")}${turn("a")}`;
				const source = put(m.legacy, "s.jsonl", base);
				start(m, m.other);
				// The session at its new name wrote a turn of its own; an older omp appended a later turn at the old name,
				// and at the new name too where it holds every entry of the old one. Neither file is a start of the other.
				const live = `${base}${turn("x")}${within ? turn("b") : ""}`;
				rewrite(path.join(m.target, "s.jsonl"), live);
				fs.appendFileSync(source, turn("b"));
				start(m, m.other);
				start(m, m.other);
				start(m, m.other);
				expect({
					journals: journalsIn(m.target).length,
					old: named(source),
					live: read(m.target, "s.jsonl"),
				}).toEqual({
					journals: within ? 1 : 2,
					old: false,
					live,
				});
			});
		}

		for (const prefix of [true, false]) {
			test(`a journal at the new name that holds ${prefix ? "a start of the old name's bytes past a header that reads takes the whole journal" : "another version of them forks"}`, () => {
				const m = machine();
				const head = header(m.project, "prefix");
				const body = `${head}${turn("one")}${turn("two")}`;
				const source = put(m.legacy, "s.jsonl", body);
				start(m, m.other);
				// At the new name: a copy or a write a start cut short after the header (`prefix`), or a journal of the
				// session that holds an entry of its own. The old name grows in the second, so its bytes are no longer
				// the ones the start that placed the session recorded.
				const planted = prefix ? `${head}${turn("one")}` : `${head}${turn("other")}`;
				rewrite(path.join(m.target, "s.jsonl"), planted);
				if (!prefix) fs.appendFileSync(source, turn("three"));
				const before = read(m.target, "s.jsonl");
				start(m, m.other);
				start(m, m.other);
				start(m, m.other);
				expect({
					before,
					journals: journalsIn(m.target).length,
					old: named(source),
					live: read(m.target, "s.jsonl"),
				}).toEqual({
					before: planted,
					journals: prefix ? 1 : 2,
					old: false,
					live: prefix ? body : planted,
				});
			});
		}
	});

	describe("a copy cut short, a write while the journal is replaced, and names that appear late", () => {
		const id = "07c81d57-1802-45b9-9b7e-39e577c83eb1";
		const name = `session_${id}.jsonl`;

		/** A volume with no hard link to a journal name and no rename that refuses a taken name; how often it was asked. */
		function noAtomicPublication(): () => number {
			let unsupported = 0;
			spyOn(natives, "renameNoReplace").mockImplementation(() => {
				unsupported++;
				return "unsupported";
			});
			const link = fs.linkSync;
			spyOn(fs, "linkSync").mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
				if (!String(to).endsWith(".jsonl")) return link(from, to);
				throw failure("EOPNOTSUPP");
			}) as typeof fs.linkSync);
			return () => unsupported;
		}

		/** Cut short the first write to a file `selected` that an exclusive create made: three bytes land, then EIO. */
		function stopExclusiveWrite(selected: (file: string) => boolean) {
			const open = fs.openSync;
			const write = fs.writeSync;
			let opened: { file: string; fd: number } | undefined;
			let partial: string | undefined;
			spyOn(fs, "openSync").mockImplementation(((file: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) => {
				const fd = open(file, flags ?? "r", mode);
				if (typeof flags === "number" && (flags & fs.constants.O_EXCL) !== 0 && selected(String(file))) {
					opened = { file: String(file), fd };
				}
				return fd;
			}) as typeof fs.openSync);
			spyOn(fs, "writeSync").mockImplementation(((...args: unknown[]) => {
				if (opened?.fd === args[0] && partial === undefined) {
					const [fd, payload, offset, length, position] = args as [number, Buffer, number, number, number?];
					const count = write(fd, payload, offset, Math.min(3, length), position ?? null);
					partial = payload.subarray(offset, offset + count).toString("utf8");
					throw failure("EIO");
				}
				return Reflect.apply(write, fs, args);
			}) as typeof fs.writeSync);
			return () => ({ file: opened?.file, partial });
		}

		for (const interrupt of [false, true]) {
			test(`${interrupt ? "" : "control: "}three starts keep the project's journal after ${interrupt ? "a copy cut short at its new name" : "a whole copy"}`, () => {
				const m = machine();
				const body = header(m.project, id) + turn("old-turn");
				const source = put(m.legacy, name, body);
				const target = path.join(m.target, name);
				const calls = noAtomicPublication();
				const observed = interrupt ? stopExclusiveWrite(file => file === target) : undefined;
				start(m, m.project);
				const asked = calls();
				const first = { observed: observed?.(), bytes: [read(m.legacy, name), read(m.target, name)] };
				vi.restoreAllMocks();
				noAtomicPublication();
				for (let i = 0; i < 3; i++) start(m, m.project);
				expect({ asked: asked > 0, first, old: named(source), live: read(m.target, name) }).toEqual({
					asked: true,
					first: interrupt
						? { observed: { file: target, partial: body.slice(0, 3) }, bytes: [body, body.slice(0, 3)] }
						: { observed: undefined, bytes: [body, body] },
					old: false,
					live: body,
				});
			});
		}

		for (const interrupt of [false, true]) {
			test(`${interrupt ? "" : "control: "}turns an older build wrote at the old name stay visible after ${interrupt ? "a sibling's publication cut short" : "a whole sibling publication"}`, () => {
				const m = machine();
				const base = header(m.project, id) + turn("base-turn");
				const source = put(m.legacy, name, base);
				const target = path.join(m.target, name);
				// The older build opens the session before the migration, then claims it and writes it again at the old name.
				const opened = fs.readFileSync(source, "utf8");
				start(m, m.project);
				const lease = tryAcquireSessionLease(id);
				if (!lease) throw new Error("UNKNOWN: the row could not take the session's lease");
				try {
					rewrite(source, opened + turn("old-unique"));
				} finally {
					lease.release();
				}
				const newBody = base + turn("new-unique");
				rewrite(target, newBody);
				start(m, m.project);
				const between = { old: read(m.legacy, name)?.includes("old-unique") ?? false, live: read(m.target, name) };
				const calls = noAtomicPublication();
				const observed = interrupt
					? stopExclusiveWrite(
							file => file.startsWith(m.target + path.sep) && file.endsWith(".jsonl") && file !== target,
						)
					: undefined;
				start(m, m.project);
				const asked = calls();
				const cut = observed?.();
				const partial =
					cut?.file === undefined
						? undefined
						: { partial: cut.partial, bytes: read(m.target, path.basename(cut.file)) };
				const oldKept = read(m.legacy, name)?.includes("old-unique") ?? false;
				vi.restoreAllMocks();
				noAtomicPublication();
				for (let i = 0; i < 2; i++) start(m, m.project);
				const siblings = journalsIn(m.target).filter(file => file !== name);
				const text = siblings.map(file => read(m.target, file) ?? "").join("\n");
				expect({
					between,
					asked: asked > 0,
					partial,
					oldKept,
					old: named(source),
					live: read(m.target, name),
					siblings: siblings.length,
					keptTurn: text.includes("old-unique"),
					notice: text.includes("legacy-migration-fork"),
				}).toEqual({
					between: { old: true, live: newBody },
					asked: true,
					partial: interrupt ? { partial: '{"t', bytes: '{"t' } : undefined,
					oldKept: interrupt,
					old: false,
					live: newBody,
					siblings: 1,
					keptTurn: true,
					notice: true,
				});
			});
		}

		for (const race of [false, true]) {
			test(`${race ? "" : "control: "}a turn written at the new name by a writer that holds no lease ${race ? "while the longer journal takes that name" : "before the journals are compared"} is kept`, () => {
				const m = machine();
				const base = header(m.project, id) + turn("base-turn");
				const source = put(m.legacy, name, base);
				const target = path.join(m.target, name);
				start(m, m.project);
				rewrite(source, base + turn("old-unique"));
				const injected = turn("destination-unique");
				let placements = 0;
				if (race) {
					const rename = fs.renameSync;
					spyOn(fs, "renameSync").mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
						if (String(from).endsWith(".legacy-migration-reconcile") && String(to) === target) {
							if (read(m.target, name) !== base)
								throw new Error("UNKNOWN: the new name changed before the race");
							fs.appendFileSync(target, injected);
							placements++;
						}
						return rename(from, to);
					}) as typeof fs.renameSync);
				} else {
					fs.appendFileSync(target, injected);
				}
				for (let i = 0; i < 3; i++) start(m, m.project);
				const journals = journalsIn(m.target).map(file => read(m.target, file) ?? "");
				expect({
					placements,
					old: named(source),
					journals: journals.length,
					oldTurn: journals.some(text => text.includes("old-unique")),
					destinationTurn: journals.some(text => text.includes("destination-unique")),
					aside: fs.readdirSync(m.target).filter(file => file.includes(".legacy-migration-")),
				}).toEqual({
					placements: race ? 1 : 0,
					old: false,
					journals: 2,
					oldTurn: true,
					destinationTurn: true,
					aside: [],
				});
			});
		}

		for (const late of [false, true]) {
			test(`${late ? "" : "control: "}a backup and an artifact ${late ? "a lease holder made at the old location after the journal was placed" : "there before the first start"} move with the journal`, () => {
				const m = machine();
				const sessionId = crypto.randomUUID();
				const body = header(m.project, sessionId);
				put(m.legacy, "move.jsonl", body);
				const addCompanions = () => {
					const lease = tryAcquireSessionLease(sessionId);
					if (!lease) throw new Error("UNKNOWN: the row could not take the session's lease");
					try {
						put(m.legacy, "move/artifact", "output written at the open path");
						put(m.legacy, "move.jsonl.401.bak", body);
					} finally {
						lease.release();
					}
				};
				if (!late) addCompanions();
				start(m, m.other);
				const placed = { old: read(m.legacy, "move.jsonl"), new: read(m.target, "move.jsonl") };
				const intent = JSON.parse(fs.readFileSync(path.join(m.legacy, ".legacy-migration-intent"), "utf8")) as {
					sessions: Array<{ names: string[] }>;
				};
				const recorded = intent.sessions[0]?.names.includes("move.jsonl.401.bak") ?? false;
				if (late) addCompanions();
				for (let i = 0; i < 3; i++) start(m, m.other);
				expect({
					placed,
					recorded,
					journal: read(m.target, "move.jsonl"),
					backup: read(m.target, "move.jsonl.401.bak"),
					artifact: read(m.target, "move/artifact"),
					legacy: left(m.legacy),
				}).toEqual({
					placed: { old: body, new: body },
					recorded: !late,
					journal: body,
					backup: body,
					artifact: "output written at the open path",
					legacy: "removed",
				});
			});
		}
	});

	/** A start that stops (as a crash would) at the unlink of `file`; how many times it stopped. */
	function startCutAtUnlink(m: Machine, cwd: string, file: string): number {
		const unlink = fs.unlinkSync;
		let injected = 0;
		const spy = spyOn(fs, "unlinkSync").mockImplementation(((target: fs.PathLike) => {
			if (injected === 0 && String(target) === file) {
				injected++;
				throw failure("EIO");
			}
			return unlink(target);
		}) as typeof fs.unlinkSync);
		try {
			start(m, cwd);
		} finally {
			spy.mockRestore();
		}
		return injected;
	}

	describe("a move cut short after every name was placed, then written at its new name", () => {
		const entry = turn("newer");
		for (const mode of ["rewrite", "append"] as const) {
			for (const copies of [false, true]) {
				const control = mode === "append" && !copies;
				test(`${control ? "control: " : ""}${copies ? "copies" : "hard links"}, the journal ${mode === "rewrite" ? "rewritten" : "appended"} there: the newest journal keeps its artifact directory and companions`, async () => {
					const m = machine();
					const source = seed(m.legacy, m.project);
					const dst = path.join(m.target, "move.jsonl");
					const links = copies ? noHardLinksIn(m.sessions) : undefined;
					let injected: number;
					try {
						start(m, m.other);
						injected = startCutAtUnlink(m, m.other, source);
					} finally {
						links?.mockRestore();
					}
					const between = {
						injected,
						old: named(source),
						new: named(dst),
						artifactAtNew: read(m.target, "move/artifact"),
						intent: named(path.join(m.legacy, ".legacy-migration-intent")),
					};
					// A process resumes the session where the project's listing shows it (the new name), holds its lease,
					// writes an artifact and its journal there, then exits.
					const release = holdSession(new FileSessionStorage(), "source", dst);
					put(m.target, "move/later", "written at the new name");
					if (mode === "rewrite") {
						await new FileSessionStorage().writeTextAtomic(dst, fs.readFileSync(dst, "utf8") + entry);
					} else {
						fs.appendFileSync(dst, entry);
					}
					release();
					const links2 = copies ? noHardLinksIn(m.sessions) : undefined;
					try {
						start(m, m.other);
						start(m, m.project);
					} finally {
						links2?.mockRestore();
					}
					expect({
						between,
						newest: read(m.target, "move.jsonl")?.includes('"newer"') ?? false,
						artifact: read(m.target, "move/artifact"),
						later: read(m.target, "move/later"),
						gate: read(m.target, ".move.jsonl.lock.os"),
						backup: read(m.target, "move.jsonl.123.bak"),
						legacyLater: read(m.legacy, "move/later"),
						old: named(source),
					}).toEqual({
						between: { injected: 1, old: true, new: true, artifactAtNew: "artifact", intent: true },
						newest: true,
						artifact: "artifact",
						later: "written at the new name",
						gate: "gate",
						backup: "backup",
						legacyLater: null,
						old: false,
					});
				});
			}
		}
	});

	describe("a hashed bucket's merge", () => {
		for (const hashed of [false, true]) {
			test(`never moves a held session with its bucket when the destination is absent (${hashed ? "hashed" : "legacy control"})`, () => {
				const m = machine();
				const bucket = hashed ? mkdir(hashedOf(m)) : m.legacy;
				const id = crypto.randomUUID();
				const source = journal(bucket, "s.jsonl", m.project, id);
				const body = fs.readFileSync(source, "utf8");
				const destination = path.join(m.target, "s.jsonl");
				const owner = tryAcquireSessionLease(id);
				if (!owner) throw new Error("UNKNOWN: the row could not take the lease");
				let during: Record<string, string | null>;
				try {
					const contender = tryAcquireSessionLease(id);
					contender?.release();
					expect(contender).toBeNull();
					expect(start(m, m.project)).toBe(m.target);
					during = { old: read(bucket, "s.jsonl"), new: read(m.target, "s.jsonl") };
				} finally {
					owner.release();
				}
				start(m, m.project);
				expect({
					during,
					after: {
						old: read(bucket, "s.jsonl"),
						new: fs.existsSync(destination) ? fs.readFileSync(destination, "utf8") : null,
					},
				}).toEqual({
					during: { old: body, new: null },
					after: { old: null, new: body },
				});
			});
		}

		test("a held session stays pending until it moves, at a start in another project too", () => {
			const m = machine();
			mkdir(m.target);
			const bucket = mkdir(hashedOf(m));
			const id = crypto.randomUUID();
			const source = journal(bucket, "s.jsonl", m.project, id);
			const body = fs.readFileSync(source, "utf8");
			start(m, m.other);
			const owner = tryAcquireSessionLease(id);
			if (!owner) throw new Error("UNKNOWN: the row could not take the lease");
			let during: unknown;
			try {
				start(m, m.project);
				const done = JSON.parse(fs.readFileSync(path.join(m.sessions, ".legacy-migration-done"), "utf8"));
				during = { old: read(bucket, "s.jsonl"), new: read(m.target, "s.jsonl"), pending: done.pending };
			} finally {
				owner.release();
			}
			start(m, m.other);
			const afterOther = { old: read(bucket, "s.jsonl"), new: read(m.target, "s.jsonl") };
			expect({ during, afterOther }).toEqual({
				during: { old: body, new: null, pending: [path.basename(bucket)] },
				afterOther: { old: null, new: body },
			});
		});
	});

	describe("the copy fallback where no rename refuses a taken name", () => {
		for (const unsupported of [false, true]) {
			test(`never replaces a file that appears at the destination as the copy is published (${unsupported ? "no such rename" : "Linux native control"})`, () => {
				const m = machine();
				const source = journal(m.legacy, "s.jsonl", m.project, "copied");
				const body = fs.readFileSync(source, "utf8");
				const destination = path.join(m.target, "s.jsonl");
				const links = noHardLinksIn(m.sessions);
				const marker = "destination created by another writer";
				let planted = 0;
				const plant = (to: string) => {
					if (to !== destination || planted > 0) return;
					planted++;
					fs.writeFileSync(to, marker, { flag: "wx" });
				};
				const nativeRename = natives.renameNoReplace;
				spyOn(natives, "renameNoReplace").mockImplementation((from, to) => {
					if (unsupported) return "unsupported";
					plant(to);
					return nativeRename(from, to);
				});
				const rename = fs.renameSync;
				spyOn(fs, "renameSync").mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
					plant(String(to));
					return rename(from, to);
				}) as typeof fs.renameSync);
				const open = fs.openSync;
				spyOn(fs, "openSync").mockImplementation(((file: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) => {
					// Any open that writes the destination: the exclusive create of the fallback, or a check-then-write's.
					const writes =
						typeof flags === "number"
							? (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) !== 0
							: /[wa+]/.test(String(flags ?? ""));
					if (writes) plant(String(file));
					return open(file, flags ?? "r", mode);
				}) as typeof fs.openSync);
				try {
					start(m, m.other);
				} finally {
					links.mockRestore();
				}
				expect({ planted, old: read(m.legacy, "s.jsonl"), new: read(m.target, "s.jsonl") }).toEqual({
					planted: 1,
					old: body,
					new: marker,
				});
			});
		}
	});

	describe("an intent record whose write was cut short", () => {
		for (const short of [false, true]) {
			test(`never strands a move (${short ? "a short write" : "control: a whole write"})`, () => {
				const m = machine();
				mkdir(m.target);
				const bucket = mkdir(hashedOf(m));
				const source = journal(bucket, "s.jsonl", m.project, "short");
				const body = fs.readFileSync(source, "utf8");
				const destination = path.join(m.target, "s.jsonl");
				put(bucket, "s.jsonl.123.bak", "backup");
				start(m, m.other);
				const intent = path.join(bucket, ".legacy-migration-intent");
				const functions = { openSync: fs.openSync, writeSync: fs.writeSync, linkSync: fs.linkSync };
				let intentFd: number | undefined;
				let writes = 0;
				spyOn(fs, "openSync").mockImplementation(((file: fs.PathLike, ...rest: unknown[]) => {
					const fd = Reflect.apply(functions.openSync, fs, [file, ...rest]) as number;
					if (String(file) === `${intent}.tmp`) intentFd = fd;
					return fd;
				}) as typeof fs.openSync);
				spyOn(fs, "writeSync").mockImplementation(((fd: number, data: unknown, ...rest: unknown[]) => {
					if (fd === intentFd && typeof data === "string") {
						intentFd = undefined;
						writes++;
						if (short) data = data.slice(0, Math.floor(data.length / 2));
					}
					return Reflect.apply(functions.writeSync, fs, [fd, data, ...rest]);
				}) as typeof fs.writeSync);
				spyOn(fs, "linkSync").mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
					if (String(to) === destination) throw failure("EIO");
					return functions.linkSync(from, to);
				}) as typeof fs.linkSync);
				start(m, m.project);
				const between = {
					writes,
					intent: readSessionIntent(intent),
					old: read(bucket, "s.jsonl"),
					new: read(m.target, "s.jsonl"),
					backup: read(m.target, "s.jsonl.123.bak"),
				};
				vi.restoreAllMocks();
				start(m, m.other);
				expect({
					between,
					old: read(bucket, "s.jsonl"),
					new: fs.existsSync(destination) ? fs.readFileSync(destination, "utf8") : null,
					intent: named(intent),
				}).toEqual({
					between: { writes: 1, intent: "whole", old: body, new: null, backup: "backup" },
					old: null,
					new: body,
					intent: false,
				});
			});
		}

		test("a record a start cannot read is planned again from what is there, and the move ends", () => {
			const m = machine();
			mkdir(m.target);
			const bucket = mkdir(hashedOf(m));
			const source = journal(bucket, "s.jsonl", m.project, "torn");
			const body = fs.readFileSync(source, "utf8");
			start(m, m.project);
			start(m, m.project);
			expect(read(m.target, "s.jsonl")).toBe(body);
			// An older build of this round left a record cut short, with the journal placed at both names.
			const intent = path.join(bucket, ".legacy-migration-intent");
			mkdir(bucket);
			fs.linkSync(path.join(m.target, "s.jsonl"), source);
			fs.writeFileSync(intent, '{"version":"3","sessions":[{"to":"-x","na');
			fs.writeFileSync(
				path.join(m.sessions, ".legacy-migration-intents"),
				JSON.stringify({ version: "3", buckets: [path.basename(bucket)], into: { [path.basename(bucket)]: "-x" } }),
			);
			start(m, m.other);
			const between = { old: named(source), intent: readSessionIntent(intent) };
			start(m, m.other);
			expect({ between, old: named(source), new: read(m.target, "s.jsonl"), intent: named(intent) }).toEqual({
				between: { old: true, intent: "whole" },
				old: false,
				new: body,
				intent: false,
			});
		});
	});
}

/** Whether the intent record `file` is there and reads whole: `"whole"`, `"torn"`, or `null` when absent. */
function readSessionIntent(file: string): "whole" | "torn" | null {
	if (!fs.existsSync(file)) return null;
	try {
		JSON.parse(fs.readFileSync(file, "utf8"));
		return "whole";
	} catch {
		return "torn";
	}
}
