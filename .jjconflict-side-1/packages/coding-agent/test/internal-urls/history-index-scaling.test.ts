/**
 * The bare `history://` index of a caller's session tree does work linear in
 * the tree: on a key-indexed store it lists only directories that can hold
 * transcripts, not every registered agent's artifacts directory; it dedupes the
 * registry's artifacts directories without an array search per directory; and
 * the roster restore reads a directory's nested-repo patches once, not once per
 * transcript. File storage lists every directory as before, at the moment and
 * with the faults it always had. The tests count work, not time.
 *
 * The cuts change nothing a reader sees: each render is pinned byte for byte,
 * and so are the transcript maps `sessionFilesFromDisk` returns (both modes)
 * and the nested patch paths restored refs carry, over the spellings, links and
 * names where a skipped listing could differ from a done one.
 *
 * Runs on file storage and SQLite always, and on PostgreSQL, MySQL and Redis
 * (path index off and on) when `OMP_TEST_SQL_POSTGRES_URL`,
 * `OMP_TEST_SQL_MYSQL_URL` and `OMP_TEST_REDIS_URL` name servers. The storage
 * counts cover calls through the storage only; the restore's liveness header
 * reads, tombstone and artifact probes, and sidecar `readdir` are direct
 * file-system calls.
 */
import { RedisClient, SQL } from "bun";
import { afterEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import {
	artifactsDirsFromRegistry,
	registerArtifactsDir,
	resetRegisteredArtifactDirsForTests,
	sessionFilesFromDisk,
} from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registerRestoreTranscript } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { cleanupRedisPrefix } from "../helpers/redis-session-fixture";
import { cliDatabase } from "../session/sql-session-lease-fixture";

type StorageKind = "file" | "sqlite" | "postgres" | "mysql" | "redis" | "redis-indexed";

const POSTGRES_URL = process.env.OMP_TEST_SQL_POSTGRES_URL;
const MYSQL_URL = process.env.OMP_TEST_SQL_MYSQL_URL;
const REDIS_URL = process.env.OMP_TEST_REDIS_URL;
const KINDS: StorageKind[] = ["file", "sqlite", "postgres", "mysql", "redis", "redis-indexed"];
const unavailable = (kind: StorageKind) =>
	(kind === "postgres" && !POSTGRES_URL) ||
	(kind === "mysql" && !MYSQL_URL) ||
	(kind.startsWith("redis") && !REDIS_URL);
/** The clock the renders read. Every registered row's activity lies after it, so each reads `0s ago`. */
const RENDER_CLOCK = new Date("2000-01-01T00:00:00.000Z");
/** The activity of the refs a test registers itself. */
const ACTIVITY = Date.parse("2026-11-02T00:00:00.000Z");

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	setSystemTime();
	InternalUrlRouter.resetForTests();
	AgentRegistry.resetGlobalForTests();
	resetRegisteredArtifactDirsForTests();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function openStorage(kind: StorageKind): Promise<SessionStorage> {
	if (kind === "file") return new FileSessionStorage();
	if (kind === "sqlite") {
		const client = new SQL("sqlite::memory:");
		cleanups.push(() => client.end());
		return SqlSessionStorage.create({ client });
	}
	if (kind === "redis" || kind === "redis-indexed") {
		const client = new RedisClient(REDIS_URL!);
		const prefix = `omp-test:history-index:${crypto.randomUUID()}:`;
		cleanups.push(() => cleanupRedisPrefix(client, prefix));
		if (kind === "redis-indexed") await RedisSessionStorage.enablePathIndex({ client, prefix });
		const storage = await RedisSessionStorage.create({ client, prefix });
		cleanups.push(() => storage.drain());
		return storage;
	}
	const db = await cliDatabase(kind, (kind === "postgres" ? POSTGRES_URL : MYSQL_URL)!);
	cleanups.push(async () => await db[Symbol.asyncDispose]());
	const storage = await SqlSessionStorage.create({ client: db.sql });
	cleanups.push(() => storage.drain());
	return storage;
}

/** A new temporary directory, absolute, so a link's target does not resolve from the link's own directory. */
function tempRoot(): string {
	const dir = TempDir.createSync("@omp-history-index-scaling-");
	cleanups.push(() => dir.removeSync());
	return path.resolve(dir.path());
}

function transcript(id: string): string {
	const timestamp = "2026-11-02T00:00:00.000Z";
	return `${[
		JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id, timestamp, cwd: "/tmp" }),
		JSON.stringify({
			type: "message",
			id: "m1",
			parentId: null,
			timestamp,
			message: { role: "assistant", content: [{ type: "text", text: id }], stopReason: "stop", timestamp: 1 },
		}),
	].join("\n")}\n`;
}

interface TreeAgent {
	id: string;
	parent: string;
	file: string;
}

/** 48 agents directly under the root: one transcript directory. */
function wideTree(artifactsDir: string): TreeAgent[] {
	return Array.from({ length: 48 }, (_, i) => {
		const id = `W${String(i).padStart(2, "0")}`;
		return { id, parent: "Main", file: path.join(artifactsDir, `${id}.jsonl`) };
	});
}

/**
 * Fan-out 3, depth 3: 39 agents in 13 transcript directories, in restore order
 * (name order in each directory, each agent before its children).
 */
function deepTree(artifactsDir: string): TreeAgent[] {
	const agents: TreeAgent[] = [];
	const walk = (dir: string, prefix: string, parent: string, level: number): void => {
		if (level > 3) return;
		for (let i = 0; i < 3; i++) {
			const id = `${prefix}${"ABC"[level - 1]}${i}`;
			agents.push({ id, parent, file: path.join(dir, `${id}.jsonl`) });
			walk(path.join(dir, id), `${id}.`, id, level + 1);
		}
	};
	walk(artifactsDir, "", "Main", 1);
	return agents;
}

const TREES = [
	{ shape: "wide", build: wideTree, transcriptDirs: 1 },
	{ shape: "deep", build: deepTree, transcriptDirs: 13 },
] as const;

interface Tree {
	storage: SessionStorage;
	base: string;
	rootFile: string;
	artifactsDir: string;
	agents: TreeAgent[];
}

/** A caller root `Main` with `agents` stored under its artifacts directory. */
async function tree(kind: StorageKind, build: (artifactsDir: string) => TreeAgent[] = () => []): Promise<Tree> {
	const base = tempRoot();
	const storage = await openStorage(kind);
	const rootFile = path.join(base, "root.jsonl");
	const artifactsDir = path.join(base, "root");
	fs.mkdirSync(artifactsDir, { recursive: true });
	await storage.writeText(rootFile, transcript("root"));
	const agents = build(artifactsDir);
	for (const agent of agents) await storage.writeText(agent.file, transcript(agent.id));
	AgentRegistry.global().register({
		id: "Main",
		displayName: "main",
		kind: "main",
		session: null,
		sessionFile: rootFile,
		lastActivity: ACTIVITY,
	});
	return { storage, base, rootFile, artifactsDir, agents };
}

/** Register a parked agent outside the caller's tree, as a ref restored from another root would be. */
function registerOutside(storage: SessionStorage, id: string, sessionFile: string): void {
	AgentRegistry.global().register({
		id,
		displayName: id,
		kind: "sub",
		parentId: "Main",
		session: null,
		sessionFile,
		status: "parked",
		storage,
		lastActivity: ACTIVITY,
	});
}

/** The bare index, read with the clock at {@link RENDER_CLOCK}. */
async function render({ storage, rootFile }: Pick<Tree, "storage" | "rootFile">): Promise<string> {
	setSystemTime(RENDER_CLOCK);
	try {
		return (await InternalUrlRouter.instance().resolve("history://", { sessionFile: rootFile, storage })).content;
	} finally {
		setSystemTime();
	}
}

/** Spies `fs.promises.readdir`, handing each listing through `transform`. */
function spyReaddir(transform: (dir: string, listed: fs.Dirent[]) => fs.Dirent[]) {
	const readdir = fs.promises.readdir;
	const listDir = async (dir: fs.PathLike, options?: unknown) =>
		transform(String(dir), (await readdir(dir, options as never)) as unknown as fs.Dirent[]);
	return spyOn(fs.promises, "readdir").mockImplementation(listDir as unknown as typeof fs.promises.readdir);
}

/** Listings in name order, so a capture number that does not parse meets the sort in a fixed order. */
function sortReaddir() {
	return spyReaddir((_dir, listed) => [...listed].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)));
}

/**
 * Transcripts Plain, Worker and Worker.nested-2-extra under the root, beside nested-repo patches and
 * names that look like them, and the patch paths each restored ref carries (Plain carries none).
 */
async function nestedPatchTree(kind: StorageKind) {
	const fixture = await tree(kind, artifactsDir =>
		["Plain", "Worker", "Worker.nested-2-extra"].map(id => ({
			id,
			parent: "Main",
			file: path.join(artifactsDir, `${id}.jsonl`),
		})),
	);
	const at = (name: string) => path.join(fixture.artifactsDir, name);
	for (const name of [
		"Worker.nested-0-alpha.patch",
		"Worker.nested-10-kappa.patch",
		// Worker's capture 2, and the first capture of the transcript whose stem holds ".nested-".
		"Worker.nested-2-extra.nested-0-engine.patch",
		"Worker.nested-2-gamma.patch",
		"Worker.nested-x-bad.patch",
		"Worker.nested-3-notes.txt",
		"Other.nested-1-orphan.patch",
	]) {
		fs.writeFileSync(at(name), "");
	}
	fs.mkdirSync(at("Worker.nested-5-dir.patch"));
	fs.symlinkSync(at("Worker.nested-0-alpha.patch"), at("Worker.nested-7-link.patch"));
	const expected = {
		Worker: [
			at("Worker.nested-0-alpha.patch"),
			at("Worker.nested-2-extra.nested-0-engine.patch"),
			at("Worker.nested-2-gamma.patch"),
			at("Worker.nested-10-kappa.patch"),
			at("Worker.nested-x-bad.patch"),
		],
		"Worker.nested-2-extra": [at("Worker.nested-2-extra.nested-0-engine.patch")],
	};
	return { fixture, at, expected };
}

/** The object in `storage`'s prototype chain that holds its method `name`. */
function ownerOf(storage: SessionStorage, name: string): object {
	let owner: object = storage;
	while (!Object.hasOwn(owner, name)) owner = Object.getPrototypeOf(owner);
	return owner;
}

/** How a walk over the registry's dirs plus `dir` ends: the transcripts it maps, or the code it fails with. */
async function walkOutcome(storage: SessionStorage, dir: string) {
	cleanups.push(registerArtifactsDir(dir));
	return sessionFilesFromDisk(undefined, { storage }).then(
		files => ({ files: [...files] }),
		(error: NodeJS.ErrnoException) => ({ code: error.code }),
	);
}

type Row = readonly [id: string, status: string, kind: string, parent: string];

/** The index of these registered rows, then these on-disk-only ids. */
function index(registered: readonly Row[], onDisk: readonly string[] = []): string {
	return [
		"# Agents",
		"",
		"| id | status | kind | parent | last activity |",
		"|---|---|---|---|---|",
		...registered.map(([id, status, kind, parent]) => `| ${id} | ${status} | ${kind} | ${parent} | 0s ago |`),
		...onDisk.map(id => `| ${id} | on disk | — | — | — |`),
		"",
		"Read a transcript with `read history://<id>`.",
		"",
	].join("\n");
}

const MAIN_ROW: Row = ["Main", "running", "main", "—"];

/**
 * Counts `storage`'s calls through each of its methods, its own function-valued
 * fields included, until `stop`; `take` returns the counts since the last take.
 * Each method is wrapped where it is defined, so the store still answers with
 * its class's own methods.
 */
function countCalls(storage: SessionStorage) {
	let counts = new Map<string, number>();
	const restores: (() => void)[] = [];
	const names = new Set<string>();
	for (let owner: object | null = storage; owner && owner !== Object.prototype; owner = Object.getPrototypeOf(owner)) {
		for (const name of Object.getOwnPropertyNames(owner)) {
			if (name !== "constructor" && typeof Object.getOwnPropertyDescriptor(owner, name)?.value === "function") {
				names.add(name);
			}
		}
	}
	for (const name of names) {
		const owner = ownerOf(storage, name);
		const own = Object.getOwnPropertyDescriptor(owner, name)!;
		if (!own.configurable || typeof own.value !== "function") continue;
		const original = own.value as (...args: unknown[]) => unknown;
		Object.defineProperty(owner, name, {
			...own,
			value(this: unknown, ...args: unknown[]) {
				if (this === storage) counts.set(name, (counts.get(name) ?? 0) + 1);
				return original.apply(this, args);
			},
		});
		restores.push(() => Object.defineProperty(owner, name, own));
	}
	return {
		take(): Record<string, number> {
			const taken = Object.fromEntries([...counts].sort(([a], [b]) => a.localeCompare(b)));
			counts = new Map();
			return taken;
		},
		stop(): void {
			for (const restore of restores) restore();
		},
	};
}

/** The calls of a first and a warm render of `fixture`, per method. */
async function renderCalls(fixture: Tree): Promise<{ first: Record<string, number>; warm: Record<string, number> }> {
	const calls = countCalls(fixture.storage);
	try {
		await render(fixture);
		const first = calls.take();
		await render(fixture);
		return { first, warm: calls.take() };
	} finally {
		calls.stop();
	}
}

/** `counts` without the listings and the probe that spares them. */
function besidesListings(counts: Record<string, number>): Record<string, number> {
	const { listFilesSync: _files, listDirsSync: _dirs, listsNothingSync: _probe, ...rest } = counts;
	return rest;
}

for (const kind of KINDS) {
	const indexed = kind !== "file";
	describe.skipIf(unavailable(kind))(`bare history:// index on ${kind} storage`, () => {
		for (const { shape, build, transcriptDirs } of TREES) {
			it(`renders a ${shape} tree's index as it always has`, async () => {
				const fixture = await tree(kind, build);
				const expected = index([MAIN_ROW, ...fixture.agents.map(a => [a.id, "parked", "sub", a.parent] as const)]);
				expect(await render(fixture)).toBe(expected);
				expect(await render(fixture)).toBe(expected);
			});

			const listingName = indexed
				? `lists only the transcript directories of a ${shape} tree when it renders its index`
				: `lists every registered agent's directory of a ${shape} tree, as it always has`;
			it(listingName, async () => {
				const fixture = await tree(kind, build);
				const agents = fixture.agents.length;
				const { first, warm } = await renderCalls(fixture);
				// The same tree, walked from a fresh registry by a store that never spares a listing.
				AgentRegistry.resetGlobalForTests();
				InternalUrlRouter.resetForTests();
				const plain = await tree(kind, build);
				Object.defineProperty(plain.storage, "listsNothingSync", { value: undefined, configurable: true });
				const unspared = await renderCalls(plain);
				console.log(`COUNTS ${JSON.stringify({ kind, shape, agents, first, warm, unspared })}`);
				// The refreshes and reads are those of a walk that lists every directory.
				expect({ first: besidesListings(first), warm: besidesListings(warm) }).toEqual({
					first: besidesListings(unspared.first),
					warm: besidesListings(unspared.warm),
				});
				// At most one probe per directory the walk is handed: the caller's and each agent's.
				expect(Math.max(first.listsNothingSync ?? 0, warm.listsNothingSync ?? 0)).toBeLessThanOrEqual(agents + 1);
				// File storage lists every leaf agent's artifacts directory too: an agent with no child has one per leaf.
				const leaves = indexed ? 0 : agents - (transcriptDirs - 1);
				// The first render restores the roster (one walk) and then lists the tree for the index (another).
				const firstListings = { listFilesSync: first.listFilesSync, listDirsSync: first.listDirsSync };
				expect(firstListings).toEqual({
					listFilesSync: 2 * transcriptDirs + leaves,
					listDirsSync: 2 * transcriptDirs + leaves,
				});
				expect({ listFilesSync: warm.listFilesSync, listDirsSync: warm.listDirsSync }).toEqual({
					listFilesSync: transcriptDirs + leaves,
					listDirsSync: transcriptDirs + leaves,
				});
			});
		}

		it("renders on-disk rows from the caller's tree and registered agents' dirs as it always has", async () => {
			const fixture = await tree(kind, artifactsDir => [
				{ id: "W00", parent: "Main", file: path.join(artifactsDir, "W00.jsonl") },
			]);
			const { storage, base, artifactsDir } = fixture;
			// A header with no conversation: the restore leaves it unregistered.
			await storage.writeText(path.join(artifactsDir, "Stub.jsonl"), `${transcript("stub").split("\n", 1)[0]}\n`);
			const foreign = path.join(base, "other", "Foreign");
			await storage.writeText(`${foreign}.jsonl`, transcript("Foreign"));
			await storage.writeText(path.join(foreign, "Foreign.Child.jsonl"), transcript("Foreign.Child"));
			await storage.writeText(path.join(foreign, "sub", "Twin.jsonl"), transcript("Twin"));
			// Its only transcript sits one directory below its own.
			const nested = path.join(base, "other", "Nested");
			await storage.writeText(`${nested}.jsonl`, transcript("Nested"));
			await storage.writeText(path.join(nested, "deeper", "Nested.Deep.jsonl"), transcript("Nested.Deep"));
			const leaf = path.join(base, "other", "Leaf");
			await storage.writeText(`${leaf}.jsonl`, transcript("Leaf"));
			registerOutside(storage, "Foreign", `${foreign}.jsonl`);
			registerOutside(storage, "Nested", `${nested}.jsonl`);
			registerOutside(storage, "Leaf", `${leaf}.jsonl`);
			const expected = index(
				[
					MAIN_ROW,
					["Foreign", "parked", "sub", "Main"],
					["Nested", "parked", "sub", "Main"],
					["Leaf", "parked", "sub", "Main"],
					["W00", "parked", "sub", "Main"],
				],
				["Stub", "Foreign.Child", "Twin", "Nested.Deep"],
			);
			expect(await render(fixture)).toBe(expected);
			expect(await render(fixture)).toBe(expected);
		});

		it("restores each transcript's nested patches in capture order", async () => {
			const { fixture, expected } = await nestedPatchTree(kind);
			const sorted = sortReaddir();
			try {
				expect(await render(fixture)).toBe(
					index([
						MAIN_ROW,
						["Plain", "parked", "sub", "Main"],
						["Worker", "parked", "sub", "Main"],
						["Worker.nested-2-extra", "parked", "sub", "Main"],
					]),
				);
			} finally {
				sorted.mockRestore();
			}
			const patches = Object.fromEntries(
				["Plain", "Worker", "Worker.nested-2-extra"].map(id => [
					id,
					AgentRegistry.global().get(id)?.history?.nestedPatchPaths ?? null,
				]),
			);
			expect(patches).toEqual({ Plain: null, ...expected });
		});

		it("restores a transcript's nested patches through omp --restore's registration, as it always has", async () => {
			const { fixture, at, expected } = await nestedPatchTree(kind);
			const restored: Record<string, unknown> = {};
			const sorted = sortReaddir();
			try {
				for (const id of ["Plain", "Worker", "Worker.nested-2-extra"]) {
					const ref = await registerRestoreTranscript(
						AgentRegistry.global(),
						{ id, parentId: "Main", sessionFile: at(`${id}.jsonl`) },
						fixture.rootFile,
						fixture.storage,
						async () => undefined,
					);
					restored[id] = typeof ref === "object" ? (ref.history?.nestedPatchPaths ?? null) : ref;
				}
			} finally {
				sorted.mockRestore();
			}
			expect(restored).toEqual({ Plain: null, ...expected });
		});

		it("reads a directory's entries once for nested patches, not once per restored transcript", async () => {
			const fixture = await tree(kind, wideTree);
			for (const agent of fixture.agents) {
				fs.writeFileSync(path.join(fixture.artifactsDir, `${agent.id}.nested-0-repo.patch`), "");
			}
			const entries = fs.readdirSync(fixture.artifactsDir).length;
			// Every read of an entry's name or type, by whatever copy of the listing it is made through.
			let reads = 0;
			const counted = spyReaddir((dir, listed) =>
				dir !== fixture.artifactsDir
					? listed
					: listed.map(
							entry =>
								new Proxy(entry, {
									get(target, key) {
										reads++;
										const value = Reflect.get(target, key, target);
										return typeof value === "function" ? value.bind(target) : value;
									},
								}),
						),
			);
			try {
				await render(fixture);
			} finally {
				counted.mockRestore();
			}
			console.log(`ENTRY_READS ${JSON.stringify({ kind, entries, transcripts: fixture.agents.length, reads })}`);
			expect(reads).toBeGreaterThan(0);
			expect(reads).toBeLessThanOrEqual(3 * entries);
		});

		it("maps transcripts in every scanned directory as it always has", async () => {
			const { storage, base } = await tree(kind);
			const r = path.join(base, "r");
			const preferred = path.join(r, "up", "a");
			// One transcript per directory, so a file listing's order cannot reorder the map.
			for (const key of [
				path.join(preferred, "A.jsonl"),
				path.join(preferred, "d", "Dup.jsonl"),
				path.join(r, "up", "Only.jsonl"),
				// A backslash is a name character here; key-indexed listings of `bs` do not name its directory.
				path.join(r, "bs", "a\\b", "K.jsonl"),
				path.join(r, "x", "Dup.jsonl"),
				// The directory's only transcript sits one directory below it.
				path.join(r, "only-child", "child", "C.jsonl"),
				path.join(r, "tree", "Worker.jsonl"),
			]) {
				await storage.writeText(key, transcript(path.basename(key, ".jsonl")));
			}
			const unnormalized = `${path.join(r, "missing")}/../tree`;
			for (const dir of [
				`${preferred}/..`,
				path.join(r, "bs"),
				path.join(r, "bs", "a\\b"),
				path.join(r, "x"),
				path.join(r, "only-child"),
				path.join(r, "missing"),
				unnormalized,
				path.join(preferred, "never"),
			]) {
				cleanups.push(registerArtifactsDir(dir));
			}
			const listings = spyOn(ownerOf(storage, "listFilesSync") as SessionStorage, "listFilesSync");
			let first: Map<string, string>;
			let all: Map<string, string[]>;
			let listed: string[];
			try {
				first = await sessionFilesFromDisk(preferred, { storage });
				all = await sessionFilesFromDisk(preferred, { storage, preserveDuplicates: true });
				listed = listings.mock.calls.map(([dir]) => dir);
			} finally {
				listings.mockRestore();
			}
			// A spelling the store resolves otherwise than a probe would is listed, whatever it finds.
			expect(listed).toContain(unnormalized);
			// A key-indexed store resolves `missing/../tree` to `tree`; the file system cannot pass a missing directory.
			const worker = indexed ? [path.join(r, "tree", "Worker.jsonl")] : [];
			const firstHits: [string, string][] = [
				["A", path.join(preferred, "A.jsonl")],
				["Dup", path.join(preferred, "d", "Dup.jsonl")],
				["Only", path.join(r, "up", "Only.jsonl")],
				["K", path.join(r, "bs", "a\\b", "K.jsonl")],
				["C", path.join(r, "only-child", "child", "C.jsonl")],
				...worker.map((file): [string, string] => ["Worker", file]),
			];
			expect([...first]).toEqual(firstHits);
			const everyHit: [string, string[]][] = [
				["A", [path.join(preferred, "A.jsonl")]],
				["Dup", [path.join(preferred, "d", "Dup.jsonl"), path.join(r, "x", "Dup.jsonl")]],
				["Only", [path.join(r, "up", "Only.jsonl")]],
				["K", [path.join(r, "bs", "a\\b", "K.jsonl")]],
				["C", [path.join(r, "only-child", "child", "C.jsonl")]],
				...worker.map((file): [string, string[]] => ["Worker", [file]]),
			];
			expect([...all]).toEqual(everyHit);
		});

		it.skipIf(!indexed)("maps relative spellings of directories as it always has", async () => {
			const { storage } = await tree(kind);
			// Relative to the working directory; only keys are written, nothing on disk.
			const rel = `omp-history-index-scaling-${crypto.randomUUID()}`;
			for (const key of [`${rel}/P.jsonl`, `${rel}/sub/S.jsonl`]) {
				await storage.writeText(key, transcript(path.basename(key, ".jsonl")));
			}
			for (const dir of [`${rel}/missing`, `${rel}/sub`]) cleanups.push(registerArtifactsDir(dir));
			const first = await sessionFilesFromDisk(`./${rel}`, { storage });
			const all = await sessionFilesFromDisk(`./${rel}`, { storage, preserveDuplicates: true });
			expect([...first]).toEqual([
				["P", `${rel}/P.jsonl`],
				["S", `${rel}/sub/S.jsonl`],
			]);
			expect([...all]).toEqual([
				["P", [`${rel}/P.jsonl`]],
				["S", [`${rel}/sub/S.jsonl`]],
			]);
		});

		it.skipIf(!indexed)("walks a registered directory that a replaced listing answers for", async () => {
			const { storage, base } = await tree(kind);
			// No key is under this path; only the stand-in listing names a transcript there.
			const virtual = path.join(base, "virtual");
			const listFiles = storage.listFilesSync.bind(storage);
			Object.defineProperty(storage, "listFilesSync", {
				configurable: true,
				value: (dir: string, pattern: string) =>
					dir === virtual ? [path.join(virtual, "V.jsonl")] : listFiles(dir, pattern),
			});
			expect(await walkOutcome(storage, virtual)).toEqual({ files: [["V", path.join(virtual, "V.jsonl")]] });
		});

		it.skipIf(!indexed)("walks a directory once, though a write fills it while the walk runs", async () => {
			const { storage, base } = await tree(kind);
			const late = path.join(base, "late");
			const other = path.join(base, "other");
			await storage.writeText(path.join(other, "O.jsonl"), transcript("O"));
			// `late` is the walk's first directory and its last: the write fills it in between.
			cleanups.push(registerArtifactsDir(other), registerArtifactsDir(late));
			const written = path.join(late, "V.jsonl");
			const listFiles = IndexedSessionStorage.prototype.listFilesSync;
			const writer = spyOn(IndexedSessionStorage.prototype, "listFilesSync").mockImplementation(function (
				this: IndexedSessionStorage,
				dir: string,
				pattern: string,
			) {
				if (dir === other && !this.existsSync(written)) this.writeTextSync(written, transcript("V"));
				return listFiles.call(this, dir, pattern);
			});
			let files: [string, string][];
			try {
				files = [...(await sessionFilesFromDisk(late, { storage }))];
			} finally {
				writer.mockRestore();
			}
			expect(files).toEqual([["O", path.join(other, "O.jsonl")]]);
			expect(storage.existsSync(written)).toBe(true);
			await storage.drain();
		});
	});
}

describe("bare history:// index on file storage, with links, faults and writers", () => {
	it("lists a registered agent's directory that is a symlink, as it always has", async () => {
		const fixture = await tree("file", artifactsDir =>
			["Dangling", "Linked"].map(id => ({ id, parent: "Main", file: path.join(artifactsDir, `${id}.jsonl`) })),
		);
		const { base, artifactsDir, storage } = fixture;
		// The link's target is outside every other scanned directory: only a walk of the link finds its children.
		const target = path.join(base, "elsewhere", "linked");
		for (const id of ["Linked.Child", "Twin"]) {
			await storage.writeText(path.join(target, `${id}.jsonl`), transcript(id));
		}
		fs.symlinkSync(target, path.join(artifactsDir, "Linked"));
		fs.symlinkSync(path.join(base, "nowhere"), path.join(artifactsDir, "Dangling"));
		// A registered agent outside the caller tree, with an unregistered child and a copy of the linked Twin.
		const foreign = path.join(base, "other", "Foreign");
		await storage.writeText(`${foreign}.jsonl`, transcript("Foreign"));
		await storage.writeText(path.join(foreign, "Foreign.Child.jsonl"), transcript("Foreign.Child"));
		await storage.writeText(path.join(foreign, "sub", "Twin.jsonl"), transcript("Twin"));
		registerOutside(storage, "Foreign", `${foreign}.jsonl`);
		const expected = index(
			[
				MAIN_ROW,
				["Foreign", "parked", "sub", "Main"],
				["Dangling", "parked", "sub", "Main"],
				["Linked", "parked", "sub", "Main"],
			],
			["Foreign.Child", "Twin", "Linked.Child"],
		);
		expect(await render(fixture)).toBe(expected);
		expect(await render(fixture)).toBe(expected);
		const linked = path.join(artifactsDir, "Linked");
		const files = {
			Dangling: path.join(artifactsDir, "Dangling.jsonl"),
			Linked: path.join(artifactsDir, "Linked.jsonl"),
			"Foreign.Child": path.join(foreign, "Foreign.Child.jsonl"),
			"Linked.Child": path.join(linked, "Linked.Child.jsonl"),
		};
		expect(Object.fromEntries(await sessionFilesFromDisk(artifactsDir, { storage }))).toEqual({
			...files,
			Twin: path.join(foreign, "sub", "Twin.jsonl"),
		});
		const all = await sessionFilesFromDisk(artifactsDir, { storage, preserveDuplicates: true });
		expect(Object.fromEntries(all)).toEqual({
			...Object.fromEntries(Object.entries(files).map(([id, file]) => [id, [file]])),
			Twin: [path.join(foreign, "sub", "Twin.jsonl"), path.join(linked, "Twin.jsonl")],
		});
	});

	it("lists a missing directory a writer fills right after the walk first looks at it, as it always has", async () => {
		const { storage, base } = await tree("file");
		const late = path.join(base, "late");
		const published = path.join(late, "child", "Published.jsonl");
		// The writer publishes a nested transcript right after the walk's first look at `late`, whatever that look is.
		const publish = () => {
			if (fs.existsSync(published)) return;
			fs.mkdirSync(path.dirname(published), { recursive: true });
			fs.writeFileSync(published, transcript("Published"));
		};
		const lstat = fs.lstatSync;
		const looks = spyOn(fs, "lstatSync").mockImplementation(((target: fs.PathLike, options?: never) => {
			const stats = lstat(target, options);
			if (String(target) === late) publish();
			return stats;
		}) as typeof fs.lstatSync);
		const listFiles = FileSessionStorage.prototype.listFilesSync;
		const lists = spyOn(FileSessionStorage.prototype, "listFilesSync").mockImplementation(function (
			this: FileSessionStorage,
			dir: string,
			pattern: string,
		) {
			const listed = listFiles.call(this, dir, pattern);
			if (dir === late) publish();
			return listed;
		});
		try {
			expect(await walkOutcome(storage, late)).toEqual({ files: [["Published", published]] });
		} finally {
			looks.mockRestore();
			lists.mockRestore();
		}
	});

	it("still fails a walk under descriptor exhaustion, for a missing directory as for a present one", async () => {
		const base = tempRoot();
		const present = path.join(base, "present");
		fs.mkdirSync(present);
		const missing = path.join(base, "missing");
		const source = (file: string) => JSON.stringify(path.resolve(import.meta.dir, "../../src", file));
		const script = path.join(base, "exhausted-walk.ts");
		fs.writeFileSync(
			script,
			`import * as fs from "node:fs";
import * as path from "node:path";
import * as helpers from ${source("internal-urls/registry-helpers.ts")};
import { FileSessionStorage } from ${source("session/session-storage.ts")};
const storage = new FileSessionStorage();
const outcomes = {};
for (const dir of process.argv.slice(2)) {
	helpers.resetRegisteredArtifactDirsForTests();
	helpers.registerArtifactsDir(dir);
	const held = [];
	let exhausted = false;
	try {
		for (;;) held.push(fs.openSync("/dev/null", "r"));
	} catch (error) {
		exhausted = error.code === "EMFILE";
	}
	let outcome;
	try {
		outcome = { files: [...(await helpers.sessionFilesFromDisk(undefined, { storage }))] };
	} catch (error) {
		outcome = { code: error.code };
	}
	for (const fd of held) fs.closeSync(fd);
	outcomes[path.basename(dir)] = { exhausted, ...outcome };
}
console.log(JSON.stringify(outcomes));
`,
		);
		// A low descriptor limit, so the walk's process can run out of descriptors quickly.
		const child = Bun.spawn(
			["sh", "-c", 'ulimit -n 256 && exec "$0" "$@"', process.execPath, script, present, missing],
			{ stdout: "pipe", stderr: "pipe" },
		);
		const [out, err, exit] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		expect({ exit, err: exit === 0 ? "" : err }).toEqual({ exit: 0, err: "" });
		expect(JSON.parse(out)).toEqual({
			present: { exhausted: true, code: "EMFILE" },
			missing: { exhausted: true, code: "EMFILE" },
		});
	});

	// chmod does not restrict root.
	it.skipIf(process.getuid?.() === 0)("still fails a walk of a registered directory it cannot search", async () => {
		const { storage, base } = await tree("file");
		const locked = path.join(base, "locked");
		fs.mkdirSync(path.join(locked, "X"), { recursive: true });
		fs.chmodSync(locked, 0o000);
		cleanups.push(() => fs.chmodSync(locked, 0o700));
		expect(await walkOutcome(storage, path.join(locked, "X"))).toEqual({ code: "EACCES" });
	});

	it("still fails a walk of a registered directory that is a symlink loop", async () => {
		const { storage, base } = await tree("file");
		const loop = path.join(base, "loop");
		fs.symlinkSync(loop, loop);
		expect(await walkOutcome(storage, loop)).toEqual({ code: "ELOOP" });
	});
});

it("collects the registry's artifacts directories without an array search per directory", () => {
	const registry = AgentRegistry.global();
	for (let i = 0; i < 512; i++) {
		registry.register({
			id: `Older${i}`,
			displayName: `Older${i}`,
			kind: "sub",
			parentId: "Main",
			session: null,
			sessionFile: `/sessions/root/Older${i}.jsonl`,
			status: "parked",
		});
	}
	cleanups.push(registerArtifactsDir("/sessions/root/Older7"), registerArtifactsDir("/sessions/extra"));
	// Elements an Array.prototype.includes or indexOf search passes over while the list is built.
	const includes = Array.prototype.includes;
	const indexOf = Array.prototype.indexOf;
	let searched = 0;
	Array.prototype.includes = function (this: unknown[], ...args: [unknown, number?]) {
		searched += this.length;
		return includes.apply(this, args);
	};
	Array.prototype.indexOf = function (this: unknown[], ...args: [unknown, number?]) {
		searched += this.length;
		return indexOf.apply(this, args);
	};
	let dirs: string[];
	try {
		dirs = artifactsDirsFromRegistry({ preferredDir: "/sessions/root" });
	} finally {
		Array.prototype.includes = includes;
		Array.prototype.indexOf = indexOf;
	}
	expect(dirs).toEqual([
		"/sessions/root",
		...Array.from({ length: 512 }, (_, i) => `/sessions/root/Older${i}`),
		"/sessions/extra",
	]);
	expect(searched).toBeLessThanOrEqual(4 * dirs.length);
});
