/**
 * A fresh subagent whose first write met another session's transcript goes on in a sibling, and its own children
 * follow it by a fenced carry, never by the filesystem merge of a move. Every way that carry ends without placing
 * one of this session's journals leaves a mark the tree's readers see, so its spend never reads exact while a
 * journal is missing: a publish or a read that throws, a listing that fails, a destination root it cannot read, an
 * ancestor that keeps changing under the publish, a destination another journal holds (live or archived). The carry
 * takes archived children (`*.jsonl.gz`) too, cuts each key at the prefix it was listed under, and the move's merge
 * decides whose a child directory is through the store's own keys on every store. The rows are the cross-family
 * reader's probes of the fresh-spawn round 2 composition, kept as they discriminate.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import { SubagentSpendTracker } from "@oh-my-pi/pi-coding-agent/modes/subagent-spend-tracker";
import { artifactsCopyPending, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	MemorySessionStorage,
	type SessionStorage,
	type SessionStorageWriteOptions,
	SessionWriteConflictError,
	type WriteTextAtomicOptions,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { listTranscriptTree } from "@oh-my-pi/pi-coding-agent/session/session-transcript-tree";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { collectSubSessions } from "@oh-my-pi/pi-coding-agent/session/sub-sessions";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { MEMORY_STORES, memoryWindowStore } from "./helpers/memory-window-store";
import { assistant } from "./helpers/refusing-session-stores";

const tempDirs: TempDir[] = [];
const ends: Array<() => Promise<void>> = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const end of ends.splice(0)) await end();
	for (const dir of tempDirs.splice(0)) dir.removeSync();
});

function tempDir(): TempDir {
	const dir = TempDir.createSync("@pi-fresh-spawn-carry-loss-");
	tempDirs.push(dir);
	return dir;
}

/** A parent session's transcript and the path of a new subagent's beside it, as the task executor names them. */
function spawnPaths(root: string): { parentFile: string; childFile: string } {
	const parentFile = path.join(root, "sessions", "parent.jsonl");
	return { parentFile, childFile: path.join(parentFile.slice(0, -".jsonl".length), "Child.jsonl") };
}

/** A session file's artifacts directory. */
function stem(file: string): string {
	return file.slice(0, -".jsonl".length);
}

function eio(): Error {
	return Object.assign(new Error("injected EIO"), { code: "EIO" });
}

/** The header line of a session `id` whose parent is `parent`. */
function header(id: string, cwd: string, parent?: string): string {
	return `${JSON.stringify({ type: "session", version: 3, id, timestamp: new Date().toISOString(), cwd, parentSession: parent })}\n`;
}

/** A session at `file` under `parent` with one assistant message, written and closed. */
async function makeSession(
	storage: SessionStorage,
	cwd: string,
	file: string,
	parent: string,
	text: string,
): Promise<void> {
	const manager = await SessionManager.open(file, undefined, storage, {
		initialCwd: cwd,
		parentSession: parent,
		suppressBreadcrumb: true,
	});
	manager.appendMessage(assistant(text));
	await manager.flush();
	await manager.close();
}

/**
 * Resolves once `manager` writes at another path than `from`: the move a refused first write makes. It waits on
 * the manager's own notice, not on a count of event-loop turns.
 */
function movedOff(manager: SessionManager, from: string): Promise<string> {
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	const settle = (): boolean => {
		const file = manager.getSessionFile();
		if (!file || file === from) return false;
		resolve(file);
		return true;
	};
	const unsubscribe = manager.onSessionFileChanged(() => {
		if (settle()) unsubscribe();
	});
	if (settle()) unsubscribe();
	// A real bound, so a move that never happens fails by name instead of running the suite's timeout out. The wait
	// is on the manager's own notice, which can only arrive after a store answers, so no fake clock can drive it.
	const bound = setTimeout(() => {
		unsubscribe();
		reject(new Error(`the session never moved off ${from}`));
	}, 20_000);
	return promise.finally(() => clearTimeout(bound));
}

/**
 * A fresh spawn on file storage whose first write meets another session's transcript at the path it was given:
 * it goes on in a sibling, whose children a later move carries.
 */
async function collide(dir: TempDir, storage: FileSessionStorage): Promise<{ ours: SessionManager; sibling: string }> {
	const { parentFile, childFile } = spawnPaths(dir.path());
	fs.mkdirSync(path.dirname(childFile), { recursive: true });
	const theirs = header("their-session", dir.path());
	const land = (file: string): void => {
		if (file === childFile && !fs.existsSync(childFile)) fs.writeFileSync(childFile, theirs);
	};
	const publishAtomic = storage.writeLinesAtomic.bind(storage);
	vi.spyOn(storage, "writeLinesAtomic").mockImplementation(
		async (file: string, lines: Iterable<string>, options?: WriteTextAtomicOptions) => {
			land(file);
			await publishAtomic(file, lines, options);
		},
	);
	const publishSync = storage.writeLinesSync.bind(storage);
	vi.spyOn(storage, "writeLinesSync").mockImplementation(
		(file: string, lines: Iterable<string>, options?: SessionStorageWriteOptions) => {
			land(file);
			publishSync(file, lines, options);
		},
	);
	const ours = await SessionManager.open(childFile, undefined, storage, {
		initialCwd: dir.path(),
		parentSession: parentFile,
		suppressBreadcrumb: true,
		fresh: true,
	});
	ends.push(() => ours.close());
	ours.appendMessage(assistant("our answer"));
	const sibling = await movedOff(ours, childFile);
	await ours.flush();
	return { ours, sibling };
}

/** Whether every journal the tracker lists under `root` reads exact, and `kept`'s spend, after one full pass. */
async function inventoryOf(
	root: string,
	storage: SessionStorage,
	kept: string,
): Promise<{ kept: number | undefined; exact: boolean }> {
	const changed = Promise.withResolvers<void>();
	const tracker = new SubagentSpendTracker({ root, storage, onChange: changed.resolve });
	try {
		tracker.start();
		await changed.promise;
		const inventory = tracker.inventory;
		const exact = inventory !== undefined && [...inventory].every(file => tracker.exact(file));
		return { kept: tracker.spendFor(kept, undefined), exact };
	} finally {
		tracker.dispose();
	}
}

const MOVE_CASES = [
	"placed",
	"foreign",
	"publishEIO",
	"nested",
	"listEIO",
	"headerEIO",
	"rootEIO",
	"titleRace",
	"archived",
	"foreignGz",
] as const;

describe("a moved collision continuation's child (file storage)", () => {
	it.each([...MOVE_CASES])("places or marks its journal, its tool directory following its owner: %s", async mode => {
		const dir = tempDir();
		const storage = new FileSessionStorage();
		const peer = new FileSessionStorage();
		const { ours, sibling } = await collide(dir, storage);
		const next = tempDir();
		const target = next.join(path.basename(sibling));
		const from = path.join(stem(sibling), "Worker.jsonl");
		const to = path.join(stem(target), "Worker.jsonl");
		const nested = path.join(stem(from), "Worker.jsonl");
		const nestedTo = path.join(stem(to), "Worker.jsonl");
		await makeSession(storage, dir.path(), from, sibling, "real child");
		if (mode === "nested") await makeSession(storage, dir.path(), nested, from, "nested child");
		const tool = path.join(stem(from), "trace.txt");
		const movedTool = path.join(stem(to), "trace.txt");
		fs.mkdirSync(stem(from), { recursive: true });
		fs.writeFileSync(tool, "tool");
		const foreign = mode === "foreign" || mode === "foreignGz";
		if (foreign) await makeSession(peer, dir.path(), to, target, "foreign child");
		if (mode === "archived" || mode === "foreignGz") {
			const file = mode === "archived" ? from : to;
			fs.writeFileSync(`${file}.gz`, gzipSync(fs.readFileSync(file)));
			fs.unlinkSync(file);
			expect(await storage.readText(`${file}.gz`)).toContain(mode === "archived" ? "real child" : "foreign child");
		}
		const dest = mode === "nested" ? nestedTo : to;
		const source = mode === "nested" ? nested : from;
		let inject = true;
		let hits = 0;
		let conflicts = 0;
		const during: boolean[] = [];
		const list = storage.listFilesSync.bind(storage);
		vi.spyOn(storage, "listFilesSync").mockImplementation((listed: string, pattern: string) => {
			if (inject && mode === "listEIO" && path.resolve(listed) === stem(sibling)) {
				hits++;
				throw eio();
			}
			return list(listed, pattern);
		});
		const read = storage.readText.bind(storage) as (...args: unknown[]) => unknown;
		vi.spyOn(storage, "readText").mockImplementation(((key: string, view?: string) => {
			if (inject && mode === "rootEIO" && key === target && view === "stored") {
				hits++;
				throw eio();
			}
			if (inject && mode === "headerEIO" && path.resolve(key) === from) {
				hits++;
				throw eio();
			}
			return read(key, view);
		}) as never);
		const write = storage.writeTextAtomic.bind(storage);
		vi.spyOn(storage, "writeTextAtomic").mockImplementation(async (key, body, options) => {
			if (inject && key === dest && options?.expectedAncestors?.length) {
				during.push(artifactsCopyPending(target));
				if (mode === "publishEIO" || mode === "nested") {
					hits++;
					throw eio();
				}
				if (mode === "titleRace") {
					hits++;
					await peer.updateSessionTitle(target, {
						title: `new title ${hits}`,
						source: "user",
						updatedAt: new Date().toISOString(),
					});
				}
			}
			try {
				return await write(key, body, options);
			} catch (error) {
				if (error instanceof SessionWriteConflictError && error.path === target) conflicts++;
				throw error;
			}
		});

		await ours.moveTo(tempDir().path(), next.path());
		expect(ours.getSessionFile()).toBe(target);
		if (mode === "titleRace" || mode === "rootEIO" || mode === "archived") await ours.close();

		const marks = (): string[] =>
			fs
				.readdirSync(stem(target), { recursive: true, encoding: "utf8" })
				.filter(entry => /^uncopied-.*\.jsonl$/.test(path.basename(entry)))
				.map(entry => path.join(stem(target), entry));
		const marked = marks();
		const exported = await collectSubSessions(target, { storage: peer, includeCompressed: true });
		const before = await collectSubSessions(sibling, { storage: peer, includeCompressed: true });
		expect(JSON.stringify(before.Worker)).toContain("real child");
		const state = {
			toolHere: fs.existsSync(movedTool),
			toolLeft: fs.existsSync(tool),
			source: fs.existsSync(source) || fs.existsSync(`${source}.gz`),
			destination: fs.existsSync(dest) || fs.existsSync(`${dest}.gz`),
			pending: artifactsCopyPending(target),
		};
		expect({ toolHere: state.toolHere, toolLeft: state.toolLeft, source: state.source }).toEqual({
			toolHere: !foreign,
			toolLeft: foreign,
			source: true,
		});
		if (foreign) {
			// The foreign child keeps its logical name: no live copy of this session's child hides its archive.
			expect(JSON.stringify(exported.Worker)).toContain("foreign child");
			expect(await peer.readText(fs.existsSync(to) ? to : `${to}.gz`)).toContain("foreign child");
			return;
		}
		if (mode === "placed") {
			expect(await peer.readText(to)).toContain("real child");
			expect(during).toEqual([true]);
			expect(state.pending).toBe(false);
			return;
		}
		if (mode === "headerEIO") {
			expect(hits).toBeGreaterThan(0);
			expect({ marked: marked.length, destination: state.destination }).toEqual({ marked: 0, destination: false });
			return;
		}
		if (mode !== "archived") expect(hits).toBeGreaterThan(0);
		if (mode === "titleRace") {
			expect(conflicts).toBeGreaterThan(0);
			expect(await peer.readText(target)).toContain("new title");
		}
		if (mode === "archived") {
			// The archived child is carried, as a live journal under its logical name.
			expect(JSON.stringify(exported.Worker)).toContain("real child");
		}
		if (mode === "titleRace" || mode === "rootEIO" || mode === "archived") {
			const kept = path.join(stem(target), "Kept.jsonl");
			await peer.writeTextAtomic(kept, "kept\n", { expectedSize: null, spendCost: 3 });
			expect(await inventoryOf(target, peer, kept)).toEqual({ kept: 3, exact: false });
			return;
		}
		expect({ destination: state.destination, marked: marked.length, pending: state.pending }).toEqual({
			destination: false,
			marked: 1,
			pending: false,
		});
		const key = mode === "listEIO" ? stem(sibling) : source;
		expect(JSON.parse(await peer.readText(marked[0]))).toMatchObject({
			type: "uncopied-journal",
			cause: "missing-journal",
			source: key,
		});
		expect(path.dirname(marked[0])).toBe(path.dirname(dest));
		if (mode === "nested") expect(await peer.readText(to)).toContain("real child");
		inject = false;
		await ours.flush();
		expect(await peer.readText(dest)).toContain(mode === "nested" ? "nested child" : "real child");
		expect(marks()).toEqual(marked);
	});

	it("moves local:// JSONL notes as the ordinary files they are", async () => {
		const dir = tempDir();
		const storage = new FileSessionStorage();
		const { ours, sibling } = await collide(dir, storage);
		const next = tempDir();
		const target = next.join(path.basename(sibling));
		const source = path.join(stem(sibling), "local");
		const destination = path.join(stem(target), "local");
		await Bun.write(path.join(source, "notes.jsonl"), "source notes");
		await Bun.write(path.join(source, "data", "payload.txt"), "source payload");

		await ours.moveTo(tempDir().path(), next.path());

		expect(ours.getSessionFile()).toBe(target);
		expect({
			notes: fs.existsSync(path.join(destination, "notes.jsonl"))
				? fs.readFileSync(path.join(destination, "notes.jsonl"), "utf8")
				: undefined,
			payload: fs.existsSync(path.join(destination, "data", "payload.txt")),
			left: fs.existsSync(path.join(source, "notes.jsonl")),
		}).toEqual({ notes: "source notes", payload: true, left: false });
	});

	it("copies local:// JSONL notes into the sibling a second collision moves it to", async () => {
		const dir = tempDir();
		const storage = new FileSessionStorage();
		const { ours, sibling } = await collide(dir, storage);
		await Bun.write(path.join(stem(sibling), "local", "notes.jsonl"), "source notes");
		// A second session takes the sibling too: a whole rewrite states the size this session published, the
		// other session's bytes refuse it, and this session moves again, copying its tool artifacts as it goes.
		fs.writeFileSync(sibling, header("their-second-session", dir.path()));
		ours.appendMessage(assistant("a later answer"));
		const changing = ours.setAdditionalDirectories([tempDir().path()]).catch(() => undefined);
		const secondSibling = await movedOff(ours, sibling);
		await changing;
		await ours.flush();

		const copied = path.join(stem(secondSibling), "local", "notes.jsonl");
		expect(fs.existsSync(copied) ? fs.readFileSync(copied, "utf8") : undefined).toBe("source notes");
	});
});

for (const foreign of [false, true]) {
	it(`a collision continuation's move on SQLite ${foreign ? "leaves a tool directory a foreign stored child owns" : "moves a tool directory whose stored child is free"}`, async () => {
		const dir = tempDir();
		const database = dir.join("sessions.sqlite");
		const { parentFile, childFile } = spawnPaths(dir.path());
		const oursClient = new SQL(`sqlite:${database}`);
		ends.push(() => oursClient.end());
		const oursStorage = await SqlSessionStorage.create({ client: oursClient, claims: true });
		await oursStorage.load({ dirs: [path.dirname(childFile)] });
		const theirsClient = new SQL(`sqlite:${database}`);
		ends.unshift(() => theirsClient.end());
		const theirsStorage = await SqlSessionStorage.create({ client: theirsClient, claims: true });
		await makeSession(theirsStorage, dir.path(), childFile, parentFile, "the other writer's answer");
		await theirsStorage.drain();

		const ours = await SessionManager.open(childFile, undefined, oursStorage, {
			initialCwd: dir.path(),
			parentSession: parentFile,
			suppressBreadcrumb: true,
			fresh: true,
		});
		ends.unshift(() => ours.close());
		ours.appendMessage(assistant("our answer"));
		await movedOff(ours, childFile);
		await ours.flush();
		await oursStorage.drain();

		const sibling = ours.getSessionFile();
		if (!sibling) throw new Error("Expected the sibling");
		const next = tempDir();
		const target = next.join(path.basename(sibling));
		const from = path.join(stem(sibling), "Worker.jsonl");
		const to = path.join(stem(target), "Worker.jsonl");
		await makeSession(oursStorage, dir.path(), from, sibling, "original SQL child");
		if (foreign) await makeSession(theirsStorage, dir.path(), to, target, "other SQL child");
		const tool = path.join(stem(from), "trace.txt");
		const movedTool = path.join(stem(to), "trace.txt");
		fs.mkdirSync(stem(from), { recursive: true });
		fs.writeFileSync(tool, "original tool");

		await ours.moveTo(tempDir().path(), next.path());
		expect(ours.getSessionFile()).toBe(target);
		await ours.close();

		const reader = new SQL(`sqlite:${database}`);
		try {
			const store = await SqlSessionStorage.create({ client: reader });
			expect(await store.readText(to)).toContain(foreign ? "other SQL child" : "original SQL child");
		} finally {
			await reader.end();
		}
		expect({ toolHere: fs.existsSync(movedTool), toolLeft: fs.existsSync(tool) }).toEqual({
			toolHere: !foreign,
			toolLeft: foreign,
		});
	}, 60_000);
}

/** The six stores: memory, and the five {@link memoryWindowStore} makes (file, SQLite, PostgreSQL, MySQL, Redis). */
const STORES: ReadonlyArray<{ kind: "memory" | (typeof MEMORY_STORES)[number]["kind"]; url?: string }> = [
	{ kind: "memory", url: "memory" },
	...MEMORY_STORES.map(store => (store.kind === "file" ? { kind: store.kind, url: "file" } : store)),
];

async function storeOf(
	kind: (typeof STORES)[number]["kind"],
	url: string | undefined,
): Promise<{ storage: SessionStorage; close: () => Promise<void> | void }> {
	if (kind === "memory") return { storage: new MemorySessionStorage(), close: () => {} };
	return memoryWindowStore(kind, url);
}

/**
 * A fresh spawn on `storage` whose first publish meets an occupant another writer put at the path, so it goes on in
 * a sibling; returns the sibling and the manager.
 */
async function collideOn(
	storage: SessionStorage,
	cwd: string,
): Promise<{ ours: SessionManager; sibling: string; childFile: string }> {
	const { parentFile, childFile } = spawnPaths(cwd);
	await storage.load?.({ dirs: [path.dirname(childFile)] });
	if (storage instanceof MemorySessionStorage) {
		const sync = storage.writeTextSync.bind(storage);
		let first = true;
		vi.spyOn(storage, "writeTextSync").mockImplementation((file, bytes, options) => {
			if (file === childFile && first) {
				first = false;
				sync(file, header("occupant", cwd, parentFile), { expectedSize: null });
			}
			return sync(file, bytes, options);
		});
	} else {
		const put = storage.writeTextAtomic.bind(storage);
		const method = storage.writeLinesAtomic ? "writeLinesAtomic" : "writeTextAtomic";
		const publish = (storage[method] as (...args: unknown[]) => Promise<void>).bind(storage);
		let first = true;
		vi.spyOn(storage, method).mockImplementation((async (file: string, bytes: unknown, options: unknown) => {
			if (file === childFile && first) {
				first = false;
				await put(file, header("occupant", cwd, parentFile), { expectedSize: null });
			}
			return publish(file, bytes, options);
		}) as never);
	}
	const ours = await SessionManager.open(childFile, undefined, storage, {
		fresh: true,
		initialCwd: cwd,
		parentSession: parentFile,
		suppressBreadcrumb: true,
	});
	ends.unshift(() => ours.close());
	await ours.flush();
	ours.appendMessage(assistant("answer"));
	await ours.flush();
	await storage.drain();
	const sibling = ours.getSessionFile();
	if (!sibling || sibling === childFile) throw new Error("Expected the first write to move to a sibling");
	return { ours, sibling, childFile };
}

/** Each transcript the export collector finds under `file`, by its place, with the id its header names. */
async function exportedIds(file: string, storage: SessionStorage): Promise<Record<string, string | undefined>> {
	const found = await collectSubSessions(file, { storage });
	return Object.fromEntries(Object.entries(found).map(([place, sub]) => [place, sub.header?.id]));
}

describe("a moved collision continuation's nested child, on every store", () => {
	for (const { kind, url } of STORES) {
		for (const spelling of ["canonical", "relative"] as const) {
			it.skipIf(!url)(
				`${kind}: a ${spelling} key is carried to its own place`,
				async () => {
					const dir = tempDir();
					const destination = tempDir();
					const handle = await storeOf(kind, url);
					ends.push(async () => handle.close());
					const storage = handle.storage;
					const { ours, sibling } = await collideOn(storage, dir.path());
					const target = destination.join(path.basename(sibling));
					const from = stem(sibling);
					const to = stem(target);
					const parent = path.join(from, "Nested.jsonl");
					const key = path.join(from, "Nested", "Worker.jsonl");
					const root = path.join(from, "Worker.jsonl");
					const source = spelling === "relative" ? path.relative(process.cwd(), key) : key;
					const originalTool = path.join(from, "Nested", "Worker", "trace.txt");
					const movedTool = path.join(to, "Nested", "Worker", "trace.txt");
					await storage.load?.({ dirs: [from, to], paths: [source, path.join(to, "Nested", "Worker.jsonl")] });
					for (const [file, body] of [
						[root, header("root-worker", dir.path(), sibling)],
						[parent, header("nested", dir.path(), sibling)],
						[source, header("nested-worker", dir.path(), parent)],
					] as const) {
						await storage.writeTextAtomic(file, body, { expectedSize: null });
					}
					await storage.drain();
					await Bun.write(originalTool, "trace");
					await Bun.write(path.join(to, "existing.txt"), "force a merge");
					expect(await exportedIds(sibling, storage)).toEqual({
						Worker: "root-worker",
						Nested: "nested",
						"Nested/Worker": "nested-worker",
					});

					await ours.moveTo(tempDir().path(), destination.path());
					expect(ours.getSessionFile()).toBe(target);
					await ours.close();
					await storage.drain();

					await storage.refresh?.({ dirs: [to] });
					const after = await exportedIds(target, storage);
					const journals = storage.listUnderSync
						? storage.listUnderSync(`${to}${path.sep}`, "*.jsonl")
						: listTranscriptTree(storage, to);
					expect({
						root: after.Worker,
						worker: after["Nested/Worker"] ?? null,
						marked: journals.some(file => path.basename(file).startsWith("uncopied-")),
						pending: artifactsCopyPending(target),
						toolLeft: fs.existsSync(originalTool),
						toolMoved: fs.existsSync(movedTool),
					}).toEqual({
						root: "root-worker",
						worker: "nested-worker",
						marked: false,
						pending: false,
						toolLeft: false,
						toolMoved: true,
					});
				},
				60_000,
			);
		}
	}
});

describe("a moved collision continuation's tool directory under another session's stored child", () => {
	// The memory store keeps its rows in this process, and the reader's own run of this row set it aside.
	for (const { kind, url } of STORES.filter(store => store.kind !== "memory")) {
		it.skipIf(!url)(
			`${kind}: the directory stays with its own session`,
			async () => {
				const dir = tempDir();
				const destination = tempDir();
				const handle = await storeOf(kind, url);
				ends.push(async () => handle.close());
				const storage = handle.storage;
				const { ours, sibling } = await collideOn(storage, dir.path());
				const target = destination.join(path.basename(sibling));
				const from = stem(sibling);
				const to = stem(target);
				const parent = path.join(from, "Nested.jsonl");
				const key = path.join(from, "Nested", "Worker.jsonl");
				const targetKey = path.join(to, "Nested", "Worker.jsonl");
				const originalTool = path.join(from, "Nested", "Worker", "trace.txt");
				const movedTool = path.join(to, "Nested", "Worker", "trace.txt");
				await storage.load?.({ dirs: [from, to], paths: [key, targetKey] });
				for (const [file, body] of [
					[path.join(from, "Worker.jsonl"), header("root-worker", dir.path(), sibling)],
					[parent, header("nested", dir.path(), sibling)],
					[key, header("nested-worker", dir.path(), parent)],
					[targetKey, header("other-worker", dir.path(), path.join(to, "Nested.jsonl"))],
				] as const) {
					await storage.writeTextAtomic(file, body, { expectedSize: null });
				}
				await storage.drain();
				await Bun.write(originalTool, "trace");

				let refused = false;
				try {
					await ours.moveTo(tempDir().path(), destination.path());
				} catch (error) {
					if (!(error instanceof Error) || error.name !== "SessionMoveRefusedError") throw error;
					refused = true;
				}
				expect(ours.getSessionFile()).toBe(refused ? sibling : target);
				await ours.close();
				await storage.drain();
				await storage.refresh?.({ paths: [targetKey, key] });
				expect(await storage.readText(targetKey)).toContain("other-worker");
				expect(await storage.readText(key)).toContain("nested-worker");
				expect({ toolStayed: fs.existsSync(originalTool), toolMoved: fs.existsSync(movedTool) }).toEqual({
					toolStayed: true,
					toolMoved: false,
				});
			},
			60_000,
		);
	}
});
